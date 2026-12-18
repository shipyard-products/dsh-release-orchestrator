# DSH Release Orchestrator — Antigravity (AGY) Plugin

Native Antigravity plugin bundle exposing the 5-platform (`macos`, `windows`, `linux`, `ios`, `android`; HarmonyOS excluded) release orchestrator:

- **MCP Server (`ro`)**: `mcp_config.json` with 13 `release_*` tools (`mcp_dsh-release-orchestrator_ro_*`, all `<= 64` chars).
- **Auxiliary Side Pane UI (`Release Ops`)**: `sidecars/release-orchestrator/sidecar.json` running `release-orch ui` (`127.0.0.1`, optional `ANTIGRAVITY_SIDECAR_UI_TOKEN`).
- **Skill & Guardrails**: `skills/release-orchestrator/SKILL.md` and `rules/release-guardrails.md`.

## Prerequisites

- Node.js `>= 22.18` (Node 24 recommended for native `.ts` execution)
- Local clone of `dsh-release-orchestrator`

## Quick Install (Recommended)

From the repository root, run the idempotent AGY installer:

```bash
node packages/cli/src/cli.ts install-agy --force
```

Options:
- `--dry-run` — Preview files and rewritten paths without modifying `~/.gemini/config/plugins/`.
- `--force` — Overwrite an existing `~/.gemini/config/plugins/dsh-release-orchestrator/` installation.
- `--use-npx` — Configure `mcp_config.json` and `sidecar.json` to launch via `npx -y` instead of the local `node` + repository path.
- `--target-dir <dir>` — Install into a custom plugin directory instead of `~/.gemini/config/plugins/dsh-release-orchestrator`.

Validate the installed bundle with Antigravity's strict validator:

```bash
agy plugin validate --strict ~/.gemini/config/plugins/dsh-release-orchestrator
```

## Sidecar Web UI Standalone Preview

You can also start the Sidecar dashboard directly from the CLI for browser inspection:

```bash
node packages/cli/src/cli.ts ui --port 4321
```

## Shared State

By default, project configurations are persisted to `~/.config/release-orchestrator/projects.json`, immutable ledger records to `~/.local/state/release-orchestrator/ledger.json`, and run state to `~/.local/state/release-orchestrator/runs/` (or set `RELEASE_ORCH_HOME` to override). Any release started in DSH, CLI, Codex, or Grok Build is immediately visible in AGY via `release_status` and the `Release Ops` side pane.
