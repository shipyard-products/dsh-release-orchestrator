# dsh-release-orchestrator

Multi-host, zero-external-dependency TypeScript/Node.js release orchestrator for **5 platforms only** (`macos`, `windows`, `linux`, `ios`, `android` — HarmonyOS / OpenHarmony explicitly excluded).

Runs seamlessly across **DSH (`0.2.2-rc.5`)**, **Antigravity (AGY)**, **Codex**, **Claude Code**, **ChatGPT Custom GPT Actions**, **Grok Build**, and the **CLI**, all sharing a single persistent state store.

## Architecture Overview

| Layer | Package / Path | Responsibility |
| --- | --- | --- |
| Core Engine | [`packages/core`](packages/core/package.json) | 7-stage release engine, `SharedStateStore`, strict 5-platform validation, credential readiness probes, fail-closed secret redactor |
| CLI | [`packages/cli`](packages/cli/src/cli.ts) | `projects`, `init-xconnect`, `credentials`, `preflight`, `run`, `status`, `resume`, `cancel`, `verify`, `announce`, `review-pack`, `device-guard`, `acp-status`, `ledger`, `ui`, `install-agy`, `install-host` |
| MCP + HTTP Gateway | [`packages/mcp-server`](packages/mcp-server/src/index.ts) | Stdio MCP server (`src/stdio.ts`) + Bearer-authenticated HTTP/REST gateway (`src/http-gateway.ts`) |
| DSH Plugin | [`packages/dsh-plugin`](packages/dsh-plugin/package.json) | DSH `0.2.2-rc.5` Cordis host routes, agent tools, web UI panels, and `cordis.patch.yml` |
| Shared Skill | [`integrations/shared/SKILL.md`](integrations/shared/SKILL.md) | Canonical cross-host agent contract |
| Host Adapters | [`integrations/`](integrations) | Ready-to-install configs for AGY, Codex/Claude Code, Grok Build, and ChatGPT Actions (`openapi.yaml`) |
| Project Example | [`examples/xconnect.project.json`](examples/xconnect.project.json) | Reference 5-platform `ReleaseProjectConfig` for `ai-workspace-xstream/xconnect-app` |

See [`docs/architecture.md`](docs/architecture.md) for full architectural diagrams and protocol details.

## Quickstart

Requires **Node.js `>= 22.18`** (Node 24 recommended for native TypeScript type-stripping with zero external dependencies).

```bash
# 1. Run full test suite & CLI smoke check
npm run check

# 2. Initialize the reference XConnect 5-platform project config
node packages/cli/src/cli.ts init-xconnect

# 3. Check non-secret credential & toolchain readiness
node packages/cli/src/cli.ts credentials

# 4. Run preflight before tagging or building
node packages/cli/src/cli.ts preflight \
  --project xconnect-app \
  --tag v1.2.0 \
  --version 1.2.0 \
  --build 102

# 5. Start a safe dry-run release (returns async Job-Handle runId)
node packages/cli/src/cli.ts run \
  --project xconnect-app \
  --tag v1.2.0 \
  --version 1.2.0 \
  --build 102 \
  --dry-run

# 6. Inspect run status / resume / verify / announce
node packages/cli/src/cli.ts status <runId>
node packages/cli/src/cli.ts resume <runId>
node packages/cli/src/cli.ts verify --project xconnect-app --tag v1.2.0 --dry-run
node packages/cli/src/cli.ts announce <runId>
```

## Host Integrations

### 1. Antigravity (AGY)
- Plugin bundle: [`integrations/agy-plugin/`](integrations/agy-plugin/README.md)
- Includes `plugin.json`, `mcp_config.json` (`ro` stdio server), `sidecars/release-orchestrator/sidecar.json` (`Release Ops` auxiliary pane UI via `release-orch ui`), `assets/logo.svg`, skill, and model-decision `rules/release-guardrails.md`.
- One-command local install & strict validation:
  ```bash
  node packages/cli/src/cli.ts install-agy --force
  agy plugin validate --strict ~/.gemini/config/plugins/dsh-release-orchestrator
  ```

### 2. Codex & Claude Code
```bash
bash integrations/codex-skill/install.sh
```
- Installs the skill into `~/.agents/skills/release-orchestrator/SKILL.md` and prints the exact snippets from `codex.config.snippet.toml` (`~/.codex/config.toml`) and `claude-mcp.snippet.json` (`.mcp.json` / `~/.claude.json`).

### 3. Grok Build
```bash
bash integrations/grok-build/install.sh
# Optional: pass --register to run `grok mcp add --scope project ...`
```
- Installs skill + `/release` slash command (`integrations/grok-build/commands/release.md`) and `.grok/config.toml`.

### 4. ChatGPT Custom GPT Actions
```bash
export RELEASE_ORCH_GATEWAY_TOKEN="replace-with-strong-random-token"
node packages/mcp-server/src/http-gateway.ts
```
- Import [`integrations/gpt-actions/openapi.yaml`](integrations/gpt-actions/openapi.yaml) into your Custom GPT Action with **Bearer** authentication pointing at an HTTPS reverse proxy in front of `http-gateway.ts`.

### 5. DSH (`0.2.2-rc.5`)
- Load `@ai-workspace-lab/dsh-release-orchestrator` (`packages/dsh-plugin`) into your DSH Cordis bundle (`cordis.patch.yml`).

## Shared State Directory

All hosts read and write the same atomic, lock-protected state store:
- Projects: `~/.config/release-orchestrator/projects.json`
- Runs: `~/.local/state/release-orchestrator/runs/<runId>.json`
- Override directory via `RELEASE_ORCH_HOME`.

## Security & Governance Redlines

- **5 Supported Platforms Only**: `macos`, `windows`, `linux`, `ios`, `android`. HarmonyOS / OpenHarmony (`harmonyos`, `ohos`, `hap`) is explicitly excluded and rejected fail-closed.
- **Zero Plaintext Secrets**: Tokens, passwords, `.p8` keys, and private keys are rejected on input and redacted from all logs/responses. Store only non-secret references (`keychainProfile`, `vaultAddr`, `vaultRoleRef`, `ascKeyIdRef`, `githubAuthMode`).
- **Fail-Closed HTTP Gateway**: `http-gateway.ts` refuses all `/mcp` and `/api/*` requests (`503`) unless `RELEASE_ORCH_GATEWAY_TOKEN` is configured.
- **Human Approval Required**: Always validate with `dryRun: true` first; never trigger non-dry-run tag pushes, TestFlight/App Store/Google Play/Microsoft Store uploads, GitHub Releases, or GitOps PRs without explicit human approval.
