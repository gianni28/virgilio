// Virgilio — backend (Supabase Edge Function)
import postgres from "npm:postgres@3.4.5";
import webpush from "npm:web-push@3.6.7";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3 });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-key, authorization, apikey",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (d: unknown, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

let CFG: Record<string, string> | null = null;
async function cfg() {
  if (!CFG) {
    const rows = await sql`select key, value from virgilio.config`;
    CFG = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    webpush.setVapidDetails(CFG.vapid_subject, CFG.vapid_public, CFG.vapid_private);
  }
  return CFG;
}

// ---- Tempo: Bogotá è UTC-5 fisso, niente ora legale
function bog(d = new Date()) {
  const l = new Date(d.getTime() - 5 * 3600 * 1000);
  return {
    day: l.toISOString().slice(0, 10),
    dow: l.getUTCDay(), // 0 = domenica
    min: l.getUTCHours() * 60 + l.getUTCMinutes(),
  };
}

const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
const WATER_GOAL = 2250; // ml
const L = (ml: number) => (ml / 1000).toLocaleString("it-IT", { maximumFractionDigits: 2 });

async function setCfg(key: string, value: string) {
  await sql`insert into virgilio.config(key, value) values (${key}, ${value}) on conflict (key) do update set value = excluded.value`;
  if (CFG) CFG[key] = value;
}

// ---- Letterboxd (feed RSS pubblico + watchlist)
const LB_USER = "gianni28";
const UA = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml",
};
const tagOf = (s: string, t: string) => {
  const m = s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`));
  return m ? m[1].trim() : null;
};
const unent = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");

async function syncLetterboxd() {
  const r = await fetch(`https://letterboxd.com/${LB_USER}/rss/`, { headers: UA });
  if (!r.ok) throw new Error("letterboxd " + r.status);
  const xml = await r.text();
  let added = 0;
  for (const it of xml.split("<item>").slice(1)) {
    const title = tagOf(it, "letterboxd:filmTitle");
    if (!title) continue; // liste e altro
    const guid = tagOf(it, "guid") || tagOf(it, "link") || title;
    const desc = (tagOf(it, "description") || "").replace(/<!\[CDATA\[|\]\]>/g, "");
    const poster = desc.match(/<img src="([^"]+)"/)?.[1] ?? null;
    let review: string | null = unent(desc.replace(/<p><img[^>]*\/?><\/p>/, "").replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").trim());
    if (!review || /^Watched on /.test(review)) review = null;
    const pub = tagOf(it, "pubDate");
    const watched = tagOf(it, "letterboxd:watchedDate") || (pub ? bog(new Date(pub)).day : bog().day);
    const rating = tagOf(it, "letterboxd:memberRating");
    const res = await sql`insert into virgilio.media(id, kind, title, year, rating, watched, poster, url, rewatch, review)
      values (${guid}, 'film', ${unent(title)}, ${Number(tagOf(it, "letterboxd:filmYear")) || null}, ${rating ? Number(rating) : null},
              ${watched}, ${poster}, ${tagOf(it, "link")}, ${tagOf(it, "letterboxd:rewatch") === "Yes"}, ${review})
      on conflict (id) do update set rating = excluded.rating, review = excluded.review, poster = excluded.poster, watched = excluded.watched
      returning (xmax = 0) as inserted`;
    if (res[0]?.inserted) added++;
  }
  await setCfg("lb_sync", new Date().toISOString());
  return added;
}

async function syncWatchlist() {
  const found: { name: string; slug: string }[] = [];
  for (let p = 1; p <= 15; p++) {
    const r = await fetch(`https://letterboxd.com/${LB_USER}/watchlist/page/${p}/`, { headers: UA });
    if (!r.ok) break;
    const h = await r.text();
    const re = /data-item-name="([^"]+)"[^>]*?data-item-slug="([^"]+)"/g;
    let m: RegExpExecArray | null, c = 0;
    while ((m = re.exec(h))) { found.push({ name: unent(m[1]), slug: m[2] }); c++; }
    if (!c || !h.includes(`/watchlist/page/${p + 1}/`)) break;
  }
  if (!found.length) return 0;
  const slugs = found.map((f) => f.slug);
  await sql`delete from virgilio.watchlist where not (slug = any(${slugs}))`;
  for (const f of found) {
    await sql`insert into virgilio.watchlist(slug, name) values (${f.slug}, ${f.name}) on conflict (slug) do update set name = excluded.name`;
  }
  await setCfg("wl_sync", bog().day);
  return found.length;
}

async function filmInfo(slug: string) {
  const [row] = await sql`select * from virgilio.watchlist where slug = ${slug}`;
  if (row?.runtime && row?.poster) return row;
  const r = await fetch(`https://letterboxd.com/film/${slug}/`, { headers: UA });
  const h = r.ok ? await r.text() : "";
  const poster = h.match(/<meta property="og:image" content="([^"]+)"/)?.[1] ?? null;
  const syn = h.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? null;
  const rt = h.match(/(\d+)(?:&nbsp;|\s)mins/)?.[1];
  const runtime = rt ? Number(rt) : null;
  const synopsis = syn ? unent(syn) : null;
  await sql`update virgilio.watchlist set runtime = ${runtime}, poster = ${poster}, synopsis = ${synopsis} where slug = ${slug}`;
  return { ...(row || {}), slug, runtime, poster, synopsis };
}

async function pickFilm(maxMin: number | null) {
  const cands = await sql`select slug from virgilio.watchlist order by random() limit 8`;
  let fallback: any = null;
  for (const c of cands) {
    const f = await filmInfo(c.slug);
    if (!maxMin || (f.runtime && f.runtime <= maxMin)) return f;
    if (!fallback || (f.runtime && f.runtime < (fallback.runtime || 999))) fallback = f;
  }
  return fallback;
}
async function todayPick(day: string, maxMin: number | null, fresh = false) {
  const [row] = await sql`select value from virgilio.config where key = 'pick'`;
  if (!fresh && row?.value) {
    try { const p = JSON.parse(row.value); if (p.day === day) return p.film; } catch { /* */ }
  }
  const film = await pickFilm(maxMin);
  if (film) await setCfg("pick", JSON.stringify({ day, film }));
  return film;
}
const hm = (min: number | null) => (min ? `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}` : "durata ?");

// ---- Trakt (episodi registrati da Nuvio/Stremio)
async function syncTrakt() {
  const c = Object.fromEntries((await sql`select key, value from virgilio.config where key in ('trakt_user','trakt_key')`).map((r) => [r.key, r.value]));
  if (!c.trakt_user || !c.trakt_key) return 0;
  const r = await fetch(`https://api.trakt.tv/users/${c.trakt_user}/history/episodes?limit=100`, {
    headers: { "Content-Type": "application/json", "trakt-api-version": "2", "trakt-api-key": c.trakt_key, "User-Agent": "Virgilio/1.0" },
  });
  if (!r.ok) throw new Error("trakt " + r.status);
  const items: any[] = await r.json();
  let added = 0;
  for (const it of items.reverse()) {
    const ins = await sql`insert into virgilio.trakt_seen(history_id, watched_at) values (${it.id}, ${it.watched_at}) on conflict do nothing returning history_id`;
    if (!ins.length) continue;
    const sh = it.show || {}, ep = it.episode || {};
    const tid = sh.ids?.trakt ?? null;
    let [row] = await sql`select * from virgilio.shows where trakt_id = ${tid} or (trakt_id is null and lower(name) = lower(${sh.title || ""})) limit 1`;
    if (!row) {
      let image = null, total = null, tvmaze = null;
      try {
        const lk = sh.ids?.tvdb ? `thetvdb=${sh.ids.tvdb}` : sh.ids?.imdb ? `imdb=${sh.ids.imdb}` : null;
        if (lk) {
          const tv = await (await fetch(`https://api.tvmaze.com/lookup/shows?${lk}`)).json();
          tvmaze = tv?.id ?? null; image = tv?.image?.medium ?? null;
          if (tvmaze) total = (await (await fetch(`https://api.tvmaze.com/shows/${tvmaze}/episodes`)).json()).length || null;
        }
      } catch { /* */ }
      [row] = await sql`insert into virgilio.shows(tvmaze_id, trakt_id, name, image, episodes_total, status)
        values (${tvmaze}, ${tid}, ${sh.title || "Serie"}, ${image}, ${total}, 'watching')
        on conflict (tvmaze_id) do update set trakt_id = excluded.trakt_id returning *`;
    } else if (!row.trakt_id && tid) {
      await sql`update virgilio.shows set trakt_id = ${tid} where id = ${row.id}`;
    }
    await sql`update virgilio.shows set episodes_seen = episodes_seen + 1,
        status = case when episodes_total is not null and episodes_seen + 1 >= episodes_total then 'done' else 'watching' end
      where id = ${row.id}`;
    const day = bog(new Date(it.watched_at)).day;
    await sql`insert into virgilio.entries(day, kind, value, meta, ts) values (${day}, 'episodi', 1,
      ${sql.json({ show_id: row.id, name: sh.title, ep: `S${ep.season}E${ep.number}`, title: ep.title || null, src: "trakt" })}, ${it.watched_at})`;
    added++;
  }
  await setCfg("trakt_sync", new Date().toISOString());
  return added;
}

// ---- Push
async function pushAll(p: { title: string; body: string; url?: string; tag?: string }) {
  await cfg();
  const subs = await sql`select * from virgilio.push_subs`;
  let ok = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(p),
        { TTL: 1800, urgency: "high" },
      );
      ok++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await sql`delete from virgilio.push_subs where endpoint = ${s.endpoint}`;
      else console.error("push error", code, String(e));
    }
  }
  return ok;
}

// ---- Messaggi di Virgilio
const M = {
  gym: [
    "Sono le 5 passate e il bilanciere è ancora freddo. Io ti guardo.",
    "La palestra è vuota, come piace a te. Manchi solo tu.",
    "Il divano ha chiamato. Ho riattaccato io. Vai.",
    "Dante si è fatto tutto l'Inferno a piedi. Tu devi solo scendere in palestra.",
    "Zero serie segnate. Vuoi restare al nono cerchio per sempre?",
  ],
  water: [
    "Un bicchiere d'acqua. Non è birra, ma fa bene lo stesso.",
    "Sei più secco di me. E io non ho peli.",
    "Acqua. Adesso. Poi 5 minuti di cortile.",
    "Bevi un bicchiere e fai un giro del cortile. Il letto non è un'opzione.",
    "La borraccia ti guarda. Io guardo te. Bevi.",
    "Hai la gola di Dante nel deserto del III girone. Acqua.",
    "Idratati, Gianni. Le piante del cortile bevono più di te.",
  ],
  waterWe: [
    "Anche nel weekend si beve. Un bicchiere.",
    "Bicchiere d'acqua, poi torni a fare quello che vuoi.",
  ],
  move: [
    "5 minuti di cortile. Il letto non è un ufficio.",
    "Alzati. Un giro del cortile o 15 squat, scegli tu.",
    "È da un'ora e mezza che non ti muovi. Lo so, ti guardo.",
    "Pausa in piedi. La prossima chiamata senza video falla camminando.",
  ],
  walk: [
    "Pranzo fatto. Ora 10 minuti di cortile: lo stomaco ringrazia.",
    "Dopo mangiato si cammina, non si torna al letto. 10 minuti.",
    "Camminata digestiva. 10 minuti, poi torni al computer.",
    "La pasta va smaltita. Cortile, 10 minuti. Ti guardo.",
  ],
  piano: [
    "Il piano ti aspetta. Highway Star non si suona da sola.",
    "Telefono giù, mani sui tasti. Un'ora.",
    "Stacca il lavoro e attacca il piano.",
  ],
  read: [
    "Tra 10 minuti il telefono esce dalla camera. Boox in mano. Domattina mi racconti.",
    "Ultima chiamata: telefono fuori, Boox dentro. La lettura la segni domani.",
    "Alle 21 si legge, non si scrolla. Lascia il telefono fuori e ci sentiamo domattina.",
  ],
};

// ---- Piano: canzoni e minuti per canzone (una sessione con più canzoni divide i minuti)
async function songs() {
  const list = await sql`
    with s as (
      select e.day, e.value / greatest(jsonb_array_length(e.meta->'songs'), 1) mins, x::bigint sid
      from virgilio.entries e, jsonb_array_elements_text(e.meta->'songs') x
      where e.kind = 'piano' and jsonb_typeof(e.meta->'songs') = 'array'
    )
    select so.*, so.learned_on::text learned, coalesce(sum(s.mins), 0)::int minutes,
      coalesce(sum(s.mins) filter (where s.day > current_date - 30), 0)::int minutes30, max(s.day)::text last_played
    from virgilio.songs so left join s on s.sid = so.id
    group by so.id order by so.created_at, so.id`;
  const bpm = await sql`select day::text, value::int v, (meta->>'song_id')::bigint song_id from virgilio.entries where kind = 'bpm' order by ts`;
  return { songs: list, bpm };
}
// cosa suonare oggi: il pezzo che stai imparando meno toccato + un ripasso del repertorio
async function pianoPlan() {
  const { songs: l } = await songs();
  const learn = l.filter((x: any) => x.status === "learning").sort((a: any, b: any) => (a.last_played || "").localeCompare(b.last_played || ""));
  const known = l.filter((x: any) => x.status === "known").sort((a: any, b: any) => (a.last_played || "").localeCompare(b.last_played || ""));
  const f = learn.find((x: any) => !x.band) || learn[0];
  const bits = [];
  if (f) bits.push(`Oggi: ${f.title}${f.hard ? `, ${f.hard}` : ""}${f.bpm ? ` a ${f.bpm} bpm` : ""}.`);
  if (known[0]) bits.push(`Ripasso: ${known[0].title}.`);
  return bits.join(" ");
}

// ---- Riepilogo giornata
async function dayStats(day: string) {
  const [e] = await sql`
    select coalesce(sum(value) filter (where kind='water'),0)::int water,
           coalesce(max(value) filter (where kind='steps'),0)::int steps,
           coalesce(sum(value) filter (where kind='piano'),0)::int piano,
           coalesce(sum(value) filter (where kind='lettura'),0)::int lettura,
           count(*) filter (where kind='pausa')::int pause
    from virgilio.entries where day = ${day}`;
  const [s] = await sql`select count(*)::int sets from virgilio.sets where day = ${day}`;
  return { ...e, sets: s.sets };
}

function stepGoal(day: string, start: string) {
  const d = (Date.parse(day) - Date.parse(start)) / 86400000;
  if (d < 14) return 7000;
  if (d < 28) return 8500;
  return 10000;
}

// ---- Regole notifiche (orario di Bogotá)
type Rule = { key: string; dows: number[]; at: number; run: (day: string) => Promise<null | { title: string; body: string; url?: string }> };
const H = (h: number, m = 0) => h * 60 + m;
const WK = [1, 2, 3, 4, 5];

function rules(): Rule[] {
  const r: Rule[] = [];
  const gymCheck = async (day: string) => {
    const [x] = await sql`select count(*)::int n from virgilio.sets where day = ${day}`;
    return x.n ? null : { title: "Virgilio 🏋️", body: pick(M.gym), url: "/#palestra" };
  };
  r.push({ key: "gym", dows: [1, 2, 3, 5], at: H(5, 10), run: gymCheck });
  r.push({ key: "gym", dows: [6], at: H(7, 15), run: gymCheck });

  // Acqua: ogni ora dalle 8 alle 20, tutti i giorni. Avvisa se non bevi da più di 75 minuti
  // (e non hai già raggiunto l'obiettivo). Nel messaggio: da quanto non bevi e quanto sei indietro.
  const waterCheck = async (day: string) => {
    const [x] = await sql`select coalesce(sum(value),0)::int ml, max(ts) last
      from virgilio.entries where kind='water' and day = ${day}`;
    if (x.ml >= WATER_GOAL) return null;
    const now = bog().min;
    const lastMin = x.last ? bog(new Date(x.last)).min : H(7);
    const gap = now - lastMin;
    if (gap < 75) return null;
    const expected = Math.round(WATER_GOAL * Math.min(1, Math.max(0, (now - H(7)) / (H(20) - H(7)))));
    const ago = gap >= 120 ? `${Math.floor(gap / 60)} ore` : `${gap} minuti`;
    const status = x.ml >= expected ? "Sei in pari, ma non mollare." : `Sei a ${L(x.ml)} L, a quest'ora dovresti essere a ${L(expected)} L.`;
    return { title: "Virgilio 💧", body: `${pick(M.water)}\n${x.last ? `Ultimo sorso ${ago} fa.` : "Oggi ancora niente."} ${status}`, url: "/#oggi" };
  };
  for (let h = 8; h <= 20; h++) r.push({ key: `water${h}`, dows: [0, 1, 2, 3, 4, 5, 6], at: H(h), run: waterCheck });

  // Movimento: nei giorni da casa, se non fai una pausa da 90 minuti
  const moveCheck = async (day: string) => {
    const [x] = await sql`select count(*)::int n from virgilio.entries where kind='pausa' and day = ${day} and ts > now() - interval '90 minutes'`;
    // a pranzo (e subito dopo, che c'è già la camminata) non disturbo
    // e nemmeno se ti sei appena alzato per suonare: è una pausa dallo schermo
    const [l] = await sql`select count(*)::int n from virgilio.entries where kind in ('pranzo','piano') and day = ${day} and ts > now() - interval '60 minutes'`;
    return x.n || l.n ? null : { title: "Virgilio 🚶", body: pick(M.move), url: "/#oggi" };
  };
  for (const [h, m] of [[9, 30], [11, 0], [12, 30], [14, 0], [15, 30]]) r.push({ key: `move${h}${m}`, dows: [1, 2, 3, 5], at: H(h, m), run: moveCheck });

  r.push({
    key: "piano", dows: WK, at: H(17, 35), run: async (day) => {
      const [x] = await sql`select coalesce(sum(value),0)::int n from virgilio.entries where kind='piano' and day = ${day}`;
      if (x.n >= 45) return null;
      const plan = await pianoPlan();
      return { title: "Virgilio 🎹", body: plan ? `${pick(M.piano)}\n${plan}` : pick(M.piano), url: "/#piano" };
    },
  });
  // Serate film: Virgilio sceglie dalla watchlist (in settimana max 110 minuti)
  const filmNight = (maxMin: number | null) => async (day: string) => {
    const f = await todayPick(day, maxMin);
    if (!f) return null;
    return { title: "🎬 Stasera si guarda", body: `${f.name} · ${hm(f.runtime)}\nHa scelto Virgilio. Niente discussioni.`, url: "/#scaffale" };
  };
  r.push({ key: "film", dows: [2, 4], at: H(19, 0), run: filmNight(110) });
  r.push({ key: "film", dows: [5, 6], at: H(19, 15), run: filmNight(null) });

  // 20:50: ultima notifica della sera. Dopo, il telefono sta fuori dalla camera (niente notifiche alle 21:30).
  r.push({ key: "read", dows: [0, 1, 2, 3, 4], at: H(20, 50), run: async () => ({ title: "Virgilio 📖", body: pick(M.read) }) });

  r.push({
    key: "summary", dows: [0, 1, 2, 3, 4, 5, 6], at: H(20, 45), run: async (day) => {
      const c = await cfg();
      const s = await dayStats(day);
      const [ch] = await sql`select value from virgilio.config where key = 'coach'`;
      let goal = stepGoal(day, c.start_day);
      try { const co = JSON.parse(ch?.value || "null"); if (co?.step_goal) goal = Number(co.step_goal); } catch { /* */ }
      const bits = [
        `💧 ${L(s.water)}/${L(WATER_GOAL)} L`,
        `👣 ${s.steps ? s.steps.toLocaleString("it-IT") : "?"}/${goal.toLocaleString("it-IT")}`,
        s.sets ? `🏋️ ${s.sets} serie` : null,
        s.piano ? `🎹 ${s.piano}'` : null,
      ].filter(Boolean).join(" · ");
      const good = s.water >= WATER_GOAL && (s.steps >= goal || s.sets > 0);
      const verdict = good ? "Giornata da Purgatorio in su. Bravo." : s.water < WATER_GOAL / 2 ? "Il cactus di tua nonna beve più di te." : "Si può fare meglio. Domani.";
      return { title: "Il verdetto di Virgilio", body: `${bits}\n${verdict}`, url: "/#registro" };
    },
  });

  r.push({
    key: "weekly", dows: [0], at: H(19), run: async (day) => {
      const [w] = await sql`
        select coalesce(sum(value) filter (where kind='water'),0)::int water,
               coalesce(sum(value) filter (where kind='steps'),0)::int steps,
               coalesce(sum(value) filter (where kind='piano'),0)::int piano
        from virgilio.entries where day > ${day}::date - 7 and day <= ${day}::date`;
      const [g] = await sql`select count(distinct day)::int d from virgilio.sets where day > ${day}::date - 7 and day <= ${day}::date`;
      return {
        title: "La settimana, secondo Virgilio",
        body: `Palestra ${g.d}/5 · 💧 ${L(w.water / 7)} L/giorno · 👣 ${Math.round(w.steps / 7).toLocaleString("it-IT")}/giorno · 🎹 ${Math.round(w.piano / 60)}h`,
        url: "/#registro",
      };
    },
  });
  return r;
}

async function tick() {
  const now = bog();
  const fired: string[] = [];
  const c = Object.fromEntries((await sql`select key, value from virgilio.config where key in ('lb_sync','wl_sync')`).map((r) => [r.key, r.value]));
  try {
    if (!c.lb_sync || Date.now() - Date.parse(c.lb_sync) > 30 * 60e3) {
      const n = await syncLetterboxd();
      if (n) fired.push(`letterboxd+${n}`);
    }
  } catch (e) { console.error("lb", String(e)); }
  try {
    const [t] = await sql`select value from virgilio.config where key = 'trakt_sync'`;
    if (!t?.value || Date.now() - Date.parse(t.value) > 30 * 60e3) {
      const n = await syncTrakt();
      if (n) fired.push(`trakt+${n}`);
    }
  } catch (e) { console.error("trakt", String(e)); }
  try { if (c.wl_sync !== now.day && now.min > 60) fired.push(`watchlist:${await syncWatchlist()}`); } catch (e) { console.error("wl", String(e)); }
  // camminata dopo pranzo: 15 minuti dopo che hai toccato "ho pranzato"
  try {
    const [l] = await sql`select id from virgilio.entries where kind='pranzo' and day = ${now.day}
      and ts <= now() - interval '15 minutes' and ts > now() - interval '45 minutes' limit 1`;
    if (l) {
      const ins = await sql`insert into virgilio.notif_log(key, day) values ('walk', ${now.day}) on conflict do nothing returning key`;
      if (ins.length) {
        await pushAll({ title: "Virgilio 🍝➜🚶", body: pick(M.walk), url: "/#oggi", tag: "walk" });
        fired.push("walk");
      }
    }
  } catch (e) { console.error("walk", String(e)); }
  for (const rule of rules()) {
    if (!rule.dows.includes(now.dow)) continue;
    if (now.min < rule.at || now.min >= rule.at + 15) continue;
    const ins = await sql`insert into virgilio.notif_log(key, day) values (${rule.key}, ${now.day}) on conflict do nothing returning key`;
    if (!ins.length) continue;
    const msg = await rule.run(now.day);
    if (msg) {
      await pushAll({ ...msg, tag: rule.key });
      fired.push(rule.key);
    }
  }
  return fired;
}

// ---- Dati
async function state(day: string) {
  const entries = await sql`select id, ts, kind, value, meta from virgilio.entries where day = ${day} order by ts`;
  const sets = await sql`select id, ts, routine_day, exercise, set_no, weight, reps, rir from virgilio.sets where day = ${day} order by ts`;
  // ultima sessione precedente per ogni esercizio
  const last = await sql`
    with prev as (
      select exercise, max(day) d from virgilio.sets where day < ${day} group by exercise
    )
    select s.exercise, s.set_no, s.weight, s.reps, s.rir, s.day
    from virgilio.sets s join prev p on p.exercise = s.exercise and p.d = s.day
    order by s.exercise, s.set_no`;
  const best = await sql`select exercise, max(weight) w from virgilio.sets where day < ${day} group by exercise`;
  const [ch] = await sql`select value from virgilio.config where key = 'coach'`;
  let coach = null;
  try { coach = ch?.value ? JSON.parse(ch.value) : null; } catch { /* */ }
  return { day, entries, sets, last, best, coach };
}

async function history() {
  const e = await sql`
    select day::text,
      coalesce(sum(value) filter (where kind='water'),0)::int water,
      max(value) filter (where kind='steps')::int steps,
      coalesce(sum(value) filter (where kind='piano'),0)::int piano,
      coalesce(sum(value) filter (where kind='lettura'),0)::int lettura,
      count(*) filter (where kind='film')::int film,
      count(*) filter (where kind='pausa')::int pause,
      max(value) filter (where kind='sonno') sleep,
      max(meta->>'bed') filter (where kind='sonno') bed,
      max(value) filter (where kind='peso') peso,
      coalesce(sum(value) filter (where kind='pagine'),0)::int pagine,
      coalesce(sum(value) filter (where kind='episodi'),0)::int episodi,
      max(value) filter (where kind='energia') energia
    from virgilio.entries group by day order by day`;
  const s = await sql`
    select day::text, count(*)::int sets, max(routine_day) routine_day,
      sum(coalesce(weight,0)*coalesce(reps,0))::int volume
    from virgilio.sets group by day order by day`;
  const films = await sql`select watched::text as day, title, rating value, poster, year, url from virgilio.media order by watched desc, created_at desc limit 40`;
  const filmDays = await sql`select watched::text as day, count(*)::int n from virgilio.media group by watched`;
  return { entries: e, sets: s, films, filmDays };
}

// ---- Router
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const route = url.pathname.replace(/^.*\/virgilio/, "") || "/";
  let body: Record<string, any> = {};
  if (req.method === "POST") {
    try { body = await req.json(); } catch { body = {}; }
  }
  try {
    const c = await cfg();
    if (route === "/tick") {
      if ((req.headers.get("x-key") ?? body.k) !== c.cron_key) return json({ error: "no" }, 401);
      return json({ fired: await tick() });
    }
    const key = req.headers.get("x-key") ?? url.searchParams.get("k") ?? body.k;
    if (key !== c.app_key) return json({ error: "Chiave sbagliata" }, 401);

    const today = bog().day;
    switch (route) {
      case "/config":
        return json({ vapidPublic: c.vapid_public, startDay: c.start_day, today });
      case "/state":
        return json(await state(url.searchParams.get("day") || today));
      case "/history":
        return json({ ...(await history()), startDay: c.start_day, today });
      case "/entry": {
        const day = body.day || today;
        if (["steps", "sonno", "peso", "energia"].includes(body.kind)) {
          await sql`delete from virgilio.entries where day = ${day} and kind = ${body.kind}`;
        }
        const [row] = await sql`insert into virgilio.entries(day, kind, value, meta)
          values (${day}, ${body.kind}, ${body.value ?? null}, ${sql.json(body.meta ?? {})}) returning id, ts, kind, value, meta`;
        return json(row);
      }
      case "/steps": {
        // per l'automazione di Comandi: ?k=...&v=1234  (oppure POST {v})
        // "8.432" (it-IT), "8,432", "8432.0", "Passi: 8 432" → 8432
        const raw = String(url.searchParams.get("v") ?? body.v ?? body.value ?? "").trim().replace(/[.,]\d{1,2}$/, "").replace(/\D/g, "");
        const v = parseInt(raw, 10);
        if (!isFinite(v)) return json({ error: "valore mancante" }, 400);
        const day = url.searchParams.get("day") || body.day || today;
        await sql`delete from virgilio.entries where day = ${day} and kind = 'steps'`;
        await sql`insert into virgilio.entries(day, kind, value, meta) values (${day}, 'steps', ${v}, ${sql.json({ src: "salute" })})`;
        return json({ ok: true, day, steps: v });
      }
      case "/set": {
        const [row] = await sql`insert into virgilio.sets(day, routine_day, exercise, set_no, weight, reps)
          values (${body.day || today}, ${body.routine_day ?? null}, ${body.exercise}, ${body.set_no}, ${body.weight ?? null}, ${body.reps ?? null})
          returning id, ts, routine_day, exercise, set_no, weight, reps`;
        return json(row);
      }
      case "/set-rir": {
        await sql`update virgilio.sets set rir = ${body.rir ?? null} where id = ${body.id}`;
        return json({ ok: true });
      }
      case "/delete": {
        if (body.table === "sets") await sql`delete from virgilio.sets where id = ${body.id}`;
        else await sql`delete from virgilio.entries where id = ${body.id}`;
        return json({ ok: true });
      }
      case "/subscribe": {
        const s = body.subscription;
        await sql`insert into virgilio.push_subs(endpoint, p256dh, auth) values (${s.endpoint}, ${s.keys.p256dh}, ${s.keys.auth})
          on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth`;
        return json({ ok: true });
      }
      case "/notify": {
        // usato dalla revisione settimanale di Claude
        const sent = await pushAll({ title: String(body.title || "Virgilio"), body: String(body.body || ""), url: String(body.url || "/#oggi"), tag: String(body.tag || "coach") });
        return json({ sent });
      }
      case "/test":
        return json({
          sent: await pushAll({ title: "Virgilio 🐾", body: "Funziono. Ora non hai più scuse.", url: "/#oggi", tag: "test" }),
        });
      case "/rest": {
        const secs = Math.min(Math.max(Number(body.seconds) || 90, 10), 140);
        const next = String(body.next || "Prossima serie");
        const token = crypto.randomUUID();
        await sql`insert into virgilio.config(key, value) values ('rest_token', ${token})
          on conflict (key) do update set value = excluded.value`;
        // @ts-ignore EdgeRuntime esiste nel runtime di Supabase
        EdgeRuntime.waitUntil((async () => {
          await new Promise((r) => setTimeout(r, secs * 1000));
          const [t] = await sql`select value from virgilio.config where key = 'rest_token'`;
          if (t?.value !== token) return; // annullato o sostituito
          await pushAll({ title: "⏱️ Recupero finito", body: next, url: "/#palestra", tag: "rest" });
        })());
        return json({ ok: true, secs });
      }
      case "/rest-cancel": {
        await sql`update virgilio.config set value = '' where key = 'rest_token'`;
        return json({ ok: true });
      }
      case "/shelf": {
        const books = await sql`select * from virgilio.books order by status = 'reading' desc, coalesce(finished, started) desc nulls last, id desc`;
        const shows = await sql`select * from virgilio.shows order by status = 'watching' desc, id desc`;
        const films = await sql`select watched::text as day, title, rating, poster, year, url, review from virgilio.media order by watched desc, created_at desc limit 60`;
        const [wl] = await sql`select count(*)::int n from virgilio.watchlist`;
        let pick = null;
        const [pk] = await sql`select value from virgilio.config where key = 'pick'`;
        try { const p = JSON.parse(pk?.value || "null"); if (p?.day === today) pick = p.film; } catch { /* */ }
        return json({ books, shows, films, watchlist: wl.n, pick, lbSync: c.lb_sync || null, trakt: !!c.trakt_key });
      }
      case "/sync": {
        let trakt = null;
        try { trakt = await syncTrakt(); } catch (e) { trakt = String(e); }
        const added = await syncLetterboxd();
        let wl = null;
        if (body.watchlist || c.wl_sync !== today) wl = await syncWatchlist();
        return json({ added, watchlist: wl, trakt });
      }
      case "/pick": {
        const dow = bog().dow;
        const maxMin = body.max === undefined ? ([2, 4].includes(dow) ? 110 : null) : body.max;
        const film = await todayPick(today, maxMin, !!body.fresh);
        return json({ film });
      }
      case "/book": {
        const b = body;
        if (b.id) {
          const [row] = await sql`update virgilio.books set
              title = coalesce(${b.title ?? null}, title), author = coalesce(${b.author ?? null}, author),
              cover = coalesce(${b.cover ?? null}, cover), pages = coalesce(${b.pages ?? null}, pages),
              status = coalesce(${b.status ?? null}, status),
              finished = case when ${b.status ?? null}::text = 'done' then coalesce(finished, ${today}::date) else finished end,
              started = case when ${b.status ?? null}::text = 'reading' then coalesce(started, ${today}::date) else started end
            where id = ${b.id} returning *`;
          return json(row);
        }
        const [row] = await sql`insert into virgilio.books(title, author, cover, pages, status, started, ol_key)
          values (${b.title}, ${b.author ?? null}, ${b.cover ?? null}, ${b.pages ?? null}, ${b.status || "reading"},
                  ${(b.status || "reading") === "reading" ? today : null}, ${b.ol_key ?? null}) returning *`;
        return json(row);
      }
      case "/book-progress": {
        const day = body.day || today;
        const [bk] = await sql`select * from virgilio.books where id = ${body.id}`;
        if (!bk) return json({ error: "libro?" }, 404);
        const page = Math.max(0, Math.round(Number(body.page) || 0));
        const delta = page - bk.current_page;
        const done = bk.pages && page >= bk.pages;
        const [row] = await sql`update virgilio.books set current_page = ${page},
            status = ${done ? "done" : bk.status === "want" ? "reading" : bk.status},
            finished = ${done ? day : bk.finished}, started = coalesce(started, ${day}::date)
          where id = ${bk.id} returning *`;
        if (delta > 0) await sql`insert into virgilio.entries(day, kind, value, meta) values (${day}, 'pagine', ${delta}, ${sql.json({ book_id: bk.id, title: bk.title })})`;
        return json({ book: row, delta, done: !!done });
      }
      case "/book-delete": {
        await sql`delete from virgilio.books where id = ${body.id}`;
        return json({ ok: true });
      }
      case "/show": {
        const b = body;
        if (b.id) {
          const [row] = await sql`update virgilio.shows set status = coalesce(${b.status ?? null}, status),
              episodes_seen = coalesce(${b.episodes_seen ?? null}, episodes_seen) where id = ${b.id} returning *`;
          return json(row);
        }
        const [row] = await sql`insert into virgilio.shows(tvmaze_id, name, image, episodes_total, status)
          values (${b.tvmaze_id ?? null}, ${b.name}, ${b.image ?? null}, ${b.episodes_total ?? null}, ${b.status || "watching"})
          on conflict (tvmaze_id) do update set status = excluded.status returning *`;
        return json(row);
      }
      case "/show-progress": {
        const day = body.day || today;
        const eps = Math.max(1, Math.round(Number(body.eps) || 1));
        const [row] = await sql`update virgilio.shows set episodes_seen = episodes_seen + ${eps},
            status = case when episodes_total is not null and episodes_seen + ${eps} >= episodes_total then 'done' else status end
          where id = ${body.id} returning *`;
        if (row) await sql`insert into virgilio.entries(day, kind, value, meta) values (${day}, 'episodi', ${eps}, ${sql.json({ show_id: row.id, name: row.name })})`;
        return json(row);
      }
      case "/show-delete": {
        await sql`delete from virgilio.shows where id = ${body.id}`;
        return json({ ok: true });
      }
      case "/songs":
        return json({ ...(await songs()), plan: await pianoPlan() });
      case "/song": {
        const b = body;
        if (b.id) {
          const [old] = await sql`select * from virgilio.songs where id = ${b.id}`;
          if (!old) return json({ error: "canzone?" }, 404);
          const v = { ...old, ...b };
          if (b.status === "known" && old.status !== "known") { v.learned_on = today; v.progress = 100; }
          if (b.status === "learning" && old.status === "want") v.progress = Math.max(old.progress, 0);
          const [row] = await sql`update virgilio.songs set title = ${v.title}, artist = ${v.artist ?? null}, status = ${v.status}, band = ${!!v.band},
              progress = ${Math.max(0, Math.min(100, Number(v.progress) || 0))}, bpm = ${v.bpm ?? null}, bpm_target = ${v.bpm_target ?? null},
              hard = ${v.hard ?? null}, notes = ${v.notes ?? null}, link = ${v.link ?? null}, reel = ${!!v.reel}, learned_on = ${v.learned_on ?? null}
            where id = ${b.id} returning *`;
          if (b.bpm && Number(b.bpm) !== Number(old.bpm)) {
            await sql`insert into virgilio.entries(day, kind, value, meta) values (${today}, 'bpm', ${Number(b.bpm)}, ${sql.json({ song_id: Number(b.id) })})`;
          }
          return json(row);
        }
        const [row] = await sql`insert into virgilio.songs(title, artist, status, band, progress, learned_on)
          values (${b.title}, ${b.artist ?? null}, ${b.status || "want"}, ${!!b.band}, ${b.status === "known" ? 100 : 0}, ${b.status === "known" ? today : null}) returning *`;
        return json(row);
      }
      case "/song-delete": {
        await sql`delete from virgilio.songs where id = ${body.id}`;
        return json({ ok: true });
      }
      case "/export": {
        const entries = await sql`select * from virgilio.entries order by ts`;
        const sets = await sql`select * from virgilio.sets order by ts`;
        return json({ entries, sets });
      }
      default:
        return json({ error: "rotta sconosciuta", route }, 404);
    }
  } catch (e) {
    console.error(e);
    return json({ error: String(e) }, 500);
  }
});
