#!/usr/bin/env bash
# 在 GPU 主机上跑 2048-jevos 页面：应用与模型同机，直连 127.0.0.1 上的决策服务。
#
#   bash deploy/host-app.sh start|stop|restart|status|logs
#
# 端口默认 3101（该机 3000/3100 已被别的服务占用）。
#
# 为什么用 tmux 托管：这台机的 sshd/logind 会把「ssh 会话里起的后台进程」继续挂在
# 这个会话上，setsid + nohup 也放不掉（实测 ssh 'setsid nohup sleep 300 &' 会话一直
# 不返回）。交给 tmux 的常驻 server 后，ssh 命令立刻返回，进程照常常驻。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${JEVOS_WEB_PORT:-3101}"
SESSION="${JEVOS_TMUX_SESSION:-jevos-web}"
PIDFILE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run/web.pid"
LOGFILE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run/web.log"
mkdir -p "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.run"

up() { curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; }
has_tmux() { command -v tmux >/dev/null 2>&1; }
session_up() { has_tmux && tmux has-session -t "$SESSION" 2>/dev/null; }

start() {
  if up; then echo "already up: http://0.0.0.0:$PORT"; return 0; fi
  [ -d "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.next" ] || { echo "no build: run 'npm ci && npm run build' in $(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" >&2; return 1; }
  if has_tmux; then
    tmux kill-session -t "$SESSION" 2>/dev/null
    tmux new-session -d -s "$SESSION" -c "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" \
      "npx next start -H 0.0.0.0 -p $PORT >>'$LOGFILE' 2>&1"
  else
    echo "warning: tmux not found; falling back to setsid (an ssh caller may hang)" >&2
    ( cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" && setsid nohup npx next start -H 0.0.0.0 -p "$PORT" \
        >>"$LOGFILE" 2>&1 </dev/null & echo $! >"$PIDFILE" )
  fi
  for _ in $(seq 1 30); do
    sleep 1
    up && { echo "up: http://0.0.0.0:$PORT"; return 0; }
  done
  echo "did not come up; log:" >&2
  tail -20 "$LOGFILE" >&2
  return 7
}

stop() {
  killed=0
  if session_up; then tmux kill-session -t "$SESSION" 2>/dev/null && killed=1; fi
  pkill -f "next start -H 0.0.0.0 -p $PORT" 2>/dev/null && killed=1
  listener=$(ss -lntp 2>/dev/null | grep ":$PORT " | grep -oP 'pid=\K[0-9]+' | head -1)
  [ -n "$listener" ] && kill "$listener" 2>/dev/null && killed=1
  rm -f "$PIDFILE"
  [ "$killed" -eq 1 ] && echo "stopped :$PORT" || echo "not running"
}

status() {
  if up; then echo "web:     UP http://0.0.0.0:$PORT"; else echo "web:     DOWN :$PORT"; fi
  if session_up; then echo "session: tmux $SESSION"; else echo "session: -"; fi
  provider="$(sed -n 's/^AI_PROVIDER=//p' "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.env.local" 2>/dev/null | tail -1)"
  case "$provider" in
    clef2) engine_url="${CLEF2_URL:-http://127.0.0.1:8091}" ;;
    aixdecision) engine_url="${AIXDECISION_URL:-http://127.0.0.1:8090}" ;;
    *) engine_url="" ;;
  esac
  if [ -n "$engine_url" ]; then
    code="$(curl -s -m 4 -o /dev/null -w '%{http_code}' "$engine_url/health" 2>/dev/null)"
    echo "engine:  $provider -> $engine_url health $code"
  else
    echo "engine:  ${provider:-<unset>}"
  fi
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  logs) tail -n 40 "$LOGFILE" 2>/dev/null || echo "(no log yet)" ;;
  *) echo "usage: bash deploy/host-app.sh {start|stop|restart|status|logs}"; exit 2 ;;
esac
