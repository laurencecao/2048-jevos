import type { NextApiRequest, NextApiResponse } from "next";
import {
  boardToCompact,
  emptyCount,
  isBoard,
  legalMoves,
  maxTile,
  type Board,
  type Dir,
} from "@/lib/game";
import {
  askEngine,
  defaultProviderId,
  isProviderId,
  resolveEngine,
} from "@/lib/engine";
import { buildMovePrompt, type Mode, type MoveCandidate } from "@/lib/prompt";
import {
  POSTURES,
  POSTURE_LABEL,
  POSTURE_TEXT,
  POSTURE_WEIGHTS,
  createSearch,
  isPosture,
  rolloutScore,
  type Posture,
  type RankedMove,
} from "@/lib/search";

const MODES: Mode[] = ["pure", "hinted", "assisted", "wide", "search"];
const DIRECTIONS: Dir[] = ["up", "down", "left", "right"];

function asDir(value: unknown): Dir | null {
  return typeof value === "string" && DIRECTIONS.includes(value as Dir)
    ? (value as Dir)
    : null;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function firstDirs(candidates: MoveCandidate[]): Dir[] {
  return Array.from(new Set(candidates.map((candidate) => candidate.dir)));
}

function probabilityOf(
  probabilities: Record<string, number>,
  id: string,
): number {
  const value = probabilities[id];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Sum per-candidate probabilities into one number per direction, so the
 * 4-cell dpad stays meaningful when a candidate is a two-move plan. */
function byDirection(
  probabilities: Record<string, number>,
  candidates: MoveCandidate[],
): Record<string, number> {
  const summed: Record<string, number> = {};
  for (const candidate of candidates) {
    summed[candidate.dir] =
      (summed[candidate.dir] ?? 0) + probabilityOf(probabilities, candidate.id);
  }
  return summed;
}

/** Search values are absolute; the dpad only needs relative weights. */
function shares(ranked: RankedMove[]): Record<string, number> {
  if (ranked.length === 0) return {};
  const min = Math.min(...ranked.map((entry) => entry.value));
  const weights = ranked.map((entry) => entry.value - min + 1);
  const total = weights.reduce((sum, value) => sum + value, 0);
  const out: Record<string, number> = {};
  ranked.forEach((entry, index) => {
    out[entry.dir] = weights[index] / total;
  });
  return out;
}

type Safety = {
  score: number;
  label: string;
  probabilities: Record<string, number>;
  confidence: number;
};

type SearchAudit = {
  moveNo: number;
  postureBefore: Posture;
  posture: Posture;
  source: "incumbent" | "rollout" | "model";
  modelPick: Posture | null;
  modelConfidence: number | null;
  modelError: string | null;
  modelMs: number;
  rolloutMs: number;
  scores: Record<Posture, number>;
  safety: Safety | null;
  note: string;
};

type PostureAdvice = {
  posture: Posture;
  audit: SearchAudit;
  prompt: {
    state: string;
    instructions: string;
    criteria: Record<string, string>;
  };
  safety: Safety | null;
};

function postureState(board: Board, moveNo: number, posture: Posture): string {
  return (
    "2048, 4x4. move " +
    moveNo +
    ". board: " +
    boardToCompact(board) +
    ". " +
    emptyCount(board) +
    " empty cells, largest tile " +
    maxTile(board) +
    ". current posture " +
    posture +
    " (" +
    POSTURE_LABEL[posture] +
    ")."
  );
}

/**
 * The seam between slow strategic judgement and fast exact tactics: the
 * decision model proposes a posture, a short rollout from the current board
 * verifies it, and the incumbent stays unless something is measurably better.
 * A model that is down or unsure can therefore never make the game worse.
 */
async function advisePosture(args: {
  board: Board;
  moveNo: number;
  current: Posture;
  provider: unknown;
  minConfidence: number;
  tolerance: number;
}): Promise<PostureAdvice> {
  const { board, moveNo, current, provider, minConfidence, tolerance } = args;
  const rolloutStarted = Date.now();
  const scores: Record<Posture, number> = { app: 0, space: 0, tempo: 0 };

  const rollout = (async () => {
    for (let i = 0; i < POSTURES.length; i += 1) {
      const posture = POSTURES[i];
      let total = 0;
      for (let k = 0; k < 2; k += 1) {
        total += rolloutScore(
          board,
          POSTURE_WEIGHTS[posture],
          60,
          moveNo * 31 + i * 977 + k * 7,
        );
      }
      scores[posture] = Math.round(total / 2);
    }
  })();

  const instructions =
    "Choose the evaluation posture that should guide the search engine for the next stretch of this 2048 game.";
  const criteria: Record<string, string> = {};
  for (const posture of POSTURES) criteria[posture] = POSTURE_TEXT[posture];
  const state = postureState(board, moveNo, current);

  // One object instead of five locals: TypeScript cannot see assignments made
  // inside the async closure, so it would narrow the locals to null here.
  const model: {
    pick: Posture | null;
    confidence: number | null;
    error: string | null;
    ms: number;
    safety: Safety | null;
  } = { pick: null, confidence: null, error: null, ms: 0, safety: null };

  const ask = (async () => {
    const started = Date.now();
    try {
      const { json } = await askEngine(provider, state, {
        posture: { type: "choice", instructions, criteria },
        safety: {
          type: "score",
          instructions: "How safe is this 2048 position for the player?",
          criteria: ["critical", "tight", "ok", "good", "safe"],
        },
      });
      model.ms = Date.now() - started;
      const answer = json.answers?.posture;
      if (answer && isPosture(answer.choice)) model.pick = answer.choice;
      if (answer && typeof answer.confidence === "number") {
        model.confidence = answer.confidence;
      }
      const graded = json.answers?.safety;
      if (graded && typeof graded.score === "number") {
        const index = String(Math.round(graded.score));
        model.safety = {
          score: graded.score,
          label:
            graded.legend && typeof graded.legend[index] === "string"
              ? graded.legend[index]
              : "",
          probabilities: graded.probabilities || {},
          confidence:
            typeof graded.confidence === "number" ? graded.confidence : 0,
        };
      }
    } catch (error) {
      model.ms = Date.now() - started;
      model.error = error instanceof Error ? error.message : String(error);
    }
  })();

  await Promise.all([rollout, ask]);
  const rolloutMs = Date.now() - rolloutStarted;

  const { pick: modelPick, confidence: modelConfidence } = model;
  const { error: modelError, safety } = model;

  const ranked = POSTURES.slice().sort((a, b) => scores[b] - scores[a]);
  const best = ranked[0];
  let posture = current;
  let source: SearchAudit["source"] = "incumbent";
  let note = "";

  if (scores[best] > scores[current]) {
    posture = best;
    source = "rollout";
    note =
      "rollout switched to " +
      best +
      " (" +
      scores[best] +
      " vs " +
      scores[current] +
      ")";
  } else {
    note = "rollout kept " + current + " (best score " + scores[best] + ")";
  }

  if (
    modelPick !== null &&
    modelConfidence !== null &&
    modelConfidence >= minConfidence
  ) {
    if (scores[modelPick] >= scores[best] * (1 - tolerance)) {
      note +=
        " · model proposed " +
        modelPick +
        " (confidence " +
        modelConfidence.toFixed(2) +
        "), accepted";
      posture = modelPick;
      source = "model";
    } else {
      note +=
        " · model proposed " +
        modelPick +
        " (confidence " +
        modelConfidence.toFixed(2) +
        ") but its rollout " +
        scores[modelPick] +
        " trailed " +
        scores[best] +
        ", rejected";
    }
  } else if (modelError !== null) {
    note +=
      " · model unavailable, search only (" + modelError.slice(0, 120) + ")";
  } else if (modelPick !== null) {
    note +=
      " · model confidence " +
      modelConfidence +
      " below " +
      minConfidence +
      ", ignored";
  }

  return {
    posture,
    audit: {
      moveNo,
      postureBefore: current,
      posture,
      source,
      modelPick,
      modelConfidence,
      modelError,
      modelMs: model.ms,
      rolloutMs,
      scores,
      safety,
      note,
    },
    prompt: { state, instructions, criteria },
    safety,
  };
}

export default async function handler(
  request: NextApiRequest,
  response: NextApiResponse,
) {
  response.setHeader("Cache-Control", "no-store");

  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return response.status(405).json({ error: "method not allowed" });
  }

  const body = (request.body || {}) as Record<string, unknown>;
  if (!isBoard(body.board)) {
    return response
      .status(400)
      .json({ error: "board must be a 4x4 array of numbers" });
  }

  const board = body.board as Board;
  const legal = legalMoves(board);
  if (legal.length === 0) {
    return response.status(200).json({ gameOver: true, legal: [] });
  }

  const mode: Mode = MODES.includes(body.mode as Mode)
    ? (body.mode as Mode)
    : "hinted";
  const exclude = Array.isArray(body.exclude)
    ? body.exclude.map(asDir).filter((dir): dir is Dir => dir !== null)
    : [];

  const provider = isProviderId(body.provider)
    ? body.provider
    : defaultProviderId();
  const engine = resolveEngine(provider);
  const engineView = {
    id: engine.id,
    label: engine.label,
    model: engine.model,
    transport: engine.transport,
  };

  const legalDirs = legal
    .map((move) => move.dir)
    .filter((dir) => !exclude.includes(dir));
  if (legalDirs.length === 0) {
    return response
      .status(409)
      .json({ error: "no legal move left after exclusions" });
  }

  // ---------------------------------------------------------------- search
  if (mode === "search") {
    const started = Date.now();
    const postureIn = isPosture(body.posture) ? body.posture : "app";
    const depth = Math.max(
      1,
      Math.min(8, Math.round(envNumber("AI_SEARCH_DEPTH", 6))),
    );
    const budget = envNumber("AI_SEARCH_BUDGET", 1000000);
    const cprob = envNumber("AI_SEARCH_CPROB", 0.0001);
    // Default 0: the corrected engine plays better without the hand-set
    // posture layer (A/B: 24 ms/move, 146k & 135k vs 49 ms/move, 79k & 133k).
    const adviseEvery = Math.round(envNumber("AI_SEARCH_ADVISE_EVERY", 0));
    const minConfidence = envNumber("AI_SEARCH_MIN_CONF", 0.25);
    const tolerance = envNumber("AI_SEARCH_ROLLOUT_TOL", 0.05);
    const moveNo = numberOr(body.moves, 0);

    let posture = postureIn;
    let audit: SearchAudit | null = null;
    let promptView: PostureAdvice["prompt"] | null = null;
    let safety: Safety | null = null;

    if (adviseEvery > 0 && moveNo > 0 && moveNo % adviseEvery === 0) {
      const advice = await advisePosture({
        board,
        moveNo,
        current: postureIn,
        provider,
        minConfidence,
        tolerance,
      });
      posture = advice.posture;
      audit = advice.audit;
      promptView = advice.prompt;
      safety = advice.safety;
    }

    const search = createSearch({
      depth,
      weights: POSTURE_WEIGHTS[posture],
      budget,
      cprob,
    });
    const ranked = search.rank(board, exclude);
    if (ranked.length === 0) {
      return response
        .status(409)
        .json({ error: "no legal move left after exclusions" });
    }
    const best = ranked[0];
    const latencyMs = Date.now() - started;

    return response.status(200).json({
      gameOver: false,
      skipped: false,
      fallback: false,
      mode: "search",
      model: engine.model,
      engine: engineView,
      move: {
        choice: best.dir,
        plan: best.dir,
        probabilities: shares(ranked),
        confidence: 1,
      },
      search: {
        posture,
        postureBefore: postureIn,
        depth,
        budget,
        adviseEvery,
        ranked: ranked.map((entry) => ({
          dir: entry.dir,
          value: Math.round(entry.value),
          gained: entry.gained,
        })),
        audit,
        ms: latencyMs,
      },
      outlook: safety,
      legal: ranked.map((entry) => entry.dir),
      candidates: ranked.map((entry) => entry.dir),
      candidateDirs: ranked.map((entry) => entry.dir),
      prompt: promptView,
      latencyMs,
      usage: null,
      endpoint: engine.endpoint,
    });
  }

  // ------------------------------------------------------------ model modes
  const prompt = buildMovePrompt(
    board,
    numberOr(body.score, 0),
    numberOr(body.moves, 0),
    mode,
    exclude,
  );

  if (prompt.candidates.length === 0) {
    return response
      .status(409)
      .json({ error: "no legal move left after exclusions" });
  }

  const candidateIds = prompt.candidates.map((candidate) => candidate.id);
  const dirs = firstDirs(prompt.candidates);

  const publicPrompt = {
    state: prompt.state,
    instructions: prompt.instructions,
    criteria: prompt.criteria,
  };

  // A single direction needs no model call; report it honestly.
  if (dirs.length === 1) {
    return response.status(200).json({
      gameOver: false,
      skipped: true,
      fallback: false,
      model: engine.model + " (not called: one legal move)",
      engine: engineView,
      move: {
        choice: dirs[0],
        plan: dirs[0],
        probabilities: { [dirs[0]]: 1 },
        confidence: 1,
      },
      outlook: null,
      legal: prompt.legal,
      candidates: candidateIds,
      candidateDirs: dirs,
      plans: [],
      prompt: publicPrompt,
      latencyMs: 0,
      usage: null,
      endpoint: engine.endpoint,
    });
  }

  try {
    const { json, latencyMs } = await askEngine(provider, prompt.state, {
      move: {
        type: "choice",
        instructions: prompt.instructions,
        criteria: prompt.criteria,
      },
      outlook: {
        type: "score",
        instructions: "How good is this 2048 position for the player?",
        criteria: ["losing", "weak", "ok", "strong", "winning"],
      },
    });

    const moveAnswer = json.answers && json.answers.move;
    if (!moveAnswer || typeof moveAnswer.choice !== "string") {
      throw new Error(engine.label + " returned no choice");
    }

    const probabilities =
      moveAnswer.probabilities && typeof moveAnswer.probabilities === "object"
        ? (moveAnswer.probabilities as Record<string, number>)
        : {};

    // The model may answer with a candidate id ("left+up"), a bare direction
    // ("left"), or something unknown. Resolve in that order and flag the
    // fallback instead of silently playing an unrequested move.
    const answer = moveAnswer.choice;
    let chosen =
      prompt.candidates.find((candidate) => candidate.id === answer) ?? null;
    let fallback = false;

    if (!chosen) {
      const sameDirection = prompt.candidates.filter(
        (candidate) => candidate.dir === answer,
      );
      if (sameDirection.length > 0) {
        chosen = sameDirection.sort(
          (a, b) =>
            probabilityOf(probabilities, b.id) -
            probabilityOf(probabilities, a.id),
        )[0];
      }
    }

    if (!chosen) {
      fallback = true;
      chosen = prompt.candidates
        .slice()
        .sort(
          (a, b) =>
            probabilityOf(probabilities, b.id) -
            probabilityOf(probabilities, a.id),
        )[0];
    }

    const outlookAnswer = json.answers && json.answers.outlook;
    const outlook =
      outlookAnswer && typeof outlookAnswer.score === "number"
        ? {
            score: outlookAnswer.score,
            label:
              (outlookAnswer.legend &&
                outlookAnswer.legend[
                  String(Math.round(outlookAnswer.score))
                ]) ||
              "",
            probabilities: outlookAnswer.probabilities || {},
            confidence:
              typeof outlookAnswer.confidence === "number"
                ? outlookAnswer.confidence
                : 0,
          }
        : null;

    return response.status(200).json({
      gameOver: false,
      skipped: false,
      fallback,
      model: json.model || engine.model,
      engine: { ...engineView, model: json.model || engine.model },
      move: {
        choice: chosen.dir,
        plan: chosen.id,
        probabilities: byDirection(probabilities, prompt.candidates),
        confidence:
          typeof moveAnswer.confidence === "number" ? moveAnswer.confidence : 0,
      },
      plans: prompt.candidates.map((candidate) => ({
        id: candidate.id,
        dir: candidate.dir,
        probability: probabilityOf(probabilities, candidate.id),
      })),
      outlook,
      legal: prompt.legal,
      candidates: candidateIds,
      candidateDirs: dirs,
      prompt: publicPrompt,
      latencyMs,
      usage: json.usage || null,
      endpoint: engine.endpoint,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return response.status(502).json({
      error: message,
      hint: engine.hint,
      provider: engine.id,
    });
  }
}
