// scripts/prompt-example.mjs — reproduce one mid-game board and print exactly
// what the model is asked, plus what it answered.
const SIZE = 4,
  DIRS = ["up", "down", "left", "right"];
const clone = (b) => b.map((r) => r.slice());
const log2 = (v) => (v > 0 ? Math.log2(v) : 0);
function slideLine(line) {
  const v = line.filter((x) => x !== 0);
  const o = [];
  let g = 0;
  for (let i = 0; i < v.length; i++) {
    if (i + 1 < v.length && v[i] === v[i + 1]) {
      const m = v[i] * 2;
      o.push(m);
      g += m;
      i++;
    } else o.push(v[i]);
  }
  while (o.length < SIZE) o.push(0);
  return { line: o, gained: g };
}
function simulate(b, d) {
  const n = clone(b);
  let g = 0,
    m = false;
  if (d === "left" || d === "right") {
    for (let r = 0; r < SIZE; r++) {
      const l = n[r].slice();
      if (d === "right") l.reverse();
      const res = slideLine(l);
      const out = d === "right" ? res.line.slice().reverse() : res.line;
      g += res.gained;
      if (out.some((v, c) => v !== n[r][c])) m = true;
      n[r] = out;
    }
  } else {
    for (let c = 0; c < SIZE; c++) {
      const l = Array.from({ length: SIZE }, (_, r) => n[r][c]);
      if (d === "down") l.reverse();
      const res = slideLine(l);
      const out = d === "down" ? res.line.slice().reverse() : res.line;
      g += res.gained;
      for (let r = 0; r < SIZE; r++) {
        if (n[r][c] !== out[r]) m = true;
        n[r][c] = out[r];
      }
    }
  }
  return { board: n, gained: g, moved: m };
}
const legal = (b) =>
  DIRS.map((d) => ({ dir: d, result: simulate(b, d) })).filter(
    (x) => x.result.moved,
  );
const emptyCount = (b) =>
  b.reduce((t, r) => t + r.filter((v) => v === 0).length, 0);
const maxTile = (b) => b.reduce((m, r) => Math.max(m, ...r), 0);
function maxTilePos(b) {
  const m = maxTile(b);
  for (let r = 0; r < SIZE; r++)
    for (let c = 0; c < SIZE; c++) if (b[r][c] === m) return { r, c };
  return { r: 0, c: 0 };
}
const isCorner = (r, c) =>
  (r === 0 || r === SIZE - 1) && (c === 0 || c === SIZE - 1);
function evalLegacy(b) {
  const e = emptyCount(b);
  let mo = 0,
    sm = 0,
    me = 0;
  for (let r = 0; r < SIZE; r++)
    for (let c = 0; c < SIZE; c++) {
      if (c < SIZE - 1) {
        const a = log2(b[r][c]),
          bb = log2(b[r][c + 1]);
        if (a > 0 && bb > 0) {
          sm -= Math.abs(a - bb);
          if (a === bb) me++;
        }
        if (a > bb) mo += a - bb;
        else if (bb > a) mo -= bb - a;
      }
      if (r < SIZE - 1) {
        const a = log2(b[r][c]),
          bb = log2(b[r + 1][c]);
        if (a > 0 && bb > 0) {
          sm -= Math.abs(a - bb);
          if (a === bb) me++;
        }
      }
    }
  const p = maxTilePos(b);
  return (
    e * 270 + mo * 47 + sm * 10 + me * 300 + (isCorner(p.r, p.c) ? 1500 : 0)
  );
}
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function addRandomTile(b, rng) {
  const es = [];
  for (let r = 0; r < SIZE; r++)
    for (let c = 0; c < SIZE; c++) if (b[r][c] === 0) es.push([r, c]);
  if (!es.length) return;
  const [r, c] = es[Math.floor(rng() * es.length)];
  b[r][c] = rng() < 0.9 ? 2 : 4;
}

const TARGET = Number(process.argv[2] || 108);
const rng = mulberry32(7);
let board = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
addRandomTile(board, rng);
addRandomTile(board, rng);
let moves = 0,
  score = 0;
for (;;) {
  const ms = legal(board);
  if (!ms.length) break;
  let best = ms[0],
    bv = -Infinity;
  for (const m of ms) {
    const v = evalLegacy(m.result.board);
    if (v > bv) {
      bv = v;
      best = m;
    }
  }
  const res = simulate(board, best.dir);
  board = res.board;
  score += res.gained;
  moves++;
  addRandomTile(board, rng);
  if (moves >= TARGET) break;
}
const response = await fetch("http://10.0.2.160:3101/api/jevos/move", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    board,
    score,
    moves,
    mode: "assisted",
    provider: "clef2",
  }),
});
const json = await response.json();
console.log("board at move", moves, "score", score);
console.log(
  board.map((r) => r.map((v) => String(v).padStart(4)).join(" ")).join("\n"),
);
console.log("\n--- what the model is asked (assisted) ---");
console.log("state:", json.prompt?.state);
console.log("instructions:", json.prompt?.instructions);
for (const [k, v] of Object.entries(json.prompt?.criteria || {}))
  console.log("  [" + k + "]", v);
console.log("\n--- answer ---");
console.log(
  "choice:",
  json.move?.choice,
  "confidence:",
  json.move?.confidence,
  "probabilities:",
  JSON.stringify(json.move?.probabilities),
);
console.log("latency:", json.latencyMs + "ms");
