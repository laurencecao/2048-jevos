#!/usr/bin/env bash
# Manage the aiXdecision-261115 service on the GPU host.
#
# aiXdecision is a 4B decision model served by its own runtime (bidirectional
# prompt attention + single-token readout), so it is NOT a llama.cpp / ollama
# model: the official image is built here and answers POST /v1/decisions.
#
# Layout (all under /data/home/laurence/game2048):
#   aiXdecision-4b/        code from github.com/aixcoder-plugin/aiXdecision-4b
#   models/aiXdecision-261115/   model snapshot (--local-dir, concrete files)
#   work/inference-deps/   pinned wheels + CUDA extension build output
#   work/cache, work/tmp   runtime caches (mounted at /work)
#
# Usage: ./aixdecision.sh build|start|stop|restart|status|logs|shell
set -euo pipefail

ROOT="${AIXDECISION_ROOT:-/data/home/laurence/game2048}"
CODE="${AIXDECISION_CODE:-$ROOT/aiXdecision-4b}"
MODEL="${AIXDECISION_MODEL_DIR:-$ROOT/models/aiXdecision-261115}"
WORK="${AIXDECISION_WORK:-$ROOT/work}"
GPU="${GPU_DEVICE:-0}"
PORT="${AIXDECISION_PORT:-8090}"
# 127.0.0.1 = tunnel-only (default). Set the host's LAN IP (e.g. 10.0.2.160) to
# let the app connect directly; pair it with AIXDECISION_ALLOW to keep the
# published port reachable only from your machine.
BIND="${AIXDECISION_BIND:-127.0.0.1}"
ALLOW="${AIXDECISION_ALLOW:-10.0.2.2}"
IMAGE="${AIXDECISION_IMAGE:-aixdecision:pytorch}"
NAME="aixdecision-$PORT"
DEPS="$WORK/inference-deps"

RUNTIME_IMAGE="pytorch/pytorch:2.11.0-cuda13.0-cudnn9-runtime@sha256:bfbb4a2b4fdba0fefdb428ea737e626d61bb3daf74a16e1ff935bdb03aa7c3f0"
DEVEL_IMAGE="pytorch/pytorch:2.11.0-cuda13.0-cudnn9-devel@sha256:6e8a7a6dedf900096f90190f66f988e7e658cda4f1e6cbc7c17e3a38980a4f89"

log() { printf '\033[1;36m[aixdecision]\033[0m %s\n' "$*"; }

need() {
  [ -f "$MODEL/model.safetensors" ] || { echo "model snapshot missing: $MODEL/model.safetensors (hf download aiXcoder/aiXdecision-261115 --local-dir $MODEL)" >&2; exit 1; }
  [ -f "$CODE/deployment/fetch_dependencies.py" ] || { echo "code missing: $CODE (clone aiXcoder-plugin/aiXdecision-4b)" >&2; exit 1; }
}

build_ngc() {
  need
  mkdir -p "$WORK/cache" "$WORK/tmp"
  local dockerfile="${AIXDECISION_NGC_DOCKERFILE:-$(dirname "$0")/aixdecision-ngc.Dockerfile}"
  [ -f "$dockerfile" ] || { echo "missing $dockerfile" >&2; exit 1; }
  log "building $IMAGE from the local NGC PyTorch image (no Docker Hub needed)"
  cp "$dockerfile" "$CODE/Dockerfile.ngc"
  docker build -f "$CODE/Dockerfile.ngc" -t "$IMAGE" "$CODE"
}

build() {
  need
  mkdir -p "$WORK/cache" "$WORK/tmp" "$DEPS/tmp"
  if [ ! -f "$DEPS/.fetch-complete" ]; then
    log "fetching pinned wheels + CUDA compat (one time)"
    docker run --rm --name aixdecision-fetch-deps \
      --read-only -e NVIDIA_VISIBLE_DEVICES=void -e TMPDIR=/deps/tmp \
      -v "$CODE:/code:ro" -v "$DEPS:/deps" \
      --entrypoint python "$RUNTIME_IMAGE" \
      /code/deployment/fetch_dependencies.py --output /deps
    touch "$DEPS/.fetch-complete"
  fi
  if ! ls "$DEPS"/built/causal_conv1d-*.whl >/dev/null 2>&1; then
    log "building causal_conv1d for the A2 (sm_86) - a few minutes"
    docker run --rm --name aixdecision-build-extension --network none --read-only \
      -e NVIDIA_VISIBLE_DEVICES=void -e TORCH_CUDA_ARCH_LIST="${TORCH_CUDA_ARCH_LIST:-8.6}" \
      -v "$CODE:/code:ro" -v "$DEPS:/deps" --entrypoint sh "$DEVEL_IMAGE" \
      /code/deployment/build_extension.sh /deps
  fi
  log "building $IMAGE"
  docker buildx build --load --network none \
    --build-context "inference_deps=$DEPS" -t "$IMAGE" "$CODE"
}

start() {
  need
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    if docker image inspect nvcr.io/nvidia/pytorch:25.09-py3 >/dev/null 2>&1; then
      build_ngc
    else
      build
    fi
  fi
  if docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
    log "$NAME already running on port $PORT"
    return 0
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  mkdir -p "$WORK/cache" "$WORK/tmp"
  log "starting $NAME (gpu $GPU, port $PORT)"
  docker run -d --rm --name "$NAME" --gpus "device=$GPU" \
    --read-only -p "$BIND:$PORT:8090" \
    -v "$MODEL:/model:ro" -v "$WORK:/work" \
    "$IMAGE" --model /model --host 0.0.0.0 --port 8090 --verify-weights >/dev/null
  # The first start loads 9 GB of BF16 weights and warms Triton kernels.
  for i in $(seq 1 240); do
    if curl -fsS -m 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      log "ready: http://127.0.0.1:$PORT/health"
      curl -sS "http://127.0.0.1:$PORT/health"; echo
      return 0
    fi
    sleep 2
  done
  echo "service did not become healthy; last logs:" >&2
  docker logs --tail 40 "$NAME" >&2
  exit 7
}

# Docker publishes ports through its own iptables chains, so ufw does not see
# them. DOCKER-USER is the supported hook: allow one source, drop the rest.
firewall() {
  if [ "$BIND" = "127.0.0.1" ] || [ "$BIND" = "::1" ]; then
    log "loopback bind ($BIND): no firewall rule needed"
    return 0
  fi
  local sudo=""
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then sudo="sudo"; fi
  $sudo iptables -C DOCKER-USER -p tcp --dport "$PORT" -s "$ALLOW" -j RETURN 2>/dev/null ||
    $sudo iptables -I DOCKER-USER 1 -p tcp --dport "$PORT" -s "$ALLOW" -j RETURN
  $sudo iptables -C DOCKER-USER -p tcp --dport "$PORT" -j DROP 2>/dev/null ||
    $sudo iptables -I DOCKER-USER 2 -p tcp --dport "$PORT" -j DROP
  log "firewall: :$PORT open to $ALLOW only (DOCKER-USER)"
}

stop() { docker rm -f "$NAME" >/dev/null 2>&1 && log "stopped $NAME" || log "$NAME not running"; }

status() {
  echo "bind: $BIND:$PORT -> 8090 (allow $ALLOW)"
  docker ps --filter "name=$NAME" --format '{{.Names}}  {{.Status}}  {{.Ports}}' || true
  echo "health: $(curl -sS -m 5 "http://127.0.0.1:$PORT/health" 2>&1 || echo unreachable)"
  nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv,noheader | sed -n "$((GPU+1))p"
}

case "${1:-start}" in
  build) build ;;
  build-ngc) build_ngc ;;
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  firewall) firewall ;;
  status) status ;;
  logs) docker logs -f --tail 100 "$NAME" ;;
  shell) docker exec -it "$NAME" sh ;;
  *) echo "usage: $0 build|build-ngc|start|stop|restart|status|firewall|logs|shell" >&2; exit 2 ;;
esac
