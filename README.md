# `@ai-workspace-lab/dsh-release-orchestrator`

Standalone L3 multi-platform deterministic release orchestrator plugin for DeepSeek Harness (`dsh` `0.2.2-rc.5` / Cordis architecture) & XWorkmate.

> **Platform Scope**: Covers **macOS, iOS, Android, Windows, and Linux** — HarmonyOS / OHOS is explicitly excluded at both the type and runtime validation layers.

---

## Features

1. **7-Stage Deterministic Idempotent State Machine (`ReleaseStateMachine`)**
   - `preflight`: Git cleanliness & branch check, `pubspec.yaml` (`x.y.z+N`) vs native (`Info.plist`, `PacketTunnel/Info.plist`, `build.gradle`, `Runner.rc`, `nfpm.yaml`, `msix_config`) version parity, tag regex (`vX.Y.Z`, `vX.Y.Z-BUILD`, `vX.Y-YYYY.M.D`), toolchain & credential readiness probe, Vault OIDC `bound_claims` verification, and optional ACP `readonly` compliance audit.
   - `tag_and_freeze`: Idempotent annotated tag creation and push with SSH→HTTPS remote fallback and exponential backoff retries.
   - `build_and_sign`: 5-platform parallel execution via `hybrid_self_hosted` (local Mac for macOS/iOS via `fastforge`/`fastlane`/`xcodebuild` + remote SSH/Woodpecker/`ds-harness-remote` nodes for Linux/Windows/Android) or `github_actions` (`gh workflow run --ref <tag> -f release_ref=<tag>`).
   - `store_upload`: TestFlight (`xcrun altool` / `fastlane pilot`), Google Play (`fastlane supply`), and Microsoft Store `.msix` submission with immutable build monotonicity enforcement.
   - `publish_artifacts`: GitHub Release asset upload + Cloudflare R2 (`dl.svc.plus`) & Aliyun OSS (`cn-dl.svc.plus`) sync + `release-matrix.json` generation.
   - `sync_distribution_and_gitops`: Triggers `ai-workspace-infra/distribution` catalog refresh workflow (with actionable Vault OIDC remediation hints on auth failures) and generates/applies `ai-workspace-infra/gitops` `download-channels-configmap.yaml` + `helmrelease.yaml` (`delivery.svc.plus/rollout-revision`) updates.
   - `verify_and_announce`: Live verification of GitHub Release assets, dual-region `release-matrix.json`, and download page (`https://xconnect.svc.plus/download?product=<id>`), plus sanitized Markdown report (`report.md`) and bilingual ZH/EN announcement drafts.
   - **Resume & Per-Platform Retry**: Pause on failure and resume from any stage or retry only specific failed platforms without re-running completed work.

2. **ACP / Headless Code Agent Integration (`AcpCodeAgentBridge`)**
   - Soft-injects `@ai-workspace-lab/dsh-subagent-acp` (`ctx.subagentAcp`) when installed, with a built-in `acp-stdio` / `codex-exec-json` / `gemini-headless` fallback so it works standalone.
   - Supports `antigravity-acp` (`agy`), `codex-acp` (`codex-acp` / `codex`), `grok-build-acp` (`grok`), and `gemini-acp` (`gemini`).
   - **Default Build & Test Model Map**:
     - `codex-acp`: **GPT 6.1 terra (light)** (`model: "gpt-6.1-terra"`, `reasoningEffort: "light"`)
     - `grok-build-acp`: **Grok 4.7** (`model: "grok-4.7"`)
     - `antigravity-acp`: **Gemini 4 Hydrogen (low)** (`model: "gemini-4-hydrogen"`, `reasoningEffort: "low"`)
   - Modes: `readonly` (audit, failure RCA, release notes) and `worktree_repair` (isolated `git worktree` fixes + verification checks).
   - Strict **Env Scrubbing**: All signing, Apple, ASC, Google Play, Windows PFX, Vault, GitHub, R2, and OSS tokens are stripped from ACP child environments.

3. **Fail-Closed Security & Persistence**
   - State persisted atomically under `$DSH_HOME/data/release-orchestrator/` (`projects.json`, `ledger.json`, `runs/index.json`, `runs/<runId>/run.json`, `logs.ndjson`, `report.md`).
   - Zero plaintext credentials in DOM, `localStorage`, state files, HTTP responses, or logs.
   - Immutable ledger (`ledger.json`) blocks overwriting published `(tag, buildNumber)` store builds or artifact SHA256 digests.

---

## Standalone Installation

```bash
dsh plugin install @ai-workspace-lab/dsh-release-orchestrator
# or install into a specific DSH profile via pnpm/npm without modifying dsh-distro core manifests
```

---

## HTTP Endpoints (`/plugins/release-orchestrator/*`)

- `GET /plugins/release-orchestrator/projects`
- `PUT /plugins/release-orchestrator/projects/:id`
- `GET /plugins/release-orchestrator/acp/status`
- `POST /plugins/release-orchestrator/runs/preflight`
- `GET /plugins/release-orchestrator/runs`
- `POST /plugins/release-orchestrator/runs`
- `GET /plugins/release-orchestrator/runs/:runId?afterSeq=0`
- `POST /plugins/release-orchestrator/runs/:runId/resume`
- `POST /plugins/release-orchestrator/runs/:runId/cancel`
- `POST /plugins/release-orchestrator/runs/:runId/acp-assist`

## Agent Tools (`ctx.tools`)

- `release_preflight`
- `release_run`
- `release_resume`
- `release_status`
- `release_verify`
- `release_acp_dispatch`

## Verification

```bash
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run verify
```
