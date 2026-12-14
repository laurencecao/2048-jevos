# Fallback build for hosts that cannot reach Docker Hub (auth.docker.io is
# blocked on the 2048-jevos GPU host). Uses the NGC PyTorch image that is
# already present there: torch 2.9 + CUDA 13.0 + nvcc, which is enough because
# transformers 5.8.1 only needs torch>=2.4 and falls back to its own torch
# kernels when causal_conv1d / flash-linear-attention are missing.
#
# Build it from the aiXdecision code directory:
#   cp deploy/aixdecision-ngc.Dockerfile <code>/Dockerfile.ngc
#   docker build -f <code>/Dockerfile.ngc -t aixdecision:ngc <code>
FROM nvcr.io/nvidia/pytorch:25.09-py3

WORKDIR /app

RUN pip install --no-cache-dir --root-user-action=ignore \
      -i https://pypi.tuna.tsinghua.edu.cn/simple \
      transformers==5.8.1 accelerate==1.13.0 aiohttp==3.13.5 \
      safetensors pydantic

COPY aixdecision/ /app/aixdecision/
COPY examples/ /app/examples/

ENV PYTHONDONTWRITEBYTECODE=1 \
    TMPDIR=/work/tmp \
    XDG_CACHE_HOME=/work/cache \
    HF_HOME=/work/cache/huggingface \
    TRITON_CACHE_DIR=/work/cache/triton \
    TORCH_EXTENSIONS_DIR=/work/cache/torch-extensions \
    OMP_NUM_THREADS=4 \
    OPENBLAS_NUM_THREADS=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1

EXPOSE 8090
ENTRYPOINT ["python", "-m", "aixdecision.server"]
CMD ["--model", "/model", "--host", "0.0.0.0", "--port", "8090"]
