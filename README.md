# Virgilio 🐾

La guida di Gianni per uscire dall'inferno della sedia.

PWA personale (installabile sulla schermata Home dell'iPhone) per tracciare acqua, passi, pause in movimento, palestra (con timer di recupero e record), pianoforte, lettura, film, sonno e peso. Gamification a tema Divina Commedia: si parte dal IX cerchio e si risale fino al Paradiso.

## Struttura

- `index.html`, `sw.js`, `manifest.webmanifest`, `img/`: l'app (statica, servita da GitHub Pages).
- `supabase/functions/virgilio/index.ts`: backend (Supabase Edge Function) con API, notifiche Web Push e regole delle notifiche.

## Backend

- Progetto Supabase: schema `virgilio` (tabelle `entries`, `sets`, `push_subs`, `notif_log`, `config`). Le chiavi (app key, VAPID) stanno nella tabella `virgilio.config`, non nel codice.
- Cron `virgilio-tick` (pg_cron, ogni 5 minuti) → `POST /functions/v1/virgilio/tick`.
- Tutte le rotte richiedono l'header `x-key` (o `?k=`).

Disegni © Gianni.
