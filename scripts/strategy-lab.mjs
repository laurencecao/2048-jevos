#!/usr/bin/env node
/**
 * strategy-lab.mjs - a stand-alone 2048 strategy lab.
 *
 * The app's AI chain hands the model a 1-ply heuristic and lets it pick a move.
 * This builds the alternative the design proposes: a table-driven expectimax
 * engine ("the executor") plus swappable evaluation postures that a slow
 * strategic advisor chooses between every K moves.
 *
 * Board encoding: exponents in 4-bit nibbles, one Uint16 per row. Moves and row
 * features are 65536-entry lookup tables, so a search node is a few array reads.
 */

import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const DIRS = ["up", "down", "left", "right"];

const LEFT = new Uint16Array(65536);
const RIGHT = new Uint16Array(65536);
const LEFT_SCORE = new Float64Array(65536);
const RIGHT_SCORE = new Float64Array(65536);
const NIB = new Uint8Array(65536 * 4);
const ROW_MONO_L = new Float64Array(65536);
const ROW_MONO_R = new Float64Array(65536);
const ROW_SMOOTH = new Float64Array(65536);
const ROW_EMPTY = new Uint8Array(65536);
const ROW_MAX = new Uint8Array(65536);
const ROW_MERGES = new Uint8Array(65536);

function slide(line) {
  const vals = [];
  for (const v of line) if (v !== 0) vals.push(v);
  const out = [];
  let score = 0;
  for (let i = 0; i < vals.length; i += 1) {
    if (i + 1 < vals.length && vals[i] === vals[i + 1]) {
      const merged = vals[i] + 1;
      out.push(merged);
      score += 2 ** merged;
      i += 1;
    } else {
      out.push(vals[i]);
    }
  }
  while (out.length < 4) out.push(0);
  return { out, score };
}

function initTables() {
  const tmp = [0, 0, 0, 0];
  for (let row = 0; row < 65536; row += 1) {
    tmp[0] = row & 15;
    tmp[1] = (row >>> 4) & 15;
    tmp[2] = (row >>> 8) & 15;
    tmp[3] = (row >>> 12) & 15;
    NIB[row * 4] = tmp[0];
    NIB[row * 4 + 1] = tmp[1];
    NIB[row * 4 + 2] = tmp[2];
    NIB[row * 4 + 3] = tmp[3];

    const l = slide(tmp);
    LEFT[row] = l.out[0] | (l.out[1] << 4) | (l.out[2] << 8) | (l.out[3] << 12);
    LEFT_SCORE[row] = l.score;

    const rev = slide([tmp[3], tmp[2], tmp[1], tmp[0]]);
    RIGHT[row] =
      rev.out[3] | (rev.out[2] << 4) | (rev.out[1] << 8) | (rev.out[0] << 12);
    RIGHT_SCORE[row] = rev.score;

    let monoL = 0;
    let monoR = 0;
    let smooth = 0;
    let empty = 0;
    let max = 0;
    let merges = 0;
    let prev = -1;
    for (let i = 0; i < 4; i += 1) {
      const v = tmp[i];
      if (v === 0) {
        empty += 1;
        continue;
      }
      if (v > max) max = v;
      if (prev >= 0) {
        if (prev > v) monoL += prev - v;
        else monoR += v - prev;
        smooth -= Math.abs(prev - v);
        if (prev === v) merges += 1;
      }
      prev = v;
    }
    ROW_MONO_L[row] = monoL;
    ROW_MONO_R[row] = monoR;
    ROW_SMOOTH[row] = smooth;
    ROW_EMPTY[row] = empty;
    ROW_MAX[row] = max;
    ROW_MERGES[row] = merges;
  }
}
initTables();

const ROW = (exp) => exp[0] | (exp[1] << 4) | (exp[2] << 8) | (exp[3] << 12);
const nibRow = (row) => [
  NIB[row * 4],
  NIB[row * 4 + 1],
  NIB[row * 4 + 2],
  NIB[row * 4 + 3],
];

function transpose(rows) {
  const a = nibRow(rows[0]);
  const b = nibRow(rows[1]);
  const c = nibRow(rows[2]);
  const d = nibRow(rows[3]);
  return [
    ROW([a[0], b[0], c[0], d[0]]),
    ROW([a[1], b[1], c[1], d[1]]),
    ROW([a[2], b[2], c[2], d[2]]),
    ROW([a[3], b[3], c[3], d[3]]),
  ];
}

export function move(rows, dir) {
  if (dir === "left" || dir === "right") {
    const table = dir === "left" ? LEFT : RIGHT;
    const scores = dir === "left" ? LEFT_SCORE : RIGHT_SCORE;
    let moved = false;
    let gained = 0;
    const out = [0, 0, 0, 0];
    for (let i = 0; i < 4; i += 1) {
      const r = rows[i];
      const n = table[r];
      if (n !== r) moved = true;
      out[i] = n;
      gained += scores[r];
    }
    return { rows: out, gained, moved };
  }
  const scores = dir === "up" ? LEFT_SCORE : RIGHT_SCORE;
  const tr = transpose(rows);
  let gained = 0;
  for (let i = 0; i < 4; i += 1) gained += scores[tr[i]];
  const shifted = tr.map((r) => (dir === "up" ? LEFT[r] : RIGHT[r]));
  const back = transpose(shifted);
  let moved = false;
  for (let i = 0; i < 4; i += 1) if (back[i] !== rows[i]) moved = true;
  return { rows: back, gained, moved };
}

export function emptyCells(rows) {
  const cells = [];
  for (let r = 0; r < 4; r += 1) {
    if (ROW_EMPTY[rows[r]] === 0) continue;
    for (let c = 0; c < 4; c += 1) {
      if (((rows[r] >>> (c * 4)) & 15) === 0) cells.push([r, c]);
    }
  }
  return cells;
}

export function spawnAt(rows, r, c, exp) {
  const out = rows.slice();
  out[r] = out[r] | (exp << (c * 4));
  return out;
}

export function maxExp(rows) {
  let m = 0;
  for (let i = 0; i < 4; i += 1) if (ROW_MAX[rows[i]] > m) m = ROW_MAX[rows[i]];
  return m;
}

function cornerHasMax(rows) {
  const m = maxExp(rows);
  if (m === 0) return 0;
  const cells = [
    [0, 0],
    [0, 3],
    [3, 0],
    [3, 3],
  ];
  for (const cell of cells) {
    if (((rows[cell[0]] >>> (cell[1] * 4)) & 15) === m) return 1;
  }
  return 0;
}

// ------------------------------------------------------------------ postures
/**
 * A posture is a weight vector over five structural features. The strategic
 * advisor picks a posture; the search engine executes it for a while. This is
 * the seam between "slow model judgement" and "fast exact tactics".
 */
/**
 * Three postures. "app" reproduces the weights the current chain already uses,
 * so the search baseline is comparable to what the app ships today; the other
 * two deliberately trade space against merging speed, which is exactly the
 * kind of high-level judgement the decision model is asked to make.
 */
export const PROFILES = {
  app: { empty: 270, mono: 47, smooth: 10, merges: 300, corner: 1500 },
  space: { empty: 520, mono: 18, smooth: 10, merges: 120, corner: 700 },
  tempo: { empty: 150, mono: 30, smooth: 6, merges: 520, corner: 2600 },
};
PROFILES.structure = PROFILES.app;

export function evaluate(rows, weights) {
  const w = weights || PROFILES.app;
  let rowsDec = 0;
  let rowsInc = 0;
  let smooth = 0;
  let empty = 0;
  let merges = 0;
  for (let i = 0; i < 4; i += 1) {
    const r = rows[i];
    rowsDec += ROW_MONO_L[r];
    rowsInc += ROW_MONO_R[r];
    smooth += ROW_SMOOTH[r];
    empty += ROW_EMPTY[r];
    merges += ROW_MERGES[r];
  }
  const tr = transpose(rows);
  for (let i = 0; i < 4; i += 1) {
    const r = tr[i];
    smooth += ROW_SMOOTH[r];
    merges += ROW_MERGES[r];
  }
  const netH = rowsDec - rowsInc;
  return (
    w.empty * empty +
    w.mono * netH +
    w.smooth * smooth +
    w.merges * merges +
    w.corner * cornerHasMax(rows)
  );
}

export function createSearch(options) {
  const opts = options || {};
  const depth = opts.depth == null ? 2 : opts.depth;
  const cutoff = opts.cutoff == null ? 1e-4 : opts.cutoff;
  const weights = opts.weights || PROFILES.structure;

  function expect(rows, d, prob) {
    if (d <= 0) return evaluate(rows, weights);
    const cells = emptyCells(rows);
    if (cells.length === 0) return evaluate(rows, weights);
    let total = 0;
    const pCell = 1 / cells.length;
    for (let i = 0; i < cells.length; i += 1) {
      const r = cells[i][0];
      const c = cells[i][1];
      const p2 = prob * pCell * 0.9;
      if (p2 >= cutoff) total += 0.9 * maxNode(spawnAt(rows, r, c, 1), d, p2);
      const p4 = prob * pCell * 0.1;
      if (p4 >= cutoff) total += 0.1 * maxNode(spawnAt(rows, r, c, 2), d, p4);
    }
    return total;
  }

  function maxNode(rows, d, prob) {
    let best = -Infinity;
    for (let i = 0; i < 4; i += 1) {
      const res = move(rows, DIRS[i]);
      if (!res.moved) continue;
      const value = res.gained + expect(res.rows, d - 1, prob);
      if (value > best) best = value;
    }
    if (best === -Infinity) return evaluate(rows, weights);
    return best;
  }

  function rank(rows) {
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      const res = move(rows, DIRS[i]);
      if (!res.moved) continue;
      out.push({
        dir: DIRS[i],
        value: res.gained + expect(res.rows, depth - 1, 1),
        gained: res.gained,
        rows: res.rows,
      });
    }
    out.sort((a, b) => b.value - a.value);
    return out;
  }

  function choose(rows) {
    const ranked = rank(rows);
    return ranked.length === 0 ? null : ranked[0];
  }

  return { rank: rank, choose: choose, depth: depth, weights: weights };
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function freshBoard(rand) {
  let rows = [0, 0, 0, 0];
  for (let i = 0; i < 2; i += 1) {
    const cells = emptyCells(rows);
    const cell = cells[Math.floor(rand() * cells.length)];
    rows = spawnAt(rows, cell[0], cell[1], rand() < 0.9 ? 1 : 2);
  }
  return rows;
}

function spawnRandom(rows, rand) {
  const cells = emptyCells(rows);
  if (cells.length === 0) return rows;
  const cell = cells[Math.floor(rand() * cells.length)];
  return spawnAt(rows, cell[0], cell[1], rand() < 0.9 ? 1 : 2);
}

export function rowsToBoard(rows) {
  return rows.map(function (r) {
    return nibRow(r).map(function (e) {
      return e === 0 ? 0 : 2 ** e;
    });
  });
}

export async function playGame(options) {
  const opts = options || {};
  const seed = opts.seed == null ? 1 : opts.seed;
  const depth = opts.depth == null ? 2 : opts.depth;
  const adviseEvery = opts.adviseEvery == null ? 0 : opts.adviseEvery;
  const advisor = opts.advisor || null;
  const rand = mulberry32(seed);
  let rows = freshBoard(rand);
  let score = 0;
  let moves = 0;
  let current = opts.profile || "structure";
  let search = createSearch({ depth: depth, weights: PROFILES[current] });
  const started = performance.now();
  const advice = [];

  while (moves < 20000) {
    if (advisor && adviseEvery > 0 && moves > 0 && moves % adviseEvery === 0) {
      const ctx = {
        profile: current,
        score: score,
        maxExp: maxExp(rows),
        empty: emptyCells(rows).length,
      };
      const pick = await advisor(moves, rows, ctx);
      if (pick && PROFILES[pick] && pick !== current) {
        current = pick;
        search = createSearch({ depth: depth, weights: PROFILES[current] });
      }
      advice.push({ moves: moves, pick: pick || current, score: score });
      if (opts.onAdvisory) opts.onAdvisory(advice[advice.length - 1]);
    }

    const best = search.choose(rows);
    if (!best) break;
    score += best.gained;
    rows = spawnRandom(best.rows, rand);
    moves += 1;
  }

  const elapsed = performance.now() - started;
  return {
    seed: seed,
    finalProfile: current,
    score: score,
    moves: moves,
    maxTile: 2 ** maxExp(rows),
    msPerMove: elapsed / Math.max(moves, 1),
    advice: advice,
  };
}

// ------------------------------------------------------------------ selftest
function naiveMove(board, dir) {
  const size = 4;
  const clone = board.map(function (row) {
    return row.slice();
  });
  const slideLine = function (line) {
    const vals = line.filter(function (v) {
      return v !== 0;
    });
    const out = [];
    let gained = 0;
    for (let i = 0; i < vals.length; i += 1) {
      if (i + 1 < vals.length && vals[i] === vals[i + 1]) {
        out.push(vals[i] * 2);
        gained += vals[i] * 2;
        i += 1;
      } else {
        out.push(vals[i]);
      }
    }
    while (out.length < size) out.push(0);
    return { out: out, gained: gained };
  };
  let gained = 0;
  if (dir === "left" || dir === "right") {
    for (let r = 0; r < size; r += 1) {
      const line = clone[r].slice();
      if (dir === "right") line.reverse();
      const res = slideLine(line);
      gained += res.gained;
      clone[r] = dir === "right" ? res.out.slice().reverse() : res.out;
    }
  } else {
    for (let c = 0; c < size; c += 1) {
      const line = [];
      for (let r = 0; r < size; r += 1) line.push(clone[r][c]);
      if (dir === "down") line.reverse();
      const res = slideLine(line);
      gained += res.gained;
      const out = dir === "down" ? res.out.slice().reverse() : res.out;
      for (let r = 0; r < size; r += 1) clone[r][c] = out[r];
    }
  }
  return { board: clone, gained: gained };
}

function selftest() {
  const rand = mulberry32(7);
  let checked = 0;
  for (let i = 0; i < 4000; i += 1) {
    let rows = [0, 0, 0, 0];
    for (let k = 0; k < 7; k += 1) {
      const cells = emptyCells(rows);
      const cell = cells[Math.floor(rand() * cells.length)];
      rows = spawnAt(rows, cell[0], cell[1], 1 + Math.floor(rand() * 5));
    }
    const board = rowsToBoard(rows);
    for (let d = 0; d < DIRS.length; d += 1) {
      const dir = DIRS[d];
      const fast = move(rows, dir);
      const slow = naiveMove(board, dir);
      const fastBoard = rowsToBoard(fast.rows);
      if (
        JSON.stringify(fastBoard) !== JSON.stringify(slow.board) ||
        fast.gained !== slow.gained
      ) {
        console.error(
          "MISMATCH " +
            JSON.stringify({
              board: board,
              dir: dir,
              fastBoard: fastBoard,
              slow: slow,
            }),
        );
        process.exit(1);
      }
      checked += 1;
    }
  }
  console.log(
    "selftest ok: " + checked + " move comparisons match the app rules",
  );
}

// ----------------------------------------------------------------------- cli
async function main() {
  const args = process.argv.slice(2);
  const flag = function (name, fallback) {
    const i = args.indexOf("--" + name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  if (args.indexOf("--selftest") >= 0) {
    selftest();
    return;
  }
  const games = Number(flag("games", 3));
  const depth = Number(flag("depth", 2));
  const seed = Number(flag("seed", 1));
  const profiles = flag("profiles", null);
  const list = profiles ? profiles.split(",") : [flag("profile", "structure")];
  const results = [];
  for (let p = 0; p < list.length; p += 1) {
    for (let g = 0; g < games; g += 1) {
      const r = await playGame({
        seed: seed + g,
        depth: depth,
        profile: list[p],
      });
      results.push(r);
      console.log(
        JSON.stringify({
          profile: r.finalProfile,
          seed: r.seed,
          score: r.score,
          moves: r.moves,
          maxTile: r.maxTile,
          msPerMove: Number(r.msPerMove.toFixed(1)),
        }),
      );
    }
  }
  const byProfile = {};
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (!byProfile[r.finalProfile]) byProfile[r.finalProfile] = [];
    byProfile[r.finalProfile].push(r);
  }
  const summary = Object.keys(byProfile).map(function (profile) {
    const rs = byProfile[profile];
    const mean = function (fn) {
      let total = 0;
      for (let i = 0; i < rs.length; i += 1) total += fn(rs[i]);
      return total / rs.length;
    };
    return {
      profile: profile,
      games: rs.length,
      meanScore: Math.round(
        mean(function (r) {
          return r.score;
        }),
      ),
      bestScore: Math.max.apply(
        null,
        rs.map(function (r) {
          return r.score;
        }),
      ),
      meanMaxTile: Math.round(
        mean(function (r) {
          return r.maxTile;
        }),
      ),
      meanMoves: Math.round(
        mean(function (r) {
          return r.moves;
        }),
      ),
      msPerMove: Number(
        mean(function (r) {
          return r.msPerMove;
        }).toFixed(1),
      ),
    };
  });
  console.log("SUMMARY " + JSON.stringify(summary));
}

/**
 * Continue a game from an arbitrary position with a given posture and return
 * the score earned over the next N moves. This is the cheap verifier the
 * design uses to test a proposed posture before committing to it.
 */
export function rolloutScore(rows, weights, steps, seed) {
  const rand = mulberry32(seed >>> 0);
  const search = createSearch({ depth: 2, weights: weights });
  let current = rows.slice();
  let gained = 0;
  for (let i = 0; i < steps; i += 1) {
    const best = search.choose(current);
    if (!best) break;
    gained += best.gained;
    current = spawnRandom(best.rows, rand);
  }
  return gained;
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch(function (error) {
    console.error(error);
    process.exit(1);
  });
}
