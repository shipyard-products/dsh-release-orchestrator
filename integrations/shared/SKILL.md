---
name: release-orchestrator
description: >
  Orchestrate multi-platform (macOS, Windows, Linux, iOS, Android) software releases across
  DSH, Antigravity (AGY), Codex, Claude Code, ChatGPT Actions, and Grok Build. Enforces
  5-platform scope (HarmonyOS/OpenHarmony explicitly excluded), preflight-first gating,
  async job-handle execution (release_run + release_status), resume-on-failure (release_resume),
  fail-closed zero-secret handling, and human approval before production store/GitOps mutations.
---

# Release Orchestrator Skill

Platform-neutral operational contract governing all agent hosts (**DSH**, **Antigravity (AGY)**, **Codex**, **Claude Code**, **ChatGPT Custom GPT Actions**, and **Grok Build**) when planning, preflighting, executing, resuming, verifying, or announcing software releases.

---

## 1. Hard Scope & Security Redlines (Non-Negotiable)

1. **5 Supported Platforms ONLY**:
   - Allowed platform IDs: `macos`, `windows`, `linux`, `ios`, `android`.
   - **Explicitly Excluded**: HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) MUST NEVER be targeted, configured, built, or added. If a user or config asks for HarmonyOS/OpenHarmony, fail closed and refuse.
2. **Fail-Closed Zero-Secret Rule**:
   - NEVER request, paste, log, echo, store, or transmit plaintext secrets, API keys, passwords, private keys, `.p8` file contents, Apple Keychain passwords, GitHub PATs, or Vault tokens in prompts, tool arguments, config JSON, logs, or state files.
   - Only pass non-secret references (`appleTeamId`, `ascKeyIdRef`, `keychainProfile`, `vaultAddr`, `vaultRoleRef`, `githubAuthMode`).
   - If a tool response or command output would expose a secret, stop and redact immediately.
3. **Human Approval Before Production Mutations**:
   - Always run `dryRun: true` first to validate the pipeline path.
   - Require **explicit human confirmation** before invoking any non-dry-run (`dryRun: false`) production mutation:
     - Git tag creation/push (`tag_and_freeze`)
     - Store uploads: Apple TestFlight / App Store Connect, Google Play Console, Microsoft Partner Center (`store_upload`)
     - GitHub Release publication (`publish_artifacts`)
     - Downstream `distribution` manifest sync and `gitops` PR/rollout changes (`sync_distribution_and_gitops`)
     - Vault credential or signing-profile mutations

---

## 2. Canonical Workflow (Preflight → Async Job Handle → Resume → Verify)

All releases follow the 7 canonical stages defined in `@ai-workspace-lab/release-orchestrator-core`:

1. `preflight` — Validate clean working tree, tag/version/buildNumber uniqueness, enabled platforms, and credential readiness.
2. `tag_and_freeze` — Create/verify immutable release tag (`vX.Y.Z`) on the target branch.
3. `build_and_sign` — Execute per-platform builds and code signing/notarization (`macos`, `windows`, `linux`, `ios`, `android`).
4. `store_upload` — Upload to configured store channels (TestFlight / App Store, Google Play, Microsoft Store).
5. `publish_artifacts` — Publish checksummed binaries and release notes to GitHub Releases.
6. `sync_distribution_and_gitops` — Dispatch distribution matrix sync and open/update GitOps rollout PRs.
7. `verify_and_announce` — Verify published downloads, store channel links, and release matrix, then draft bilingual (`zh`/`en`) announcements.

### Mandatory Execution Rules

- **Rule A — Preflight Before Tag/Build**:
  1. Call `release_projects_list` to inspect project config (`ReleaseProjectConfig`).
  2. Call `release_credentials_status` to probe tool/auth readiness (`gh`, `vault`, Apple notary keychain, `fastforge`, `fastlane`) without reading secret values.
  3. Call `release_preflight` with `{ projectId, tag, version, buildNumber, platforms }`.
  4. If `ok !== true`, STOP and present the failing checks and remediations. Never force a tag or build when preflight fails.

- **Rule B — Async Job-Handle Execution (`release_run` + `release_status`)**:
  1. Trigger a run via `release_run` (start with `dryRun: true`; only use `dryRun: false` after explicit user approval).
  2. `release_run` returns a job handle (`runId`, initial `status`, `currentStage`) immediately.
  3. Poll/inspect progress using `release_status` (`runId`) rather than blocking a shell or running `sleep` loops.

- **Rule C — Resume on Failure (`release_resume`)**:
  1. If `release_status` shows `status: "failed"`, inspect `currentStage`, `lastError`, `stages[stage].logs`, and `platformArtifacts`.
  2. Fix the root cause (e.g., signing profile, runner connectivity, store metadata), then call `release_resume` with `{ runId, stage?, platform?, dryRun? }` to resume from the failed stage or platform.
  3. Do NOT recreate tags or re-run already-passed stages unless required.

- **Rule D — Post-Release Verification & Announcement**:
  1. Call `release_verify` (`{ projectId, tag, dryRun? }`) after publishing/syncing.
  2. Call `release_announce` (`{ runId }`) to generate bilingual (`zh` / `en`) release notes and store links.

---

## 3. Host Adapter Tool Mapping

| Capability | MCP Tools (AGY / Codex / Claude / Grok) | ChatGPT Actions (REST) | CLI (`packages/cli/src/cli.ts`) |
| --- | --- | --- | --- |
| List projects | `release_projects_list` | `GET /api/projects` | `projects` |
| Upsert / init project | `release_project_upsert` | `PUT /api/projects` | `init-xconnect` |
| Credential readiness | `release_credentials_status` | `GET /api/credentials` | `credentials` |
| Preflight checks | `release_preflight` | `POST /api/preflight` | `preflight` |
| Start release run | `release_run` | `POST /api/runs` | `run` |
| Get run status / list | `release_status` | `GET /api/runs/{runId}` / `GET /api/runs` | `status [runId]` |
| Resume failed run | `release_resume` | `POST /api/runs/{runId}/resume` | `resume [runId]` |
| Cancel active run | `release_cancel` | `POST /api/runs/{runId}/cancel` | `cancel [runId]` |
| Verify release | `release_verify` | `POST /api/verify` | `verify` |
| Draft announcement | `release_announce` | `GET /api/runs/{runId}/announce` | `announce [runId]` |
| Review & handoff pack | `release_review_pack` | `GET /api/runs/{runId}/review-pack` | `review-pack [runId]` |
| Device VPN/process guard | `release_device_guard` | `POST /api/device-guard` | `device-guard` |
| ACP engine & model map | `release_acp_status` | `GET /api/acp/status` | `acp-status` |

All hosts share the same persistent state store (`~/.config/release-orchestrator/projects.json`, `~/.local/state/release-orchestrator/ledger.json`, and `~/.local/state/release-orchestrator/runs/`, or `RELEASE_ORCH_HOME` when set) so a run started from DSH or CLI can be inspected or resumed from AGY, Codex, Claude Code, Grok Build, or ChatGPT Actions.

### Tiered Human-Gate Rules
- **Remote Device Pre-Install Guard**: Before replacing a desktop client on a remote host (e.g., Windows with dynamic IP), call `release_device_guard`. If any target process or VPN adapter (`XConnect`) is active, stop and request human confirmation before interrupting the live tunnel.
- **3-Mode Store Submission (`api` → `cua-assisted` → `manual-handoff`)**: Prefer store APIs where available; fall back to `cua-assisted` or `manual-handoff` (exporting the artifact to `handoffDir`, e.g., desktop) when 2FA or console forms intervene.
- **App Review Submission Gate**: Always generate `release_review_pack` for Play Release Name (`<= 50` chars) / `<en-US>` notes / Apple 2.1(b) reply / review account rotation checklist, and pause for human approval before clicking Submit or sending replies.

---

## 4. Verified CI, Matrix & Publishing Gotchas

- **Canonical GitHub orgs**: `shipyard-products/*` (apps/plugins), `shipyard-kit/*` (`portal`, `distribution`, `accounts`, `homebrew-tap`, `scoop-bucket`), `cloud-neutral-infra/*` (`gitops`, `fluxgate`, `playbooks`).
- **macOS & WiX CI traps**: `macos-14` is retired (`macos-15`/`macos-latest` required); cancel redundant `main` push runs on tagged SHAs and recover hosted macOS pool cancellations with `gh run rerun <runId> --failed`; pin WiX `5.0.2` for `<Files>` in `main.wxs` and check `$LASTEXITCODE`.
- **`release-matrix.json` & Portal dual registration**: Route `v*` tags to `stable`, populate all portal fields (never `platforms: []`), update **both** `shipyard-kit/portal` (`src/lib/download/channels-types.ts`) and `cloud-neutral-infra/gitops` (`download-channels-configmap.yaml`), map `xconnect-one` -> `?product=xconnect-zero`, and keep `?product=xconnect` isolated from plugin tabs for Apple review neutrality.
- **NPM & host badges**: Allow `0.0.0-stage`/CDN propagation on fresh npm publishes; exclude archived packages (`openclaw-multi-session-plugins`); verify actual `integrations/` manifests before marking plugins as native `AGY`, `Codex`, or `GPT Actions`.
