// Ladders & Mouse Tails: static site + game rooms over WebSocket.
// The server keeps the official game state and rolls the die, so a
// player closing their tab never ends the game for everyone else.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const PUBLIC = path.join(__dirname, "public");

/* ---------------- board rules ---------------- */
const JUMP = { 3: 24, 40: 59, 46: 65, 68: 89, 81: 62, 99: 19, 74: 53, 31: 6 };
const MAX_PLAYERS = 4;
const QUICK_MAX = 2;

/* ---------------- static files ---------------- */
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
};
function serve(req, res) {
  const url = new URL(req.url, "http://x");
  let p = decodeURIComponent(url.pathname);
  if (p === "/healthz") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("ok"); }
  if (p === "/api/stats") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(stats()));
  }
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
    seats: [], pos: [], items: [], turn: 0, over: false, started: false, lastActive: Date.now(),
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
    pos: room.pos.slice(), items: room.pos.map((_, i) => !!room.items[i]), turn: room.turn, over: room.over,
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
    let ch = Number.isInteger(pref) && pref >= 0 && pref < 4 && !taken.includes(pref) ? pref : -1;
    if (ch < 0) ch = [0, 1, 2, 3].find(c => !taken.includes(c));
    room.seats.push({ token: null, ws: null, name: "", char: ch });
    room.pos.push(0); room.items.push(false);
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
  if (!connected(room, room.turn)) room.turn = i;
  send(ws, { t: "welcome", code: room.code, slot: i, token: s.token, public: room.public });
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
    const slot = ws.slot;
    if (room.turn === slot && !room.over) {
      if (immediate) room.turn = nextSlot(room, slot);
      else {
        clearTimeout(s.graceTimer);
        s.graceTimer = setTimeout(() => {
          if (!s.ws && room.turn === slot && !room.over && rooms.get(room.code) === room) {
            room.turn = nextSlot(room, slot);
            broadcast(room, snapshot(room));
          }
        }, GRACE_MS);
      }
    }
    room.lastActive = Date.now();
    broadcast(room, snapshot(room));
    broadcast(room, { t: "note", text: "left", slot: ws.slot });
  }
  ws.room = null;
}

/* items and Drosselmeyer's midnight magic (the same rules run in the page for one-phone games) */
const HOME = [[54], [52, 69], [36, 45], [14]];   // where each character (or, for the Nutcracker, his crown) appears on the board
const CLOCK = 22;                               // Drosselmeyer's clock: landing here strikes midnight
function extras(pos, items, slot, kind, rnd, chars) {
  const r = { gains: [], lose: false, magic: null };
  if (kind === "tail" && items[slot]) { items[slot] = false; r.lose = true; }
  if (pos[slot] === CLOCK) {
    const others = pos.map((p, i) => i).filter(i => i !== slot && pos[i] > 0 && pos[i] < 100);
    if (others.length && rnd(2) === 0) {
      const o = others[rnd(others.length)], a = pos[slot], b = pos[o];
      pos[slot] = b; pos[o] = a;
      r.magic = { kind: "swap", with: o, moves: [{ slot, from: a, to: b }, { slot: o, from: b, to: a }] };
    } else {
      const moves = [];
      pos.forEach((p, i) => { if (p > 0 && p < 99) { const to = Math.min(99, p + 2); moves.push({ slot: i, from: p, to }); pos[i] = to; } });
      r.magic = { kind: "grow", moves };
    }
  }
  const check = new Set([slot, ...(r.magic ? r.magic.moves.map(x => x.slot) : [])]);
  check.forEach(i => { if (!items[i] && (HOME[chars[i]] || []).includes(pos[i])) { items[i] = true; r.gains.push(i); } });
  return r;
}
function roll(ws) {
  const room = ws.room; if (!room) return;
  const slot = ws.slot;
  if (room.over || room.turn !== slot) return;
  const now = Date.now();
  if (room.busyUntil && now < room.busyUntil) return;       // ignore double taps
  if (room.public && !room.started && room.seats.filter(s => s.ws).length < 2) return; // wait for an opponent
  const v = 1 + crypto.randomInt(6), from = room.pos[slot], target = from + v;
  let to = target, dest = target, kind = "walk";
  if (target > 100) { to = from; dest = from; kind = "bump"; }
  else if (JUMP[target]) { dest = JUMP[target]; kind = dest > target ? "ladder" : "tail"; }
  const win = dest === 100;
  room.pos[slot] = dest; room.started = true;
  if (win) room.over = true;
  while (room.items.length < room.pos.length) room.items.push(false);
  const ex = win ? { gains: [], lose: false, magic: null } : extras(room.pos, room.items, slot, kind, n => crypto.randomInt(n), room.seats.map(x => x.char));
  const again = !win && v === 6;                              // a six earns another roll
  room.turn = (win || again) ? slot : nextSlot(room, slot);
  room.busyUntil = now + (ex.magic ? 4200 : 400);
  room.lastActive = now;
  broadcast(room, { t: "move", slot, v, from, to, dest, kind, win, again, next: room.turn, gains: ex.gains, lose: ex.lose, magic: ex.magic });
}
function restart(ws) {
  const room = ws.room; if (!room) return;
  if (!room.over && ws.slot !== 0) return;                    // only the creator can restart mid-game
  room.pos = room.pos.map(() => 0); room.items = room.pos.map(() => false); room.over = false; room.started = false; room.busyUntil = 0;
  room.turn = connected(room, 0) ? 0 : nextSlot(room, 0);
  broadcast(room, snapshot(room));
  broadcast(room, { t: "note", text: "restart", slot: ws.slot });
}
function quick(ws, name, pref) {
  // Pair with someone already waiting, otherwise open a public room and wait.
  for (const room of rooms.values()) {
    if (!room.public || room.over) continue;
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
      case "roll": roll(ws); break;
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
