---
trigger: always_on
description: Enforces fail-closed zero-secret handling, 5-platform scope (no HarmonyOS), preflight-first, and human approval before production release mutations.
---

# Release Orchestrator Guardrails

1. **Zero-Secret Fail-Closed Policy**:
   - Never request, read, print, store, or transmit plaintext secrets, API tokens, passwords, private keys, `.p8` contents, Keychain secrets, or Vault tokens in prompts, tool arguments, config files, or logs.
   - Only reference credentials by symbolic identifier (`keychainProfile`, `vaultAddr`, `vaultRoleRef`, `ascKeyIdRef`, `githubAuthMode`).
2. **Strict 5-Platform Boundary (HarmonyOS Excluded)**:
   - Only `macos`, `windows`, `linux`, `ios`, and `android` are supported.
   - Explicitly reject any request, configuration, or artifact targeting HarmonyOS or OpenHarmony (`harmonyos`, `ohos`, `hap`).
3. **Preflight & Dry-Run Discipline**:
   - Always run `release_credentials_status` and `release_preflight` before `release_run`.
   - Run `release_run` with `dryRun: true` first. Never invoke `dryRun: false` without explicit human approval for tag pushes, TestFlight/App Store/Google Play/Microsoft Store uploads, GitOps PRs, or Vault operations.
4. **Job-Handle & Resume Discipline**:
   - Track runs asynchronously via `runId` (`release_run` -> `release_status`).
   - On failure, diagnose via `release_status` and resume via `release_resume` rather than re-tagging or restarting from scratch.
