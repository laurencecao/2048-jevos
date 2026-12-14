/** @jest-environment node */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { askEngine, engineHealth, resolveEngine } from "@/lib/engine";

const KEYS = [
  "AIXDECISION_URL",
  "AIXDECISION_MODEL",
  "AIXDECISION_PATH",
] as const;

const saved: Record<string, string | undefined> = {};
let server: Server;
let base = "";
let seen: { url?: string; auth?: string; body?: any }[] = [];
let healthStatus = 200;
let decisionStatus = 200;
// Simulate a tunnel recycle: kill the socket before the answer is written.
let dropDecisionConnections = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      seen.push({
        url: request.url,
        auth: request.headers.authorization,
        body: text ? JSON.parse(text) : undefined,
      });
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };

      if (request.url === "/health") {
        if (healthStatus !== 200)
          return json(healthStatus, { error: "warming" });
        return json(200, {
          status: "ok",
          model: "aiXdecision-261115",
          backend: "pytorch",
        });
      }
      if (request.url === "/v1/decisions" || request.url === "/custom") {
        if (dropDecisionConnections > 0) {
          dropDecisionConnections -= 1;
          request.socket.destroy();
          return;
        }
        if (decisionStatus !== 200)
          return json(decisionStatus, { error: "nope" });
        return json(200, {
          model: "aiXdecision-261115",
          answers: [
            {
              type: "choice",
              name: "move",
              choice: "left+up",
              confidence: 0.75,
              probabilities: [
                { value: "left+up", probability: 0.6 },
                { value: "right", probability: 0.3 },
                { value: "down", probability: 0.1 },
              ],
            },
            {
              type: "score",
              name: "outlook",
              score: 2.25,
              confidence: 0.5,
              probabilities: [
                { value: 0, label: "losing", probability: 0.1 },
                { value: 1, label: "weak", probability: 0.2 },
                { value: 2, label: "ok", probability: 0.3 },
                { value: 3, label: "strong", probability: 0.3 },
                { value: 4, label: "winning", probability: 0.1 },
              ],
            },
          ],
          usage: { input_tokens: 120, output_tokens: 0 },
        });
      }
      json(404, { error: "not found" });
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  healthStatus = 200;
  decisionStatus = 200;
  dropDecisionConnections = 0;
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.AIXDECISION_URL = base;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key] as string;
  }
});

describe("aiXdecision engine", () => {
  it("uses its own defaults and route", () => {
    const engine = resolveEngine("aixdecision");
    expect(engine.model).toBe("aiXdecision-261115");
    expect(engine.transport).toBe("gpu");
    expect(engine.endpoint).toBe(base);
  });

  it("reports health from GET /health status=ok", async () => {
    const health = await engineHealth("aixdecision");
    expect(health.ok).toBe(true);
    expect(health.model).toBe("aiXdecision-261115");
    expect(seen[0].url).toBe("/health");
  });

  it("treats a warming backend as not ready", async () => {
    healthStatus = 503;
    const health = await engineHealth("aixdecision");
    expect(health.ok).toBe(false);
    expect(health.error).toContain("not ok");
  });

  it("translates questions into /v1/decisions and answers back into the map", async () => {
    const answer = await askEngine("aixdecision", "board: 2 0 0 0", {
      move: {
        type: "choice",
        instructions: "Pick the best 2048 move.",
        criteria: {
          "left+up": "=> 4 2 0 0; +8, 12 empty, max 4",
          right: "=> 2 0 0 4; +4, 11 empty, max 4",
          down: "=> 0 2 0 0; +4, 11 empty, max 4",
        },
      },
      outlook: {
        type: "score",
        instructions: "How good is this position?",
        criteria: ["losing", "weak", "ok", "strong", "winning"],
      },
    });

    // Upstream received the aiXdecision schema, not state/questions.
    const sent = seen.find((entry) => entry.url === "/v1/decisions");
    expect(sent).toBeTruthy();
    expect(sent!.body.input).toBe("board: 2 0 0 0");
    expect(sent!.body.state).toBeUndefined();
    expect(sent!.body.questions).toHaveLength(2);
    const move = sent!.body.questions[0];
    expect(move.type).toBe("choice");
    expect(move.name).toBe("move");
    expect(move.choices).toEqual([
      { value: "left+up", description: "=> 4 2 0 0; +8, 12 empty, max 4" },
      { value: "right", description: "=> 2 0 0 4; +4, 11 empty, max 4" },
      { value: "down", description: "=> 0 2 0 0; +4, 11 empty, max 4" },
    ]);
    const outlook = sent!.body.questions[1];
    expect(outlook.type).toBe("score");
    expect(outlook.levels).toEqual([
      { label: "losing" },
      { label: "weak" },
      { label: "ok" },
      { label: "strong" },
      { label: "winning" },
    ]);

    // The app still reads answers as a name -> answer map.
    expect(answer.json.answers?.move.choice).toBe("left+up");
    expect(answer.json.answers?.move.confidence).toBe(0.75);
    expect(answer.json.answers?.move.probabilities).toEqual({
      "left+up": 0.6,
      right: 0.3,
      down: 0.1,
    });
    expect(answer.json.answers?.outlook.score).toBe(2.25);
    expect(answer.json.answers?.outlook.legend["2"]).toBe("ok");
    expect(answer.json.answers?.outlook.probabilities.ok).toBe(0.3);
    expect(answer.json.model).toBe("aiXdecision-261115");
  });

  it("lets AIXDECISION_PATH override the route", async () => {
    process.env.AIXDECISION_PATH = "/custom";
    await askEngine("aixdecision", "board: test", {
      move: {
        type: "choice",
        instructions: "pick",
        criteria: { up: "a", down: "b" },
      },
    });
    expect(seen.find((entry) => entry.url === "/custom")).toBeTruthy();
  });

  it("retries once when the socket dies (tunnel recycle)", async () => {
    dropDecisionConnections = 1;
    const answer = await askEngine("aixdecision", "board: retry", {
      move: {
        type: "choice",
        instructions: "pick",
        criteria: { up: "a", down: "b" },
      },
    });
    expect(answer.json.answers?.move.choice).toBe("left+up");
    // Both attempts reached the server: the dropped one and the retry.
    expect(seen.filter((entry) => entry.url === "/v1/decisions")).toHaveLength(
      2,
    );
  });

  it("still fails loudly when every attempt dies", async () => {
    dropDecisionConnections = 4; // one try + three retries
    await expect(
      askEngine("aixdecision", "board: retry", {
        move: {
          type: "choice",
          instructions: "pick",
          criteria: { up: "a", down: "b" },
        },
      }),
    ).rejects.toThrow(/cannot reach aixdecision/);
  });

  it("surfaces an upstream error instead of a fake answer", async () => {
    decisionStatus = 400;
    await expect(
      askEngine("aixdecision", "board: test", {
        move: {
          type: "choice",
          instructions: "pick",
          criteria: { up: "a", down: "b" },
        },
      }),
    ).rejects.toThrow(/HTTP 400/);
  });
});
