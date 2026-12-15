/* The rules of Ladders & Mouse Tails, shared by the server (online games) and the page (games on one device).
   Everything here is plain data in, plain data out: an action changes the state and returns a list of events
   for the page to animate. When a player has a decision to make, state.ask is set and the game waits. */
(function (root) {
  "use strict";
  const JUMP = { 3: 24, 40: 59, 46: 65, 68: 89, 81: 62, 99: 19, 74: 53, 31: 6 };
  // where each character appears on the board: Nutcracker (his crown), Sugar Plum Fairy, Toy Drummer, Swan Princess, Clara (her slipper), Fritz (the toy drums)
  const HOME = [[54], [52, 69], [36, 45], [14], [12], [28, 98]];
  const CLOCK = 22, SLIPPER = 12;
  const PLUMS = [16, 44, 71, 93];
  const MAXPLUMS = 3, PLUMCOST = 3;     // collect three sugarplums to roll two dice and pick one

  function blank(n, chars) {
    return { n, chars: chars.slice(0, n), pos: Array(n).fill(0), items: Array(n).fill(false), plums: Array(n).fill(0),
             slipper: Array(n).fill(false), ride: Array(n).fill(-1), cool: Array(n).fill(false), turn: 0, over: false, ask: null, lastV: 0, skipPiggy: false };
  }
  function addPlayer(S, ch) { fix(S); S.n++; S.chars.push(ch); S.pos.push(0); S.items.push(false); S.plums.push(0); S.slipper.push(false); S.ride.push(-1); S.cool.push(false); }
  function restart(S) { const t = blank(S.n, S.chars); Object.assign(S, t); }
  function fix(S) {           // make an old or partial saved state whole
    const n = S.n | 0, def = blank(n, S.chars || [0, 1, 2, 3, 4, 5]);
    for (const k of Object.keys(def)) if (S[k] === undefined || (Array.isArray(def[k]) && (!Array.isArray(S[k]) || S[k].length !== n))) S[k] = def[k];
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
      ev.push({ e: "dice", slot, dice });
      return ev.concat(ask(S, slot, "pick", { dice }));
    }
    return ev.concat(moveBy(S, slot, 1 + rnd(6), rnd, live));
  }
  function answer(S, slot, choice, rnd, live) {
    const a = S.ask; if (!a || a.slot !== slot) return null;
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
    else if (JUMP[target]) { dest = JUMP[target]; kind = dest > target ? "ladder" : "tail"; }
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
    const again = S.lastV === 6 && !S.over;
    S.turn = again ? slot : nextSlot(S, slot, live);
    return [{ e: "turn", slot, turn: S.turn, again }];
  }
  function ask(S, slot, q, opts) { S.ask = { slot, q, opts }; return [{ e: "ask", slot, q, opts }]; }
  function grow(S) {
    const moves = [];
    S.pos.forEach((p, i) => { if (p > 0 && p < 99) { const to = Math.min(99, p + 2); moves.push({ slot: i, from: p, to }); S.pos[i] = to; } });
    return [{ e: "magic", kind: "grow", moves }];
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
    });
    return ev;
  }

  // ---- what the computer (and a player who has stepped away) chooses ----
  function landing(p, v) { const t = p + v; if (t > 100) return p; return JUMP[t] || t; }
  function auto(S) {
    const a = S.ask; if (!a) return null; const me = a.slot, o = a.opts;
    if (a.q === "pick") { const x = landing(S.pos[me], o.dice[0]), y = landing(S.pos[me], o.dice[1]); return y > x ? 1 : 0; }
    if (a.q === "shield") return o.at - o.dest >= 6 ? "throw" : "slide";
    if (a.q === "midnight") {
      const best = o.others.reduce((b, i) => S.pos[i] > S.pos[b] ? i : b, o.others[0]);
      return S.pos[best] > S.pos[me] + 2 ? best : "grow";
    }
    if (a.q === "piggy") return o.carriers[0];
    return null;
  }
  function wantsPlum(S, slot) { return S.plums[slot] >= PLUMCOST; }

  const E = { JUMP, HOME, CLOCK, SLIPPER, PLUMS, MAXPLUMS, PLUMCOST, blank, addPlayer, restart, fix, roll, answer, auto, wantsPlum, nextSlot, landing };
  if (typeof module !== "undefined" && module.exports) module.exports = E; else root.LMT = E;
})(this);
