#!/usr/bin/env bash
# deploy/tunnel.sh — 到 GPU 主机的 SSH 隧道守护（断线自动重连 + 健康探测回收）
#
# 背景：aiXdecision 只监听 GPU 主机的 127.0.0.1:8090，本机应用经 SSH 隧道访问。
# 手工 ssh -N 会在网络抖动/休眠后静默退出（exit 255），应用随即不可用。
# 本脚本用监督循环维持隧道：ssh 退出即重连（指数退避到 30s）；
# 隧道在但 /health 连续 3 次探测失败也主动回收 ssh，避免"假连上"。
#
#   bash deploy/tunnel.sh start     # 后台启动（写 .run/tunnel.pid）
#   bash deploy/tunnel.sh up        # 前台监督（调试用）
#   bash deploy/tunnel.sh status    # 隧道是否可用 + 远端模型是否在线
#   bash deploy/tunnel.sh stop      # 停止
#   bash deploy/tunnel.sh logs      # 最近 40 行
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run"
PIDFILE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run/tunnel.pid"
LOGFILE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run/tunnel.log"

REMOTE_HOST="${AIXDECISION_HOST:-10.0.2.160}"
REMOTE_USER="${AIXDECISION_USER:-laurence}"
REMOTE_PORT="${AIXDECISION_REMOTE_PORT:-8090}"
LOCAL_PORT="${AIXDECISION_LOCAL_PORT:-8090}"
PROBE_INTERVAL="${TUNNEL_PROBE_INTERVAL:-20}"
PROBE_FAILS_MAX="${TUNNEL_PROBE_FAILS_MAX:-3}"

mkdir -p "$RUN_DIR"
HEALTH_URL="http://127.0.0.1:$LOCAL_PORT/health"
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOGFILE"; }
probe() { curl -fsS -m 3 -o /dev/null "$HEALTH_URL" 2>/dev/null; }
# 区分"隧道断了"与"主机上的容器停了"：后者回收 ssh 也没用，只会空转。
remote_probe() {
  ssh -o BatchMode=yes -o ConnectTimeout=6 -o ServerAliveInterval=15 "$REMOTE_USER@$REMOTE_HOST" \
    "curl -fsS -m 4 -o /dev/null http://127.0.0.1:$REMOTE_PORT/health" >/dev/null 2>&1
}

need_forward() {
  local pid
  pid=$(lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)
  if [ -n "$pid" ]; then
    log "port $LOCAL_PORT occupied by pid $pid but unhealthy, killing"
    kill "$pid" 2>/dev/null
    sleep 1
  fi
}

supervise() {
  local backoff=0 waited up fails pid
  trap 'log "supervisor received stop"; [ -n "$SSH_PID" ] && kill "$SSH_PID" 2>/dev/null; exit 0' INT TERM

  while :; do
    need_forward
    log "connecting $REMOTE_USER@$REMOTE_HOST (local :$LOCAL_PORT -> remote :$REMOTE_PORT)"
    ssh -N \
      -o ExitOnForwardFailure=yes \
      -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
      -o TCPKeepAlive=yes -o ConnectTimeout=10 -o BatchMode=yes \
      -L "$LOCAL_PORT:127.0.0.1:$REMOTE_PORT" \
      "$REMOTE_USER@$REMOTE_HOST" >>"$LOGFILE" 2>&1 &
    SSH_PID=$!

    waited=0; up=0
    while [ "$waited" -lt 20 ]; do
      sleep 1; waited=$((waited + 1))
      kill -0 "$SSH_PID" 2>/dev/null || break
      if probe; then up=1; break; fi
    done
    if [ "$up" -eq 1 ]; then log "tunnel up after ${waited}s"; else log "tunnel not healthy after ${waited}s"; fi

    fails=0
    tick=0
    while kill -0 "$SSH_PID" 2>/dev/null; do
      # Check liveness every second so a dead ssh is noticed in ~1 s, not after a
      # whole probe interval; the /health probe itself still runs every 20 s.
      sleep 1
      tick=$((tick + 1))
      kill -0 "$SSH_PID" 2>/dev/null || break
      [ $((tick % PROBE_INTERVAL)) -ne 0 ] && continue
      if probe; then
        fails=0; backoff=0
      else
        fails=$((fails + 1)); log "health probe failed ($fails/$PROBE_FAILS_MAX)"
        if [ "$fails" -ge "$PROBE_FAILS_MAX" ]; then
          if remote_probe; then
            log "recycling ssh: remote model is up, tunnel is broken"
            kill "$SSH_PID" 2>/dev/null; break
          else
            # 容器停了：隧道本身没问题，别把它杀掉空转；降频继续观察
            log "model on $REMOTE_HOST:$REMOTE_PORT is down (container stopped?), keeping tunnel; run: ssh $REMOTE_USER@$REMOTE_HOST 'bash /data/home/laurence/game2048/aixdecision.sh start'"
            fails=0; sleep 40
          fi
        fi
      fi
    done
    wait "$SSH_PID" 2>/dev/null
    log "ssh exited, retry in ${backoff}s"
    sleep "$backoff"
    # First reconnect is immediate; only repeated failures back off.
    backoff=$((backoff == 0 ? 2 : backoff * 2)); [ "$backoff" -gt 30 ] && backoff=30
    SSH_PID=""
  done
}

case "${1:-start}" in
  up) supervise ;;
  start)
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      echo "tunnel supervisor already running (pid $(cat "$PIDFILE"))"; exit 0
    fi
    nohup bash "$0" up >/dev/null 2>&1 &
    echo $! >"$PIDFILE"
    echo "tunnel supervisor started (pid $(cat "$PIDFILE")), log: $LOGFILE"
    ;;
  stop|down)
    if [ -f "$PIDFILE" ]; then
      pid=$(cat "$PIDFILE")
      if kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null
        # 等它真的退出：监督循环可能正阻塞在 wait 上，立刻 start 会撞端口
        waited=0
        while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 10 ]; do sleep 1; waited=$((waited + 1)); done
        kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
        echo "stopped supervisor $pid"
      else
        echo "stale pidfile"
      fi
      rm -f "$PIDFILE"
    else
      echo "no supervisor pidfile"
    fi
    pkill -f "ssh -N .*-L $LOCAL_PORT:127.0.0.1:$REMOTE_PORT" 2>/dev/null && echo "killed ssh forward" || true
    sleep 1
    ;;
  status)
    ok=0
    probe && ok=1
    sup="down"
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then sup="up (pid $(cat "$PIDFILE"))"; fi
    echo "supervisor: $sup"
    [ "$ok" -eq 1 ] && echo "tunnel    : UP   $HEALTH_URL" || echo "tunnel    : DOWN $HEALTH_URL"
    if [ "$ok" -eq 1 ]; then
      curl -s -m 4 "http://127.0.0.1:$LOCAL_PORT/v1/models" 2>/dev/null | head -c 200; echo
    fi
    ;;
  logs) tail -n 40 "$LOGFILE" 2>/dev/null || echo "(no log yet)" ;;
  *) echo "usage: bash deploy/tunnel.sh {start|stop|status|up|logs}"; exit 2 ;;
esac
