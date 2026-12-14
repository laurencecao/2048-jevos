import { useContext } from "react";
import { GameContext } from "@/context/game-context";
import {
  useAi,
  type AiMode,
  type EngineProvider,
  type SearchAudit,
} from "@/context/ai-context";
import { DIR_ARROW, DIR_LABEL, type Dir } from "@/lib/game";
import { MODE_LABEL } from "@/lib/prompt";
import styles from "@/styles/ai-panel.module.css";

const MODES: AiMode[] = ["search", "assisted", "hinted", "wide", "pure"];

/** Mirrors POSTURE_LABEL in lib/search.ts; kept local so the client bundle
 * never pulls in the 65536-entry search tables. */
const POSTURE_NAMES: Record<string, string> = {
  app: "稳健",
  space: "开阔",
  tempo: "抢分",
};

const SOURCE_NAMES: Record<string, string> = {
  incumbent: "维持原姿态",
  rollout: "rollout 改选",
  model: "模型提议被采纳",
};

function planLabel(plan: string): string {
  const parts = plan.split("+");
  return parts.map((dir) => DIR_LABEL[dir as Dir] ?? dir).join(" → ");
}

const ENGINE_FALLBACK: {
  id: EngineProvider;
  label: string;
  model: string;
  transport: "cpu" | "gpu" | "cloud";
}[] = [
  { id: "jevos", label: "jevos", model: "jev-latest", transport: "cpu" },
  { id: "ollama", label: "ollama", model: "clef-flash:9b", transport: "gpu" },
  { id: "ollama27b", label: "ollama-27b", model: "clef:27b", transport: "gpu" },
  {
    id: "startlux",
    label: "startlux",
    model: "StartLux-Decision-v1.1-9B-Instant",
    transport: "gpu",
  },
  {
    id: "startlux27b",
    label: "startlux-27b",
    model: "StartLux-Decision-v1.1-27B-Instant",
    transport: "gpu",
  },
  {
    id: "aixdecision",
    label: "aixdecision",
    model: "aiXdecision-261115",
    transport: "gpu",
  },
  { id: "clef2", label: "clef-2", model: "clef-2（决策头）", transport: "gpu" },
  {
    id: "jevapi",
    label: "jev-api",
    model: "jev-latest（.env 配置）",
    transport: "cloud",
  },
];

function pct(value: number): string {
  return Math.round(Math.max(0, Math.min(1, value)) * 100) + "%";
}

function fmtMs(value: number): string {
  if (!value) return "—";
  return value >= 1000
    ? (value / 1000).toFixed(1) + "s"
    : Math.round(value) + "ms";
}

export default function AiPanel() {
  const { score, status } = useContext(GameContext);
  const ai = useAi();
  const last = ai.last;

  const engines = ai.engines.length > 0 ? ai.engines : ENGINE_FALLBACK;
  const active =
    engines.find((engine) => engine.id === ai.provider) ?? engines[0];
  const engineLabel = ai.engine?.label ?? active.label;

  const confidenceTone = !last
    ? styles.warn
    : last.confidence >= 0.5
      ? styles.good
      : last.confidence >= 0.25
        ? styles.warn
        : styles.bad;

  // The advisory only fires every N moves; keep showing the last decision so the
  // audit trail does not blink away one move after it appears.
  let recentAudit: SearchAudit | null = null;
  for (let i = ai.decisions.length - 1; i >= 0; i -= 1) {
    const audit = ai.decisions[i].search?.audit ?? null;
    if (audit) {
      recentAudit = audit;
      break;
    }
  }

  const cell = (dir: Dir) => {
    const probability = last?.probabilities?.[dir] ?? 0;
    const legal = last ? last.legal.includes(dir) : true;
    const offered = last ? last.candidateDirs.includes(dir) : true;
    const activeCell = last?.dir === dir;
    return (
      <div
        key={dir}
        className={
          styles.cell +
          (activeCell ? " " + styles.cellActive : "") +
          (last && !legal ? " " + styles.cellDead : "")
        }
      >
        <div className={styles.cellDir}>
          {DIR_ARROW[dir]} {DIR_LABEL[dir]}
        </div>
        <div className={styles.cellProb}>
          {last ? (legal ? (offered ? pct(probability) : "—") : "—") : ""}
        </div>
      </div>
    );
  };

  return (
    <aside className={styles.panel}>
      <div className={styles.head}>
        <div>
          <div className={styles.title}>AI 接管</div>
          <div className={styles.sub}>
            {engineLabel} ·{" "}
            {ai.mode === "search"
              ? "搜索执行 · 模型定姿态"
              : "每步由模型选方向"}
          </div>
        </div>
        <div className={styles.engine}>
          <span
            className={
              ai.engine === null
                ? styles.dotIdle
                : ai.engine.ok
                  ? styles.dotOk
                  : styles.dotBad
            }
          />
          {ai.engine === null
            ? "检查中…"
            : ai.engine.ok
              ? `${ai.engine.model ?? engineLabel} · ${fmtMs(
                  ai.engine.latencyMs ?? 0,
                )}`
              : `${engineLabel} 未就绪`}
        </div>
      </div>

      {ai.engine && !ai.engine.ok && (
        <div className={styles.error}>
          {ai.engine.error || "无法连接推理服务"}
          {ai.engine.hint && <code>{ai.engine.hint}</code>}
          <button className={styles.linkButton} onClick={ai.refreshHealth}>
            重试
          </button>
        </div>
      )}

      {ai.error && <div className={styles.error}>{ai.error}</div>}

      <div className={styles.controls}>
        <button
          className={styles.btn + " " + styles.primary}
          onClick={ai.running ? ai.pause : ai.start}
        >
          {ai.running ? "⏸ 暂停" : "▶ 让 AI 开始"}
        </button>
        <button
          className={styles.btn}
          onClick={ai.step}
          disabled={ai.running || ai.busy}
        >
          ⏭ 单步
        </button>
        <button className={styles.btn} onClick={ai.restart}>
          ↻ 重开
        </button>
      </div>

      <div className={styles.row}>
        <label htmlFor="ai-engine">引擎</label>
        <select
          id="ai-engine"
          value={ai.provider ?? active.id}
          onChange={(event) =>
            ai.setProvider(event.target.value as EngineProvider)
          }
        >
          {engines.map((engine) => (
            <option key={engine.id} value={engine.id}>
              {engine.label} · {engine.model} · {engine.transport ?? "cpu"}
            </option>
          ))}
        </select>
      </div>

      <div className={styles.row}>
        <label htmlFor="ai-mode">决策模式</label>
        <select
          id="ai-mode"
          value={ai.mode}
          onChange={(event) => ai.setMode(event.target.value as AiMode)}
        >
          {MODES.map((mode) => (
            <option key={mode} value={mode}>
              {MODE_LABEL[mode]}
            </option>
          ))}
        </select>
      </div>

      <div className={styles.row}>
        <label htmlFor="ai-speed">间隔</label>
        <input
          id="ai-speed"
          type="range"
          min={0}
          max={1200}
          step={50}
          value={ai.speedMs}
          onChange={(event) => ai.setSpeedMs(Number(event.target.value))}
        />
        <span className={styles.speedValue}>{ai.speedMs}ms</span>
      </div>

      {status !== "ongoing" && (
        <div className={styles.over}>
          {status === "lost" ? "本局结束（无路可走）" : "已经拼出 2048！"}
        </div>
      )}

      <div className={styles.decision}>
        <div className={styles.bigArrow}>
          {last ? DIR_ARROW[last.dir] : "·"}
        </div>
        <div className={styles.decisionBody}>
          <div className={styles.decisionTitle}>
            {last ? `第 ${last.n} 步 · ${DIR_LABEL[last.dir]}` : "等待第一步"}
            {last?.search ? (
              <span className={styles.badge + " " + styles.good}>
                姿态 {POSTURE_NAMES[last.search.posture] ?? last.search.posture}
              </span>
            ) : last ? (
              <span className={styles.badge + " " + confidenceTone}>
                置信 {pct(last.confidence)}
              </span>
            ) : null}
          </div>
          <div className={styles.meta}>
            {last?.search
              ? `${fmtMs(last.search.ms)} · 搜索深度 ${last.search.depth} · ${
                  last.search.ranked.length
                } 个方向 · ${
                  last.search.adviseEvery > 0
                    ? `每 ${last.search.adviseEvery} 步问一次模型`
                    : "纯搜索（战略层关闭）"
                }`
              : last
                ? `${fmtMs(last.latencyMs)} · ${last.tokens || 0} tok · ${
                    last.candidates.length
                  } 个候选` +
                  (last.plan && last.plan.includes("+")
                    ? ` · 计划 ${planLabel(last.plan)}`
                    : "")
                : "点「让 AI 开始」，或先手动玩几步再让它接手"}
          </div>
          {last?.skipped && (
            <div className={styles.note}>唯一合法走法，未调用模型</div>
          )}
          {last?.fallback && (
            <div className={styles.note}>
              模型选择不在候选内，已回退到最高概率候选
            </div>
          )}
        </div>
      </div>

      {recentAudit && (
        <div className={styles.audit}>
          <div className={styles.auditHead}>
            最近一次战略决策 · 第 {recentAudit.moveNo} 步 ·{" "}
            {SOURCE_NAMES[recentAudit.source] ?? recentAudit.source}
          </div>
          <div className={styles.auditRow}>
            <span>
              姿态 {POSTURE_NAMES[recentAudit.postureBefore] ?? "?"} →{" "}
              <b>{POSTURE_NAMES[recentAudit.posture] ?? recentAudit.posture}</b>
            </span>
            <span>
              rollout {recentAudit.scores.app} / {recentAudit.scores.space} /{" "}
              {recentAudit.scores.tempo}
            </span>
          </div>
          <div className={styles.auditRow}>
            <span>
              模型{" "}
              {recentAudit.modelPick
                ? `${POSTURE_NAMES[recentAudit.modelPick]} · 置信 ${pct(
                    recentAudit.modelConfidence ?? 0,
                  )}`
                : "未回答"}
            </span>
            <span>
              {fmtMs(recentAudit.modelMs)} 模型 · {fmtMs(recentAudit.rolloutMs)}{" "}
              校验
            </span>
          </div>
          <div className={styles.auditNote}>{recentAudit.note}</div>
        </div>
      )}

      <div className={styles.dpad}>
        <div />
        {cell("up")}
        <div />
        {cell("left")}
        <div className={styles.dpadCore}>{engineLabel}</div>
        {cell("right")}
        <div />
        {cell("down")}
        <div />
      </div>

      {last?.outlook && (
        <div className={styles.outlook}>
          <div className={styles.outlookHead}>
            <span>形势判断</span>
            <b>{last.outlook.label || "—"}</b>
          </div>
          <div className={styles.bar}>
            <div
              style={{
                width: `${
                  Math.max(0, Math.min(1, last.outlook.score / 4)) * 100
                }%`,
              }}
            />
          </div>
        </div>
      )}

      <div className={styles.stats}>
        <div>
          步数 <b>{ai.stats.moves}</b>
        </div>
        <div>
          得分 <b>{score}</b>
        </div>
        <div>
          最大块 <b>{ai.stats.maxTile || 2}</b>
        </div>
        <div>
          平均延迟 <b>{fmtMs(ai.stats.avgLatency)}</b>
        </div>
      </div>

      {ai.decisions.length > 0 && (
        <div className={styles.log}>
          <div className={styles.logHead}>最近</div>
          {ai.decisions
            .slice(-6)
            .reverse()
            .map((decision) => (
              <div
                className={styles.logRow}
                key={decision.n + "-" + decision.at}
              >
                <span>#{decision.n}</span>
                <span>{DIR_ARROW[decision.dir]}</span>
                <span>{pct(decision.confidence)}</span>
                <span>{fmtMs(decision.latencyMs)}</span>
              </div>
            ))}
        </div>
      )}

      {last?.prompt && (
        <details className={styles.details}>
          <summary>看模型这一步的输入</summary>
          <pre>{last.prompt.state}</pre>
          <div className={styles.criteria}>
            {Object.entries(last.prompt.criteria).map(([dir, text]) => (
              <div key={dir}>
                <b>{dir}</b>
                <span>{text}</span>
              </div>
            ))}
          </div>
          <p>{last.prompt.instructions}</p>
        </details>
      )}

      <p className={styles.hint}>
        AI 暂停时用方向键手动玩；开始后它会接着当前局面走，不会重开。
      </p>
    </aside>
  );
}
