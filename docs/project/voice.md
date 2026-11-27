# 本地语音项目总结

## 已打通的本地语音链路

**浏览器朗读**。Pi Web 把朗读请求交给 Pi Server，服务端用内部 Bearer 凭据请求本机 Pi Voice Service。流式路径把合成的 PCM 转发给浏览器播放，非流式路径生成 WAV，由 Pi Server 提供音频访问。浏览器调试播放器可以单独验证本机模型的流式合成。参见[本地启动脚本](../../services/voice/scripts/start-local.sh)和[流式调试播放器](../../services/voice/examples/faster_qwen3_tts_stream_player.py)。

**发布对话页的麦克风对话**。2026 年 9 月 3 日的真实端到端验收记录确认了以下链路。

1. 浏览器采集 16 kHz 单声道 PCM16LE，经 Debussy 同源 `/api/voice-engine` WebSocket 代理发送给本机 VoxEMW Voice Service。
2. VoxEMW 用 Silero VAD 判定用户说完，再用本地 Qwen3-ASR 0.6B 识别并返回 `asr.final`。
3. 发布对话页把识别文本通过已有的文本提交路径送入当前 Conversation，Agent 回复正常显示。
4. 页面按句串行把可见助手回复送给 VoxEMW，用本地 Qwen3-TTS 12Hz 0.6B Base 合成，再在浏览器连续播放 PCM。

这个验收确认的是在本机运行的 ASR 和 TTS。文本 Agent 由发布版本所选模型处理，验收记录未确认该模型也在本机运行。VoxEMW 是独立服务，验收时监听 `ws://127.0.0.1:19000/ws`。复现时需要先启动 VoxEMW，在 Debussy 配置 `PI_VOICE_ENGINE_URL` 和 `PI_VOICE_ENGINE_TOKEN`，并为发布版本启用 `realtimeVoice`。参见[代理配置](../../runtimes/pi/packages/server/src/embed/voice-engine/config.ts)。

历史真实验收见 Git 中 `200b2f9^:runtimes/pi/docs/voice-engine-onboarding.md` 的 Task F。当前仓库的[代理集成测试](../../runtimes/pi/packages/server/test/load/voice-engine-e2e.test.ts)使用真实 PostgreSQL、Redis、WebSocket 代理和模拟 VoxEMW 上游，验证票据与双向帧转发。复验真实语音需要另外启动本地模型，并从发布页实际录音和播放。

### 实现细节与验收效果

| 实现 | 验收效果 |
| --- | --- |
| 浏览器通过同源 WebSocket 接入，Debussy 消费一次性票据并在服务端注入上游认证。开发环境对 `/api/voice-engine` 启用 WebSocket 转发。 | 发布页可在现有认证边界内接通本机引擎，VoxEMW 的地址和服务凭据由服务端管理。 |
| 浏览器每 20 ms 发送 320 个采样点。VoxEMW 跨帧累计数据以满足 Silero 的 512 点窗口，并保留余量。 | 停顿后由服务端自动收口并返回最终识别文本。联调修复了帧长不匹配及识别期间尾帧误报忙碌的问题。 |
| `asr.final` 复用原有文本提交，Agent 可见回复按句切分并串行送入 TTS。 | 语音输入沿用原 Conversation 的上下文和回复流程。真实验收中，回复文字正常显示，合成音频连续播放。 |

当时的验收覆盖一次用户讲话、识别、Agent 回复和语音播报。自动下一轮监听、语音打断和断线重连不在该次验收范围内。验收记录未提供端到端延迟、识别准确率或并发吞吐的量化结果。

### 项目或简历表述示例

以下表述以实际负责的模块为准。

> 实现 Debussy 发布对话页的本地语音交互链路，通过同源 WebSocket 和一次性票据接入 VoxEMW。用 Silero VAD 与 Qwen3-ASR 完成语音断句和识别，将识别结果接入已有 Agent 会话，再按句串行驱动本地 Qwen3-TTS。修复浏览器音频帧与 VAD 窗口不匹配的问题，并用真实麦克风完成从说话到回复播报的端到端验收。

