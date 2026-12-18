# Release Orchestrator — Antigravity (AGY) Plugin

Antigravity plugin bundle exposing the 5-platform (`macos`, `windows`, `linux`, `ios`, `android`) release orchestrator MCP server, skill, and safety guardrails.

## Prerequisites

- Node.js `>= 22.18` (Node 24 recommended for native `.ts` execution)
- Local clone of `dsh-release-orchestrator`

## Installation

1. Copy or symlink this directory into your Antigravity plugins folder (or register it in your AGY plugin config):

   ```bash
   mkdir -p ~/.gemini/config/plugins
   ln -sfn /ABS/PATH/TO/dsh-release-orchestrator/integrations/agy-plugin \
     ~/.gemini/config/plugins/release-orchestrator
   ```

2. Replace `<repo>` in `mcp.json` and `plugin.json` with the absolute path to your `dsh-release-orchestrator` checkout:

   ```json
   {
     "mcpServers": {
       "release-orch-mcp": {
         "command": "node",
         "type": "stdio",
         "args": [
           "/ABS/PATH/TO/dsh-release-orchestrator/packages/mcp-server/src/stdio.ts"
         ]
       }
     }
   }
   ```

3. Restart or reload Antigravity so it picks up:
   - MCP server: `release-orch-mcp`
   - Skill: `./skills/release-orchestrator/SKILL.md`
   - Always-on rule: `./rules/release-guardrails.md`

## Shared State

By default, project configurations are persisted to `~/.config/release-orchestrator/projects.json` and run state to `~/.local/state/release-orchestrator/runs/` (or set `RELEASE_ORCH_HOME` to override both). Any release started in DSH, CLI, Codex, or Grok Build is immediately visible in AGY via `release_status`.
