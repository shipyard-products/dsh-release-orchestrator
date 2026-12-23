---
name: release-orchestrator
description: >
  Grok Build skill for orchestrating 5-platform releases (macOS, Windows, Linux, iOS,
  Android). Enforces HarmonyOS exclusion, preflight-before-tag/build, async Job-Handle
  execution (release_run + release_status), release_resume on failure, fail-closed
  zero-secret handling, and human approval before production store/GitOps writes.
---

# Release Orchestrator (Grok Build)

Grok Build host adapter skill implementing `integrations/shared/SKILL.md` via `[mcp_servers.release_orchestrator]`.

## Guardrails

1. **5 Supported Platforms ONLY**: `macos`, `windows`, `linux`, `ios`, `android`.
   - HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) is **explicitly excluded**. Fail closed if requested.
2. **Preflight Before Tag/Build**:
   - Run `release_credentials_status` and `release_preflight` before any `release_run`.
   - Stop on any failed preflight check.
3. **Async Job-Handle Execution**:
   - Start releases via `release_run` (default `dryRun: true`) and inspect progress with `release_status` using the returned `runId`.
4. **Resume on Failure (`release_resume`)**:
   - On failure, inspect `currentStage`, `lastError`, and `platformArtifacts` via `release_status`, fix the cause, and invoke `release_resume` instead of restarting or re-tagging.
5. **Fail-Closed Zero-Secret Rule**:
   - Never ask for, store, log, or pass plaintext secrets, `.p8` keys, Keychain passwords, GitHub PATs, or Vault tokens.
6. **Human Approval Before Production Mutations**:
   - Obtain explicit human confirmation before `dryRun: false` tag pushes, TestFlight/App Store/Play/Microsoft Store uploads, GitHub Releases, `distribution` sync, or `gitops` PRs.
7. **Shipyard Org, CI & Matrix Guardrails**:
   - Use canonical orgs (`shipyard-products/*`, `shipyard-kit/*`, `cloud-neutral-infra/*`); never target retired `macos-14` runners or WiX 4 (`5.0.2` required); rerun hosted macOS pool cancellations with `gh run rerun <runId> --failed`; register new `release-matrix.json` paths in both `portal` (`channels-types.ts`) and `gitops` (`download-channels-configmap.yaml`); keep `?product=xconnect` isolated for Apple review; exclude archived `openclaw-multi-session-plugins`; and verify `integrations/` manifests before labeling native `AGY`/`Codex`/`GPT Actions` plugins.
