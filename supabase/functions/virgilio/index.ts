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
    "Idratati, Gianni. Le piante del cortile bevono più di te.",
  ],
  waterWe: [
    "Anche nel weekend si beve. Un bicchiere.",
    "Bicchiere d'acqua, poi torni a fare quello che vuoi.",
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

  // Acqua: avvisa solo se sei indietro rispetto alla tabella di marcia (e non hai bevuto negli ultimi 30')
  const waterCheck = (we: boolean, from: number, to: number) => async (day: string) => {
    const [x] = await sql`select coalesce(sum(value),0)::int ml,
      count(*) filter (where ts > now() - interval '30 minutes')::int recent
      from virgilio.entries where kind='water' and day = ${day}`;
    const now = bog().min;
    const expected = Math.round(WATER_GOAL * Math.min(1, Math.max(0, (now - from) / (to - from))));
    if (x.recent || x.ml >= expected - 400) return null; // margine: mezza borraccia non ancora segnata
    const msg = pick(we ? M.waterWe : M.water);
    return { title: "Virgilio 💧", body: `${msg}\nSei a ${L(x.ml)} L, a quest'ora dovresti essere a ${L(expected)} L.`, url: "/#oggi" };
  };
  for (let h = 9; h <= 16; h++) r.push({ key: `water${h}`, dows: WK, at: H(h), run: waterCheck(false, H(7), H(17)) });
  for (const h of [11, 14, 17, 19]) r.push({ key: `water${h}`, dows: [0, 6], at: H(h), run: waterCheck(true, H(9), H(20)) });

  r.push({
    key: "piano", dows: WK, at: H(17, 35), run: async (day) => {
      const [x] = await sql`select count(*)::int n from virgilio.entries where kind='piano' and day = ${day}`;
      return x.n ? null : { title: "Virgilio 🎹", body: pick(M.piano), url: "/#oggi" };
    },
  });
  // 20:50: ultima notifica della sera. Dopo, il telefono sta fuori dalla camera (niente notifiche alle 21:30).
  r.push({ key: "read", dows: [0, 1, 2, 3, 4], at: H(20, 50), run: async () => ({ title: "Virgilio 📖", body: pick(M.read) }) });

  r.push({
    key: "summary", dows: [0, 1, 2, 3, 4, 5, 6], at: H(20, 45), run: async (day) => {
      const c = await cfg();
      const s = await dayStats(day);
      const goal = stepGoal(day, c.start_day);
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
  const sets = await sql`select id, ts, routine_day, exercise, set_no, weight, reps from virgilio.sets where day = ${day} order by ts`;
  // ultima sessione precedente per ogni esercizio
  const last = await sql`
    with prev as (
      select exercise, max(day) d from virgilio.sets where day < ${day} group by exercise
    )
    select s.exercise, s.set_no, s.weight, s.reps, s.day
    from virgilio.sets s join prev p on p.exercise = s.exercise and p.d = s.day
    order by s.exercise, s.set_no`;
  const best = await sql`select exercise, max(weight) w from virgilio.sets where day < ${day} group by exercise`;
  return { day, entries, sets, last, best };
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
      max(value) filter (where kind='peso') peso
    from virgilio.entries group by day order by day`;
  const s = await sql`
    select day::text, count(*)::int sets, max(routine_day) routine_day,
      sum(coalesce(weight,0)*coalesce(reps,0))::int volume
    from virgilio.sets group by day order by day`;
  const films = await sql`select day::text, meta->>'title' title, value from virgilio.entries where kind='film' order by ts desc limit 30`;
  return { entries: e, sets: s, films };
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
        if (["steps", "sonno", "peso"].includes(body.kind)) {
          await sql`delete from virgilio.entries where day = ${day} and kind = ${body.kind}`;
        }
        const [row] = await sql`insert into virgilio.entries(day, kind, value, meta)
          values (${day}, ${body.kind}, ${body.value ?? null}, ${sql.json(body.meta ?? {})}) returning id, ts, kind, value, meta`;
        return json(row);
      }
      case "/steps": {
        // per l'automazione di Comandi: ?k=...&v=1234  (oppure POST {v})
        const raw = String(url.searchParams.get("v") ?? body.v ?? body.value ?? "").replace(/[^\d.,]/g, "").replace(",", ".");
        const v = Math.round(parseFloat(raw));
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
