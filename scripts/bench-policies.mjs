#!/usr/bin/env node
/**
 * scripts/bench-policies.mjs — 2048 policy benchmark (no model, pure CPU).
 *
 * Compares the decision policies the app could use, on identical seeds:
 *   random      : uniform over legal moves
 *   greedy-1ply : lib/game.ts evaluate() exactly (what the prompt's "eval" is)
 *   expectimax-d: expectimax with spawn chance nodes, better leaf heuristic
 *
 * Usage: node scripts/bench-policies.mjs [--games 20] [--depth 3] [--seed 1]
 */
const SIZE = 4;

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clone = (b) => b.map((r) => r.slice());
const emptyCount = (b) =>
  b.reduce((t, r) => t + r.filter((v) => v === 0).length, 0);
const maxTile = (b) => b.reduce((m, r) => Math.max(m, ...r), 0);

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

const DIRS = ["up", "down", "left", "right"];
const legal = (b) =>
  DIRS.map((d) => ({ dir: d, result: simulate(b, d) })).filter(
    (x) => x.result.moved,
  );

// --- heuristic A: exactly lib/game.ts evaluate() -------------------------
const log2 = (v) => (v > 0 ? Math.log2(v) : 0);
function maxTilePos(b) {
  const m = maxTile(b);
  for (let r = 0; r < SIZE; r += 1)
    for (let c = 0; c < SIZE; c += 1) if (b[r][c] === m) return { r, c };
  return { r: 0, c: 0 };
}
const isCorner = (r, c) =>
  (r === 0 || r === SIZE - 1) && (c === 0 || c === SIZE - 1);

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
  const corner = isCorner(pos.r, pos.c) ? 1 : 0;
  return (
    empty * 270 +
    monotonic * 47 +
    smoothness * 10 +
    merges * 300 +
    corner * 1500
  );
}

// --- heuristic B: classic expectimax leaf (nneonneo-style, log scale) ----
function linePenalty(line) {
  // penalty for non-monotonicity: min over the two directions of total |diff|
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
      if (c < SIZE - 1 && l[r][c] !== 0 && l[r][c + 1] !== 0) {
        smooth -= Math.abs(l[r][c] - l[r][c + 1]);
        if (l[r][c] === l[r][c + 1]) merges += 1;
      }
      if (r < SIZE - 1 && l[r][c] !== 0 && l[r + 1][c] !== 0) {
        smooth -= Math.abs(l[r][c] - l[r + 1][c]);
        if (l[r][c] === l[r + 1][c]) merges += 1;
      }
    }
    mono -= linePenalty(l[r]);
  }
  for (let c = 0; c < SIZE; c += 1) {
    const col = Array.from({ length: SIZE }, (_, r) => l[r][c]);
    mono -= linePenalty(col);
  }
  const pos = maxTilePos(board);
  const corner = isCorner(pos.r, pos.c) ? maxLog : 0;
  return (
    2.7 * empty +
    1.0 * smooth +
    1.0 * mono +
    0.9 * merges +
    1.0 * sum +
    1.2 * corner
  );
}

// --- expectimax with chance nodes (all empty cells, 0.9/0.1) -------------
const spawnCache = new Map();
function spawns(board) {
  const key = board.map((r) => r.join(",")).join("|");
  const hit = spawnCache.get(key);
  if (hit) return hit;
  const out = [];
  const empties = [];
  for (let r = 0; r < SIZE; r += 1)
    for (let c = 0; c < SIZE; c += 1)
      if (board[r][c] === 0) empties.push([r, c]);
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
  if (spawnCache.size < 200000) spawnCache.set(key, out);
  return out;
}

function maxNode(board, depth, evalFn) {
  const moves = legal(board);
  if (moves.length === 0) return -Infinity;
  let best = -Infinity;
  for (const { result } of moves) {
    const v =
      depth <= 1
        ? evalFn(result.board)
        : chanceNode(result.board, depth - 1, evalFn);
    if (v > best) best = v;
  }
  return best;
}

function chanceNode(board, depth, evalFn) {
  if (depth <= 0) return evalFn(board);
  let total = 0;
  for (const [p, b] of spawns(board)) total += p * maxNode(b, depth, evalFn);
  return total;
}

function chooseExpectimax(board, depth, evalFn) {
  const moves = legal(board);
  if (moves.length === 0) return null;
  let best = null,
    bestV = -Infinity;
  for (const { dir, result } of moves) {
    const v =
      depth <= 1
        ? evalFn(result.board)
        : chanceNode(result.board, depth - 1, evalFn);
    if (v > bestV) {
      bestV = v;
      best = dir;
    }
  }
  return { dir: best, value: bestV };
}

function chooseGreedy(board) {
  const moves = legal(board);
  if (moves.length === 0) return null;
  let best = moves[0],
    bestV = -Infinity;
  for (const m of moves) {
    const v = evalLegacy(m.result.board);
    if (v > bestV) {
      bestV = v;
      best = m;
    }
  }
  return { dir: best.dir, value: bestV };
}

function addRandomTile(board, rng) {
  const empties = [];
  for (let r = 0; r < SIZE; r += 1)
    for (let c = 0; c < SIZE; c += 1)
      if (board[r][c] === 0) empties.push([r, c]);
  if (empties.length === 0) return board;
  const [r, c] = empties[Math.floor(rng() * empties.length)];
  board[r][c] = rng() < 0.9 ? 2 : 4;
  return board;
}

function newGame(rng) {
  const b = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
  addRandomTile(b, rng);
  addRandomTile(b, rng);
  return b;
}

const UNTIL = (() => {
  const i = process.argv.indexOf("--until");
  return i >= 0 && process.argv[i + 1] ? Number(process.argv[i + 1]) : 0;
})();

function playGame(policy, seed) {
  const rng = mulberry32(seed);
  let board = newGame(rng);
  let score = 0,
    moves = 0;
  const started = Date.now();
  for (;;) {
    if (UNTIL > 0 && moves >= UNTIL) break;
    const pick = policy(board, rng);
    if (!pick) break;
    const res = simulate(board, pick.dir);
    if (!res.moved) break;
    board = res.board;
    score += res.gained;
    moves += 1;
    addRandomTile(board, rng);
  }
  return { score, max: maxTile(board), moves, ms: Date.now() - started };
}

function stats(rows) {
  const scores = rows.map((r) => r.score).sort((a, b) => a - b);
  const med = scores[Math.floor(scores.length / 2)];
  const mean = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
  const tiles = rows.map((r) => r.max).sort((a, b) => a - b);
  const moves = Math.round(rows.reduce((a, r) => a + r.moves, 0) / rows.length);
  const ms = Math.round(rows.reduce((a, r) => a + r.ms, 0) / rows.length);
  return {
    mean,
    median: med,
    tileMedian: tiles[Math.floor(tiles.length / 2)],
    tileMax: tiles[tiles.length - 1],
    moves,
    msPerGame: ms,
    msPerMove: Math.round((ms / Math.max(1, moves)) * 100) / 100,
  };
}

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : dflt;
};
const GAMES = opt("games", 10);
const SEED = opt("seed", 1);
const DEPTH = opt("depth", 3);

/** greedy, but with probability p take the 2nd-best candidate — mimics an
 * LLM that overrides the heuristic at a measured rate. */
function greedyWithOverride(p) {
  return (b, rng) => {
    const moves = legal(b);
    if (!moves.length) return null;
    const ranked = moves
      .map((m) => ({ dir: m.dir, v: evalLegacy(m.result.board) }))
      .sort((x, y) => y.v - x.v);
    const idx = ranked.length > 1 && rng() < p ? 1 : 0;
    return { dir: ranked[idx].dir, value: ranked[idx].v };
  };
}

const policies = {
  random: (b, rng) => {
    const m = legal(b);
    return m.length ? { dir: m[Math.floor(rng() * m.length)].dir } : null;
  },
  "greedy-1ply(legacy)": chooseGreedy,
  "greedy+override33%": greedyWithOverride(0.33),
  "greedy+override50%": greedyWithOverride(0.5),
  ["expectimax-d" + DEPTH + "(strong)"]: (b) =>
    chooseExpectimax(b, DEPTH, evalStrong),
  ["expectimax-d" + DEPTH + "(legacy)"]: (b) =>
    chooseExpectimax(b, DEPTH, evalLegacy),
};

console.log(
  "games per policy:",
  GAMES,
  "| seed base:",
  SEED,
  "| depth:",
  DEPTH,
);
console.log("");
console.log(
  "policy".padEnd(28),
  "mean".padStart(8),
  "median".padStart(8),
  "tile(med)".padStart(10),
  "tile(max)".padStart(10),
  "moves".padStart(7),
  "ms/game".padStart(9),
);
for (const [name, policy] of Object.entries(policies)) {
  const rows = [];
  for (let i = 0; i < GAMES; i += 1) rows.push(playGame(policy, SEED + i));
  const s = stats(rows);
  console.log(
    name.padEnd(28),
    String(s.mean).padStart(8),
    String(s.median).padStart(8),
    String(s.tileMedian).padStart(10),
    String(s.tileMax).padStart(10),
    String(s.moves).padStart(7),
    String(s.msPerGame).padStart(9),
  );
}
