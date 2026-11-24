#!/bin/bash

cd "$(dirname "$(dirname "$(realpath "$0")")")"

# 激活 Qwen3.8 NVFP4 专用环境
source .venv/bin/activate

# 本地离线运行
export HF_HOME="$HOME/.cache/huggingface"
export HF_HUB_OFFLINE=1

# Blackwell / FlashInfer
export FLASHINFER_DISABLE_VERSION_CHECK=1
export CUTE_DSL_ARCH=sm_121a

MODEL_PATH="$PWD/model"

nohup vllm serve "$MODEL_PATH" \
    --host 0.0.0.0 \
    --port 8000 \
    --served-model-name Qwen \
    --tensor-parallel-size 1 \
    --trust-remote-code \
    --dtype auto \
    --kv-cache-dtype fp8 \
    --gpu-memory-utilization 0.8 \
    --max-model-len 262144 \
    --max-num-seqs 4 \
    --max-num-batched-tokens 8192 \
    --enable-chunked-prefill \
    --enable-prefix-caching \
    --enable-prompt-tokens-details \
    --enable-auto-tool-choice \
    --tool-call-parser qwen3_xml \
    --reasoning-parser qwen3 \
    --speculative-config '{"method":"mtp","num_speculative_tokens":2}' \
    > "$PWD/vllm.log" 2>&1 &

echo $! > "$PWD/vllm.pid"

echo "Qwen3.8-27B-NVFP4 vLLM 已启动"
echo "PID: $(cat "$PWD/vllm.pid")"
echo "日志: $PWD/vllm.log"
