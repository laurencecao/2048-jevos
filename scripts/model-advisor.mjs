#!/usr/bin/env node
/**
 * model-advisor.mjs - tests the division of labour the design proposes:
 * the search engine plays, and every K moves the System-1 decision model
 * picks the posture (evaluation weights) for the next segment.
 *
 * Three arms, same seeds:
 *   fixed  - one posture for the whole game (the search-only baseline)
 *   random - a posture re-drawn every segment (control for "any switching")
 *   model  - clef-2 chooses the posture (the proposal)
 *
 * Usage: node scripts/model-advisor.mjs --seeds 11,12 --every 120 --depth 3
 */
import {
  PROFILES,
  playGame,
  rowsToBoard,
  mulberry32,
  rolloutScore,
} from "./strategy-lab.mjs";

const URL_BASE = process.env.CLEF2_URL || "http://10.0.2.160:8091";
const MODEL = process.env.CLEF2_MODEL || "clef-2";
const POSTURES = ["app", "space", "tempo"];
let MIN_CONF = 0.35;

const POSTURE_TEXT = {
  app: "balanced: keep rows monotone and the largest tile in a corner, merge steadily",
  space: "open space first: keep many empty cells, accept weaker structure",
  tempo:
    "merge fast and bank points: prefer immediate merges and corner commitment",
};

function boardText(rows) {
  return rowsToBoard(rows)
    .map(function (r) {
      return r.join(" ");
    })
    .join(" / ");
}

function maxTileOf(rows) {
  let m = 0;
  for (const r of rowsToBoard(rows)) for (const v of r) if (v > m) m = v;
  return m;
}

function emptiesOf(rows) {
  let n = 0;
  for (const r of rowsToBoard(rows)) for (const v of r) if (v === 0) n += 1;
  return n;
}

async function askPosture(rows, score, moves, current) {
  const state = [
    "2048, 4x4. moves " + moves + ", score " + score + ".",
    "board " + boardText(rows) + ".",
    "empty " + emptiesOf(rows) + ", largest tile " + maxTileOf(rows) + ".",
    "current posture " + current + ".",
  ].join(" ");
  const criteria = {};
  for (const p of POSTURES) criteria[p] = POSTURE_TEXT[p];
  const body = {
    model: MODEL,
    state: state,
    questions: {
      posture: {
        type: "choice",
        instructions:
          "Choose the evaluation posture that should guide the next 120 moves of this 2048 game.",
        criteria: criteria,
      },
    },
  };
  const started = Date.now();
  const res = await fetch(URL_BASE + "/v1/decisions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  const answer = (json.answers || {}).posture || {};
  const choice = typeof answer.choice === "string" ? answer.choice : "";
  return {
    choice: POSTURES.indexOf(choice) >= 0 ? choice : null,
    confidence: typeof answer.confidence === "number" ? answer.confidence : 0,
    probabilities: answer.probabilities || {},
    latencyMs: Date.now() - started,
    status: res.status,
  };
}

async function runArm(arm, seed, depth, every) {
  const rand = mulberry32(seed * 7919 + 13);
  const calls = [];
  let advisor = null;
  if (arm === "random") {
    advisor = function () {
      const pick = POSTURES[Math.floor(rand() * POSTURES.length)];
      return Promise.resolve(pick);
    };
  } else if (arm === "portfolio") {
    advisor = function (moves, rows, ctx) {
      let bestPosture = ctx.profile;
      let bestScore = -1;
      for (const p of POSTURES) {
        let total = 0;
        for (let k = 0; k < 2; k += 1) {
          total += rolloutScore(
            rows,
            PROFILES[p],
            60,
            seed * 1000 + moves * 7 + k,
          );
        }
        if (total > bestScore) {
          bestScore = total;
          bestPosture = p;
        }
      }
      return Promise.resolve(bestPosture);
    };
  } else if (arm === "model") {
    advisor = async function (moves, rows, ctx) {
      const answer = await askPosture(rows, ctx.score, moves, ctx.profile);
      calls.push({
        moves: moves,
        choice: answer.choice,
        confidence: answer.confidence,
        latencyMs: answer.latencyMs,
        probabilities: answer.probabilities,
      });
      if (!answer.choice || answer.confidence < MIN_CONF) return null;
      return answer.choice;
    };
  }
  const result = await playGame({
    seed: seed,
    depth: depth,
    profile: "app",
    advisor: advisor,
    adviseEvery: every,
  });
  return {
    arm: arm,
    seed: seed,
    score: result.score,
    moves: result.moves,
    maxTile: result.maxTile,
    msPerMove: Number(result.msPerMove.toFixed(2)),
    calls: calls.length,
    meanLatencyMs: calls.length
      ? Math.round(
          calls.reduce(function (a, c) {
            return a + c.latencyMs;
          }, 0) / calls.length,
        )
      : 0,
    picks: result.advice.map(function (a) {
      return a.pick;
    }),
    confidences: calls.map(function (c) {
      return Number(c.confidence.toFixed(2));
    }),
  };
}

function sum(list) {
  let t = 0;
  for (const v of list) t += v;
  return t;
}
function mean(list) {
  return list.length ? sum(list) / list.length : 0;
}

async function main() {
  const args = process.argv.slice(2);
  const flag = function (name, fallback) {
    const i = args.indexOf("--" + name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const seeds = flag("seeds", "11,12").split(",").map(Number);
  const every = Number(flag("every", 120));
  const depth = Number(flag("depth", 3));
  const arms = flag("arms", "fixed,random,model").split(",");
  MIN_CONF = Number(flag("minConf", 0.35));
  const rows = [];
  for (const arm of arms) {
    for (const seed of seeds) {
      const started = Date.now();
      const r = await runArm(arm, seed, depth, every);
      r.wallMs = Date.now() - started;
      rows.push(r);
      console.log(
        JSON.stringify({
          arm: r.arm,
          seed: r.seed,
          score: r.score,
          maxTile: r.maxTile,
          moves: r.moves,
          calls: r.calls,
          meanLatencyMs: r.meanLatencyMs,
          confidences: r.confidences,
          picks: r.picks,
        }),
      );
    }
  }
  const summary = arms.map(function (arm) {
    const rs = rows.filter(function (r) {
      return r.arm === arm;
    });
    return {
      arm: arm,
      games: rs.length,
      meanScore: Math.round(
        mean(
          rs.map(function (r) {
            return r.score;
          }),
        ),
      ),
      meanMaxTile: Math.round(
        mean(
          rs.map(function (r) {
            return r.maxTile;
          }),
        ),
      ),
      bestScore: Math.max.apply(
        null,
        rs.map(function (r) {
          return r.score;
        }),
      ),
      meanCalls: Number(
        mean(
          rs.map(function (r) {
            return r.calls;
          }),
        ).toFixed(1),
      ),
    };
  });
  console.log("SUMMARY " + JSON.stringify(summary));
  const allPicks = {};
  for (const r of rows)
    for (const p of r.picks) allPicks[p] = (allPicks[p] || 0) + 1;
  console.log("PICKS " + JSON.stringify(allPicks));
}

main().catch(function (error) {
  console.error(error);
  process.exit(1);
});
