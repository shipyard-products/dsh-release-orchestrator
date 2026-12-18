---
name: release-orchestrator
description: >
  Antigravity (AGY) skill for 5-platform release orchestration (macOS, Windows, Linux,
  iOS, Android) using the release-orch-mcp stdio server. Enforces preflight-first,
  async Job-Handle polling (release_run + release_status), release_resume on failure,
  fail-closed zero-secret handling, and human approval before production store/GitOps writes.
---

# Release Orchestrator (Antigravity / AGY)

This skill extends the shared contract in `integrations/shared/SKILL.md` for Antigravity (`release-orch-mcp` stdio MCP server).

## Hard Rules

1. **5 Supported Platforms ONLY**: `macos`, `windows`, `linux`, `ios`, `android`.
   - HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) is strictly excluded. Refuse immediately if requested.
2. **Preflight Before Tag/Build**:
   - Always run `release_credentials_status` and `release_preflight` before calling `release_run`.
   - Do not bypass failed preflight checks.
3. **Async Job-Handle Execution**:
   - Call `release_run` to start a release (`dryRun: true` by default). It returns immediately with `runId`.
   - Poll or inspect progress using `release_status` (`{ runId }`). Never use shell `sleep` loops.
4. **Resume on Failure (`release_resume`)**:
   - When `release_status` reports `status: "failed"`, inspect `currentStage`, `lastError`, and `platformArtifacts`.
   - Remediate the issue and call `release_resume` (`{ runId, stage?, platform?, dryRun? }`) instead of restarting or re-tagging.
5. **Fail-Closed Zero-Secret Rule**:
   - Never ask for, store, log, or pass plaintext secrets, `.p8` private keys, Apple Keychain passwords, GitHub PATs, or Vault tokens in MCP calls or responses.
6. **Human Approval Before Production Mutations**:
   - Always obtain explicit user confirmation before setting `dryRun: false` for tag pushes, TestFlight / App Store Connect uploads, Google Play uploads, Microsoft Store submissions, GitHub Releases, `distribution` syncs, or `gitops` PRs.

## AGY Tool Sequence

1. `release_projects_list` (or `release_project_upsert`) — Confirm `projectId` and enabled platforms.
2. `release_credentials_status` — Verify `gh`, `vault`, Apple notary keychain, `fastforge`, and `fastlane` readiness.
3. `release_preflight` — Validate git clean state, tag availability, version/buildNumber, and platform runners.
4. `release_run` — Start with `dryRun: true`, capture `runId`.
5. `release_status` — Track the 7 stages (`preflight` → `tag_and_freeze` → `build_and_sign` → `store_upload` → `publish_artifacts` → `sync_distribution_and_gitops` → `verify_and_announce`).
6. `release_resume` / `release_cancel` — Recover from failures or abort safely.
7. `release_verify` + `release_announce` — Verify published channels and generate bilingual (`zh`/`en`) release notes.
