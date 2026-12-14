// Scheduled line refresh. Runs hourly from GitHub Actions.
// Each game gets exactly ONE refresh, when it reaches 72h before kickoff, and only
// if its initial line was set earlier than that. After that the spread is locked.
// Pulls the consensus (median) spread from the Odds API.
// Picks are never erased. If the line moved, the game gets a `lineChange`
// record that the app shows as "was → now" and uses to alert players.
import { readFileSync } from "node:fs";

export const WINDOW_HOURS = 72;
export const GRACE_HOURS = 6; // if the job misses the window by more than this, the line simply stays locked

export function normName(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

// Median of every book's home-team spread, rounded to the nearest half point.
export function consensusHomePoint(ev) {
  const pts = [];
  for (const bk of ev.bookmakers || []) {
    const m = (bk.markets || []).find((x) => x.key === "spreads");
    const h = m?.outcomes?.find((o) => o.name === ev.home_team);
    if (h && typeof h.point === "number") pts.push(h.point);
  }
  if (!pts.length) return null;
  pts.sort((a, b) => a - b);
  const mid = pts.length % 2 ? pts[(pts.length - 1) / 2] : (pts[pts.length / 2 - 1] + pts[pts.length / 2]) / 2;
  return Math.round(mid * 2) / 2;
}

// Find the Odds API event for a stored game (exact names, either orientation,
// kickoff within 36h as a guard against rematches).
export function findEvent(game, events) {
  const h = normName(game.home), a = normName(game.away);
  const t = game.kickoffISO ? new Date(game.kickoffISO).getTime() : null;
  for (const ev of events) {
    const eh = normName(ev.home_team), ea = normName(ev.away_team);
    const sameTeams = (eh === h && ea === a) || (eh === a && ea === h);
    if (!sameTeams) continue;
    if (t && Math.abs(new Date(ev.commence_time).getTime() - t) > 36 * 3600e3) continue;
    return ev;
  }
  return null;
}

// Returns the updated game, or null when nothing should change yet.
export function refreshGame(game, events, now = Date.now()) {
  if (game.lineRefreshedAt) return null;
  if (!game.kickoffISO) return null;
  const kick = new Date(game.kickoffISO).getTime();
  const msToKick = kick - now;
  // The ONE refresh happens as the 72h mark is reached (small grace for late cron
  // runs). After that the spread is locked for everyone, so nobody sees a line
  // that others didn't.
  if (msToKick > WINDOW_HOURS * 3600e3 || msToKick <= (WINDOW_HOURS - GRACE_HOURS) * 3600e3) return null;
  // Only games whose initial line was set BEFORE the 72h mark are refreshed.
  // Games added inside the window (or legacy games with no timestamp) keep their line.
  if (!game.lineSetAt || game.lineSetAt > kick - WINDOW_HOURS * 3600e3) return null;
  const ev = findEvent(game, events);
  if (!ev) return { ...game, lineRefreshError: "no Odds API match" };
  const evHomeIsOurHome = normName(ev.home_team) === normName(game.home);
  let point = consensusHomePoint(ev); // from the event's home perspective
  if (point == null) return { ...game, lineRefreshError: "no spread posted" };
  if (!evHomeIsOurHome) point = -point; // convert to OUR home's perspective
  const toFavorite = point < 0 ? "home" : "away";
  const toSpread = Math.abs(point);
  const out = { ...game, lineRefreshedAt: now };
  delete out.lineRefreshError;
  const moved = toSpread !== Number(game.spread) || (toSpread !== 0 && toFavorite !== game.favorite);
  if (moved) {
    out.lineChange = {
      fromSpread: Number(game.spread), fromFavorite: game.favorite,
      toSpread, toFavorite, at: now,
    };
    out.spread = toSpread;
    out.favorite = toFavorite;
  }
  return out;
}

async function main() {
  const { default: admin } = await import("firebase-admin");
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  const metaSnap = await db.collection("leagueMeta").doc("current").get();
  if (!metaSnap.exists) { console.log("no league meta"); return; }
  const meta = JSON.parse(metaSnap.data().value);
  const now = Date.now();

  // Which weeks have a game due?
  const due = [];
  for (const w of meta.weeks || []) {
    const snap = await db.collection("weeks").doc(String(w)).get();
    if (!snap.exists) continue;
    const wk = JSON.parse(snap.data().value);
    if (wk.graded) continue;
    if ((wk.games || []).some((g) => refreshGame(g, [], now) !== null)) due.push(w);
  }
  if (!due.length) { console.log("nothing due"); return; }

  const url = "https://api.the-odds-api.com/v4/sports/americanfootball_ncaaf/odds?" +
    new URLSearchParams({ apiKey: process.env.ODDS_API_KEY, regions: "us", markets: "spreads", oddsFormat: "american" });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Odds API ${res.status}`);
  const events = await res.json();

  for (const w of due) {
    const ref = db.collection("weeks").doc(String(w));
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const wk = JSON.parse(snap.data().value);
      let changed = 0, checked = 0;
      wk.games = wk.games.map((g) => {
        const upd = refreshGame(g, events, now);
        if (!upd) return g;
        checked++;
        if (upd.lineChange && upd.lineChange.at === now) changed++;
        console.log(`week ${w}: ${g.away} @ ${g.home} -> ${upd.lineRefreshError || (upd.lineChange ? "MOVED" : "same")}`);
        return upd;
      });
      if (checked) tx.set(ref, { ...snap.data(), value: JSON.stringify(wk) });
    });
  }
}

if (process.argv[1] && process.argv[1].endsWith("refresh-lines.mjs")) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
