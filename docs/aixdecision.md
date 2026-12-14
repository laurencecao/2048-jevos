# aiXdecision-261115：部署与实测记录

## 结果

| 项       | 读数                                                                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 模型     | `aiXcoder/aiXdecision-261115`，4B（Qwen3.5-4B 基座），BF16，9.08 GB                                                                            |
| 服务位置 | GPU 主机 `10.0.2.160`：`/data/home/laurence/game2048`                                                                                          |
| 镜像     | `aixdecision:ngc`（本地 NGC PyTorch 25.09 基座，绕开被封锁的 Docker Hub）                                                                      |
| 运行     | 容器 `aixdecision-8090`，只绑 `127.0.0.1:8090`，GPU 0（A2 15 GB）                                                                              |
| 权重校验 | `sha256 0cd47704…` 与官方 `MODEL_FILES.json` 一致，`weight_sha256_verified: true`                                                              |
| 自检     | `attention.causal_loop_max_diff = 0.0`、`padding_invariance_max_diff = 0.0`、`late_token_reach = 2.0`（双向 prompt 注意力在 torch 路径下通过） |
| 单次决策 | 约 **1.1–1.6 s**（一条 choice + 一条 score，同一次请求）                                                                                       |
| 应用侧   | 新增 provider `aixdecision`，`/v1/decisions` ↔ `/v1/systemone` 双向适配                                                                       |

120 步自动对局（`hinted`，seed 11）：**得分 1256，最大块 128**，平均 1.18 s，0 次回退（模型答案总在候选内），0 次棋盘分歧。
随后几轮复测同一配置为 2.1–2.2 s（同容器、同 token 量，GPU 频率 1770 MHz 未降频、主机 load <1），
即单步耗时随主机状态在 **1.1–2.2 s** 间波动，不是接入或隧道的问题。
早期 40 步局（seed 7）为 360 分 / 64 块——同一模型、不同随机落子序列，量级一致。

![aiXdecision 在页面里接管对局](aixdecision-ui.png)

## 协议差异（这是唯一需要改代码的地方）

其它引擎说 `/v1/systemone`：

```text
POST {endpoint}/v1/systemone  { model, state, questions }  →  { answers: { name: … } }
```

aiXdecision 说 `/v1/decisions`：

```text
POST {endpoint}/v1/decisions
{ model, input: "<证据文本>",
  questions: [ {type:"choice", name, instructions, choices:[{value,description}]},
               {type:"score",  name, instructions, levels:[{label}]} ] }
→ { answers: [ {type:"choice", name, choice, confidence, probabilities:[{value,probability}]},
               {type:"score",  name, score, confidence, probabilities:[{value,label,probability}]} ] }
```

`lib/engine.ts` 里两个纯函数完成翻译，`move.ts`、prompt 与 UI 都不改：

| 应用侧                                          | aiXdecision 侧               |
| ----------------------------------------------- | ---------------------------- |
| `questions.move.criteria`（候选 id → 描述对象） | `choices[]`                  |
| `questions.outlook.criteria`（档位标签数组）    | `levels[]`                   |
| `answers` 数组                                  | 按 `name` 装回映射           |
| `probabilities` 对象                            | `probabilities` 数组         |
| `outlook.legend`                                | 由 score 答案的 `label` 还原 |

## 部署步骤（GPU 主机）

```bash
# 1) 代码 + 模型（本机 Docker Hub 被墙，模型经 hf-mirror / 直连分片下载）
git clone https://github.com/aixcoder-plugin/aiXdecision-4b /data/home/laurence/game2048/aiXdecision-4b
hf download aiXcoder/aiXdecision-261115 --local-dir /data/home/laurence/game2048/models/aiXdecision-261115

# 2) 镜像：本机已有 nvcr.io/nvidia/pytorch:25.09-py3，直接用它做基座
docker build -f aiXdecision-4b/Dockerfile.ngc -t aixdecision:ngc aiXdecision-4b

# 3) 启动（脚本会等 /health 变 ok 才返回）
AIXDECISION_IMAGE=aixdecision:ngc ./aixdecision.sh start
./aixdecision.sh status
```

应用侧有两种放法，**推荐 A：应用就跑在 160 上，和模型同机，连隧道都不需要**。

### A · 应用部署在 GPU 主机（当前默认，无隧道）

```bash
# 代码同步到 160
rsync -az --exclude node_modules --exclude .next --exclude .git --exclude .run --exclude .jevos \
  ./ laurence@10.0.2.160:/data/home/laurence/game2048/jevos/

# 首次：装依赖 + 建产物（该机 npm 已指向 npmmirror，约 15 s + 1 min）
ssh laurence@10.0.2.160 'cd /data/home/laurence/game2048/jevos && npm ci && npm run build'

# .env.local（与模型同机，直接打回环）
AI_PROVIDER=aixdecision
AIXDECISION_URL=http://127.0.0.1:8090
AIXDECISION_MODEL=aiXdecision-261115

# 启停（端口 3101：该机 3000/3100 已被别的服务占用）
bash deploy/host-app.sh start|stop|restart|status|logs
```

页面地址：**http://10.0.2.160:3101**（本机浏览器直达；实测页面 31 ms、健康探测 7 ms）。
应用与模型在同一个内核/回环里，没有 SSH 转发，也就没有"隧道断了导致 `fetch failed`"这一整类问题。
`deploy/host-app.sh` 用 `setsid` 完全脱离 ssh 会话启动，`stop` 会同时清掉 npx 包装进程与真正的 next-server。

想开机自启，用 `deploy/jevos-web.service`（systemd，需 sudo）：

```bash
sudo cp deploy/jevos-web.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now jevos-web
```

### B · 应用留在本机 + SSH 隧道（备用）

只在"必须在本机跑页面"时用。应用侧：

```bash
bash deploy/tunnel.sh start    # 隧道常驻（断线自动重连，别再用裸 ssh -N）
# .env.local
AI_PROVIDER=aixdecision
AIXDECISION_URL=http://127.0.0.1:8090
AIXDECISION_MODEL=aiXdecision-261115
```

**这条路线才需要隧道托管**：容器只绑 GPU 主机的 `127.0.0.1:8090`，本机靠 SSH 转发访问。
裸 `ssh -N` 在网络抖动、
合盖休眠、或对端超时后会**静默退出**（实测 `exit 255` + `Read from remote host: Operation
timed out`），应用随即 `fetch failed`，而终端里不留任何痕迹。`deploy/tunnel.sh`：

| 行为         | 说明                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| 退出即重连   | 指数退避 1s→30s，实测断开后 1–2 s 恢复                                                                  |
| 假连上检测   | 每 20 s 探一次 `/health`，连续 3 次失败就回收 ssh                                                       |
| 区分两种故障 | 远端 `/health` 通 ⇒ 隧道坏了，回收重连；远端也不通 ⇒ 容器停了，保留隧道、降频观察，并打印主机侧启动命令 |
| 残留清理     | 启动时端口被占但探测不通，先杀掉残留 ssh 再建转发                                                       |

```bash
bash deploy/tunnel.sh status   # supervisor + 隧道 + 远端模型
bash deploy/tunnel.sh logs     # 重连/回收记录
bash deploy/status.sh          # 一并显示 engine: aixdecision 与 tunnel 行
```

想让它在登录时自动起、崩了自动拉起（可选，会写一个用户级 LaunchAgent）：

```bash
sed "s#__REPO__#$PWD#g" deploy/com.jevos.tunnel.plist > ~/Library/LaunchAgents/com.jevos.tunnel.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jevos.tunnel.plist
# 撤销：launchctl bootout gui/$(id -u)/com.jevos.tunnel
```

### 链接抖动的三层兜底

一次隧道重连（约 1.5–2 s）会关掉已建立的 socket，上层看到的是 `fetch failed`。三层处理：

| 层                               | 行为                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 监督脚本                         | 每 1 s 检查 ssh 存活，退出后**立即**重连（不再等 20 s 探针周期），实测 21:14:42 发现、21:14:43 恢复                                                              |
| 引擎（`lib/engine.ts`）          | 判定为网络类错误（`UND_ERR_SOCKET`/`ECONNRESET`/"fetch failed"）时按 0.5 s→1.5 s→2 s 再试三次，累计 ~3.5 s，正好覆盖一次重连；超时类错误不重试（模型可能只是慢） |
| 界面（`context/ai-context.tsx`） | 单步失败不再停局：连续两次瞬时失败自动重排，第三次才停下并报错；健康状态每 20 s 轮询，横幅会自己恢复                                                             |

实测（对局中直接 `pkill` ssh）：30 步/20 步两轮均 **exit 0、0 失败**，受影响的那一步耗时 2.24 s / 4.15 s（重试等待），其余步 1.1 s。

模型停掉时应用不会挂死：`/api/jevos/health` 立即返回
`{"ok":false,"error":"fetch failed","hint":"Start the container on the GPU host …"}`，
页面「引擎」区显示该错误，恢复后下一次请求自动接上。

## 已知限制

1. **官方镜像拉不下来**：本机 `auth.docker.io` 不可达（镜像站回 401 后 daemon 回退到 registry-1 超时）。改用 NGC 基座后不依赖 Docker Hub；代价是没装 `causal_conv1d` / `flash-linear-attention`，transformers 走纯 torch 内核（启动日志有 `fast path is not available` 警告），实测 1.1–2.2 s/次（同一请求随主机状态波动约 2×），够用。
2. **torch 2.9 而非 2.11**：NGC 25.09 自带；transformers 5.8.1 只要求 `torch>=2.4`，双向注意力自检三项全 0 差异。
3. **它不是 2048 专用模型**：这是软件工程决策模型，2048 的有效信号全在 prompt 的候选描述（落子后的棋盘、空格数、单调性、eval）。它能稳定选到合理方向，但不具备 2048 的长期布局能力，128 块左右到顶；这不是接入问题。
4. **只暴露一张卡**：PyTorch 后端要求 `torch.cuda.device_count() == 1`。

## 复现与验收命令

```bash
curl -s http://127.0.0.1:8090/health | python3 -m json.tool
curl -s 'http://127.0.0.1:3000/api/jevos/health?provider=aixdecision'
node scripts/aix-play.mjs --provider aixdecision --mode hinted --moves 120 --seed 11
npx jest __tests__/lib/aixdecision.test.ts --runInBand
```
