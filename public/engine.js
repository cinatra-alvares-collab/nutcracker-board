/* The rules of Ladders & Mouse Tails, shared by the server (online games) and the page (games on one device).
   Everything here is plain data in, plain data out: an action changes the state and returns a list of events
   for the page to animate. When a player has a decision to make, state.ask is set and the game waits. */
(function (root) {
  "use strict";
  // the castle's enchanted staircases: every visit swings the ladders and tails to the next layout
  const LAYOUTS = [
    { 3: 24, 40: 59, 46: 65, 68: 89, 81: 62, 99: 19, 74: 53, 31: 6, 95: 75 },
    { 3: 23, 40: 60, 46: 66, 68: 88, 81: 61, 99: 20, 74: 54, 31: 15, 95: 85 },
    { 4: 24, 39: 59, 45: 65, 68: 89, 81: 62, 99: 21, 74: 52, 31: 5, 95: 76 },
    { 3: 37, 40: 60, 45: 65, 68: 88, 81: 59, 99: 20, 74: 55, 31: 15, 95: 85 }];
  const JUMP = LAYOUTS[0];
  const CASTLE = [33, 34, 47];
  const TREE_LOW = [57, 58], TREE_TOP = [63, 64];   // shake the tree / presents under the tree
  const MAXORN = 8;
  const jumps = S => LAYOUTS[(S && S.layout) | 0] || JUMP;
  // where each character appears on the board: Nutcracker (his crown), Sugar Plum Fairy, Toy Drummer, Swan Princess, Clara (her slipper), Fritz (the toy drums)
  const HOME = [[54], [52, 69], [36, 45], [14], [12], [28, 98]];
  const CLOCK = 22, SLIPPER = 12;
  const PLUMS = [16, 44, 71, 93];
  const PRESENTS = [7, 84];             // land on one: open it yourself or give it to someone else
  const SNOW = 94, HORSE = 92, TRUMPETS = [29, 86], COCOA = 78, GLOBE = [38, 43];
  const MAXPLUMS = 3, PLUMCOST = 3;     // collect three sugarplums to roll two dice and pick one

  function blank(n, chars) {
    return { n, chars: chars.slice(0, n), pos: Array(n).fill(0), items: Array(n).fill(false), plums: Array(n).fill(0),
             slipper: Array(n).fill(false), ride: Array(n).fill(-1), cool: Array(n).fill(false), frozen: Array(n).fill(""), layout: 0, orn: [], turn: 0, over: false, ask: null, lastV: 0, skipPiggy: false };
  }
  function addPlayer(S, ch) { fix(S); S.n++; S.chars.push(ch); S.pos.push(0); S.items.push(false); S.plums.push(0); S.slipper.push(false); S.ride.push(-1); S.cool.push(false); S.frozen.push(""); }
  function restart(S) { const t = blank(S.n, S.chars); Object.assign(S, t); }
  function fix(S) {           // make an old or partial saved state whole
    const n = S.n | 0, def = blank(n, S.chars || [0, 1, 2, 3, 4, 5]);
    for (const k of Object.keys(def)) {
      if (S[k] === undefined) { S[k] = def[k]; continue; }
      if (k === "orn") { if (!Array.isArray(S.orn)) S.orn = []; continue; }          // ornaments: any number, not one per player
      if (Array.isArray(def[k]) && (!Array.isArray(S[k]) || S[k].length !== n)) S[k] = def[k];
    }
    return S;
  }
  const others = (S, slot) => S.pos.map((p, i) => i).filter(i => i !== slot);
  function nextSlot(S, s, live) { for (let k = 1; k <= S.n; k++) { const j = (s + k) % S.n; if (!live || live(j)) return j; } return s; }
  function ridersOf(S, c) { return S.ride.map((r, i) => r === c ? i : -1).filter(i => i >= 0); }

  // ---- actions ----
  function roll(S, slot, usePlum, rnd, live) {
    if (S.over || S.ask || S.turn !== slot) return null;
    const ev = [];
    fix(S);
    S.skipPiggy = !!S.cool[slot]; S.cool[slot] = false;      // just had a piggyback ride: no piggyback this roll
    if (S.ride[slot] >= 0) { ev.push({ e: "dismount", slot, from: S.ride[slot] }); S.ride[slot] = -1; }
    if (usePlum && S.plums[slot] >= PLUMCOST) {
      S.plums[slot] -= PLUMCOST;
      const dice = [1 + rnd(6), 1 + rnd(6)];
      ev.push({ e: "dice", slot, dice, plums: S.plums[slot] });
      return ev.concat(ask(S, slot, "pick", { dice }));
    }
    return ev.concat(moveBy(S, slot, 1 + rnd(6), rnd, live));
  }
  // every answer starts with what was chosen, so everyone watching can see it
  function answer(S, slot, choice, rnd, live) {
    const a = S.ask; if (!a || a.slot !== slot) return null;
    const out = decide(S, slot, choice, rnd, live);
    return out ? [{ e: "chose", slot, q: a.q, choice }, ...out] : out;
  }
  function decide(S, slot, choice, rnd, live) {
    const a = S.ask;
    S.ask = null;
    const o = a.opts;
    if (a.q === "pick") return moveBy(S, slot, o.dice[choice === 1 ? 1 : 0], rnd, live, { plum: true });
    if (a.q === "shield") {
      const group = [slot, ...o.riders];
      if (choice === "throw") {
        S.slipper[slot] = false;
        return [{ e: "shield", slot, at: o.at, riders: o.riders }, ...dismountAll(S, o.riders), ...after(S, slot, group, rnd, live)];
      }
      group.forEach(i => S.pos[i] = o.dest);
      return [{ e: "slide", slot, from: o.at, dest: o.dest, riders: o.riders }, ...lose(S, group), ...dismountAll(S, o.riders), ...after(S, slot, group, rnd, live)];
    }
    if (a.q === "midnight") {
      let ev;
      if (choice === "grow" || !o.others.includes(choice)) ev = grow(S);
      else { const b = choice, pa = S.pos[slot], pb = S.pos[b]; S.pos[slot] = pb; S.pos[b] = pa;
             ev = [{ e: "magic", kind: "swap", slot, with: b, moves: [{ slot, from: pa, to: pb }, { slot: b, from: pb, to: pa }] }]; }
      const moved = ev[0].moves.map(m => m.slot);
      ev.push(...dismountAll(S, S.ride.map((r, i) => r >= 0 ? i : -1).filter(i => i >= 0)));
      ev.push(...gains(S, moved));
      return ev.concat(piggyCheck(S, slot, live));
    }
    if (a.q === "present") {
      const to = Number.isInteger(choice) && o.others.includes(choice) ? choice : slot;
      return openPresent(S, slot, to, o.at, rnd).concat(S.over ? [] : piggyCheck(S, slot, live));
    }
    if (a.q === "freeze") {
      const who = o.others.includes(choice) ? choice : o.others[0];
      S.frozen[who] = "snow";
      return [{ e: "freeze", slot, who }].concat(piggyCheck(S, slot, live));
    }
    if (a.q === "rock") {
      const m = /^([fb])(\d)$/.exec(String(choice)), ok = m && o.others.includes(+m[2]) && (m[1] === "b" || S.pos[+m[2]] + 2 <= 100);
      const who = ok ? +m[2] : o.others[0], dir = ok ? (m[1] === "f" ? 2 : -2) : -2;
      const ev = shove(S, who, Math.max(0, Math.min(100, S.pos[who] + dir)), { e: "rock", slot, who, dir });
      return S.over ? ev : ev.concat(piggyCheck(S, slot, live));
    }
    if (a.q === "fanfare") {
      if (!o.others.includes(choice)) return [{ e: "fanfare", slot, who: -1 }].concat(piggyCheck(S, slot, live));
      const ev = shove(S, choice, S.pos[slot], { e: "fanfare", slot, who: choice });
      return ev.concat(piggyCheck(S, slot, live));
    }
    if (a.q === "cocoa") {
      if (choice !== "sip") return [{ e: "cocoa", slot, sip: false }].concat(piggyCheck(S, slot, live));
      S.plums[slot] = Math.min(MAXPLUMS, S.plums[slot] + 2); S.frozen[slot] = "cocoa"; S.lastV = 0;   // sipping ends the turn, six or not
      return [{ e: "cocoa", slot, sip: true, count: S.plums[slot] }].concat(piggyCheck(S, slot, live));
    }
    if (a.q === "tree") {              // three boxes under the tree: what's in which is decided only now
      const boxes = ["plum", "hop", "coal"];
      for (let i = 2; i > 0; i--) { const j = rnd(i + 1); [boxes[i], boxes[j]] = [boxes[j], boxes[i]]; }
      const box = [0, 1, 2].includes(choice) ? choice : 1;
      const ev = openPresent(S, slot, slot, o.at, rnd, boxes[box], { tree: true, boxes, box });
      return S.over ? ev : ev.concat(piggyCheck(S, slot, live));
    }
    if (a.q === "piggy") {
      const ev = [];
      if (choice !== "stay" && o.carriers.includes(choice)) { S.ride[slot] = choice; ev.push({ e: "piggy", slot, on: choice }); }
      else ev.push({ e: "stay", slot });
      return ev.concat(finish(S, slot, live));
    }
    return [];
  }

  // ---- the turn itself ----
  function moveBy(S, slot, v, rnd, live, extra) {
    const from = S.pos[slot], target = from + v, riders = ridersOf(S, slot);
    let to = target, dest = target, kind = "walk";
    if (target > 100) { to = from; dest = from; kind = "bump"; }
    else if (jumps(S)[target]) { dest = jumps(S)[target]; kind = dest > target ? "ladder" : "tail"; }
    S.lastV = v;
    const base = { e: "move", slot, v, from, to, riders, plum: !!(extra && extra.plum) };
    if (kind === "tail" && S.slipper[slot]) {           // Clara's slipper: wait at the tail and let the player choose
      [slot, ...riders].forEach(i => S.pos[i] = to);
      if (riders.length) { S.skipPiggy = true; riders.forEach(r => S.cool[r] = true); }
      return [{ ...base, dest: to, kind: "tailwait", tailTo: dest }, ...ask(S, slot, "shield", { at: to, dest, riders })];
    }
    if (dest === 100 && riders.length) {               // only one can wear the crown: riders hop off first
      const off = dismountAll(S, riders);
      return [...off, ...moveBy(S, slot, v, rnd, live, extra)];
    }
    [slot, ...riders].forEach(i => S.pos[i] = dest);
    if (riders.length) { S.skipPiggy = true; riders.forEach(r => S.cool[r] = true); }   // the ride is over: nobody hops straight back on
    const ev = [{ ...base, dest, kind }];
    if (kind === "tail") ev.push(...lose(S, [slot, ...riders]));
    ev.push(...dismountAll(S, riders));
    return ev.concat(after(S, slot, kind === "bump" ? [] : [slot, ...riders], rnd, live));
  }
  function after(S, slot, landed, rnd, live) {
    if (S.pos[slot] === 100) { S.over = true; return [{ e: "turn", slot, turn: slot, win: true }]; }
    const ev = gains(S, landed);
    if (S.pos[slot] === CLOCK) {
      const os = others(S, slot).filter(i => S.pos[i] > 0 && S.pos[i] < 100);
      if (os.length) return ev.concat(ask(S, slot, "midnight", { others: os }));
      ev.push(...grow(S)); ev.push(...gains(S, ev[ev.length - 1].moves.map(m => m.slot)));
    }
    if (PRESENTS.includes(S.pos[slot]) && landed.includes(slot)) {
      const os = others(S, slot).filter(i => S.pos[i] > 0 && S.pos[i] < 100);
      if (os.length) return ev.concat(ask(S, slot, "present", { at: S.pos[slot], others: os }));
      ev.push(...openPresent(S, slot, slot, S.pos[slot], rnd));
      if (S.over) return ev;
    }
    if (landed.includes(slot)) {
      const p = S.pos[slot], live2 = others(S, slot).filter(i => S.pos[i] < 100);
      if (p === SNOW && live2.length) return ev.concat(ask(S, slot, "freeze", { others: live2 }));
      if (p === HORSE && live2.length) return ev.concat(ask(S, slot, "rock", { others: live2 }));
      if (TRUMPETS.includes(p)) { const os = live2.filter(i => S.pos[i] !== p); if (os.length) return ev.concat(ask(S, slot, "fanfare", { others: os })); }
      if (p === COCOA) return ev.concat(ask(S, slot, "cocoa", {}));
      if (GLOBE.includes(p)) { ev.push(...shake(S, slot, rnd)); if (S.over) return ev; }
      if (TREE_LOW.includes(p)) ev.push(...shakeTree(S, slot, rnd));
      if (TREE_TOP.includes(p)) return ev.concat(ask(S, slot, "tree", { at: p }));
      if (CASTLE.includes(p)) { const from = S.layout | 0; S.layout = (from + 1) % LAYOUTS.length; ev.push({ e: "swing", slot, from, layout: S.layout }); }
    }
    return ev.concat(piggyCheck(S, slot, live));
  }
  function piggyCheck(S, slot, live) {
    const p = S.pos[slot];
    const carriers = p > 0 && p < 100 && S.ride[slot] < 0 && !S.skipPiggy ? others(S, slot).filter(i => S.pos[i] === p && S.ride[i] < 0) : [];
    if (carriers.length) return ask(S, slot, "piggy", { carriers });
    return finish(S, slot, live);
  }
  function finish(S, slot, live) {
    S.skipPiggy = false;
    const again = S.lastV === 6 && !S.over && !S.frozen[slot];
    const ev = [];
    let t = again ? slot : nextSlot(S, slot, live);
    for (let k = 0; k < S.n && !again && S.frozen[t]; k++) {     // snowed in or sipping cocoa: miss this turn
      ev.push({ e: "skip", slot: t, why: S.frozen[t] }); S.frozen[t] = ""; t = nextSlot(S, t, live);
    }
    S.turn = t;
    return ev.concat({ e: "turn", slot, turn: S.turn, again });
  }
  // ---- presents: a sugarplum, a hop ahead, or a lump of coal that drops you down a row ----
  function below(n) {               // the square straight underneath n on the board (0 = back to the start)
    const r = Math.floor((n - 1) / 10); if (r === 0) return 0;
    const c = r % 2 ? 9 - (n - 1) % 10 : (n - 1) % 10, r2 = r - 1;
    return r2 * 10 + (r2 % 2 ? 9 - c : c) + 1;
  }
  // move someone who isn't taking the turn (a present, the rocking horse, a fanfare, the snow globe)
  function place(S, i, target) {
    const from = S.pos[i]; let mid = target, dest = target, kind = "go";
    if (jumps(S)[mid]) {
      dest = jumps(S)[mid]; kind = dest > mid ? "ladder" : "tail";
      if (kind === "tail" && S.slipper[i]) { S.slipper[i] = false; dest = mid; kind = "saved"; }   // Clara's slipper saves the day
    }
    S.pos[i] = dest;
    return { from, mid, dest, kind };
  }
  function settle(S, i, m) {           // what follows: losing an item to a tail, gains, or the crown
    const ev = [];
    if (m.kind === "tail") ev.push(...lose(S, [i]));
    if (m.dest === 100) { S.over = true; ev.push({ e: "turn", slot: i, turn: i, win: true }); return ev; }
    if (m.dest !== m.from && m.dest > 0) ev.push(...gains(S, [i]));
    return ev;
  }
  function shove(S, i, target, base) {
    const off = dismountAll(S, [i, ...ridersOf(S, i)]);                // any piggyback ends
    const m = place(S, i, target);
    return [...off, { ...base, ...m }, ...settle(S, i, m)];
  }
  function openPresent(S, giver, to, at, rnd, forced, extra) {
    let what = forced || ["plum", "hop", "coal"][rnd(3)];
    if (what === "plum" && S.plums[to] >= MAXPLUMS) what = "hop";      // pockets full of sugarplums: it's a spring instead
    const base = { e: "present", slot: giver, to, at, what, ...(extra || {}) };
    if (what === "plum") { S.plums[to]++; return [{ ...base, count: S.plums[to] }]; }
    const from = S.pos[to], h = what === "hop" ? 1 + rnd(3) : 0, target = what === "hop" ? from + h : below(from);
    if (target > 100) return [{ ...base, h, from, mid: from, dest: from, kind: "fizz" }];   // a hop past the crown doesn't count
    return shove(S, to, target, { ...base, h });
  }
  // shaking the tree: ornaments fall onto quiet squares nearby; landing on one later gives a sugarplum
  function shakeTree(S, slot, rnd) {
    const J = jumps(S), busy = new Set([CLOCK, SLIPPER, ...PRESENTS, SNOW, HORSE, ...TRUMPETS, COCOA, ...GLOBE, ...CASTLE, ...TREE_LOW, ...TREE_TOP, ...PLUMS, 100, ...S.orn,
      ...Object.keys(J).map(Number), ...Object.values(J)]);
    const free = []; for (let q = 41; q <= 80; q++) if (!busy.has(q)) free.push(q);
    const drops = [];
    for (let k = 0; k < 3 && free.length && S.orn.length < MAXORN; k++) { const q = free.splice(rnd(free.length), 1)[0]; drops.push(q); S.orn.push(q); }
    return [{ e: "shake", slot, drops }];
  }
  function shake(S, slot, rnd) {       // the snow globe: everyone else is jostled one square, forward or back
    const ev = [], moves = [];
    others(S, slot).filter(i => S.pos[i] > 0 && S.pos[i] < 100).forEach(i => {
      let d = rnd(2) ? 1 : -1; if (S.pos[i] + d >= 100) d = -1;
      ev.push(...dismountAll(S, [i, ...ridersOf(S, i)]));
      moves.push({ slot: i, d, ...place(S, i, S.pos[i] + d) });
    });
    ev.push({ e: "globe", slot, moves });
    moves.forEach(m => { if (m.kind === "tail") ev.push(...lose(S, [m.slot])); });
    ev.push(...gains(S, moves.filter(m => m.dest > 0).map(m => m.slot)));
    return ev;
  }
  function ask(S, slot, q, opts) { S.ask = { slot, q, opts }; return [{ e: "ask", slot, q, opts }]; }
  function grow(S) {                   // the tree grows: everyone on the board skips ahead two, and ladders and tails still count
    const moves = [];
    S.pos.forEach((p, i) => { if (p > 0 && p < 99) { const m = place(S, i, Math.min(99, p + 2)); moves.push({ slot: i, from: p, to: m.mid, dest: m.dest, kind: m.kind }); } });
    const ev = [{ e: "magic", kind: "grow", moves }];
    moves.forEach(m => { if (m.kind === "tail") ev.push(...lose(S, [m.slot])); });
    return ev;
  }
  function lose(S, group) { const ev = []; group.forEach(i => { if (S.items[i]) { S.items[i] = false; ev.push({ e: "lose", slot: i }); } }); return ev; }
  function dismountAll(S, list) { const ev = []; list.forEach(i => { if (S.ride[i] >= 0) { ev.push({ e: "dismount", slot: i, from: S.ride[i] }); S.ride[i] = -1; } }); return ev; }
  function gains(S, list) {
    const ev = [];
    [...new Set(list)].forEach(i => {
      const p = S.pos[i];
      if (!S.items[i] && (HOME[S.chars[i]] || []).includes(p)) { S.items[i] = true; ev.push({ e: "gain", slot: i, what: "item" }); }
      if (p === SLIPPER && !S.slipper[i]) { S.slipper[i] = true; ev.push({ e: "gain", slot: i, what: "slipper" }); }
      if (PLUMS.includes(p) && S.plums[i] < MAXPLUMS) { S.plums[i]++; ev.push({ e: "gain", slot: i, what: "plum", count: S.plums[i] }); }
      if (S.orn && S.orn.includes(p) && S.plums[i] < MAXPLUMS) { S.orn = S.orn.filter(q => q !== p); S.plums[i]++; ev.push({ e: "gain", slot: i, what: "ornament", at: p, count: S.plums[i] }); }
    });
    return ev;
  }

  // ---- what the computer (and a player who has stepped away) chooses ----
  function landing(p, v, S) { const t = p + v; if (t > 100) return p; return jumps(S)[t] || t; }
  function auto(S) {
    const a = S.ask; if (!a) return null; const me = a.slot, o = a.opts;
    if (a.q === "pick") { const x = landing(S.pos[me], o.dice[0], S), y = landing(S.pos[me], o.dice[1], S); return y > x ? 1 : 0; }
    if (a.q === "shield") return o.at - o.dest >= 6 ? "throw" : "slide";
    if (a.q === "midnight") {
      const best = o.others.reduce((b, i) => S.pos[i] > S.pos[b] ? i : b, o.others[0]);
      return S.pos[best] > S.pos[me] + 2 ? best : "grow";
    }
    if (a.q === "piggy") return o.carriers[0];
    if (a.q === "freeze") return o.others.reduce((b, i) => S.pos[i] > S.pos[b] ? i : b, o.others[0]);
    if (a.q === "rock") {               // push whoever is furthest ahead to the worse of their two squares
      const L = o.others.reduce((b, i) => S.pos[i] > S.pos[b] ? i : b, o.others[0]), p = S.pos[L];
      const fwd = p + 2 <= 100 ? landing(p, 2, S) : 999, bk = Math.max(0, p - 2), back = jumps(S)[bk] || bk;
      return (fwd < back ? "f" : "b") + L;
    }
    if (a.q === "fanfare") { const L = o.others.reduce((b, i) => S.pos[i] > S.pos[b] ? i : b, o.others[0]); return S.pos[L] > S.pos[me] ? L : "none"; }
    if (a.q === "cocoa") return S.plums[me] <= 1 ? "sip" : "go";
    if (a.q === "tree") return 1;
    if (a.q === "present") {          // the computer gives it to whoever is well ahead, otherwise opens it
      const best = o.others.reduce((b, i) => S.pos[i] > S.pos[b] ? i : b, o.others[0]);
      return S.pos[best] >= S.pos[me] + 10 ? best : "open";
    }
    return null;
  }
  function wantsPlum(S, slot) { return S.plums[slot] >= PLUMCOST; }

  const E = { JUMP, LAYOUTS, CASTLE, TREE_LOW, TREE_TOP, jumps, HOME, CLOCK, SLIPPER, PLUMS, PRESENTS, SNOW, HORSE, TRUMPETS, COCOA, GLOBE, below, MAXPLUMS, PLUMCOST, blank, addPlayer, restart, fix, roll, answer, auto, wantsPlum, nextSlot, landing };
  if (typeof module !== "undefined" && module.exports) module.exports = E; else root.LMT = E;
})(this);
