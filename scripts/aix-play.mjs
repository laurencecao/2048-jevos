#!/usr/bin/env node
/**
 * Play a whole 2048 game against the running web app's decision API and print
 * what the engine actually did: moves, latency, confidence, fallbacks, outlook.
 *
 *   node scripts/aix-play.mjs --provider aixdecision --mode hinted --moves 40
 *
 * It talks to POST /api/jevos/move (so the real engine adapter runs), keeps the
 * board with its own merge/spawn implementation, and cross-checks every step
 * against the "legal" list the server returns: if they disagree the run aborts
 * instead of silently testing a diverged game.
 */

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PROVIDER = arg("provider", "aixdecision");
const MODE = arg("mode", "hinted");
const MAX_MOVES = Number(arg("moves", "40"));
const SEED = Number(arg("seed", "7"));
const VERBOSE = process.argv.includes("--verbose");

const DIRS = ["up", "down", "left", "right"];

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);

function clone(board) {
  return board.map((row) => row.slice());
}

function slideLine(line) {
  const kept = line.filter((v) => v !== 0);
  const out = [];
  let gained = 0;
  for (let i = 0; i < kept.length; i++) {
    if (i + 1 < kept.length && kept[i] === kept[i + 1]) {
      const merged = kept[i] * 2;
      out.push(merged);
      gained += merged;
      i++;
    } else {
      out.push(kept[i]);
    }
  }
  while (out.length < 4) out.push(0);
  return { line: out, gained };
}

function transpose(board) {
  return board[0].map((_, c) => board.map((row) => row[c]));
}

function applyMove(board, dir) {
  let work = clone(board);
  let reverse = false;
  if (dir === "up" || dir === "down") work = transpose(work);
  if (dir === "down" || dir === "right") {
    work = work.map((row) => row.slice().reverse());
    reverse = true;
  }
  let gained = 0;
  work = work.map((row) => {
    const { line, gained: g } = slideLine(row);
    gained += g;
    return line;
  });
  if (reverse) work = work.map((row) => row.slice().reverse());
  if (dir === "up" || dir === "down") work = transpose(work);
  const changed = JSON.stringify(work) !== JSON.stringify(board);
  return { board: work, gained, changed };
}

function moveChanged(board, dir) {
  return applyMove(board, dir).changed;
}

function legalDirs(board) {
  return DIRS.filter((dir) => moveChanged(board, dir));
}

function spawn(board) {
  const empty = [];
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++) if (board[r][c] === 0) empty.push([r, c]);
  if (empty.length === 0) return clone(board);
  const [r, c] = empty[Math.floor(rand() * empty.length)];
  const next = clone(board);
  next[r][c] = rand() < 0.9 ? 2 : 4;
  return next;
}

function maxTile(board) {
  return board.reduce((m, row) => Math.max(m, ...row), 0);
}

function fmtBoard(board) {
  return board
    .map((row) => row.map((v) => String(v).padStart(5)).join(" "))
    .join("\n");
}

const AVG = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

async function main() {
  let board = spawn(
    spawn([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]),
  );
  let score = 0;
  let played = 0;
  const rows = [];

  for (let step = 1; step <= MAX_MOVES; step++) {
    const legal = legalDirs(board);
    if (legal.length === 0) {
      console.log("game over: no legal move at step", step);
      break;
    }

    const started = Date.now();
    let payload;
    try {
      const response = await fetch(BASE + "/api/jevos/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          board,
          score,
          moves: played,
          mode: MODE,
          provider: PROVIDER,
        }),
      });
      payload = await response.json();
      if (!response.ok) {
        console.error(
          "HTTP " + response.status + ":",
          JSON.stringify(payload).slice(0, 500),
        );
        process.exitCode = 1;
        break;
      }
    } catch (error) {
      console.error("request failed:", error.message);
      process.exitCode = 1;
      break;
    }
    const roundTrip = Date.now() - started;

    if (payload.gameOver) {
      console.log("game over (server):", payload);
      break;
    }

    // The server computes the legal set with lib/game.ts; if this harness's
    // board ever diverges from it, stop instead of testing a different game.
    if (Array.isArray(payload.legal) && payload.legal.length > 0) {
      const mine = legal.slice().sort().join(",");
      const theirs = payload.legal.slice().sort().join(",");
      if (mine !== theirs) {
        console.error(
          "board divergence: harness legal=[" +
            mine +
            "] server legal=[" +
            theirs +
            "]",
          "\n" + fmtBoard(board),
        );
        process.exitCode = 1;
        break;
      }
    }

    const dir = payload.move?.choice;
    if (!legal.includes(dir)) {
      console.error(
        "server chose " + dir + " which is not legal here:",
        legal,
        payload,
      );
      process.exitCode = 1;
      break;
    }

    const applied = applyMove(board, dir);
    score += applied.gained;
    board = spawn(applied.board);
    played += 1;

    const usage = payload.usage || {};
    rows.push({
      n: played,
      dir,
      plan: payload.move.plan,
      conf: payload.move.confidence,
      fallback: payload.fallback,
      skipped: payload.skipped,
      latency: payload.latencyMs,
      roundTrip,
      tok: usage.input_tokens ?? usage.total_tokens ?? 0,
      outlook: payload.outlook
        ? Math.round(payload.outlook.score * 100) / 100
        : null,
      label: payload.outlook?.label,
      prob: payload.move.probabilities,
    });

    if (VERBOSE) {
      console.log(
        "#" + played,
        dir.padEnd(5),
        "p=" + (payload.move.confidence ?? 0).toFixed(3),
        "lat=" + (payload.latencyMs ?? 0) + "ms",
        "outlook=" + (payload.outlook?.label ?? "-"),
        "model=" + (payload.model ?? "?"),
      );
      console.log(fmtBoard(board));
      console.log(
        "legal:",
        legal.join(","),
        "candidates:",
        payload.candidates?.join(","),
      );
    }
  }

  const latencies = rows.map((r) => r.latency).filter((v) => v > 0);
  const fallbacks = rows.filter((r) => r.fallback).length;
  const skipped = rows.filter((r) => r.skipped).length;
  const dirCount = {};
  for (const row of rows) dirCount[row.dir] = (dirCount[row.dir] || 0) + 1;

  console.log("\n=== summary ===");
  console.log("provider :", PROVIDER, "mode:", MODE, "seed:", SEED);
  console.log(
    "moves    :",
    rows.length,
    "(skipped single-legal:",
    skipped + ")",
  );
  console.log("score    :", score, " max tile:", maxTile(board));
  console.log(
    "latency  : avg " +
      Math.round(AVG(latencies)) +
      "ms, max " +
      Math.max(0, ...latencies) +
      "ms",
  );
  console.log(
    "fallback :",
    fallbacks,
    "（模型答案不在候选内 → 用最高概率候选）",
  );
  console.log("dir mix  :", JSON.stringify(dirCount));
  console.log("tokens   : avg " + Math.round(AVG(rows.map((r) => r.tok))));
  console.log("outlook  :", rows.map((r) => r.label ?? "-").join(" "));
  console.log("\nfinal board:\n" + fmtBoard(board));
  if (rows[0]?.prob)
    console.log("\nfirst step probabilities:", JSON.stringify(rows[0].prob));
  console.log(
    "\nlog:",
    JSON.stringify(
      rows.map(({ n, dir, conf, latency, fallback, label }) => ({
        n,
        dir,
        conf,
        latency,
        fallback,
        label,
      })),
      null,
      0,
    ).slice(0, 2000),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
