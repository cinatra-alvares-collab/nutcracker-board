// Ladders & Mouse Tails: static site + game rooms over WebSocket.
// The server keeps the official game state and rolls the die, so a
// player closing their tab never ends the game for everyone else.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const E = require("./public/engine.js");   // the rules, shared with the page

const PORT = process.env.PORT || 10000;
const PUBLIC = path.join(__dirname, "public");

/* ---------------- board rules ---------------- */
const MAX_PLAYERS = 6;
const CHARACTERS = 6;
const ANSWER_MS = 25000;
const BUILD = "21";         // bump with every release; pages from an older build reload themselves    // how long a player has to make a choice before a sensible one is made for them
const QUICK_MAX = 2;


/* ---------------- leaderboard ----------------
   Every finished game (online, on one device, or against the computer) over the last three days.
   Kept in Postgres when DATABASE_URL is set; otherwise in a file, which a free Render server
   loses whenever it goes to sleep. */
const WINDOW_MS = 3 * 24 * 3600 * 1000;
const Board = (() => {
  let rows = [];                                     // {t, name, win, items, rolls}
  const FILE = path.join(__dirname, "data", "results.json");
  let db = null;
  async function init() {
    if (process.env.DATABASE_URL) {
      try {
        const { Pool } = require("pg");
        db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
        await db.query(`create table if not exists results (t bigint not null, k text not null, name text not null,
          win boolean not null, items int not null default 0, rolls int not null default 0)`);
        await db.query("create index if not exists results_t on results (t)");
        console.log("leaderboard: postgres"); return;
      } catch (e) { console.error("leaderboard: database unavailable, using a file", e.message); db = null; }
    }
    try { rows = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) { rows = []; }
  }
  let saveTimer = null;
  function saveFile() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(rows)); } catch (e) {} }, 500);
  }
  async function record(results) {                 // [{name, win, items, rolls}]
    const t = Date.now();
    for (const r of results) {
      if (db) await db.query("insert into results (t,k,name,win,items,rolls) values ($1,$2,$3,$4,$5,$6)",
        [t, r.name.toLowerCase(), r.name, !!r.win, r.items | 0, r.rolls | 0]).catch(e => console.error("leaderboard", e.message));
      else rows.push({ t, name: r.name, win: !!r.win, items: r.items | 0, rolls: r.rolls | 0 });
    }
    if (!db) { rows = rows.filter(r => r.t >= t - WINDOW_MS); saveFile(); }
  }
  async function top(n = 20, since = Date.now() - WINDOW_MS) {
    let list = db ? (await db.query("select name,win,items,rolls,t from results where t >= $1 order by t", [since])).rows : rows.filter(r => r.t >= since);
    const agg = new Map();
    for (const r of list) {
      const k = r.name.toLowerCase(), o = agg.get(k) || { name: r.name, wins: 0, games: 0, items: 0, best: null };
      o.name = r.name; o.games++; o.items += r.items;
      if (r.win) { o.wins++; o.best = o.best == null ? r.rolls : Math.min(o.best, r.rolls); }
      agg.set(k, o);
    }
    const players = [...agg.values()].sort((a, b) => b.wins - a.wins || a.games - b.games || b.items - a.items).slice(0, n);
    return { players, since, lasting: !!db };
  }
  return { init, record, top };
})();
Board.init();

/* ---------------- static files ---------------- */
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
};
const lastPost = new Map();
function postResult(req, res) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now();
  if (now - (lastPost.get(ip) || 0) < 15000) { res.writeHead(429); return res.end(); }
  let body = "";
  req.on("data", c => { body += c; if (body.length > 4000) req.destroy(); });
  req.on("end", () => {
    try {
      const d = JSON.parse(body), list = Array.isArray(d.players) ? d.players.slice(0, 4) : [];
      const clean = list.map(r => ({ name: cleanName(r.name), win: !!r.win, items: Math.max(0, Math.min(6, r.items | 0)), rolls: Math.max(1, Math.min(500, r.rolls | 0)) }))
                        .filter(r => r.name && r.name.toLowerCase() !== "computer" && !/^computer \d$/i.test(r.name));
      if (clean.length && clean.filter(r => r.win).length <= 1) { lastPost.set(ip, now); Board.record(clean); }
      res.writeHead(204); res.end();
    } catch (e) { res.writeHead(400); res.end(); }
  });
}
function serve(req, res) {
  const url = new URL(req.url, "http://x");
  let p = decodeURIComponent(url.pathname);
  if (p === "/healthz") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("ok"); }
  if (p === "/api/stats") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(stats()));
  }
  if (p === "/api/leaderboard") {
    // ?period=today&tz=<minutes behind UTC, as the browser reports it>  or  period=3days
    const tz = Math.max(-840, Math.min(840, parseInt(url.searchParams.get("tz") || "0", 10) || 0));
    const now = Date.now(), local = now - tz * 60000, dayStart = local - (local % 86400000) + tz * 60000;
    const since = url.searchParams.get("period") === "today" ? dayStart : now - WINDOW_MS;
    Board.top(20, since).then(d => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(d)); })
      .catch(() => { res.writeHead(500); res.end("{}"); });
    return;
  }
  if (p === "/api/result" && req.method === "POST") return postResult(req, res);
  if (p === "/play") p = "/play/";
  if (p.endsWith("/")) p += "index.html";
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end('<p style="font-family:Georgia;padding:2em">Page not found. <a href="/">Back to the game</a></p>');
    }
    const ext = path.extname(file).toLowerCase();
    // pictures are kept for a week only when the link carries a version (?v=…); everything else is re-checked on each visit
    const longCache = /\.(png|jpg|svg|ico)$/.test(ext) && url.searchParams.has("v");
    const mod = new Date(Math.floor(st.mtimeMs / 1000) * 1000);
    const since = Date.parse(req.headers["if-modified-since"] || "");
    if (!longCache && since && since >= mod.getTime()) { res.writeHead(304, { "Cache-Control": "no-cache", "Last-Modified": mod.toUTCString() }); return res.end(); }
    res.writeHead(200, {
      "Content-Type": TYPES[ext] || "application/octet-stream",
      "Cache-Control": longCache ? "public, max-age=604800" : "no-cache",
      "Last-Modified": mod.toUTCString(),
      "X-Content-Type-Options": "nosniff",
    });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------------- rooms ---------------- */
const rooms = new Map();
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCode() {
  for (;;) {
    let c = "";
    for (let i = 0; i < 4; i++) c += ALPHA[crypto.randomInt(ALPHA.length)];
    if (!rooms.has(c)) return c;
  }
}
function cleanName(t) {
  return String(t == null ? "" : t).replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 16);
}
function makeRoom(isPublic) {
  const room = {
    code: newCode(), public: isPublic, max: isPublic ? QUICK_MAX : MAX_PLAYERS,
    seats: [], S: E.blank(0, []), started: false, lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}
const connected = (room, i) => !!(room.seats[i] && room.seats[i].ws);
function nextSlot(room, s) {
  const n = room.seats.length;
  for (let k = 1; k <= n; k++) { const j = (s + k) % n; if (connected(room, j)) return j; }
  return s;
}
function snapshot(room) {
  return {
    t: "sync", code: room.code, public: room.public, n: room.seats.length,
    pos: room.S.pos.slice(), items: room.S.items.slice(), plums: room.S.plums.slice(), slipper: room.S.slipper.slice(),
    ride: room.S.ride.slice(), frozen: (room.S.frozen || []).slice(), layout: room.S.layout | 0, orn: (room.S.orn || []).slice(), ask: room.S.ask, turn: room.S.turn, over: room.S.over,
    vacant: room.seats.map((s, i) => (s.ws ? -1 : i)).filter(i => i >= 0),
    names: room.seats.map(s => s.name || ""),
    chars: room.seats.map(s => s.char),
  };
}
function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(room, msg) { room.seats.forEach(s => send(s.ws, msg)); }

function seat(room, ws, token, name, pref) {
  // Reclaim a seat with a matching token (rejoining after a dropped connection)
  let i = token ? room.seats.findIndex(s => s.token === token) : -1;
  if (i < 0) i = room.seats.findIndex(s => !s.ws);           // an empty seat
  if (i < 0 && room.seats.length < room.max) {               // a brand-new seat
    i = room.seats.length;
    // a newcomer plays the character they picked, if nobody in the game has it yet
    const taken = room.seats.map(x => x.char);
    let ch = Number.isInteger(pref) && pref >= 0 && pref < CHARACTERS && !taken.includes(pref) ? pref : -1;
    if (ch < 0) ch = [...Array(CHARACTERS).keys()].find(c => !taken.includes(c));
    room.seats.push({ token: null, ws: null, name: "", char: ch });
    E.addPlayer(room.S, ch);
  }
  if (i < 0) return -1;
  const s = room.seats[i];
  if (s.ws && s.ws !== ws) { try { s.ws.close(4000, "replaced"); } catch (e) {} }
  const nm = cleanName(name);
  if (!s.token || s.token !== token) { s.token = crypto.randomBytes(12).toString("hex"); if (!nm) s.name = ""; }
  s.ws = ws; clearTimeout(s.graceTimer);
  if (nm) s.name = nm;
  ws.room = room; ws.slot = i;
  room.lastActive = Date.now();
  if (!connected(room, room.S.turn) && !room.S.ask) room.S.turn = i;
  send(ws, { t: "welcome", code: room.code, slot: i, token: s.token, public: room.public, build: BUILD });
  broadcast(room, snapshot(room));
  broadcast(room, { t: "note", text: "join", slot: i });
  return i;
}
// A dropped connection (a page refresh, a phone locking) gets a short grace period
// before the turn moves on, so refreshing never costs anyone their go.
const GRACE_MS = 20000;
function unseat(ws, immediate) {
  const room = ws.room; if (!room) return;
  const s = room.seats[ws.slot];
  if (s && s.ws === ws) {
    s.ws = null;
    const slot = ws.slot, S = room.S;
    const stuck = () => !S.over && ((S.ask && S.ask.slot === slot) || (!S.ask && S.turn === slot));
    if (stuck()) {
      const go = () => {
        if (s.ws || !stuck() || rooms.get(room.code) !== room) return;
        if (S.ask && S.ask.slot === slot) autoAnswer(room);
        else { S.turn = E.nextSlot(S, slot, i => connected(room, i)); broadcast(room, snapshot(room)); }
      };
      clearTimeout(s.graceTimer);
      if (immediate) go(); else s.graceTimer = setTimeout(go, GRACE_MS);
    }
    room.lastActive = Date.now();
    broadcast(room, snapshot(room));
    broadcast(room, { t: "note", text: "left", slot: ws.slot });
  }
  ws.room = null;
}

/* turns: every roll and every choice goes through the shared rules */
const rnd = n => crypto.randomInt(n);
function play(room, events) {
  if (!events) return;
  room.started = true; room.lastActive = Date.now();
  const T = room.tally || (room.tally = { rolls: [], items: [] });
  for (const e of events) {
    if (e.e === "move" && !e.plum) T.rolls[e.slot] = (T.rolls[e.slot] || 0) + 1;
    if (e.e === "dice") T.rolls[e.slot] = (T.rolls[e.slot] || 0) + 1;
    if (e.e === "gain" && e.what === "item") T.items[e.slot] = (T.items[e.slot] || 0) + 1;
    if (e.e === "turn" && e.win) finishGame(room, e.slot);
  }
  broadcast(room, { t: "ev", events });
  clearTimeout(room.askTimer);
  const S = room.S;
  if (S.ask) {                                   // someone has a choice to make: give them time, then choose for them
    const who = S.ask.slot, wait = connected(room, who) ? ANSWER_MS : 4000;
    room.askTimer = setTimeout(() => { if (S.ask && S.ask.slot === who) autoAnswer(room); }, wait);
  }
}
function finishGame(room, winner) {
  const T = room.tally || { rolls: [], items: [] };
  const people = room.seats.map((s, i) => ({ s, i })).filter(x => x.s.name && (T.rolls[x.i] || 0) > 0);
  if (people.length)
    Board.record(people.map(({ s, i }) => ({ name: s.name, win: i === winner, items: T.items[i] || 0, rolls: T.rolls[i] || 0 })));
  room.tally = null;
}
function nudge(ws) {
  const room = ws.room; if (!room) return;
  const S = room.S; if (S.over) return;
  const target = S.ask ? S.ask.slot : S.turn;
  if (target === ws.slot || !connected(room, target)) return;
  const now = Date.now(); room.nudged = room.nudged || {};
  if (now - (room.nudged[ws.slot] || 0) < 15000) return send(ws, { t: "nudged", ok: false });
  room.nudged[ws.slot] = now;
  send(room.seats[target].ws, { t: "nudge", from: ws.slot });
  send(ws, { t: "nudged", ok: true, to: target });
}
function autoAnswer(room) {
  const S = room.S; if (!S.ask) return;
  const slot = S.ask.slot;
  play(room, E.answer(S, slot, E.auto(S), rnd, i => connected(room, i)));
}
function roll(ws, m) {
  const room = ws.room; if (!room) return;
  const S = room.S, slot = ws.slot;
  if (S.over || S.ask || S.turn !== slot) return;
  const now = Date.now();
  if (room.busyUntil && now < room.busyUntil) return;       // ignore double taps
  if (room.public && !room.started && room.seats.filter(s => s.ws).length < 2) return; // wait for an opponent
  room.busyUntil = now + 400;
  play(room, E.roll(S, slot, !!(m && m.plum), rnd, i => connected(room, i)));
}
function answer(ws, m) {
  const room = ws.room; if (!room) return;
  const S = room.S; if (!S.ask || S.ask.slot !== ws.slot) return;
  let c = m.choice;
  if (!(typeof c === "string" && c.length < 12) && !Number.isInteger(c)) return;
  play(room, E.answer(S, ws.slot, c, rnd, i => connected(room, i)));
}
function restart(ws) {
  const room = ws.room; if (!room) return;
  if (!room.S.over && ws.slot !== 0) return;                  // only the creator can restart mid-game
  clearTimeout(room.askTimer);
  E.restart(room.S); room.started = false; room.busyUntil = 0; room.tally = null;
  room.S.turn = connected(room, 0) ? 0 : E.nextSlot(room.S, 0, i => connected(room, i));
  broadcast(room, snapshot(room));
  broadcast(room, { t: "note", text: "restart", slot: ws.slot });
}
function quick(ws, name, pref) {
  // Pair with someone already waiting, otherwise open a public room and wait.
  for (const room of rooms.values()) {
    if (!room.public || room.S.over) continue;
    const live = room.seats.filter(s => s.ws).length;
    if (live === 1 && room.seats.length < room.max && !room.started) return seat(room, ws, null, name, pref);
  }
  const room = makeRoom(true);
  return seat(room, ws, null, name, pref);
}

/* ---------------- websocket ---------------- */
const server = http.createServer(serve);
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 4096 });
wss.on("connection", ws => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== "string") return;
    ws.isAlive = true;
    switch (m.t) {
      case "create": unseat(ws, true); seat(makeRoom(false), ws, null, m.name, m.char); break;
      case "join": {
        const code = String(m.code || "").toUpperCase().slice(0, 4);
        const room = rooms.get(code);
        if (!room) return send(ws, { t: "nogame", code });
        if (ws.room === room) return;
        unseat(ws, true);
        if (seat(room, ws, typeof m.token === "string" ? m.token : null, m.name, m.char) < 0) send(ws, { t: "full", code });
        break;
      }
      case "quick": unseat(ws, true); quick(ws, m.name, m.char); break;
      case "name": {
        const room = ws.room; if (!room) break;
        const s = room.seats[ws.slot]; if (!s || s.ws !== ws) break;
        s.name = cleanName(m.name); broadcast(room, snapshot(room)); break;
      }
      case "roll": roll(ws, m); break;
      case "answer": answer(ws, m); break;
      case "nudge": nudge(ws); break;
      case "new": restart(ws); break;
      case "leave": unseat(ws, true); break;
      case "ping": send(ws, { t: "pong" }); break;
    }
  });
  ws.on("close", () => unseat(ws));
  ws.on("error", () => unseat(ws));
});

// keep connections alive through proxies and drop dead ones
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) { try { ws.terminate(); } catch (e) {} return; }
    ws.isAlive = false; try { ws.ping(); } catch (e) {}
  });
}, 25000);
// clear out rooms nobody has been in for a while
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const empty = room.seats.every(s => !s.ws);
    const idle = now - room.lastActive;
    if ((empty && idle > (room.public ? 60e3 : 30 * 60e3)) || idle > 6 * 3600e3) rooms.delete(code);
  }
}, 60e3);

function stats() {
  let players = 0;
  for (const r of rooms.values()) players += r.seats.filter(s => s.ws).length;
  return { games: rooms.size, players };
}

server.listen(PORT, () => console.log(`Ladders & Mouse Tails on port ${PORT}`));
