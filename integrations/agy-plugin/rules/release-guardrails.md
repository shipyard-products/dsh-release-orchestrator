---
trigger: model_decision
description: Enforces fail-closed zero-secret handling, 5-platform scope (no HarmonyOS), preflight-first, immutable ledger, Play upload key & Windows VPN device guards, 3-mode store upload, and human approval before production release mutations.
---

# Release Orchestrator Guardrails

1. **Zero-Secret Fail-Closed Policy**:
   - Never request, read, print, store, or transmit plaintext secrets, API tokens, passwords, private keys, `.p8` contents, Keychain secrets, or Vault tokens in prompts, tool arguments, config files, sidecar responses, or logs.
   - Only reference credentials by symbolic identifier (`keychainProfile`, `vaultAddr`, `vaultRoleRef`, `ascKeyIdRef`, `githubAuthMode`).

2. **Strict 5-Platform Boundary (HarmonyOS Excluded)**:
   - Only `macos`, `windows`, `linux`, `ios`, and `android` are supported.
   - Explicitly reject any request, configuration, or artifact targeting HarmonyOS or OpenHarmony (`harmonyos`, `openharmony`, `ohos`, `hap`).

3. **Preflight, Upload Key & Immutable Ledger Discipline**:
   - Always run `release_credentials_status` and `release_preflight` before `release_run`.
   - Enforce immutable `(projectId, tag)` and `(projectId, buildNumber)` uniqueness in the release ledger (`ledger.json`); never reuse or overwrite published tags or build numbers.
   - Verify Google Play Upload Key reset effective timestamp (`uploadKeyValidAfter`) and Android manifest `foregroundServiceType="systemExempted"` checks during preflight when configured.

4. **Remote Device VPN Guard & 3-Mode Store Upload**:
   - Before installing or restarting MSIX/desktop builds on a remote Windows/macOS/Linux host, call `release_device_guard` (supporting dynamic SSH host/IP overrides). If an active VPN tunnel or client process (`XConnect`) is detected, block automatic replacement and ask for human confirmation.
   - `store_upload` supports three fallback modes (`api` -> `cua-assisted` -> `manual-handoff`) and exports artifacts cleanly when manual 2FA or store console interaction is required.

5. **Dry-Run & Human Review Gate Before Mutations**:
   - Run `release_run` with `dryRun: true` first.
   - Never invoke non-dry-run production mutations (tag pushes, App Store / TestFlight / Google Play / Microsoft Store uploads, GitOps PRs, or Vault operations) or submit store review replies without generating `release_review_pack` and getting explicit human approval (`--human-approved` / explicit confirmation).

6. **Job-Handle & Resume Discipline**:
   - Track runs asynchronously via `runId` (`release_run` -> `release_status`).
   - On failure, diagnose via `release_status` and resume via `release_resume` rather than re-tagging or restarting from scratch.

7. **Shipyard Org, Download Isolation & Plugin Classification**:
   - Current canonical GitHub orgs: product/plugin repos live under `shipyard-products/*`, control planes (`accounts`, `portal`, `distribution`, `homebrew-tap`, `scoop-bucket`) under `shipyard-kit/*`, and infra (`gitops`, `fluxgate`, `playbooks`) under `cloud-neutral-infra/*` (do not point new PRs or configs at legacy `ai-workspace-*` / `ai-desktop-lab` orgs).
   - Keep `https://xworktech.com/download?product=xconnect` strictly isolated (`XConnectDownloads` only — no Agent Plugins section or third-party links) to preserve Apple App Store review neutrality.
   - Never republish or re-list deprecated/archived packages (e.g., `openclaw-multi-session-plugins`).
   - When documenting or filtering Agent plugins by host (`AGY`, `Codex`, `GPT Actions`), verify actual `integrations/` manifests (`plugin.json`, `.codex-plugin/plugin.json`, `mcp_config.json`, `openapi.yaml`). Never classify DSH-side CLI/protocol wrappers (e.g., `dsh-subagent-antigravity`, `dsh-subagent-acp`) or skill-only packages as native AGY/Codex host plugins.
