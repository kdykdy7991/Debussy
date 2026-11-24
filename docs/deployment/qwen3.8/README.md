# Qwen3.8-27B-NVFP4 / vLLM 新机器部署记录

记录时间：2026-11-16（中国标准时间）。依据本机运行进程、启动脚本、Python 环境、启动日志和 API 检查整理。此方案以**相同 GPU 和操作系统的机器**为复现目标；尚未在一台全新机器完成从零部署，因此不能承诺不同硬件或全新环境一次成功。

## 当前实际运行版本

| 层级 | 实测值及含义 |
|---|---|
| 模型 | `unsloth/Qwen3.8-27B-NVFP4`，ModelScope 下载，NVFP4 量化；本机模型目录实际指向 `Qwen3___8-27B-NVFP4` |
| 服务模型名 | `Qwen`；OpenAI 兼容接口 `http://127.0.0.1:8000/v1` |
| GPU | NVIDIA RTX PRO 5000 Blackwell，48,935 MiB，compute capability 12.0；单卡 |
| 显卡驱动 | 595.84；`nvidia-smi` 显示 CUDA 13.2 为**驱动支持的最高 CUDA 版本**，不是 PyTorch 运行时版本 |
| OS / CPU 架构 | Ubuntu 24.04.4 LTS，x86_64；内核 `7.0.0-28-generic` |
| Python / 环境管理 | CPython 3.13.14；原环境通过 uv 0.11.18 创建 |
| vLLM | 0.27.1 |
| PyTorch / CUDA | `torch 2.13.0+cu130`，`torch.version.cuda=13.0`；`nvidia-cuda-runtime=13.0.96` |
| cuDNN / NCCL | 9.20.0.48 / 2.29.7 |
| Transformers / Triton | 5.15.0 / 3.7.1 |
| FlashInfer / CUTLASS DSL | `flashinfer-python 0.6.16.post3` / `nvidia-cutlass-dsl 4.6.0` |
| 量化支持 | `compressed-tensors 0.17.0`；日志显示 NVFP4 GEMM 使用 FlashInfer Cutlass，attention 使用 FlashInfer |
| 系统 CUDA Toolkit | `/usr/local/cuda` 指向 13.1，`nvcc` 13.1.80；与 PyTorch 自带的 CUDA 13.0 不是同一项，尚未验证去掉系统 toolkit 能否冷启动 |
| 内存 / 模型磁盘 | 本机 RAM 125 GiB；模型目录约 22 GiB，日志记录权重 21.81 GiB；迁移需为模型、Python 包、编译缓存及其临时文件预留额外空间 |

全部已安装 Python 包见同目录 [requirements-observed.txt](requirements-observed.txt)。这是环境快照，不含包来源、wheel 哈希，也不能证明安装包没被本地修改；它不是经过全新安装验证的锁文件。

本机启动日志显示模型权重加载约 22.13 GiB，启动时剩余 KV cache 12.87 GiB；服务进程实际观察到约 41,202 MiB 显存。262,144 是单请求上下文上限，启动日志估计该长度下最大并发约 1.41，不能理解为 4 个满长度请求同时运行。显存使用随输入和其他 GPU 进程变化。

## 自行下载模型

模型来源是 ModelScope，模型 ID：`unsloth/Qwen3.8-27B-NVFP4`。在可以联网的机器上安装 ModelScope 客户端后，执行：

```bash
modelscope download --model unsloth/Qwen3.8-27B-NVFP4
```

这是源机历史上使用的下载命令。下载完成后，将完整模型目录放到部署目录的 `model/` 下，然后进入该目录执行 `sha256sum -c ../guide/model-sha256.txt`。下载的 `master` 版本可能发生变化，以校验结果为准；如果校验失败，不能认定与源机模型一致。模型仓库地址：<https://modelscope.cn/models/unsloth/Qwen3.8-27B-NVFP4>。

## 迁移前准备：在源机器打包

1. 确认新机器使用同款 GPU、Ubuntu 24.04 x86_64、驱动 595.84、Python 3.13.14；`nvidia-smi` 必须能正常看到 GPU。准备至少 48 GiB 显存以及足够的系统内存和磁盘。本机上测试的是 125 GiB 内存，较小内存尚未验证。
2. 完整复制模型目录（跟随符号链接，包含 `model_mtp.safetensors`、tokenizer、配置和聊天模板）：

   ```bash
   mkdir -p /tmp/qwen38-transfer/model
   rsync -aL /home/hello/.cache/modelscope/hub/models/unsloth/Qwen3.8-27B-NVFP4/ /tmp/qwen38-transfer/model/
   cp -a docs/deployment/qwen3.8 /tmp/qwen38-transfer/guide
   cd /tmp/qwen38-transfer/model
   sha256sum -c ../guide/model-sha256.txt
   ```

   将 `/tmp/qwen38-transfer` 整个传给新机器。模型目录中 `.mv` 显示 `Revision:master`，并非固定提交；应以复制后的文件及校验和为准。历史命令曾使用 `modelscope download --model unsloth/Qwen3.8-27B-NVFP4`，但直接重新下载 master 不保证内容一致。
3. 为减少软件源变化风险，应把当前环境使用的**原始 wheel 包和 Python 3.13.14 安装包**一起归档。历史记录仅有 `uv pip install "vllm>=0.25.0" "flashinfer-python>=0.6.13" "nvidia-cutlass-dsl>=4.5.2" --torch-backend=auto`，没有记录完整包索引及 wheel 哈希，无法从中确定唯一安装来源。若原始 wheel 已不可取得，按下方版本清单重建并在新机器测试；不要把复制的虚拟环境当作可移植安装包。

## CUDA Toolkit 安装（新机器 Ubuntu 24.04 x86_64）

本方案明确以源机的 **CUDA Toolkit 13.1.0 / nvcc 13.1.80** 为复现基线。源机 Debian 包版本为 `cuda-toolkit-13-1=13.1.0-1`、`cuda-compiler-13-1=13.1.0-1`、`cuda-nvcc-13-1=13.1.80-1`。这不是已经证明的最低版本要求；其他版本未经过本方案验证。nvcc 随 Toolkit 安装，无须另找独立安装器。

在新机器已安装并验证 NVIDIA 驱动后，按 NVIDIA 官方网络仓库方式安装，显式指定上述版本：

```bash
wget https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
sudo dpkg -i cuda-keyring_1.1-1_all.deb
sudo apt-get update
sudo apt-get install \
  cuda-toolkit-13-1=13.1.0-1 \
  cuda-compiler-13-1=13.1.0-1 \
  cuda-nvcc-13-1=13.1.80-1
export CUDA_HOME=/usr/local/cuda-13.1
export PATH="$CUDA_HOME/bin:$PATH"
```

环境变量在启动服务的同一终端设置；后续终端可重新执行这两行 export。它们用于明确选择安装的 Toolkit，不增加 vLLM 启动参数。

安装后核对：

```bash
command -v nvcc
nvcc --version
dpkg-query -W -f='${Package} ${Version}\n' cuda-toolkit-13-1 cuda-compiler-13-1 cuda-nvcc-13-1
nvidia-smi
```

预期 `nvcc` 来自 `/usr/local/cuda-13.1/bin`，输出 `release 13.1, V13.1.80`。不要用未指定版本的 `apt install cuda`、`apt install cuda-toolkit` 或发行版的 `nvidia-cuda-toolkit` 替代本步骤。如果仓库提示指定版本不可用，应使用 NVIDIA 的 13.1.0 归档安装包，不能直接改成最新版后当作同一环境。

此命令固定了 Toolkit 元包、compiler 元包及 nvcc 的版本，未锁定每一个系统级间接依赖；它是依据源机包版本和官方安装方式整理的命令，尚未在全新机器执行验证。Python 依赖清单内的 `cuda-toolkit`、`nvidia-cuda-nvcc` 是虚拟环境中的包，仍按该清单安装，与本节系统安装分别核对。

依据：[NVIDIA CUDA 13.1.0 Linux 安装指南](https://docs.nvidia.com/cuda/archive/13.1.0/cuda-installation-guide-linux/index.html)、[Ubuntu 24.04 官方仓库](https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/)。

## 在新机器安装和启动

1. 安装与上表一致的 NVIDIA 驱动和 Python 3.13.14，并完成上节 CUDA Toolkit 安装，确认 `nvidia-smi` 正常。需要使用可信的 Python 包源，保证能获取清单中 `+cu130` 的 PyTorch 及所有匹配 Linux x86_64 / CPython 3.13 的 wheel；如果使用内部镜像或 wheelhouse，须保留这些具体文件。以下是重建方法，**因原始索引未知，尚未在空环境验证**：

   ```bash
   cd /path/to/qwen38-transfer
   python3.13 -m venv .venv
   . .venv/bin/activate
   python -m pip install -r guide/requirements-observed.txt
   python -m pip check
   python -c 'import sys,torch,vllm; print(sys.version); print("vllm",vllm.__version__,"torch",torch.__version__,"CUDA",torch.version.cuda); print("GPU available",torch.cuda.is_available())'
   ```

   若 Python 的 venv 未自带 pip，先通过系统发行版或可信的 Python 安装方式提供 pip。若找不到对应 wheel 或依赖冲突，需恢复原始包源或 wheelhouse，不能随意升级、替换 PyTorch 或 vLLM 后仍称为同一环境。包版本的准确性以原环境快照为准。
2. 校验模型并启动：

   ```bash
   cd /path/to/qwen38-transfer/model
   sha256sum -c ../guide/model-sha256.txt
   cd ..
   . .venv/bin/activate
   bash guide/start.sh
   tail -f vllm.log
   ```

   启动脚本以源机已测试脚本为准，vLLM 参数及其值完全一致；仅将工作目录、虚拟环境、模型、缓存和日志路径适配为新机器路径。它使用 `nohup` 后台启动，PID 和日志保存在迁移目录下；显示“已启动”只表示进程已创建，请继续检查日志和接口。首次加载及编译可能较慢。与源机一致，服务监听 `0.0.0.0:8000` 且未配置 API key，请限制网络访问。模型使用 `--trust-remote-code`，只迁移可信模型文件。
3. 新终端验证，直到模型接口返回 `Qwen`，再执行推理：

   ```bash
   curl --fail --noproxy '*' http://127.0.0.1:8000/v1/models
   curl --fail --noproxy '*' http://127.0.0.1:8000/v1/chat/completions \
     -H 'Content-Type: application/json' \
     -d '{"model":"Qwen","messages":[{"role":"user","content":"Reply with exactly: OK"}],"max_tokens":100,"temperature":0,"chat_template_kwargs":{"enable_thinking":false}}'
   ```

   返回 JSON 中 `choices[0].message.content` 为 `OK` 即基本推理通过。实际长上下文、并发、工具调用和目标业务还须分别验收。查看日志时按 Ctrl-C 退出日志查看，不会停止服务。需要停止时，先确认 `vllm.pid` 中的 PID 仍是该服务进程，再执行 `kill "$(cat vllm.pid)"`。

## 参数及排障

启动脚本保留当前进程的模型参数：单卡、FP8 KV cache、`gpu-memory-utilization=0.8`、最大上下文 262144、4 个序列、batch token 8192、chunked prefill、prefix caching、`qwen3_xml` 工具解析、`qwen3` 推理解析、MTP 投机 token 数 2。本机还设置 `HF_HOME`、`HF_HUB_OFFLINE=1`、`FLASHINFER_DISABLE_VERSION_CHECK=1`、`CUTE_DSL_ARCH=sm_121a`；该架构值是现有实测配置，不应直接迁移至其他架构。模型默认 generation 配置会覆盖 vLLM 默认采样参数。

- 找不到 GPU 或 CUDA 初始化失败：先检查 `nvidia-smi`、驱动、目标 GPU 架构及 PyTorch CUDA 版本；`nvidia-smi` 的 CUDA 值不等于环境内运行时。
- 启动 OOM 或 KV cache 不足：排查其他 GPU 进程，释放显存；缩短上下文或降低并发会改变原配置，需要重新验证。
- 权重/模板丢失：检查路径和校验值，尤其是 MTP 权重；`HF_HUB_OFFLINE=1` 不会自动下载缺失文件。
- 端口占用：`ss -ltnp | grep ':8000'`，先释放端口；如确需修改端口，应在脚本中修改并重新验证，验证时同步修改 URL。
- 本机日志报告 speculative decoding 下 `min_p`、`logit_bias` 不生效，MTP token 数大于 1 可能降低接受率；prefix caching 的 Mamba 支持为实验性。日志还提示 FP8 KV cache 可能影响精度。
- 本次只验证了文本生成；启动日志对某个多模态处理器有 text-only 提示，不能据此保证图片或视频功能。

## 源机核对依据

源机进程：`/home/hello/server/qwen3.8/unsloth-nvfp4-env/bin/vllm`；启动脚本 `/home/hello/server/qwen3.8/start_Vllm.sh`，日志 `/home/hello/server/qwen3.8/vllm.log`。2026-11-16 `/v1/models` 返回模型 `Qwen`、最大上下文 262144；文本请求返回 `OK`。旧的 `/home/hello/server/vllm` 及 Qwen3.6 服务文档属于另一套部署，不适用于本记录。
