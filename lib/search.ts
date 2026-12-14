import { type Board, type Dir } from "./game";

/** Order used by the search tables: 0=left, 1=right, 2=up, 3=down. */
const DIR_ORDER: Dir[] = ["left", "right", "up", "down"];

/**
 * Expectimax over 2048, rebuilt to match the reference design that actually
 * solves the game (nneonneo/2048-ai with xificurk's CMA-ES tuned heuristic):
 *
 *   - nybble board (four 16-bit rows) with 65536-entry move tables,
 *   - a depth-aware transposition table keyed on the afterstate,
 *   - a cumulative-probability cutoff so unlikely tile spawns are pruned,
 *   - an adaptive depth limit derived from the number of distinct tiles,
 *   - the tuned heuristic: -47*min(monoLeft, monoRight)^4 + 700*merges
 *     + 270*empty - 11*sum(rank^3.5).
 *
 * The previous engine used hand-written weights (corner + smoothness + merges),
 * no transposition table and a fixed depth 3; it plateaued around 1k tiles.
 */

export type Posture = "app" | "space" | "tempo";

export type Weights = {
  empty: number;
  merges: number;
  mono: number;
  sum: number;
};

/** xificurk's tuned weights (2048.cpp, nneonneo/2048-ai). */
export const BASE_WEIGHTS: Weights = {
  empty: 270,
  merges: 700,
  mono: 47,
  sum: 11,
};

export const POSTURES: Posture[] = ["app", "space", "tempo"];

/** The three postures only move the two weights that express a real trade-off:
 * hoarding empty cells vs. banking merges. Everything else stays tuned. */
export const POSTURE_WEIGHTS: Record<Posture, Weights> = {
  app: { ...BASE_WEIGHTS },
  space: { empty: 378, merges: 560, mono: 47, sum: 11 },
  tempo: { empty: 202, merges: 980, mono: 47, sum: 11 },
};

export const POSTURE_LABEL: Record<Posture, string> = {
  app: "稳健",
  space: "开阔",
  tempo: "抢分",
};

export const POSTURE_TEXT: Record<Posture, string> = {
  app: "balanced: keep rows monotone and the largest tile in a corner, merge steadily",
  space: "open space first: keep many empty cells, accept weaker structure",
  tempo:
    "merge fast and bank points: prefer immediate merges and corner commitment",
};

export function isPosture(value: unknown): value is Posture {
  return typeof value === "string" && (POSTURES as string[]).includes(value);
}

// ------------------------------------------------------------------ tables
const LEFT = new Uint16Array(65536);
const RIGHT = new Uint16Array(65536);
const SCORE = new Float64Array(65536);
const ZERO = new Uint8Array(65536);
const POPMASK = new Uint8Array(65536);

const MONO_POWER = 4;
const SUM_POWER = 3.5;
const LOST_PENALTY = 200000;

function popCount16(value: number): number {
  let x = value;
  let count = 0;
  while (x) {
    x &= x - 1;
    count += 1;
  }
  return count;
}

function slideLine(line: number[]): number[] {
  const values: number[] = [];
  for (const value of line) if (value !== 0) values.push(value);
  const out: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    if (i + 1 < values.length && values[i] === values[i + 1]) {
      out.push(values[i] + 1);
      i += 1;
    } else {
      out.push(values[i]);
    }
  }
  while (out.length < 4) out.push(0);
  return out;
}

function buildRowTables(): void {
  const line = [0, 0, 0, 0];
  for (let row = 0; row < 65536; row += 1) {
    line[0] = row & 15;
    line[1] = (row >>> 4) & 15;
    line[2] = (row >>> 8) & 15;
    line[3] = (row >>> 12) & 15;

    const left = slideLine(line);
    LEFT[row] = left[0] | (left[1] << 4) | (left[2] << 8) | (left[3] << 12);

    const right = slideLine([line[3], line[2], line[1], line[0]]);
    RIGHT[row] =
      right[3] | (right[2] << 4) | (right[1] << 8) | (right[0] << 12);

    let score = 0;
    for (let i = 0; i < 4; i += 1) {
      const rank = line[i];
      if (rank >= 2) score += (rank - 1) * 2 ** rank;
    }
    SCORE[row] = score;

    let zeros = 0;
    let bits = 0;
    for (let i = 0; i < 4; i += 1) {
      if (line[i] === 0) zeros += 1;
      bits |= 1 << line[i];
    }
    ZERO[row] = zeros;
    POPMASK[row] = popCount16(bits);
  }
}

function buildHeurTable(weights: Weights): Float64Array {
  const table = new Float64Array(65536);
  const line = [0, 0, 0, 0];
  for (let row = 0; row < 65536; row += 1) {
    line[0] = row & 15;
    line[1] = (row >>> 4) & 15;
    line[2] = (row >>> 8) & 15;
    line[3] = (row >>> 12) & 15;

    let sum = 0;
    let empty = 0;
    let merges = 0;
    let prev = 0;
    let counter = 0;
    for (let i = 0; i < 4; i += 1) {
      const rank = line[i];
      sum += rank ** SUM_POWER;
      if (rank === 0) {
        empty += 1;
      } else {
        if (prev === rank) {
          counter += 1;
        } else if (counter > 0) {
          merges += 1 + counter;
          counter = 0;
        }
        prev = rank;
      }
    }
    if (counter > 0) merges += 1 + counter;

    let monoLeft = 0;
    let monoRight = 0;
    for (let i = 1; i < 4; i += 1) {
      if (line[i - 1] > line[i]) {
        monoLeft += line[i - 1] ** MONO_POWER - line[i] ** MONO_POWER;
      } else {
        monoRight += line[i] ** MONO_POWER - line[i - 1] ** MONO_POWER;
      }
    }

    table[row] =
      LOST_PENALTY +
      weights.empty * empty +
      weights.merges * merges -
      weights.mono * Math.min(monoLeft, monoRight) -
      weights.sum * sum;
  }
  return table;
}

let initialized = false;
const heurCache = new Map<string, Float64Array>();

function ensureTables(): void {
  if (initialized) return;
  buildRowTables();
  initialized = true;
}

function heurTableFor(weights: Weights): Float64Array {
  ensureTables();
  const key =
    weights.empty +
    "|" +
    weights.merges +
    "|" +
    weights.mono +
    "|" +
    weights.sum;
  const cached = heurCache.get(key);
  if (cached) return cached;
  const built = buildHeurTable(weights);
  heurCache.set(key, built);
  return built;
}

// ------------------------------------------------------- move application
let M0 = 0;
let M1 = 0;
let M2 = 0;
let M3 = 0;

function applyMove(
  a0: number,
  a1: number,
  a2: number,
  a3: number,
  dir: number,
): void {
  if (dir === 0) {
    M0 = LEFT[a0];
    M1 = LEFT[a1];
    M2 = LEFT[a2];
    M3 = LEFT[a3];
    return;
  }
  if (dir === 1) {
    M0 = RIGHT[a0];
    M1 = RIGHT[a1];
    M2 = RIGHT[a2];
    M3 = RIGHT[a3];
    return;
  }
  const t0 =
    (a0 & 15) | ((a1 & 15) << 4) | ((a2 & 15) << 8) | ((a3 & 15) << 12);
  const t1 =
    ((a0 >>> 4) & 15) |
    (((a1 >>> 4) & 15) << 4) |
    (((a2 >>> 4) & 15) << 8) |
    (((a3 >>> 4) & 15) << 12);
  const t2 =
    ((a0 >>> 8) & 15) |
    (((a1 >>> 8) & 15) << 4) |
    (((a2 >>> 8) & 15) << 8) |
    (((a3 >>> 8) & 15) << 12);
  const t3 =
    ((a0 >>> 12) & 15) |
    (((a1 >>> 12) & 15) << 4) |
    (((a2 >>> 12) & 15) << 8) |
    (((a3 >>> 12) & 15) << 12);
  let b0: number;
  let b1: number;
  let b2: number;
  let b3: number;
  if (dir === 2) {
    b0 = LEFT[t0];
    b1 = LEFT[t1];
    b2 = LEFT[t2];
    b3 = LEFT[t3];
  } else {
    b0 = RIGHT[t0];
    b1 = RIGHT[t1];
    b2 = RIGHT[t2];
    b3 = RIGHT[t3];
  }
  M0 = (b0 & 15) | ((b1 & 15) << 4) | ((b2 & 15) << 8) | ((b3 & 15) << 12);
  M1 =
    ((b0 >>> 4) & 15) |
    (((b1 >>> 4) & 15) << 4) |
    (((b2 >>> 4) & 15) << 8) |
    (((b3 >>> 4) & 15) << 12);
  M2 =
    ((b0 >>> 8) & 15) |
    (((b1 >>> 8) & 15) << 4) |
    (((b2 >>> 8) & 15) << 8) |
    (((b3 >>> 8) & 15) << 12);
  M3 =
    ((b0 >>> 12) & 15) |
    (((b1 >>> 12) & 15) << 4) |
    (((b2 >>> 12) & 15) << 8) |
    (((b3 >>> 12) & 15) << 12);
}

// ------------------------------------------------------ transposition table
const CACHE_DEPTH_LIMIT = 15;

type Cache = {
  mask: number;
  key1: Int32Array;
  key2: Int32Array;
  value: Float64Array;
  depth: Uint8Array;
  gen: Uint16Array;
  generation: number;
};

function createCache(bits: number): Cache {
  const size = 1 << bits;
  return {
    mask: size - 1,
    key1: new Int32Array(size),
    key2: new Int32Array(size),
    value: new Float64Array(size),
    depth: new Uint8Array(size),
    gen: new Uint16Array(size),
    generation: 0,
  };
}

function hash4(a0: number, a1: number, a2: number, a3: number): number {
  let h = (a0 | (a1 << 16)) ^ Math.imul(a2 | (a3 << 16), 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h;
}

// --------------------------------------------------------------- the search
export type RankedMove = {
  dir: Dir;
  value: number;
  gained: number;
};

export type SearchOptions = {
  /** Hard cap on the adaptive depth limit. */
  depth?: number;
  /** Node budget per rank() call; the search degrades to the heuristic past it. */
  budget?: number;
  /** Cumulative spawn probability below which a branch is pruned. */
  cprob?: number;
  weights?: Weights;
  cacheBits?: number;
};

export type Search = {
  depth: number;
  budget: number;
  cprob: number;
  rank: (board: Board, exclude?: Dir[]) => RankedMove[];
};

export function createSearch(options: SearchOptions = {}): Search {
  ensureTables();
  const maxDepth = Math.max(1, Math.min(12, Math.round(options.depth ?? 6)));
  const budget =
    options.budget && options.budget > 0 ? options.budget : Infinity;
  const cprobThreshold = options.cprob ?? 1e-4;
  const weights = options.weights ?? BASE_WEIGHTS;
  const heur = heurTableFor(weights);
  const cache = createCache(options.cacheBits ?? 20);

  let depthLimit = 3;
  let curdepth = 0;
  let nodes = 0;

  function heuristic(a0: number, a1: number, a2: number, a3: number): number {
    const t0 =
      (a0 & 15) | ((a1 & 15) << 4) | ((a2 & 15) << 8) | ((a3 & 15) << 12);
    const t1 =
      ((a0 >>> 4) & 15) |
      (((a1 >>> 4) & 15) << 4) |
      (((a2 >>> 4) & 15) << 8) |
      (((a3 >>> 4) & 15) << 12);
    const t2 =
      ((a0 >>> 8) & 15) |
      (((a1 >>> 8) & 15) << 4) |
      (((a2 >>> 8) & 15) << 8) |
      (((a3 >>> 8) & 15) << 12);
    const t3 =
      ((a0 >>> 12) & 15) |
      (((a1 >>> 12) & 15) << 4) |
      (((a2 >>> 12) & 15) << 8) |
      (((a3 >>> 12) & 15) << 12);
    return (
      heur[a0] +
      heur[a1] +
      heur[a2] +
      heur[a3] +
      heur[t0] +
      heur[t1] +
      heur[t2] +
      heur[t3]
    );
  }

  function tileNode(
    a0: number,
    a1: number,
    a2: number,
    a3: number,
    prob: number,
  ): number {
    nodes += 1;
    if (prob < cprobThreshold || curdepth >= depthLimit || nodes > budget) {
      return heuristic(a0, a1, a2, a3);
    }

    const key1 = a0 | (a1 << 16);
    const key2 = a2 | (a3 << 16);
    const index = hash4(a0, a1, a2, a3) & cache.mask;
    if (
      cache.gen[index] === cache.generation &&
      cache.key1[index] === key1 &&
      cache.key2[index] === key2 &&
      cache.depth[index] <= curdepth
    ) {
      return cache.value[index];
    }

    const empties = ZERO[a0] + ZERO[a1] + ZERO[a2] + ZERO[a3];
    if (empties === 0) return heuristic(a0, a1, a2, a3);
    const childProb = prob / empties;
    let total = 0;

    for (let r = 0; r < 4; r += 1) {
      const row = r === 0 ? a0 : r === 1 ? a1 : r === 2 ? a2 : a3;
      for (let c = 0; c < 4; c += 1) {
        if (((row >>> (c * 4)) & 15) !== 0) continue;
        const mask = 1 << (c * 4);
        const four = mask << 1;
        const s0 = r === 0 ? mask : 0;
        const s1 = r === 1 ? mask : 0;
        const s2 = r === 2 ? mask : 0;
        const s3 = r === 3 ? mask : 0;
        total +=
          0.9 * moveNode(a0 | s0, a1 | s1, a2 | s2, a3 | s3, childProb) +
          0.1 *
            moveNode(
              a0 | s0 | (r === 0 ? four : 0),
              a1 | s1 | (r === 1 ? four : 0),
              a2 | s2 | (r === 2 ? four : 0),
              a3 | s3 | (r === 3 ? four : 0),
              childProb,
            );
      }
    }

    const res = total / empties;
    if (curdepth < CACHE_DEPTH_LIMIT) {
      cache.gen[index] = cache.generation;
      cache.key1[index] = key1;
      cache.key2[index] = key2;
      cache.depth[index] = curdepth;
      cache.value[index] = res;
    }
    return res;
  }

  function moveNode(
    a0: number,
    a1: number,
    a2: number,
    a3: number,
    prob: number,
  ): number {
    let best = 0;
    curdepth += 1;
    for (let dir = 0; dir < 4; dir += 1) {
      applyMove(a0, a1, a2, a3, dir);
      const b0 = M0;
      const b1 = M1;
      const b2 = M2;
      const b3 = M3;
      if (b0 !== a0 || b1 !== a1 || b2 !== a2 || b3 !== a3) {
        const value = tileNode(b0, b1, b2, b3, prob);
        if (value > best) best = value;
      }
    }
    curdepth -= 1;
    return best;
  }

  function rank(board: Board, exclude: Dir[] = []): RankedMove[] {
    const rows = rowsOf(board);
    const distinct = POPMASK[(rows[0] | rows[1] | rows[2] | rows[3]) >>> 1];
    depthLimit = Math.max(3, Math.min(maxDepth, distinct - 2));
    cache.generation = (cache.generation + 1) & 0xffff;
    nodes = 0;

    const before =
      SCORE[rows[0]] + SCORE[rows[1]] + SCORE[rows[2]] + SCORE[rows[3]];
    const out: RankedMove[] = [];
    for (let dir = 0; dir < 4; dir += 1) {
      if (exclude.includes(DIR_ORDER[dir])) continue;
      applyMove(rows[0], rows[1], rows[2], rows[3], dir);
      const b0 = M0;
      const b1 = M1;
      const b2 = M2;
      const b3 = M3;
      if (b0 === rows[0] && b1 === rows[1] && b2 === rows[2] && b3 === rows[3])
        continue;
      curdepth = 0;
      const value = tileNode(b0, b1, b2, b3, 1) + 1e-6 * (dir + 1);
      const after = SCORE[b0] + SCORE[b1] + SCORE[b2] + SCORE[b3];
      out.push({ dir: DIR_ORDER[dir], value, gained: after - before });
    }
    out.sort((a, b) => b.value - a.value);
    return out;
  }

  return { depth: maxDepth, budget, cprob: cprobThreshold, rank };
}

// ------------------------------------------------------------------ helpers
export function rowsOf(board: Board): number[] {
  return board.map((line) => {
    let packed = 0;
    for (let c = 0; c < 4; c += 1) {
      const value = line[c];
      const rank = !value ? 0 : Math.min(15, Math.round(Math.log2(value)));
      packed |= rank << (c * 4);
    }
    return packed;
  });
}

export function boardOf(rows: number[]): Board {
  return rows.map((row) => {
    const line: number[] = [];
    for (let c = 0; c < 4; c += 1) {
      const rank = (row >>> (c * 4)) & 15;
      line.push(rank === 0 ? 0 : 2 ** rank);
    }
    return line;
  });
}

export type MoveRows = {
  rows: number[];
  gained: number;
  moved: boolean;
};

export function moveRows(rows: number[], dir: Dir): MoveRows {
  ensureTables();
  const before =
    SCORE[rows[0]] + SCORE[rows[1]] + SCORE[rows[2]] + SCORE[rows[3]];
  applyMove(rows[0], rows[1], rows[2], rows[3], DIR_ORDER.indexOf(dir));
  const next = [M0, M1, M2, M3];
  const after =
    SCORE[next[0]] + SCORE[next[1]] + SCORE[next[2]] + SCORE[next[3]];
  let moved = false;
  for (let i = 0; i < 4; i += 1) if (next[i] !== rows[i]) moved = true;
  return { rows: next, gained: after - before, moved };
}

export function evaluateRows(
  rows: number[],
  weights: Weights = BASE_WEIGHTS,
): number {
  ensureTables();
  const heur = heurTableFor(weights);
  const t0 =
    (rows[0] & 15) |
    ((rows[1] & 15) << 4) |
    ((rows[2] & 15) << 8) |
    ((rows[3] & 15) << 12);
  const t1 =
    ((rows[0] >>> 4) & 15) |
    (((rows[1] >>> 4) & 15) << 4) |
    (((rows[2] >>> 4) & 15) << 8) |
    (((rows[3] >>> 4) & 15) << 12);
  const t2 =
    ((rows[0] >>> 8) & 15) |
    (((rows[1] >>> 8) & 15) << 4) |
    (((rows[2] >>> 8) & 15) << 8) |
    (((rows[3] >>> 8) & 15) << 12);
  const t3 =
    ((rows[0] >>> 12) & 15) |
    (((rows[1] >>> 12) & 15) << 4) |
    (((rows[2] >>> 12) & 15) << 8) |
    (((rows[3] >>> 12) & 15) << 12);
  return (
    heur[rows[0]] +
    heur[rows[1]] +
    heur[rows[2]] +
    heur[rows[3]] +
    heur[t0] +
    heur[t1] +
    heur[t2] +
    heur[t3]
  );
}

export function emptyCells(rows: number[]): number[][] {
  const cells: number[][] = [];
  for (let r = 0; r < 4; r += 1) {
    if (ZERO[rows[r]] === 0) continue;
    for (let c = 0; c < 4; c += 1) {
      if (((rows[r] >>> (c * 4)) & 15) === 0) cells.push([r, c]);
    }
  }
  return cells;
}

export function spawnAt(
  rows: number[],
  r: number,
  c: number,
  exp: number,
): number[] {
  const out = rows.slice();
  out[r] = out[r] | (exp << (c * 4));
  return out;
}

export function maxExp(rows: number[]): number {
  let max = 0;
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const rank = (rows[r] >>> (c * 4)) & 15;
      if (rank > max) max = rank;
    }
  }
  return max;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function random(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function spawnRandom(rows: number[], random: () => number): number[] {
  const cells = emptyCells(rows);
  if (cells.length === 0) return rows;
  const cell = cells[Math.floor(random() * cells.length)];
  const next = rows.slice();
  next[cell[0]] = next[cell[0]] | ((random() < 0.9 ? 1 : 2) << (cell[1] * 4));
  return next;
}

/**
 * Score earned over the next steps moves from board under one posture. This is
 * the cheap verifier the strategy layer uses before accepting a proposal.
 */
export function rolloutScore(
  board: Board,
  weights: Weights,
  steps: number,
  seed: number,
  depth = 2,
): number {
  const random = mulberry32(seed >>> 0);
  const search = createSearch({ depth, weights, cprob: 1e-3, budget: 200000 });
  let rows = rowsOf(board);
  let gained = 0;
  for (let i = 0; i < steps; i += 1) {
    const ranked = search.rank(boardOf(rows));
    if (ranked.length === 0) break;
    gained += ranked[0].gained;
    const moved = moveRows(rows, ranked[0].dir);
    rows = spawnRandom(moved.rows, random);
  }
  return gained;
}
