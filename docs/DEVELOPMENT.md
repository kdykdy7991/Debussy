# 开发指南

本文是 Debussy 日常开发的入口。发布和异常处置参考 [`product/RELEASE-SOP.md`](./product/RELEASE-SOP.md) 与 [`product/INCIDENT-SOP.md`](./product/INCIDENT-SOP.md)；实际环境和授权以当前部署为准。

## 工作目录

Pi Runtime 是当前主要开发工作区：

```bash
cd runtimes/pi
```

仓库根目录没有根级 `package.json`，npm 命令不要在仓库根目录运行。

## 环境要求

- Node.js 22.19 或更高版本；
- npm；
- Docker Compose，用于本地 PostgreSQL 与 Redis；
- OpenSSL，用于生成本地 Embed 签名密钥；
- Git 子模块，用于形象研究资源。

## 首次准备

```bash
git submodule update --init --recursive
cd runtimes/pi
npm ci --ignore-scripts
cp .env.web.example .env.web.local
```

`.env.web.local` 是本机配置，不提交到 Git。默认端口定义和可选覆盖项见 [`.env.web.example`](../runtimes/pi/.env.web.example)。

## 启动管理员工作台

```bash
cd runtimes/pi
npm run dev:admin
```

该命令启动本地 PostgreSQL、Redis，以及承载 Control/Data/Runtime Plane 路由的单个 Node 服务进程（`packages/server/src/web/cli.ts`）和 Vite 管理界面；三个 Plane 是同一进程内的路由分组，不是三个独立进程。实际访问地址以终端输出为准。

停止本地基础设施：

```bash
npm run dev:admin:down
```

不需要发布基础设施时，可只启动基础 Web 会话环境：

```bash
npm run dev:web
```

### 由 systemd 用户单元托管（本机 5176 / 8768）

本机 5176（Web）与 8768（后端）当前由 systemd 用户单元 `pi-dev-stack` 托管，不再来自终端里的前台进程：

```bash
# 查看状态与日志
systemctl --user status pi-dev-stack
journalctl --user -u pi-dev-stack -f

# 重启（等价于重新执行 scripts/start-admin-dev.sh）
systemctl --user restart pi-dev-stack

# 交回手动管理前先停掉单元，避免两套进程抢端口
systemctl --user stop pi-dev-stack
cd runtimes/pi && npm run dev:admin
```

该单元的等价启动命令（在仓库根目录执行，`$PWD` 展开为本仓库路径）：

```bash
systemd-run --user --unit=pi-dev-stack --collect \
  --working-directory="$PWD/runtimes/pi" \
  --setenv=PATH="$(dirname "$(command -v node)"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  bash scripts/start-admin-dev.sh
```

`--setenv=PATH` 必须包含当前 Node（版本见 `runtimes/pi/.nvmrc`）。systemd 用户环境不会继承交互 shell 的 nvm PATH；缺少时单元会立即失败，日志为 `Unable to determine Node.js version`，端口也不会起来。

注意事项：

- `scripts/start-web-dev.sh` 启动前会预检 8768/5176，端口被占用时直接退出。因此手动 `npm run dev:admin` 前必须先停掉 `pi-dev-stack`，否则会出现端口冲突或“新旧两套服务并存”的裂脑状态。
- `.env.web.local` 已固定 `PI_WEB_TOKEN`，托管启动会沿用它。绕过启动脚本单独重启 Vite 或后端，容易再次出现 `WebSocket transport failed`。
- 后端以 `tsx` 前台方式运行、非 watch 模式，修改服务端代码后必须 `systemctl --user restart pi-dev-stack`，仅刷新浏览器不会加载新路由或新投影。
- 这是当前用户会话下的临时单元；用户会话完全退出后可能停止，需要长期常驻时应另行配置 lingering 或系统级服务。

若需要在受信任的局域网访问开发工作台，Vite 可读取本机忽略文件 `runtimes/pi/.env.web.lan-admin.local`。文件权限设为 `0600`，配置 `origin`（当前监听的 HTTP IPv4 地址及端口）、`password`（32 字节随机值的 64 位十六进制编码）和 `expiresAt`（Unix 毫秒，设为 `null` 时密码不过期）。默认允许全部私有 IPv4 网段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）及本机回环地址访问，无需按子网逐个配置；如需额外放行其他 IPv4 网段，可用 `allowedClientCidrs` 数组添加。网段校验基于 TCP 对端地址，且访问仍需登录。访问者打开根地址，在登录页使用用户名 `admin` 与文件里 `password` 的值，有效会话最长 15 分钟。删除文件可立即关闭该访问。HTTP 上的密码和会话应只用于受信任的局域网。

开发服务监听局域网地址时，私有 IPv4 网段内可直接分享 `/api/aaas-docs/`。Router 文档页面、页面资源和公开 OpenAPI 可免登录读取。控制台仍按上面的方式登录，API 调用仍需相应凭据。

## 依赖更新

- 按锁文件完整安装：`npm ci --ignore-scripts`
- 本地补齐或更新依赖：`npm install --ignore-scripts`
- 只刷新锁文件：`npm install --package-lock-only --ignore-scripts`
- 依赖与锁文件属于需要审查的代码，不执行未经确认的生命周期脚本。

## 方案选型

正式实现非简单通用能力前：

- 先检查仓库现有代码、依赖和上游 runtime 是否已经提供能力。
- 再调查维护活跃、许可证兼容的成熟外部方案。
- 对最接近需求的候选做最小原型，以真实核心场景比较效果和接入成本。
- 只有现有方案存在明确、不可接受的缺口时才完整自研，并记录证据。
- 选用第三方方案后应通过本地适配层隔离变化，避免业务代码无边界依赖外部 API。

Chat 流式渲染动画曾在未先验证成熟方案的情况下进入自研，投入较多但效果未达目标，最终改用 FlowToken。该案例形成的长期规则是“先调查和验证，再决定复用或自研”，而不是要求所有相似功能固定使用 FlowToken。

## 检查与测试

代码修改后运行完整检查：

```bash
npm run check
```

`npm run check` 会以 `biome check --write` 形式改写格式问题，并包含 Agent API 契约门禁（`check:aaas-api`：校验编排契约文件与 `runtimes/pi/docs/aaas-api-integration.md` 的哈希）。改动契约文件后必须同步更新 `runtimes/pi/scripts/aaas-contract-hashes.json`，否则该门禁会失败。

Web 类型检查：

```bash
npm run typecheck --workspace=@earendil-works/pi-web
```

运行非 E2E 测试集合：

```bash
./test.sh
```

运行单个 Web 测试：

```bash
cd packages/web
node ../../node_modules/vitest/dist/cli.js --run test/path-to-test.test.ts
```

不要直接运行完整 Vitest 套件；环境中的端点或密钥可能激活 E2E 测试。

## 常见问题

### Vite 无法解析新依赖

拉取包含 `package-lock.json` 变更的代码后，在 `runtimes/pi` 运行：

```bash
npm ci --ignore-scripts
```

### 形象资源文件不存在

初始化或更新 Git 子模块：

```bash
git submodule update --init --recursive
```

### Chat 显示连接失败

确认通过 `npm run dev:admin` 启动，而不是直接进入 Web package 运行 Vite。管理员会话依赖启动脚本配置 Control Plane 代理和本地凭据。

### 本地服务端口冲突

在 `.env.web.local` 调整 `PI_WEB_UI_PORT`、`PI_WEB_SERVER_PORT`，必要时同时调整 Admin PostgreSQL 和 Redis 端口。修改后完整重启开发环境。

若本机由 `pi-dev-stack` 托管，先 `systemctl --user stop pi-dev-stack` 再改端口并重新启动，避免旧单元继续占用 5176/8768。

## 代码与文档规则

- 仓库详细代码规范以 [`runtimes/pi/AGENTS.md`](../runtimes/pi/AGENTS.md) 为准。
- 不直接修改 `packages/ai/src/models.generated.ts`，应通过生成脚本更新。
- 需求和实现状态以当前任务、代码和测试为准；历史方案不作为现行契约。
