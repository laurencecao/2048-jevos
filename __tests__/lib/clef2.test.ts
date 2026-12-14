/** @jest-environment node */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { askEngine, engineHealth, resolveEngine } from "@/lib/engine";

const KEYS = ["CLEF2_URL", "CLEF2_MODEL", "CLEF2_PATH"] as const;

const saved: Record<string, string | undefined> = {};
let server: Server;
let base = "";
let seen: { url?: string; body?: any }[] = [];
let healthStatus = 200;
let decisionStatus = 200;

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      seen.push({
        url: request.url,
        body: text ? JSON.parse(text) : undefined,
      });
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };

      if (request.url === "/health") {
        if (healthStatus !== 200)
          return json(healthStatus, { error: "warming" });
        return json(200, { status: "ok", sleeping: false });
      }
      if (request.url === "/v1/decisions" || request.url === "/custom") {
        if (decisionStatus !== 200)
          return json(decisionStatus, { error: "nope" });
        return json(200, {
          model: "clef-2",
          answers: {
            move: {
              type: "choice",
              choice: "left",
              probabilities: { up: 0.1, down: 0.2, left: 0.6, right: 0.1 },
              confidence: 0.6,
            },
            outlook: {
              type: "score",
              score: 2.8,
              legend: {
                "0": "losing",
                "1": "weak",
                "2": "ok",
                "3": "strong",
                "4": "winning",
              },
              probabilities: {
                "0": 0.01,
                "1": 0.05,
                "2": 0.2,
                "3": 0.5,
                "4": 0.24,
              },
              confidence: 0.49,
            },
          },
          usage: { input_tokens: 431, output_tokens: 0 },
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
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.CLEF2_URL = base;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key] as string;
  }
});

describe("clef-2 engine", () => {
  it("uses its own defaults and route", () => {
    const engine = resolveEngine("clef2");
    expect(engine.model).toBe("clef-2");
    expect(engine.transport).toBe("gpu");
    expect(engine.endpoint).toBe(base);
  });

  it("reports health from GET /health status=ok", async () => {
    const health = await engineHealth("clef2");
    expect(health.ok).toBe(true);
    expect(seen[0].url).toBe("/health");
  });

  it("treats a warming backend as not ready", async () => {
    healthStatus = 503;
    const health = await engineHealth("clef2");
    expect(health.ok).toBe(false);
    expect(health.error).toContain("not ok");
  });

  it("sends the named-question schema and maps the answers back", async () => {
    const answer = await askEngine("clef2", "board: 2 0 0 0", {
      move: {
        type: "choice",
        instructions: "Pick the best 2048 move.",
        criteria: { left: "=> 4 2 0 0", right: "=> 2 0 0 4" },
      },
      outlook: {
        type: "score",
        instructions: "How good is this position?",
        criteria: ["losing", "weak", "ok", "strong", "winning"],
      },
      danger: { type: "predicate", instructions: "Is the board full?" },
    });

    const sent = seen.find((entry) => entry.url === "/v1/decisions");
    expect(sent).toBeTruthy();
    expect(sent!.body.state).toBe("board: 2 0 0 0");
    expect(Array.isArray(sent!.body.questions)).toBe(false);
    expect(sent!.body.questions.move).toEqual({
      type: "choice",
      instructions: "Pick the best 2048 move.",
      criteria: { left: "=> 4 2 0 0", right: "=> 2 0 0 4" },
    });
    expect(sent!.body.questions.outlook.criteria).toEqual([
      "losing",
      "weak",
      "ok",
      "strong",
      "winning",
    ]);
    expect(sent!.body.questions.danger.type).toBe("noul");

    expect(answer.json.answers?.move.choice).toBe("left");
    expect(answer.json.answers?.move.probabilities).toEqual({
      up: 0.1,
      down: 0.2,
      left: 0.6,
      right: 0.1,
    });
    expect(answer.json.answers?.outlook.score).toBe(2.8);
    expect(answer.json.answers?.outlook.legend["3"]).toBe("strong");
    expect(answer.json.answers?.outlook.probabilities.strong).toBe(0.5);
    expect(answer.json.usage?.input_tokens).toBe(431);
  });

  it("lets CLEF2_PATH override the route", async () => {
    process.env.CLEF2_PATH = "/custom";
    await askEngine("clef2", "board: test", {
      move: {
        type: "choice",
        instructions: "pick",
        criteria: { up: "a", down: "b" },
      },
    });
    expect(seen.find((entry) => entry.url === "/custom")).toBeTruthy();
  });

  it("surfaces an upstream error instead of a fake answer", async () => {
    decisionStatus = 400;
    await expect(
      askEngine("clef2", "board: test", {
        move: {
          type: "choice",
          instructions: "pick",
          criteria: { up: "a", down: "b" },
        },
      }),
    ).rejects.toThrow(/HTTP 400/);
  });
});
