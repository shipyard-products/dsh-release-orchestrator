---
description: Run a guarded 5-platform release workflow (preflight -> dry-run -> approved release -> verify -> announce)
argument-hint: "<projectId> <tag> <version> <buildNumber> [platforms]"
---

# `/release` Workflow

Orchestrate a release for `$ARGUMENTS` using the `release_orchestrator` MCP server while strictly obeying all guardrails:

## Step 1: Validate Scope & Parameters
- Confirm only supported platforms are requested: `macos`, `windows`, `linux`, `ios`, `android`.
- **Reject immediately** if HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) is requested.
- Verify zero plaintext secrets are present in parameters or project config.

## Step 2: Credential & Preflight Gate
1. Call `release_projects_list` to verify the `projectId` configuration.
2. Call `release_credentials_status` to verify `gh`, `vault`, Apple notary keychain, `fastforge`, and `fastlane` readiness.
3. Call `release_preflight` with `{ projectId, tag, version, buildNumber, platforms }`.
4. If `ok === false`, stop and report the failed checks and remediation steps.

## Step 3: Dry-Run Simulation (Async Job-Handle)
1. Call `release_run` with `{ projectId, tag, version, buildNumber, platforms, dryRun: true, requestedByHost: "grok" }`.
2. Capture `runId` and inspect all 7 stages via `release_status`.
3. Present the dry-run summary to the user.

## Step 4: Explicit Human Approval Gate
Before calling `release_run` with `dryRun: false`, pause and ask the user for explicit approval listing:
- Target `projectId`, `tag`, `version`, `buildNumber`, and `platforms`
- Production mutations that will occur: Git tag push, Store uploads (TestFlight / App Store / Google Play / Microsoft Store), GitHub Release publish, `distribution` sync, and `gitops` PR creation.

## Step 5: Execute, Monitor, and Resume on Failure
1. After approval, call `release_run` with `dryRun: false` and `requestedByHost: "grok"`.
2. Poll `release_status({ runId })` until completion or failure.
3. If `status === "failed"`, diagnose via `release_status` and recover using `release_resume({ runId, stage?, platform? })`.

## Step 6: Verify & Announce
1. Call `release_verify({ projectId, tag })` to validate published download links, store URLs, and release matrix entries.
2. Call `release_announce({ runId })` to generate bilingual (`zh` / `en`) announcement drafts.
