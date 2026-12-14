#!/usr/bin/env node
/**
 * search-play.mjs - play whole games through the live API in search mode.
 *
 * Every move is a real POST /api/jevos/move, so this is the end-to-end check
 * that the deployed app actually plays: rules, posture advice, audit trail and
 * latency all come back over HTTP.
 *
 * Usage:
 *   BASE_URL=http://10.0.2.160:3101 node scripts/search-play.mjs --games 2 --seed 11
 *   node scripts/search-play.mjs --moves 20 --verbose
 */

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(
  /\/$/,
  "",
);
const PROVIDER = process.env.PROVIDER || process.env.AI_PROVIDER || "clef2";
const DIRS = ["up", "down", "left", "right"];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function emptyBoard() {
  return [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
}

function slideLine(line) {
  const values = line.filter((value) => value !== 0);
  const out = [];
  let gained = 0;
  for (let i = 0; i < values.length; i += 1) {
    if (i + 1 < values.length && values[i] === values[i + 1]) {
      out.push(values[i] * 2);
      gained += values[i] * 2;
      i += 1;
    } else {
      out.push(values[i]);
    }
  }
  while (out.length < 4) out.push(0);
  return { out, gained };
}

function simulate(board, dir) {
  const next = board.map((row) => row.slice());
  let gained = 0;
  if (dir === "left" || dir === "right") {
    for (let r = 0; r < 4; r += 1) {
      const line = next[r].slice();
      if (dir === "right") line.reverse();
      const result = slideLine(line);
      gained += result.gained;
      next[r] = dir === "right" ? result.out.slice().reverse() : result.out;
    }
  } else {
    for (let c = 0; c < 4; c += 1) {
      const line = [0, 1, 2, 3].map((r) => next[r][c]);
      if (dir === "down") line.reverse();
      const result = slideLine(line);
      gained += result.gained;
      const out = dir === "down" ? result.out.slice().reverse() : result.out;
      for (let r = 0; r < 4; r += 1) next[r][c] = out[r];
    }
  }
  return { board: next, gained };
}

function legalDirs(board) {
  return DIRS.filter((dir) => {
    const after = simulate(board, dir);
    return after.board.some((row, r) =>
      row.some((value, c) => value !== board[r][c]),
    );
  });
}

function emptyCells(board) {
  const cells = [];
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) if (!board[r][c]) cells.push([r, c]);
  }
  return cells;
}

function spawn(board, random) {
  const cells = emptyCells(board);
  if (cells.length === 0) return;
  const cell = cells[Math.floor(random() * cells.length)];
  board[cell[0]][cell[1]] = random() < 0.9 ? 2 : 4;
}

function maxTile(board) {
  return board.reduce((best, row) => Math.max(best, ...row), 0);
}

async function askMove(board, score, moves, posture, exclude) {
  const started = Date.now();
  const response = await fetch(BASE + "/api/jevos/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      board,
      score,
      moves,
      mode: "search",
      provider: PROVIDER,
      posture,
      exclude,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      "HTTP " + response.status + ": " + (data.error || JSON.stringify(data)),
    );
  }
  return { data, ms: Date.now() - started };
}

async function play(seed, options) {
  const random = mulberry32(seed);
  let board = emptyBoard();
  for (let i = 0; i < 2; i += 1) spawn(board, random);

  let score = 0;
  let moves = 0;
  let posture = "app";
  let latency = 0;
  let latencyCount = 0;
  const audits = [];

  while (moves < options.maxMoves) {
    const legal = legalDirs(board);
    if (legal.length === 0) break;
    const { data, ms } = await askMove(board, score, moves, posture, []);
    latency += ms;
    latencyCount += 1;
    if (data.gameOver) break;
    const dir = data.move && data.move.choice;
    if (!legal.includes(dir)) {
      throw new Error("server returned an illegal move: " + String(dir));
    }
    const after = simulate(board, dir);
    score += after.gained;
    board = after.board;
    spawn(board, random);
    moves += 1;
    posture =
      options.pinnedPosture || (data.search && data.search.posture) || posture;
    if (data.search && data.search.audit) {
      audits.push({ ...data.search.audit, score, moves });
      if (options.verbose) {
        console.log(
          "  audit @" + moves + " " + JSON.stringify(data.search.audit),
        );
      }
    }
  }

  return {
    seed,
    score,
    moves,
    maxTile: maxTile(board),
    posture,
    audits: audits.length,
    auditSources: audits.reduce((acc, audit) => {
      acc[audit.source] = (acc[audit.source] || 0) + 1;
      return acc;
    }, {}),
    meanLatencyMs: latencyCount ? Math.round(latency / latencyCount) : 0,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name, fallback) => {
    const index = args.indexOf("--" + name);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const games = Number(flag("games", 1));
  const seed = Number(flag("seed", 11));
  const maxMoves = Number(flag("moves", 20000));
  const pinnedPosture = flag("posture", null);
  const verbose = args.includes("--verbose");

  const health = await fetch(BASE + "/api/jevos/health").then((r) => r.json());
  console.log(
    "provider " +
      PROVIDER +
      " · health " +
      JSON.stringify({
        ok: health.ok,
        latencyMs: health.latencyMs,
        model: health.model,
      }),
  );

  for (let i = 0; i < games; i += 1) {
    const result = await play(seed + i, { maxMoves, verbose, pinnedPosture });
    console.log("GAME " + JSON.stringify(result));
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
