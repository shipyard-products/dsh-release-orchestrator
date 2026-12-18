# Architecture: Multi-Host Release Orchestrator

`dsh-release-orchestrator` is a zero-external-dependency TypeScript/Node.js monorepo (`node >= 22.18`, Node 24 native TypeScript execution) designed around a **4-layer decoupled architecture** plus **multi-host integration adapters**. Any host (DSH, Antigravity/AGY, Codex, Claude Code, ChatGPT Custom GPT Actions, Grok Build, or the local CLI) shares the exact same orchestration engine and persistent state store.

---

## 1. Layer Breakdown

```text
+-----------------------------------------------------------------------------------+
|                          Host Surfaces & Integration Adapters                     |
|  DSH Web/Agent    Antigravity (AGY)    Codex / Claude Code    Grok Build   ChatGPT |
|  (dsh-plugin)     (agy-plugin/)        (codex-skill/)        (grok-build/) (Actions)|
+---------+-----------------+--------------------+-----------------+----------+------+
          |                 |                    |                 |          |
          | Cordis/Web      +--------------------+-----------------+          | REST +
          |                                      | stdio JSON-RPC 2.0         | Bearer
          v                                      v                            v
+-------------------+                +-----------------------------------------------+
| Layer 4:          |                | Layer 3: MCP Server & HTTP Gateway            |
| packages/         |                | packages/mcp-server                           |
| dsh-plugin        |                |  - src/stdio.ts (MCP stdio transport)         |
|  - src/host.ts    |                |  - src/http-gateway.ts (/mcp + /api/* REST)   |
|  - src/client.ts  |                |  - src/tools.ts (10 canonical MCP tools)    |
+---------+---------+                +-----------------------+-----------------------+
          |                                                  |
          |          +---------------------------------------+
          |          |       +-------------------------------+
          v          v       v Layer 2: CLI (packages/cli/src/cli.ts)
+-----------------------------------------------------------------------------------+
| Layer 1: Core Engine (packages/core — @ai-workspace-lab/release-orchestrator-core) |
|  - ReleaseOrchestrator & 7-stage pipeline (src/adapters/stages.ts)                |
|  - SharedStateStore (src/store/state-store.ts) — atomic writes + file locking     |
|  - Validation (src/validation.ts) — strict 5-platform allowlist (no HarmonyOS)    |
|  - Security (src/security/redactor.ts, credentials.ts) — fail-closed zero-secret  |
|  - Command Runner (src/adapters/command-runner.ts)                                |
+-----------------------------------------------------------------------------------+
                                        |
                                        v
+-----------------------------------------------------------------------------------+
|                        Shared Local Persistent State Store                        |
|  Projects: ~/.config/release-orchestrator/projects.json                           |
|  Runs:     ~/.local/state/release-orchestrator/runs/<runId>.json                  |
|  Override: RELEASE_ORCH_HOME=<dir> ($RELEASE_ORCH_HOME/projects.json, runs/)      |
+-----------------------------------------------------------------------------------+
```

### Layer 1: Core Engine (`packages/core`)
- **Types & Contracts (`src/types.ts`)**: Defines `SUPPORTED_PLATFORMS` (`macos`, `windows`, `linux`, `ios`, `android`), `RELEASE_STAGES`, `ReleaseProjectConfig`, `ReleaseRun`, `PreflightReport`, `VerifyReleaseReport`, `CredentialReadiness`, `AnnouncementDraft`, and `ReleaseOrchestratorApi`.
- **Validation (`src/validation.ts`)**: Enforces the strict 5-platform boundary and explicitly rejects HarmonyOS / OpenHarmony (`harmonyos`, `harmony`, `openharmony`, `ohos`, `hap`).
- **Security (`src/security/redactor.ts`, `src/security/credentials.ts`)**:
  - `assertNoPlaintextSecrets` fails closed when secret field names (`token`, `secret`, `password`, `privateKey`, `p8Content`, `vaultToken`, etc.) or secret string patterns (`-----BEGIN ... PRIVATE KEY-----`, `ghp_...`, `github_pat_...`, `hvs....`, `Bearer ...`) appear in payloads.
  - `redactObject` / `redactSecrets` scrubs every persisted run log, error message, MCP response, and HTTP response.
  - `probeCredentialReadiness` checks non-secret tool/auth readiness (`gh`, `vault`, Apple notary keychain, `fastforge`, `fastlane`) and returns booleans + safe detail strings only.
- **State Store (`src/store/state-store.ts`)**: `SharedStateStore` provides atomic temp-file + `rename` writes and cooperative lockfiles so concurrent host clients do not corrupt `projects.json` or `runs/<runId>.json`.

### Layer 2: CLI (`packages/cli`)
- Entrypoint: `packages/cli/src/cli.ts` (`runCli` in `packages/cli/src/index.ts`).
- Commands: `projects`, `init-xconnect`, `credentials`, `preflight`, `run`, `status`, `resume`, `cancel`, `verify`, `announce`, and `install-host <agy|codex|grok|dsh>`.
- Supports `--dry-run`, `--wait`, `--json`, and `--host <dsh|agy|codex|grok|gpt|cli>`.

### Layer 3: MCP Server & HTTP Gateway (`packages/mcp-server`)
- **Stdio MCP Server (`src/stdio.ts`)**: Exposes JSON-RPC 2.0 MCP tools (`release_projects_list`, `release_project_upsert`, `release_credentials_status`, `release_preflight`, `release_run`, `release_status`, `release_resume`, `release_cancel`, `release_verify`, `release_announce`).
- **HTTP Gateway (`src/http-gateway.ts`)**:
  - Binds `127.0.0.1:8787` by default (`RELEASE_ORCH_GATEWAY_HOST`, `RELEASE_ORCH_GATEWAY_PORT`).
  - Unauthenticated `GET /healthz` probe.
  - **Fail-closed Bearer authentication**: If `RELEASE_ORCH_GATEWAY_TOKEN` is missing, every `/mcp` and `/api/*` endpoint returns `503`. Invalid/missing Bearer headers return `401`.
  - Hosts both `POST /mcp` (JSON-RPC 2.0) and REST `/api/*` routes for ChatGPT Custom GPT Actions (`integrations/gpt-actions/openapi.yaml`).

### Layer 4: DSH Plugin (`packages/dsh-plugin`)
- Targets DSH `0.2.2-rc.5` via Cordis (`cordis.patch.yml`, `src/host.ts`, `src/client.ts`).
- Registers HTTP routes under `/plugins/release-orchestrator`, DSH agent tools, and web UI panels (`sidebar.panellist`, `main`, `settings.section`).

### Host Integration Adapters (`integrations/`)
- `integrations/shared/SKILL.md`: Platform-neutral operational contract.
- `integrations/agy-plugin/`: Antigravity plugin (`plugin.json`, `mcp.json`, skill, always-on `rules/release-guardrails.md`).
- `integrations/codex-skill/`: Codex & Claude Code skill, TOML/JSON MCP config snippets, and idempotent `install.sh`.
- `integrations/grok-build/`: Grok Build bundle (`plugin.json`, `.grok/config.toml`, skill, `/release` command template, `install.sh`).
- `integrations/gpt-actions/openapi.yaml`: OpenAPI 3.1.0 schema for ChatGPT Custom GPT Actions.

---

## 2. Seven-Stage Pipeline & Async Job-Handle Model

1. `preflight` — Validate project config, clean git status, tag uniqueness, enabled platforms, and credential readiness.
2. `tag_and_freeze` — Create/verify release tag (`vX.Y.Z`) on the target branch.
3. `build_and_sign` — Run per-platform build & signing/notarization (`macos`, `windows`, `linux`, `ios`, `android`).
4. `store_upload` — Upload binaries to TestFlight / App Store Connect, Google Play Console, and Microsoft Partner Center.
5. `publish_artifacts` — Publish checksummed release assets to GitHub Releases.
6. `sync_distribution_and_gitops` — Sync downstream `distribution` catalog and open/update `gitops` rollout PRs.
7. `verify_and_announce` — Verify published URLs/channels and generate bilingual (`zh`/`en`) announcements.

**Async Job-Handle Execution**:
- `release_run` (and `POST /api/runs`) starts execution asynchronously and immediately returns `{ runId, status, currentStage, dryRun, backend }`.
- Callers poll `release_status` (`GET /api/runs/{runId}`) rather than blocking long HTTP/MCP calls.
- On partial stage or platform failure, `release_resume` (`POST /api/runs/{runId}/resume`) resumes from the failed stage/platform while preserving passed stages.

---

## 3. Cross-Host Shared State

All packages read and write through `SharedStateStore`:

| Mode | Projects File | Runs Directory |
| --- | --- | --- |
| Default | `~/.config/release-orchestrator/projects.json` | `~/.local/state/release-orchestrator/runs/` |
| `RELEASE_ORCH_HOME` set | `$RELEASE_ORCH_HOME/projects.json` | `$RELEASE_ORCH_HOME/runs/` |

Because all hosts read the same state files, you can run `init-xconnect` or `preflight` from CLI/Codex, trigger `release_run` from DSH or AGY, inspect progress from Grok Build, and generate the final announcement from ChatGPT Actions.

---

## 4. Security Redlines

1. **Zero-Secret Fail-Closed**: Plaintext secrets, API keys, passwords, `.p8` contents, and Vault/GitHub tokens are rejected on input and redacted on output. Only symbolic references (`appleTeamId`, `ascKeyIdRef`, `keychainProfile`, `vaultAddr`, `vaultRoleRef`, `githubAuthMode`) are stored.
2. **Strict 5-Platform Allowlist**: Only `macos`, `windows`, `linux`, `ios`, and `android` are accepted. HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) is rejected fail-closed at validation, MCP, CLI, DSH, and OpenAPI schema layers.
3. **Human-in-the-Loop Production Gate**: Always validate with `dryRun: true` first. Require explicit human confirmation before `dryRun: false` mutations (Git tag push, TestFlight/App Store/Play/Microsoft Store uploads, GitHub Releases, `distribution` sync, `gitops` PRs, or Vault operations).
