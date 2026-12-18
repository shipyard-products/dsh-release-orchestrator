# AGENTS.md

Workspace instructions for coding agents working in `dsh-release-orchestrator`.

## Repository Rules

1. **Zero External Runtime Dependencies**:
   - Use only `node:*` built-in modules and workspace packages (`@ai-workspace-lab/release-orchestrator-core`, etc.).
   - Keep `node --test` and `node packages/cli/src/cli.ts` runnable on Node.js `>= 22.18` (Node 24 recommended) without `npm install` or build steps.
2. **TypeScript Type-Stripping (`erasableSyntaxOnly`)**:
   - NEVER use `enum`, `namespace`, or constructor parameter properties (`constructor(private x: string)`).
   - ALWAYS use `import type { ... }` for type-only imports.
   - Use `.ts` extensions on relative imports (`./foo.ts`) and workspace package names (`@ai-workspace-lab/release-orchestrator-core`) across package boundaries.
3. **Strict 5-Platform Scope (HarmonyOS Excluded)**:
   - Supported platforms are ONLY `macos`, `windows`, `linux`, `ios`, `android`.
   - Explicitly exclude HarmonyOS / OpenHarmony (`harmonyos`, `harmony`, `openharmony`, `ohos`, `hap`) across schemas, validators, UI, docs, and tests.
4. **Fail-Closed Security Discipline**:
   - NEVER store, log, echo, or commit plaintext secrets, tokens, passwords, private keys, `.p8` contents, or Keychain/Vault credentials.
   - Always pass input payloads through `assertNoPlaintextSecrets` and output payloads through `redactObject` / `redactSecrets`.
   - Keep `http-gateway.ts` fail-closed when `RELEASE_ORCH_GATEWAY_TOKEN` is unset.
5. **Release Orchestration Workflow Contract**:
   - Follow [`integrations/shared/SKILL.md`](integrations/shared/SKILL.md):
     - Run `release_credentials_status` + `release_preflight` before tagging or building.
     - Use async Job-Handle (`release_run` -> `release_status`) instead of blocking loops.
     - Use `release_resume` on stage/platform failures rather than re-tagging.
     - Validate with `dryRun: true` first; require explicit human confirmation before production `dryRun: false` mutations (tags, TestFlight/App Store/Google Play/Microsoft Store uploads, GitHub Releases, `distribution` sync, `gitops` PRs, Vault operations).

## Verification Commands

```bash
npm test
npm run smoke:cli
npm run check
```
