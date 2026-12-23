---
name: release-orchestrator
description: >
  Codex & Claude Code skill for 5-platform (macOS, Windows, Linux, iOS, Android)
  release orchestration via release_orchestrator MCP server. Enforces HarmonyOS exclusion,
  preflight-first gating, async Job-Handle polling (release_run + release_status),
  release_resume on failure, fail-closed zero-secret handling, and human approval before
  production store/GitOps mutations.
---

# Release Orchestrator (Codex & Claude Code)

Operational guide for **Codex** (`~/.codex/config.toml`) and **Claude Code** (`.mcp.json` / `~/.claude.json`) adhering to `integrations/shared/SKILL.md`.

## Mandatory Guardrails

1. **5 Supported Platforms ONLY**: `macos`, `windows`, `linux`, `ios`, `android`.
   - HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) is **strictly excluded**. Fail closed if requested.
2. **Preflight Before Tag/Build**:
   - Always run `release_credentials_status` and `release_preflight` before `release_run`.
   - Never tag or build when `preflight.ok === false`.
3. **Async Job-Handle Execution**:
   - Call `release_run` (default `dryRun: true`) to receive a `runId` handle immediately.
   - Track progress asynchronously with `release_status` (`{ runId }`). Never block with `sleep` loops.
4. **Resume on Failure (`release_resume`)**:
   - On failure, inspect `currentStage`, `lastError`, and `platformArtifacts` via `release_status`.
   - Resume from the failed stage or platform via `release_resume` rather than re-tagging or restarting.
5. **Fail-Closed Zero-Secret Rule**:
   - Never ask for, read, log, print, or store plaintext secrets, `.p8` keys, Keychain passwords, GitHub tokens, or Vault tokens. Only pass credential references (`keychainProfile`, `vaultAddr`, `vaultRoleRef`, `ascKeyIdRef`).
6. **Human Approval Before Production Mutations**:
   - Always require explicit user approval before running `dryRun: false` for tag pushes, TestFlight / App Store Connect uploads, Google Play uploads, Microsoft Store submissions, GitHub Releases, `distribution` sync, or `gitops` PRs.

## Standard Tool Workflow

1. `release_projects_list` (or `release_project_upsert`) — List configured projects and verify 5-platform settings.
2. `release_credentials_status` — Check readiness of `gh`, `vault`, Apple notary keychain, `fastforge`, and `fastlane`.
3. `release_preflight` — Validate git status, version/buildNumber, tag uniqueness, and platform targets.
4. `release_run` — Start dry-run first (`dryRun: true`), then production run (`dryRun: false`) only after approval.
5. `release_status` — Inspect run and per-platform stage progress using `runId`.
6. `release_resume` / `release_cancel` — Recover from partial failures or cancel an active run.
7. `release_verify` + `release_announce` — Verify published channels and produce bilingual (`zh`/`en`) announcements.

## Verified Shipyard Release Gotchas

- **Canonical orgs**: `shipyard-products/*` (apps & plugins), `shipyard-kit/*` (`portal`, `distribution`, `homebrew-tap`, `scoop-bucket`), `cloud-neutral-infra/*` (`gitops`).
- **CI runners & MSI**: Use `macos-15`/`macos-latest` (`macos-14` retired), cancel redundant `main` push runs on tagged SHAs, retry hosted macOS runner cancellations via `gh run rerun <runId> --failed`, and pin WiX `5.0.2` with `$LASTEXITCODE` checks.
- **Portal & matrix sync**: Publish `v*` tags to `stable` with populated `platforms`, register `matrixPath` in both `shipyard-kit/portal` (`channels-types.ts`) and GitOps (`download-channels-configmap.yaml`), keep `?product=xconnect` isolated from plugins for Apple review, and map `xconnect-one` -> `?product=xconnect-zero`.
- **NPM & plugin hosts**: Retry `npm view` after `0.0.0-stage` propagation, exclude archived `openclaw-multi-session-plugins`, and verify `integrations/` manifests before labeling native `AGY` / `Codex` / `GPT Actions` support.
