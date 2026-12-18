# dsh-release-orchestrator（多宿主全平台发布编排器）

零外部运行时依赖的 TypeScript / Node.js 发布编排系统，仅支持 **5 个平台**（`macos`、`windows`、`linux`、`ios`、`android`，**明确排除 HarmonyOS / OpenHarmony**）。

支持跨 **DSH (`0.2.2-rc.5`)**、**Antigravity (AGY)**、**Codex**、**Claude Code**、**ChatGPT Custom GPT Actions**、**Grok Build** 与 **CLI** 统一编排与状态共享。

## 四层解耦架构

| 层级 | 包 / 目录 | 核心职责 |
| --- | --- | --- |
| 核心引擎层 | [`packages/core`](packages/core/package.json) | 7 阶段发布编排引擎、`SharedStateStore` 原子锁存储、5 平台强校验、凭据就绪探测、Fail-Closed 密钥脱敏与拦截 |
| 命令行层 | [`packages/cli`](packages/cli/src/cli.ts) | `projects`、`init-xconnect`、`credentials`、`preflight`、`run`、`status`、`resume`、`cancel`、`verify`、`announce`、`install-host` |
| MCP 与网关层 | [`packages/mcp-server`](packages/mcp-server/src/index.ts) | Stdio MCP 服务（`src/stdio.ts`）与 Bearer 鉴权 HTTP/REST 网关（`src/http-gateway.ts`） |
| DSH 插件层 | [`packages/dsh-plugin`](packages/dsh-plugin/package.json) | 面向 DSH `0.2.2-rc.5` 的 Cordis Host 路由、Agent 工具、Web UI 面板与 `cordis.patch.yml` |
| 共享 Skill | [`integrations/shared/SKILL.md`](integrations/shared/SKILL.md) | 跨宿主统一行为契约与安全红线 |
| 宿主适配层 | [`integrations/`](integrations) | AGY、Codex / Claude Code、Grok Build、ChatGPT Actions（`openapi.yaml`）适配包 |
| 示例配置 | [`examples/xconnect.project.json`](examples/xconnect.project.json) | `ai-workspace-xstream/xconnect-app` 五端发布配置示例 |

详细架构与数据流请参见 [`docs/architecture.md`](docs/architecture.md)。

## 快速开始

环境要求：**Node.js `>= 22.18`**（推荐 Node 24 原生 TypeScript 运行，零外部 npm 依赖）。

```bash
# 1. 运行全量单元测试与 CLI 冒烟检查
npm run check

# 2. 初始化示例 XConnect 五端项目配置
node packages/cli/src/cli.ts init-xconnect

# 3. 检查非明文凭据与工具链就绪状态
node packages/cli/src/cli.ts credentials

# 4. 打标或构建前强制执行 preflight 预检
node packages/cli/src/cli.ts preflight \
  --project xconnect-app \
  --tag v1.2.0 \
  --version 1.2.0 \
  --build 102

# 5. 以 dry-run 模式启动异步发布（立即返回 Job-Handle runId）
node packages/cli/src/cli.ts run \
  --project xconnect-app \
  --tag v1.2.0 \
  --version 1.2.0 \
  --build 102 \
  --dry-run

# 6. 查询状态 / 断点续跑 / 发布后校验 / 双语公告草稿
node packages/cli/src/cli.ts status <runId>
node packages/cli/src/cli.ts resume <runId>
node packages/cli/src/cli.ts verify --project xconnect-app --tag v1.2.0 --dry-run
node packages/cli/src/cli.ts announce <runId>
```

## 多宿主接入指南

### 1. Antigravity (AGY)
- 插件目录：[`integrations/agy-plugin/`](integrations/agy-plugin/README.md)
- 包含 `plugin.json`、`mcp.json`（`release-orch-mcp` stdio）、Skill 与常驻规则 `rules/release-guardrails.md`。

### 2. Codex 与 Claude Code
```bash
bash integrations/codex-skill/install.sh
```
- 幂等安装 Skill 至 `~/.agents/skills/release-orchestrator/SKILL.md`，并输出 `codex.config.snippet.toml`（`~/.codex/config.toml`）与 `claude-mcp.snippet.json`（`.mcp.json` / `~/.claude.json`）配置片段。

### 3. Grok Build
```bash
bash integrations/grok-build/install.sh
# 可选：传入 --register 自动执行 grok mcp add --scope project
```
- 安装 Skill、`/release` 斜杠命令模板（`integrations/grok-build/commands/release.md`）与 `.grok/config.toml`。

### 4. ChatGPT Custom GPT Actions
```bash
export RELEASE_ORCH_GATEWAY_TOKEN="替换为高强度随机令牌"
node packages/mcp-server/src/http-gateway.ts
```
- 在 ChatGPT Custom GPT Actions 中导入 [`integrations/gpt-actions/openapi.yaml`](integrations/gpt-actions/openapi.yaml)，并配置 HTTPS 反向代理与 Bearer 认证。

### 5. DSH (`0.2.2-rc.5`)
- 将 `@ai-workspace-lab/dsh-release-orchestrator`（`packages/dsh-plugin`）接入 DSH Cordis bundle（`cordis.patch.yml`）。

## 跨宿主共享状态目录

所有宿主读写同一份带文件锁保护的状态存储：
- 项目配置：`~/.config/release-orchestrator/projects.json`
- 运行记录：`~/.local/state/release-orchestrator/runs/<runId>.json`
- 可通过环境变量 `RELEASE_ORCH_HOME` 统一覆盖上述根目录。

## 安全与治理红线

- **仅支持 5 端**：`macos`、`windows`、`linux`、`ios`、`android`；任何 HarmonyOS / OpenHarmony（`harmonyos`、`ohos`、`hap`）请求均 Fail-Closed 拒绝。
- **零明文密钥**：禁止在配置、提示词、参数、日志或状态文件中出现任何 Token、密码、私钥或 `.p8` 原文；仅允许引用标识（`keychainProfile`、`vaultAddr`、`vaultRoleRef`、`ascKeyIdRef`、`githubAuthMode`）。
- **HTTP 网关 Fail-Closed**：未设置 `RELEASE_ORCH_GATEWAY_TOKEN` 时，`http-gateway.ts` 拒绝所有 `/mcp` 与 `/api/*` 请求（返回 `503`）。
- **生产变更必须人工确认**：必须先通过 `preflight` 与 `dryRun: true` 验证；在未获人类明确批准前，严禁执行正式打标、TestFlight/App Store/Google Play/Microsoft Store 上传、GitHub Release 发布或 GitOps PR 变更。
