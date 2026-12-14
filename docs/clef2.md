# clef-2 引擎（System-1 决策头）

页面「引擎」下拉里的 `clef-2`：一份带**联合决策头**的 Q4_K_M GGUF，跑在打了 Verdict 补丁的
llama.cpp 上，单次前向直接出概率（`noul` / `choice` / `score` 三类问题），不做 chat 生成。

## 为什么单独一个引擎

它和 `aixdecision` 一样说 `POST /v1/decisions`，但请求形状不同，不能用 `/v1/systemone`：

|          | aiXdecision                           | Clef-2                                            |
| -------- | ------------------------------------- | ------------------------------------------------- |
| 证据字段 | `input`                               | `state`                                           |
| 问题容器 | 数组 `[{type,name,instructions,...}]` | 对象 `{name: {type,instructions,criteria}}`       |
| 选择类   | `choices: [{value,description}]`      | `criteria: {key: description}`（≥2）              |
| 分级类   | `levels: [{label}]`                   | `criteria: ["losing",...]`（2–10 级）             |
| 布尔类   | `predicate`                           | `noul`                                            |
| 答案     | 数组，概率是 `[{value,probability}]`  | 对象，概率是 `{key: p}`；score 带 `legend` 索引表 |

适配只在 `lib/engine.ts`：`toClef2Request`（state/questions → Clef-2 请求）与
`fromClef2Response`（答案 → 按问题名索引的 `answers`，score 的索引概率按 `legend` 还原成标签）。
`pages/api/jevos/move.ts`、prompt 与 UI 均未改动。

## 服务

`10.0.2.160`，端口 **8091**，别名 `clef-2`，四张 A2 各占 9–10 GB（`ub=8192`，`ctx=16384`）。

```bash
cd /data/home/laurence/clef2
./scripts/start_s1.sh      # 等 /health = {"status":"ok","sleeping":false}
./scripts/stop_s1.sh
./scripts/status_s1.sh
```

接口：

```bash
curl -s -X POST http://127.0.0.1:8091/v1/decisions -H 'Content-Type: application/json' -d '{
  "model":"clef-2",
  "state":"board ...",
  "questions":{
    "move":{"type":"choice","instructions":"...","criteria":{"up":"...","down":"..."}},
    "outlook":{"type":"score","instructions":"...","criteria":["losing","weak","ok","strong","winning"]}
  }}'
```

## 应用侧

```bash
# .env.local
AI_PROVIDER=clef2
CLEF2_URL=http://127.0.0.1:8091
CLEF2_MODEL=clef-2
```

同机部署即直连 `127.0.0.1:8091`，不需要 SSH 隧道。页面：`http://10.0.2.160:3101`。

## 实测（2026-12-14，页面 :3101）

| 检查                      | 读数                                                |
| ------------------------- | --------------------------------------------------- |
| 健康                      | `ok=true`，8 ms（同机直连）                         |
| 120 步（hinted, seed 11） | **1248 分 / 128 块**，930 ms/步（max 1303），0 回退 |
| 40 步（hinted, seed 21）  | 360 分 / 64 块，1004 ms/步，0 回退                  |
| assisted（2 候选）        | 724 ms/步                                           |
| wide（两步行棋，8 候选）  | 1368 ms/步                                          |
| pure（无提示）            | 831 ms/步                                           |
| 单次 token                | 约 640（state + 2 问）                              |

与 aiXdecision 对照：120 步同样落在 **128 块**（1248 vs 1256 分），但每步快约 20%（0.93 s vs 1.18 s）。
两个不同模型给出几乎相同的终局，说明当前上限主要由候选描述里的启发式信号决定，而不是模型本身。

## 运维（160 上）

```bash
cd /data/home/laurence/game2048/jevos
bash deploy/host-app.sh start|stop|restart|status|logs
```

页面进程由 **tmux 会话 `jevos-web`** 托管，不是 `setsid nohup`：这台机的 sshd/logind 会把
「ssh 会话里起的后台进程」继续挂在会话上（实测 `ssh host 'setsid nohup sleep 300 &'` 会话一直
不返回），交给 tmux 的常驻 server 后 ssh 命令 4 s 内返回，进程照常常驻。

## 已知边界

1. **只出概率，不出文本**：`/v1/chat` 是 501，所以它只能当决策引擎，不能当对话模型。
2. **单次决策上限受 ctx 约束**：`ctx=16384`、`ub=8192`；一次请求的 state + 问题 + 图片总 token
   超过 `ub` 会 400 `input (N tokens) is too large`。本仓的 state 约 600 token，远低于上限。
3. **并发不提升吞吐**：决策路径串行（`PARALLEL=1`），加并发只吃显存。
4. **不是 2048 专用模型**：与 aiXdecision 同理，有效信号全在 prompt 的候选描述里；分数上限取决于
   模型对"落子后棋盘/空格/单调性/eval"的排序偏好，不是接入问题。
