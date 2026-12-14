/**
 * Decision-engine abstraction.
 *
 * Both backends speak the same wire protocol:
 *   POST {endpoint}/v1/systemone  { model, state, questions }
 *     -> { answers, usage }
 *
 * jevos (feder-cr/jev) speaks it natively. ollama >= 0.40 exposes the same
 * route for decision models such as clef-flash:9b and clef:27b, and the
 * StartLux-Decision server (startlux-decide serve, GGUF on llama.cpp) serves
 * the same TypeSafe format. Switching engines therefore only changes the
 * endpoint and the model id - the prompts stay untouched.
 *
 * jevapi is the hosted Jev API. It speaks the same wire protocol, but its
 * base URL and bearer token have no sensible default, so both are left empty
 * on purpose: whoever runs the deployment supplies them in .env.
 *
 * A hosted endpoint may also be geo-fenced (api.typesafe.ai answers HTTP 451
 * outside its allowed regions). Node's global fetch ignores HTTPS_PROXY, so
 * the hosted engine honours JEV_API_PROXY and tunnels through it explicitly.
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

export type ProviderId =
  | "jevos"
  | "ollama"
  | "ollama27b"
  | "startlux"
  | "startlux27b"
  | "aixdecision"
  | "clef2"
  | "jevapi";

export type EngineConfig = {
  id: ProviderId;
  label: string;
  endpoint: string;
  model: string;
  /** Where the model runs, for the UI. */
  transport: "cpu" | "gpu" | "cloud";
  /** One-line fix shown when the engine is unreachable. */
  hint: string;
};

export type EngineHealth = {
  ok: boolean;
  provider: ProviderId;
  label: string;
  endpoint: string;
  model?: string;
  transport: "cpu" | "gpu" | "cloud";
  latencyMs?: number;
  error?: string;
  hint?: string;
};

export type SystemOneResponse = {
  model?: string;
  answers?: Record<string, any>;
  usage?: { input_tokens?: number; output_tokens?: number };
};

export const PROVIDERS: ProviderId[] = [
  "jevos",
  "ollama",
  "ollama27b",
  "startlux",
  "startlux27b",
  "aixdecision",
  "clef2",
  "jevapi",
];

/** Shown whenever the hosted API is missing its operator-supplied settings. */
const JEV_API_HINT =
  "Set JEV_API_URL and JEV_API_KEY in .env, then restart the app (see .env.example)";

const DEFAULTS = {
  jevos: {
    url: "http://127.0.0.1:8017",
    model: "jev-latest",
    label: "jevos",
    transport: "cpu" as const,
    hint: "Start jevos: bash deploy/start.sh (or ./jev serve --threads 4)",
  },
  ollama: {
    url: "http://127.0.0.1:11434",
    model: "clef-flash:9b",
    label: "ollama",
    transport: "gpu" as const,
    hint: "Start ollama and pull the model: ollama pull clef-flash:9b",
  },
  ollama27b: {
    // Same daemon as ollama, a different decision model: clef:27b is 27B
    // Q4_K_M (~18 GB), so on 4x A2 it needs the layers spread over several
    // GPUs (deploy/ollama-gpu.sh) instead of a single card.
    url: "http://127.0.0.1:11434",
    model: "clef:27b",
    label: "ollama-27b",
    transport: "gpu" as const,
    hint: "ollama pull clef:27b, then spread it over the GPUs: bash deploy/ollama-gpu.sh apply",
  },
  startlux: {
    // startlux-decide serve fronts llama-server: 8081 is the decision API,
    // 8018 is the raw llama-server it reads probabilities from.
    url: "http://127.0.0.1:8081",
    model: "StartLux-Decision-v1.1-9B-Instant",
    label: "startlux",
    transport: "gpu" as const,
    hint: "Start the StartLux server: startlux-decide serve --model <folder> --backend llamacpp --llamacpp-url http://127.0.0.1:8018 --port 8081",
  },
  startlux27b: {
    // The 27B build runs side by side with the 9B one: llama-server on 8019,
    // decision API on 8082. Both stay resident (deploy/startlux-both.sh).
    url: "http://127.0.0.1:8082",
    model: "StartLux-Decision-v1.1-27B-Instant",
    label: "startlux-27b",
    transport: "gpu" as const,
    hint: "Start both models: bash deploy/startlux-both.sh (27B decision API on 8082)",
  },
  aixdecision: {
    // aiXcoder's 4B decision model (Qwen3.5-4B base, BF16) served by the
    // project's own runtime: POST /v1/decisions with an evidence input and a
    // list of typed questions, answered as an array. lib/engine.ts translates
    // between that schema and the /v1/systemone shape the app uses.
    url: "http://127.0.0.1:8090",
    model: "aiXdecision-261115",
    label: "aixdecision",
    transport: "gpu" as const,
    hint: "Start the container on the GPU host: bash deploy/aixdecision.sh start (then forward port 8090, see .env.example)",
  },
  clef2: {
    // Clef-2 (py-model Q4_K_M, joint decision head) on the patched llama.cpp
    // runtime. Same decision protocol as aiXdecision but a different schema:
    // questions is an object keyed by name, choice carries a criteria map and
    // score carries a level array; /v1/decisions answers probabilities only.
    url: "http://127.0.0.1:8091",
    model: "clef-2",
    label: "clef-2",
    transport: "gpu" as const,
    hint: "Start Clef-2 on the GPU host: cd /data/home/laurence/clef2 && ./scripts/start_s1.sh (port 8091)",
  },
  jevapi: {
    // Hosted Jev API. No default URL and no default key: the operator of this
    // deployment sets JEV_API_URL + JEV_API_KEY in .env. An empty endpoint
    // keeps the engine visible in the picker while health reports why it is
    // not usable yet.
    url: "",
    model: "jev-latest",
    label: "jev-api",
    transport: "cloud" as const,
    hint: JEV_API_HINT,
  },
};

const ENV_KEYS: Record<ProviderId, { url: string; model: string }> = {
  jevos: { url: "JEVOS_URL", model: "JEVOS_MODEL" },
  ollama: { url: "OLLAMA_URL", model: "OLLAMA_MODEL" },
  ollama27b: { url: "OLLAMA27_URL", model: "OLLAMA27_MODEL" },
  startlux: { url: "STARTLUX_URL", model: "STARTLUX_MODEL" },
  startlux27b: { url: "STARTLUX27_URL", model: "STARTLUX27_MODEL" },
  aixdecision: { url: "AIXDECISION_URL", model: "AIXDECISION_MODEL" },
  clef2: { url: "CLEF2_URL", model: "CLEF2_MODEL" },
  jevapi: { url: "JEV_API_URL", model: "JEV_API_MODEL" },
};

/** Decision route. Hosted deployments occasionally mount it elsewhere. */
function decisionPath(id: ProviderId): string {
  if (id === "aixdecision") return env("AIXDECISION_PATH") || "/v1/decisions";
  if (id === "clef2") return env("CLEF2_PATH") || "/v1/decisions";
  if (id === "jevapi") return env("JEV_API_PATH") || "/v1/systemone";
  return "/v1/systemone";
}

/** Bearer auth for the hosted API. The key is read per request and never
 * stored on EngineConfig, so no API response can echo it back. */
function authHeaders(id: ProviderId): Record<string, string> {
  if (id !== "jevapi") return {};
  const key = env("JEV_API_KEY");
  return key ? { Authorization: "Bearer " + key } : {};
}

function jevApiConfigured(): boolean {
  return Boolean(env("JEV_API_URL") && env("JEV_API_KEY"));
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

type CloudResult = { status: number; ok: boolean; text: string; json: unknown };

/** Egress proxy for the hosted engine. Node's fetch ignores these vars. */
function jevApiProxy(): string | undefined {
  return env("JEV_API_PROXY") || env("HTTPS_PROXY") || env("https_proxy");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * An https.Agent that opens a CONNECT tunnel through an HTTP proxy and then
 * runs TLS inside it. Kept dependency-free on purpose: the proxy is an
 * optional deployment detail, not a runtime requirement of the app.
 */
function tunnelAgent(proxy: string): https.Agent {
  const url = new URL(proxy);
  const proxyPort = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const agent = new https.Agent({ keepAlive: false }) as https.Agent & {
    createConnection?: unknown;
  };
  agent.createConnection = (
    options: { host?: string; port?: number | string; servername?: string },
    callback: (error: Error | null, socket?: tls.TLSSocket) => void,
  ) => {
    const target = options.host + ":" + (Number(options.port) || 443);
    const headers: Record<string, string> = { Host: target };
    if (url.username || url.password) {
      const credentials =
        decodeURIComponent(url.username) +
        ":" +
        decodeURIComponent(url.password);
      headers["Proxy-Authorization"] =
        "Basic " + Buffer.from(credentials).toString("base64");
    }
    const connect = http.request({
      host: url.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: target,
      headers,
    });
    connect.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        callback(
          new Error("proxy CONNECT failed: HTTP " + response.statusCode),
        );
        return;
      }
      // SNI cannot carry an IP address; local/plain hosts omit it.
      const servername = options.servername || options.host || "";
      const secured = tls.connect({
        socket,
        servername: net.isIP(servername) ? undefined : servername,
      });
      secured.once("secureConnect", () => callback(null, secured));
      secured.once("error", (error: Error) => callback(error));
    });
    connect.once("error", (error: Error) => callback(error));
    connect.end();
    return undefined;
  };
  return agent;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A recycled SSH tunnel / proxy closes the pooled socket; undici surfaces it as
 * a TypeError ("fetch failed") or an ECONNRESET-style cause. The retry opens a
 * fresh connection, which is exactly what recovers. Timeouts are NOT retried:
 * the model may simply be slow, and a second 60 s wait would double the stall.
 */
export function isTransientNetworkError(error: unknown): boolean {
  // Duck-typed on purpose: errors raised in another realm (jest's vm context,
  // worker threads) fail `instanceof Error` while being perfectly good errors.
  if (!error || typeof error !== "object") return false;
  const err = error as {
    name?: string;
    message?: string;
    cause?: { code?: string; message?: string };
  };
  const name = err.name ?? "";
  if (name === "AbortError" || name === "TimeoutError") return false;
  const message = [err.message, err.cause?.code, err.cause?.message]
    .filter(Boolean)
    .join(" ");
  // undici reports a dropped socket as TypeError("fetch failed") + UND_ERR_SOCKET.
  if (
    name === "TypeError" &&
    /fetch failed|socket|other side closed|UND_ERR/i.test(message)
  ) {
    return true;
  }
  return /ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR|other side closed|fetch failed/i.test(
    message,
  );
}

/**
 * One HTTP call to the hosted API. Uses the plain global fetch unless an egress
 * proxy is configured; then it tunnels through the proxy with node:https.
 */
async function cloudRequest(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs: number;
  },
): Promise<CloudResult> {
  const target = new URL(url);
  // Plain-HTTP endpoints (local test servers, dev gateways) never need the
  // egress proxy; it exists for geo-fenced HTTPS hosts.
  const proxy = target.protocol === "https:" ? jevApiProxy() : undefined;
  if (!proxy) {
    const response = await fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      cache: "no-store",
      signal: AbortSignal.timeout(init.timeoutMs),
    });
    const text = await response.text().catch(() => "");
    return {
      status: response.status,
      ok: response.ok,
      text,
      json: parseJson(text),
    };
  }

  return await new Promise<CloudResult>((resolve, reject) => {
    const headers: Record<string, string> = { ...(init.headers || {}) };
    if (init.body)
      headers["Content-Length"] = String(Buffer.byteLength(init.body));
    const request = https.request(
      {
        host: target.hostname,
        port: Number(target.port) || 443,
        path: target.pathname + target.search,
        method: init.method || "GET",
        headers,
        agent: tunnelAgent(proxy),
        timeout: init.timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = response.statusCode || 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            text,
            json: parseJson(text),
          });
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("timed out after " + init.timeoutMs + " ms"));
    });
    request.on("error", (error: Error) => reject(error));
    if (init.body) request.write(init.body);
    request.end();
  });
}

export function isProviderId(value: unknown): value is ProviderId {
  return (
    value === "jevos" ||
    value === "ollama" ||
    value === "ollama27b" ||
    value === "startlux" ||
    value === "startlux27b" ||
    value === "aixdecision" ||
    value === "clef2" ||
    value === "jevapi"
  );
}

/** AI_PROVIDER picks the server-side default; anything unknown means jevos. */
export function defaultProviderId(): ProviderId {
  const configured = (env("AI_PROVIDER") || "").toLowerCase();
  return isProviderId(configured) ? configured : "jevos";
}

export function resolveEngine(provider?: unknown): EngineConfig {
  const id: ProviderId = isProviderId(provider)
    ? provider
    : defaultProviderId();
  const fallback = DEFAULTS[id];
  const keys = ENV_KEYS[id];
  const endpoint = (env(keys.url) || fallback.url).replace(/\/+$/, "");

  return {
    id,
    label: fallback.label,
    endpoint,
    model: env(keys.model) || fallback.model,
    transport: fallback.transport,
    hint:
      id === "jevapi" && (!endpoint || !env("JEV_API_KEY"))
        ? JEV_API_HINT
        : fallback.hint,
  };
}

export function engineList(): EngineConfig[] {
  return PROVIDERS.map((provider) => resolveEngine(provider));
}

/**
 * aiXdecision speaks its own protocol:
 *   POST {endpoint}/v1/decisions
 *     { model, input: <evidence text>, questions: [ {type,name,instructions,...} ] }
 *     -> { model, answers: [ {type,name,...} ] }
 *
 * The app's questions are a name -> {type, instructions, criteria} map, and
 * every consumer reads answers as a map keyed by question name. The two
 * adapters below translate in both directions, so move.ts and the UI stay
 * unchanged: a "choice" carries its candidates (id -> description) and a
 * "score" carries its levels (label list).
 */
type AixQuestion = {
  type: "predicate" | "choice" | "score";
  name: string;
  instructions: string;
  choices?: { value: string; description?: string }[];
  levels?: { label: string; description?: string }[];
};

type AixRequest = {
  body: Record<string, unknown>;
  /** Score levels per question name, needed to label the answer. */
  levels: Record<string, string[]>;
};

function toAixRequest(
  model: string,
  state: string,
  questions: Record<string, unknown>,
): AixRequest {
  const list: AixQuestion[] = [];
  const levels: Record<string, string[]> = {};

  for (const [name, raw] of Object.entries(questions)) {
    const question = (raw || {}) as Record<string, unknown>;
    const instructions =
      typeof question.instructions === "string" ? question.instructions : "";
    const type = question.type;
    const criteria = question.criteria;

    if (type === "choice") {
      const choices =
        criteria && typeof criteria === "object" && !Array.isArray(criteria)
          ? Object.entries(criteria as Record<string, unknown>).map(
              ([value, description]) => ({
                value,
                description:
                  typeof description === "string" ? description : undefined,
              }),
            )
          : [];
      list.push({ type: "choice", name, instructions, choices });
    } else if (type === "score") {
      const labels = Array.isArray(criteria)
        ? criteria.map((label) => String(label))
        : [];
      levels[name] = labels;
      list.push({
        type: "score",
        name,
        instructions,
        levels: labels.map((label) => ({ label })),
      });
    } else {
      list.push({ type: "predicate", name, instructions });
    }
  }

  return { body: { model, input: state, questions: list }, levels };
}

function fromAixResponse(
  raw: unknown,
  levels: Record<string, string[]>,
): SystemOneResponse {
  const payload = (raw || {}) as {
    model?: string;
    answers?: unknown;
    usage?: SystemOneResponse["usage"];
  };
  const answers: Record<string, any> = {};

  for (const entry of Array.isArray(payload.answers) ? payload.answers : []) {
    const answer = (entry || {}) as Record<string, any>;
    if (typeof answer.name !== "string") continue;

    if (answer.type === "choice") {
      const probabilities: Record<string, number> = {};
      for (const item of Array.isArray(answer.probabilities)
        ? answer.probabilities
        : []) {
        probabilities[String(item.value)] = item.probability;
      }
      answers[answer.name] = {
        choice: answer.choice,
        confidence: answer.confidence,
        probabilities,
      };
    } else if (answer.type === "score") {
      const labels = levels[answer.name] ?? [];
      const probabilities: Record<string, number> = {};
      const legend: Record<string, string> = {};
      for (const item of Array.isArray(answer.probabilities)
        ? answer.probabilities
        : []) {
        const label =
          typeof item.label === "string"
            ? item.label
            : labels[item.value] ?? String(item.value);
        legend[String(item.value)] = label;
        probabilities[label] = item.probability;
      }
      answers[answer.name] = {
        score: answer.score,
        confidence: answer.confidence,
        probabilities,
        legend,
      };
    } else {
      answers[answer.name] = { probability: answer.probability };
    }
  }

  return { model: payload.model, answers, usage: payload.usage };
}

/**
 * Clef-2 speaks the System-1 decision protocol of the patched llama.cpp
 * runtime: POST {endpoint}/v1/decisions with an evidence string and an object
 * of typed questions. Differences from aiXdecision that this adapter hides:
 *   - questions is an OBJECT keyed by name (not an array),
 *   - "choice" carries a criteria map (key -> description, >= 2),
 *   - "score" carries a level array (2..10) and answers with an index plus a
 *     0..n-1 legend,
 *   - a boolean question is called "noul" and answers with {noul: p},
 *   - answers come back as an object keyed by question name.
 */
type Clef2Question = {
  type: "noul" | "choice" | "score";
  instructions: string;
  criteria?: Record<string, string> | string[];
};

function toClef2Request(
  model: string,
  state: string,
  questions: Record<string, unknown>,
): { body: Record<string, unknown> } {
  const out: Record<string, Clef2Question> = {};

  for (const [name, raw] of Object.entries(questions)) {
    const question = (raw || {}) as Record<string, unknown>;
    const instructions =
      typeof question.instructions === "string" ? question.instructions : "";
    const criteria = question.criteria;

    if (question.type === "choice") {
      const map: Record<string, string> = {};
      if (
        criteria &&
        typeof criteria === "object" &&
        !Array.isArray(criteria)
      ) {
        for (const [key, value] of Object.entries(
          criteria as Record<string, unknown>,
        )) {
          map[key] = typeof value === "string" && value ? value : key;
        }
      }
      out[name] = { type: "choice", instructions, criteria: map };
    } else if (question.type === "score") {
      const levels = Array.isArray(criteria)
        ? criteria.map((label) => String(label))
        : [];
      out[name] = { type: "score", instructions, criteria: levels };
    } else {
      out[name] = { type: "noul", instructions };
    }
  }

  return { body: { model, state, questions: out } };
}

function fromClef2Response(raw: unknown): SystemOneResponse {
  const payload = (raw || {}) as {
    model?: string;
    answers?: Record<string, any>;
    usage?: SystemOneResponse["usage"];
  };
  const answers: Record<string, any> = {};
  const incoming = payload.answers;

  if (incoming && typeof incoming === "object") {
    for (const [name, value] of Object.entries(incoming)) {
      const answer = (value || {}) as Record<string, any>;

      if (answer.type === "choice") {
        const probabilities: Record<string, number> = {};
        if (answer.probabilities && typeof answer.probabilities === "object") {
          for (const [key, probability] of Object.entries(
            answer.probabilities as Record<string, unknown>,
          )) {
            probabilities[key] = Number(probability);
          }
        }
        answers[name] = {
          choice: answer.choice,
          confidence: answer.confidence,
          probabilities,
        };
      } else if (answer.type === "score") {
        // Clef-2 answers with a level index and a legend index -> label; the
        // app reads legend by rounded index and probabilities by label.
        const legend: Record<string, string> = {};
        if (answer.legend && typeof answer.legend === "object") {
          for (const [key, label] of Object.entries(
            answer.legend as Record<string, unknown>,
          )) {
            legend[key] = String(label);
          }
        }
        const probabilities: Record<string, number> = {};
        if (answer.probabilities && typeof answer.probabilities === "object") {
          for (const [key, probability] of Object.entries(
            answer.probabilities as Record<string, unknown>,
          )) {
            probabilities[legend[key] ?? key] = Number(probability);
          }
        }
        answers[name] = {
          score: answer.score,
          confidence: answer.confidence,
          probabilities,
          legend,
        };
      } else if (typeof answer.noul === "number") {
        answers[name] = { probability: answer.noul };
      }
    }
  }

  return { model: payload.model, answers, usage: payload.usage };
}

function failure(
  engine: EngineConfig,
  started: number,
  error: string,
  hint = engine.hint,
): EngineHealth {
  return {
    ok: false,
    provider: engine.id,
    label: engine.label,
    endpoint: engine.endpoint,
    transport: engine.transport,
    latencyMs: Date.now() - started,
    error,
    hint,
  };
}

export async function engineHealth(provider?: unknown): Promise<EngineHealth> {
  const engine = resolveEngine(provider);
  const started = Date.now();

  try {
    if (engine.id === "jevos") {
      const response = await fetch(engine.endpoint + "/health", {
        cache: "no-store",
        signal: AbortSignal.timeout(3000),
      });
      const latencyMs = Date.now() - started;
      if (!response.ok) {
        return failure(engine, started, "HTTP " + response.status);
      }
      const json = await response.json().catch(() => null);
      return {
        ok: true,
        provider: engine.id,
        label: engine.label,
        endpoint: engine.endpoint,
        transport: engine.transport,
        latencyMs,
        model:
          json && typeof json.model === "string" ? json.model : engine.model,
      };
    }

    if (engine.id === "jevapi") {
      if (!engine.endpoint) {
        return failure(
          engine,
          started,
          "JEV_API_URL is not configured",
          JEV_API_HINT,
        );
      }
      if (!jevApiConfigured()) {
        return failure(
          engine,
          started,
          "JEV_API_KEY is not configured",
          JEV_API_HINT,
        );
      }

      // Hosted APIs rarely expose /health. Probe it when present, but treat
      // 404/405 as "the host answered, there is just no health route".
      const probe = await cloudRequest(
        engine.endpoint + (env("JEV_API_HEALTH_PATH") || "/health"),
        { headers: authHeaders("jevapi"), timeoutMs: 8000 },
      );
      const latencyMs = Date.now() - started;

      if (probe.status === 451) {
        return failure(
          engine,
          started,
          "blocked in this region (HTTP 451)",
          "Set JEV_API_PROXY=http://host:port (.env) so this host can egress elsewhere, or point JEV_API_URL at a reachable gateway",
        );
      }
      if (probe.status === 401 || probe.status === 403) {
        return failure(
          engine,
          started,
          "JEV_API_KEY was rejected (HTTP " + probe.status + ")",
          "Check JEV_API_KEY in .env",
        );
      }
      if (probe.status === 404 || probe.status === 405) {
        return {
          ok: true,
          provider: engine.id,
          label: engine.label,
          endpoint: engine.endpoint,
          transport: engine.transport,
          latencyMs,
          model: engine.model,
        };
      }
      if (!probe.ok) {
        return failure(engine, started, "HTTP " + probe.status);
      }

      const json = probe.json as { model?: string; status?: string } | null;
      return {
        ok: true,
        provider: engine.id,
        label: engine.label,
        endpoint: engine.endpoint,
        transport: engine.transport,
        latencyMs,
        model: json?.model || engine.model,
      };
    }

    if (engine.id === "aixdecision" || engine.id === "clef2") {
      // Both services answer GET /health with {"status":"ok",...} once the
      // weights are loaded; 503 while the backend is still warming up.
      // One retry: a tunnel recycle must not paint the header red for 20 s.
      let response: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          response = await fetch(engine.endpoint + "/health", {
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
          });
          break;
        } catch (error) {
          if (!isTransientNetworkError(error) || attempt === 1) throw error;
          await sleep(400);
        }
      }
      if (!response)
        throw new Error(engine.label + " health probe returned nothing");
      const latencyMs = Date.now() - started;
      const json = (await response.json().catch(() => null)) as {
        status?: string;
        model?: string;
        backend?: string;
      } | null;
      if (!response.ok || !json || json.status !== "ok") {
        return failure(
          engine,
          started,
          engine.label + " health is not ok (HTTP " + response.status + ")",
        );
      }
      return {
        ok: true,
        provider: engine.id,
        label: engine.label,
        endpoint: engine.endpoint,
        transport: engine.transport,
        latencyMs,
        model: json.model || engine.model,
      };
    }

    if (engine.id === "startlux" || engine.id === "startlux27b") {
      // startlux-decide answers GET /health with {"status":"ok","model":...}.
      const response = await fetch(engine.endpoint + "/health", {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        return failure(engine, started, "HTTP " + response.status);
      }
      const json = (await response.json().catch(() => null)) as {
        status?: string;
        model?: string;
        kind?: string;
      } | null;
      if (!json || json.status !== "ok") {
        return failure(engine, started, "startlux health is not ok");
      }
      return {
        ok: true,
        provider: engine.id,
        label: engine.label,
        endpoint: engine.endpoint,
        transport: engine.transport,
        latencyMs: Date.now() - started,
        model: json.model || engine.model,
      };
    }

    // ollama + ollama27b: /api/version proves the daemon is up, /api/tags
    // proves the decision model is actually pulled (otherwise every move
    // would 404). Both engines talk to the same daemon by default.
    const version = await fetch(engine.endpoint + "/api/version", {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!version.ok) {
      return failure(engine, started, "HTTP " + version.status);
    }

    const tags = await fetch(engine.endpoint + "/api/tags", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    const listing = await tags.json().catch(() => null);
    const names: string[] = Array.isArray(listing?.models)
      ? listing.models
          .map((entry: any) => entry?.name || entry?.model)
          .filter((name: unknown): name is string => typeof name === "string")
      : [];

    if (names.length === 0) {
      return failure(
        engine,
        started,
        "ollama is running but has no models",
        "ollama pull " + engine.model,
      );
    }
    if (!names.includes(engine.model)) {
      return failure(
        engine,
        started,
        "ollama is running but " + engine.model + " is not pulled",
        "ollama pull " + engine.model,
      );
    }

    return {
      ok: true,
      provider: engine.id,
      label: engine.label,
      endpoint: engine.endpoint,
      transport: engine.transport,
      latencyMs: Date.now() - started,
      model: engine.model,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure(engine, started, message);
  }
}

export type EngineAnswer = {
  json: SystemOneResponse;
  latencyMs: number;
  endpoint: string;
  engine: EngineConfig;
};

export async function askEngine(
  provider: unknown,
  state: string,
  questions: Record<string, unknown>,
): Promise<EngineAnswer> {
  const engine = resolveEngine(provider);
  const started = Date.now();

  if (engine.id === "jevapi") {
    if (!engine.endpoint) {
      throw new Error(
        "JEV_API_URL is not configured (set it in .env and restart the app)",
      );
    }
    if (!env("JEV_API_KEY")) {
      throw new Error(
        "JEV_API_KEY is not configured (set it in .env and restart the app)",
      );
    }
  }

  const aix =
    engine.id === "aixdecision"
      ? toAixRequest(engine.model, state, questions)
      : null;
  const clef2 =
    engine.id === "clef2"
      ? toClef2Request(engine.model, state, questions)
      : null;
  const body: Record<string, unknown> = clef2?.body ??
    aix?.body ?? { model: engine.model, state, questions };
  if (engine.id === "ollama" || engine.id === "ollama27b") {
    // Keep the decision model resident between moves; a cold load of the 9B
    // takes ~110 s, the 27B takes a few minutes. OLLAMA27_KEEP_ALIVE wins for
    // the 27B engine, OLLAMA_KEEP_ALIVE stays the shared fallback.
    const keepAlive =
      engine.id === "ollama27b"
        ? env("OLLAMA27_KEEP_ALIVE") || env("OLLAMA_KEEP_ALIVE")
        : env("OLLAMA_KEEP_ALIVE");
    body.keep_alive = keepAlive || "30m";
  }

  // ollama may need to load the model on the first request, so allow more
  // time than jevos, which loads its model at startup. startlux reads an
  // Instant prompt in one llama.cpp pass; the first request may still wait
  // for a cold page cache.
  const timeoutMs =
    engine.id === "ollama"
      ? 180000
      : engine.id === "ollama27b"
        ? 300000
        : engine.id === "aixdecision"
          ? 60000
          : engine.id === "clef2"
            ? 120000
            : engine.id === "startlux" ||
                engine.id === "startlux27b" ||
                engine.id === "jevapi"
              ? 120000
              : 30000;

  const endpoint = engine.endpoint + decisionPath(engine.id);
  const headers = {
    "Content-Type": "application/json",
    ...authHeaders(engine.id),
  };
  const payload = JSON.stringify(body);
  const postOnce = async (): Promise<CloudResult> => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: payload,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => "");
    return {
      status: response.status,
      ok: response.ok,
      text,
      json: parseJson(text),
    };
  };

  let result: CloudResult;
  try {
    if (engine.id === "jevapi") {
      result = await cloudRequest(endpoint, {
        method: "POST",
        headers,
        body: payload,
        timeoutMs,
      });
    } else {
      // A recycled tunnel closes the pooled socket; a fresh connection recovers
      // within a couple of seconds, so give it three tries before failing.
      let lastError: unknown;
      // Cumulative wait ~3.5 s: a tunnel recycle needs ~2 s (1 s detection +
      // 1 s reconnect), so the last attempt lands after it is back.
      const retryDelays = [500, 1500, 2000];
      result = await (async () => {
        for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
          try {
            return await postOnce();
          } catch (error) {
            lastError = error;
            if (
              !isTransientNetworkError(error) ||
              attempt === retryDelays.length
            )
              break;
            await sleep(retryDelays[attempt]);
          }
        }
        throw lastError;
      })();
    }
  } catch (error) {
    throw new Error(
      "cannot reach " +
        engine.label +
        " at " +
        engine.endpoint +
        " (" +
        (error instanceof Error ? error.message : String(error)) +
        ")",
    );
  }

  if (result.status === 451) {
    throw new Error(
      engine.label +
        " is blocked in this region (HTTP 451) - set JEV_API_PROXY in .env or use a reachable gateway",
    );
  }
  if (!result.ok) {
    throw new Error(
      engine.label +
        " returned HTTP " +
        result.status +
        (result.text ? ": " + result.text.slice(0, 300) : ""),
    );
  }

  const json = clef2
    ? fromClef2Response(result.json)
    : aix
      ? fromAixResponse(result.json, aix.levels)
      : (result.json as SystemOneResponse);
  return {
    json,
    latencyMs: Date.now() - started,
    endpoint: engine.endpoint,
    engine,
  };
}
