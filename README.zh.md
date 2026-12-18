# `@ai-workspace-lab/dsh-release-orchestrator`

面向 DeepSeek Harness（`dsh` `0.2.2-rc.5` / Cordis 架构）与 XWorkmate 的**独立可插拔 L3 多端发版编排插件**。

> **平台范围**：覆盖 **macOS、iOS、Android、Windows、Linux** 五端，并在类型系统与运行时校验层**明确排除鸿蒙（HarmonyOS / OHOS）**。

---

## 核心能力

1. **七阶段确定性可断点续跑状态机**
   - `preflight`：检查 Git 工作树与分支、`pubspec.yaml`（`x.y.z+N`）与五端原生版本号/MSIX 一致性、Tag 正则（`vX.Y.Z` / `vX.Y.Z-BUILD` / `vX.Y-YYYY.M.D`）、工具链、脱敏凭据就绪状态、Vault OIDC `bound_claims` 对齐及可选 ACP 只读审计。
   - `tag_and_freeze`：创建并幂等推送 Annotated Tag（内置 SSH→HTTPS 回退与指数退避重试）。
   - `build_and_sign`：五端并行调度。默认**混合自托管**（本地 Mac 跑 macOS/iOS，远程 Linux/Windows 节点跑 Linux/Windows/Android），也支持 **GitHub Actions**（自动传齐 `--ref <tag>` 与 `-f release_ref=<tag>`）。
   - `store_upload`：上传 iOS/macOS 至 **TestFlight**、Android 至 Google Play、Windows 至 Microsoft Store `.msix`，前置不可变账本防覆盖校验。
   - `publish_artifacts`：发布 GitHub Release 并同步至 Cloudflare R2（`dl.svc.plus`）与 Aliyun OSS（`cn-dl.svc.plus`），生成 `release-matrix.json`。
   - `sync_distribution_and_gitops`：触发 `ai-workspace-infra/distribution` 目录刷新（含 Vault OIDC 失败修复指引），并自动生成/提交 `ai-workspace-infra/gitops` 中 `download-channels-configmap.yaml` 与 `helmrelease.yaml`（`delivery.svc.plus/rollout-revision`）变更。
   - `verify_and_announce`：实测 GitHub Release 产物数、双区 `release-matrix.json` 与下载页命中状态，输出脱敏 Markdown 报告（`report.md`）与中英文双语发布草稿。

2. **ACP / Headless Code Agent 协同调度**
   - 优先软注入 `@ai-workspace-lab/dsh-subagent-acp`（`ctx.subagentAcp`），缺失时自动使用内置 `acp-stdio` / `codex-exec-json` / `gemini-headless` 适配层独立运行。
   - **默认测试/构建模型 Map**：
     - `codex-acp`：**GPT 6.1 terra (light 推理模式)**（`gpt-6.1-terra`, `reasoningEffort: "light"`）
     - `grok-build-acp`：**Grok 4.7**（`grok-4.7`）
     - `antigravity-acp`：**Gemini 4 Hydrogen (low)**（`gemini-4-hydrogen`, `reasoningEffort: "low"`）
   - 支持 `readonly`（合规预检、故障 RCA、公告润色）与 `worktree_repair`（隔离 `git worktree` 修复与校验），子进程强制经过 **Env Scrub** 剔除全部签名/云存储/Vault/GitHub 凭据。

3. **Fail-Closed 安全红线**
   - 状态持久化于 `$DSH_HOME/data/release-orchestrator/`，写盘与响应前强制拦截明文凭据。
   - 前端与 HTTP API 仅暴露脱敏布尔就绪状态（`credentialsReady`），严禁明文入库或入日志。
   - 不可变账本（`ledger.json`）禁止静默覆盖已发布的同号 `(tag, buildNumber)` 商店 Build 与产物 SHA256。

---

## 独立安装与验证

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run verify
```
