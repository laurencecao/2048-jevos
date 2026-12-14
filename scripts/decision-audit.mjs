#!/usr/bin/env node
/**
 * scripts/decision-audit.mjs — 逐决策审计：模型选的走法 vs 它拿到的启发式 vs 搜索最优
 *
 * 1) 用 greedy 自对弈生成一批真实中局盘面（不同阶段）；
 * 2) 每个盘面问一次线上服务（hinted 与 assisted 两种模式）；
 * 3) 本地算 greedy 最优、expectimax(depth 2) 最优，比较模型的选择。
 *
 * Usage: node scripts/decision-audit.mjs [--samples 40] [--step 12] [--mode both]
 */
const BASE = process.env.BASE_URL || "http://10.0.2.160:3101";
const PROVIDER = process.env.PROVIDER || "clef2";
const SIZE = 4;
const DIRS = ["up", "down", "left", "right"];

const clone = (b) => b.map((r) => r.slice());
const emptyCount = (b) =>
  b.reduce((t, r) => t + r.filter((v) => v === 0).length, 0);
const maxTile = (b) => b.reduce((m, r) => Math.max(m, ...r), 0);
const log2 = (v) => (v > 0 ? Math.log2(v) : 0);

function slideLine(line) {
  const vals = line.filter((v) => v !== 0);
  const out = [];
  let gained = 0;
  for (let i = 0; i < vals.length; i += 1) {
    if (i + 1 < vals.length && vals[i] === vals[i + 1]) {
      const m = vals[i] * 2;
      out.push(m);
      gained += m;
      i += 1;
    } else out.push(vals[i]);
  }
  while (out.length < SIZE) out.push(0);
  return { line: out, gained };
}

function simulate(board, dir) {
  const next = clone(board);
  let gained = 0,
    moved = false;
  if (dir === "left" || dir === "right") {
    for (let r = 0; r < SIZE; r += 1) {
      const line = next[r].slice();
      if (dir === "right") line.reverse();
      const res = slideLine(line);
      const out = dir === "right" ? res.line.slice().reverse() : res.line;
      gained += res.gained;
      if (out.some((v, c) => v !== next[r][c])) moved = true;
      next[r] = out;
    }
  } else {
    for (let c = 0; c < SIZE; c += 1) {
      const line = Array.from({ length: SIZE }, (_, r) => next[r][c]);
      if (dir === "down") line.reverse();
      const res = slideLine(line);
      const out = dir === "down" ? res.line.slice().reverse() : res.line;
      gained += res.gained;
      for (let r = 0; r < SIZE; r += 1) {
        if (next[r][c] !== out[r]) moved = true;
        next[r][c] = out[r];
      }
    }
  }
  return { board: next, gained, moved };
}

const legal = (b) =>
  DIRS.map((d) => ({ dir: d, result: simulate(b, d) })).filter(
    (x) => x.result.moved,
  );

function maxTilePos(b) {
  const m = maxTile(b);
  for (let r = 0; r < SIZE; r += 1)
    for (let c = 0; c < SIZE; c += 1) if (b[r][c] === m) return { r, c };
  return { r: 0, c: 0 };
}
const isCorner = (r, c) =>
  (r === 0 || r === SIZE - 1) && (c === 0 || c === SIZE - 1);

// exactly lib/game.ts evaluate()
function evalLegacy(board) {
  const empty = emptyCount(board);
  let monotonic = 0,
    smoothness = 0,
    merges = 0;
  for (let r = 0; r < SIZE; r += 1) {
    for (let c = 0; c < SIZE; c += 1) {
      if (c < SIZE - 1) {
        const a = log2(board[r][c]),
          b = log2(board[r][c + 1]);
        if (a > 0 && b > 0) {
          smoothness -= Math.abs(a - b);
          if (a === b) merges += 1;
        }
        if (a > b) monotonic += a - b;
        else if (b > a) monotonic -= b - a;
      }
      if (r < SIZE - 1) {
        const a = log2(board[r][c]),
          b = log2(board[r + 1][c]);
        if (a > 0 && b > 0) {
          smoothness -= Math.abs(a - b);
          if (a === b) merges += 1;
        }
      }
    }
  }
  const pos = maxTilePos(board);
  return (
    empty * 270 +
    monotonic * 47 +
    smoothness * 10 +
    merges * 300 +
    (isCorner(pos.r, pos.c) ? 1500 : 0)
  );
}

function linePenalty(line) {
  let inc = 0,
    dec = 0;
  for (let i = 0; i < line.length - 1; i += 1) {
    const a = line[i],
      b = line[i + 1];
    if (a > b) dec += a - b;
    else inc += b - a;
  }
  return Math.min(inc, dec);
}
function evalStrong(board) {
  const l = board.map((row) => row.map((v) => (v ? Math.log2(v) : 0)));
  let empty = 0,
    smooth = 0,
    mono = 0,
    merges = 0,
    sum = 0,
    maxLog = 0;
  for (let r = 0; r < SIZE; r += 1) {
    for (let c = 0; c < SIZE; c += 1) {
      const v = l[r][c];
      if (v === 0) empty += 1;
      else {
        sum += v;
        if (v > maxLog) maxLog = v;
      }
      if (c < SIZE - 1 && l[r][c] && l[r][c + 1]) {
        smooth -= Math.abs(l[r][c] - l[r][c + 1]);
        if (l[r][c] === l[r][c + 1]) merges += 1;
      }
      if (r < SIZE - 1 && l[r][c] && l[r + 1][c]) {
        smooth -= Math.abs(l[r][c] - l[r + 1][c]);
        if (l[r][c] === l[r + 1][c]) merges += 1;
      }
    }
    mono -= linePenalty(l[r]);
  }
  for (let c = 0; c < SIZE; c += 1)
    mono -= linePenalty(Array.from({ length: SIZE }, (_, r) => l[r][c]));
  const pos = maxTilePos(board);
  return (
    2.7 * empty +
    smooth +
    mono +
    0.9 * merges +
    sum +
    1.2 * (isCorner(pos.r, pos.c) ? maxLog : 0)
  );
}

function spawns(board) {
  const out = [];
  const empties = [];
  for (let r = 0; r < SIZE; r += 1)
    for (let c = 0; c < SIZE; c += 1)
      if (board[r][c] === 0) empties.push([r, c]);
  if (empties.length === 0) return out;
  const p2 = 0.9 / empties.length,
    p4 = 0.1 / empties.length;
  for (const [r, c] of empties) {
    const b2 = clone(board);
    b2[r][c] = 2;
    out.push([p2, b2]);
    const b4 = clone(board);
    b4[r][c] = 4;
    out.push([p4, b4]);
  }
  return out;
}
function maxNode(board, depth) {
  const moves = legal(board);
  if (!moves.length) return -Infinity;
  let best = -Infinity;
  for (const { result } of moves) {
    const v =
      depth <= 1
        ? evalStrong(result.board)
        : chanceNode(result.board, depth - 1);
    if (v > best) best = v;
  }
  return best;
}
function chanceNode(board, depth) {
  if (depth <= 0) return evalStrong(board);
  let total = 0;
  for (const [p, b] of spawns(board)) total += p * maxNode(b, depth);
  return total;
}
const DEPTH = 2;
function dirValue(board, dir) {
  const res = simulate(board, dir);
  if (!res.moved) return -Infinity;
  return chanceNode(res.board, DEPTH - 1);
}
function bestBy(board, fn) {
  let best = null,
    bestV = -Infinity;
  for (const { dir, result } of legal(board)) {
    const v = fn(result);
    if (v > bestV) {
      bestV = v;
      best = dir;
    }
  }
  return { dir: best, value: bestV };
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
function addRandomTile(board, rng) {
  const empties = [];
  for (let r = 0; r < SIZE; r += 1)
    for (let c = 0; c < SIZE; c += 1)
      if (board[r][c] === 0) empties.push([r, c]);
  if (!empties.length) return;
  const [r, c] = empties[Math.floor(rng() * empties.length)];
  board[r][c] = rng() < 0.9 ? 2 : 4;
}

/** Boards sampled from a greedy self-play so they look like real mid/late game. */
function sampleBoards(step, count, seed) {
  const rng = mulberry32(seed);
  let board = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
  addRandomTile(board, rng);
  addRandomTile(board, rng);
  const out = [];
  let moves = 0,
    score = 0;
  for (;;) {
    if (moves > 0 && moves % step === 0 && out.length < count)
      out.push({ board: clone(board), score, moves });
    const pick = bestBy(board, (r) => evalLegacy(r.board));
    if (!pick.dir) break;
    const res = simulate(board, pick.dir);
    board = res.board;
    score += res.gained;
    moves += 1;
    addRandomTile(board, rng);
    if (moves > step * count + step) break;
  }
  return out;
}

async function ask(board, score, moves, mode) {
  const res = await fetch(BASE + "/api/jevos/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board, score, moves, mode, provider: PROVIDER }),
  });
  const json = await res.json();
  if (!res.ok)
    throw new Error(
      "HTTP " + res.status + " " + JSON.stringify(json).slice(0, 200),
    );
  return json;
}

const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf("--" + n);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : d;
};
const SAMPLES = opt("samples", 36);
const STEP = opt("step", 12);

const boards = sampleBoards(STEP, SAMPLES, 7);
console.log(
  "samples:",
  boards.length,
  "| provider:",
  PROVIDER,
  "| base:",
  BASE,
);
console.log("");

const rows = [];
for (const sample of boards) {
  const greedy = bestBy(sample.board, (r) => evalLegacy(r.board));
  const em = bestBy(sample.board, (r) => chanceNode(r.board, DEPTH - 1));
  const evOf = (dir) =>
    legal(sample.board).some((m) => m.dir === dir)
      ? chanceNode(simulate(sample.board, dir).board, DEPTH - 1)
      : -Infinity;
  const gLegacy = Object.fromEntries(
    legal(sample.board).map((m) => [m.dir, evalLegacy(m.result.board)]),
  );

  const hinted = await ask(sample.board, sample.score, sample.moves, "hinted");
  const assisted = await ask(
    sample.board,
    sample.score,
    sample.moves,
    "assisted",
  );
  const row = {
    moves: sample.moves,
    maxTile: maxTile(sample.board),
    greedy: greedy.dir,
    em: em.dir,
    hinted: hinted.move?.choice,
    assisted: assisted.move?.choice,
    hintedConf: hinted.move?.confidence ?? 0,
    assistedConf: assisted.move?.confidence ?? 0,
    hintedMatchesGreedy: hinted.move?.choice === greedy.dir,
    hintedMatchesEm: hinted.move?.choice === em.dir,
    assistedMatchesGreedy: assisted.move?.choice === greedy.dir,
    regretGreedy: gLegacy[greedy.dir] - gLegacy[hinted.move?.choice],
    regretEm: em.value - evOf(hinted.move?.choice),
    assistedPickedSecond:
      assisted.candidates?.length === 2 && assisted.move?.choice !== greedy.dir,
    legalCount: hinted.legal?.length ?? 0,
    latency: hinted.latencyMs,
  };
  rows.push(row);
  console.log(
    String(row.moves).padStart(4),
    "tile",
    String(row.maxTile).padStart(4),
    "greedy",
    String(row.greedy).padEnd(5),
    "em",
    String(row.em).padEnd(5),
    "model",
    String(row.hinted).padEnd(5),
    "conf",
    String(Math.round(row.hintedConf * 100)).padStart(3) + "%",
    "regretG",
    String(Math.round(row.regretGreedy)).padStart(6),
    "regretEM",
    String(Math.round(row.regretEm)).padStart(6),
    "assisted",
    String(row.assisted).padEnd(5),
    "lat",
    row.latency + "ms",
  );
}

const n = rows.length;
const avg = (f) => rows.reduce((t, r) => t + f(r), 0) / n;
const pct = (f) => Math.round((rows.filter(f).length / n) * 100);
console.log("");
console.log("=== summary ===");
console.log(
  "hinted   == greedy-best :",
  pct((r) => r.hintedMatchesGreedy) + "%",
);
console.log("hinted   == expectimax  :", pct((r) => r.hintedMatchesEm) + "%");
console.log(
  "assisted == greedy-best :",
  pct((r) => r.assistedMatchesGreedy) + "%",
);
console.log(
  "assisted picked the lower-eval candidate:",
  pct((r) => r.assistedPickedSecond) + "%",
);
console.log(
  "mean legacy-eval regret of model choice:",
  Math.round(avg((r) => r.regretGreedy)),
);
console.log(
  "mean expectimax regret of model choice  :",
  Math.round(avg((r) => r.regretEm)),
);
const correct = rows.filter((r) => r.hintedMatchesGreedy);
const wrong = rows.filter((r) => !r.hintedMatchesGreedy);
const meanConf = (xs) =>
  xs.length
    ? Math.round((xs.reduce((t, r) => t + r.hintedConf, 0) / xs.length) * 100)
    : 0;
console.log(
  "confidence when matching greedy:",
  meanConf(correct) + "%",
  "| when not:",
  meanConf(wrong) + "%",
);
console.log("mean latency:", Math.round(avg((r) => r.latency)) + "ms");
