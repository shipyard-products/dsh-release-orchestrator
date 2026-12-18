#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
SOURCE_SKILL="${SCRIPT_DIR}/skills/release-orchestrator/SKILL.md"
SOURCE_CMD="${SCRIPT_DIR}/commands/release.md"

TARGET_SKILL_DIR="${HOME}/.grok/skills/release-orchestrator"
TARGET_CMD_DIR="${HOME}/.grok/commands"

if [[ ! -f "${SOURCE_SKILL}" ]]; then
  echo "Error: source skill not found at ${SOURCE_SKILL}" >&2
  exit 1
fi

mkdir -p "${TARGET_SKILL_DIR}" "${TARGET_CMD_DIR}"

if [[ -f "${TARGET_SKILL_DIR}/SKILL.md" ]] && cmp -s "${SOURCE_SKILL}" "${TARGET_SKILL_DIR}/SKILL.md"; then
  echo "Skill already up to date at ${TARGET_SKILL_DIR}/SKILL.md"
else
  cp "${SOURCE_SKILL}" "${TARGET_SKILL_DIR}/SKILL.md"
  chmod 0644 "${TARGET_SKILL_DIR}/SKILL.md"
  echo "Installed Grok Build skill to ${TARGET_SKILL_DIR}/SKILL.md"
fi

if [[ -f "${TARGET_CMD_DIR}/release.md" ]] && cmp -s "${SOURCE_CMD}" "${TARGET_CMD_DIR}/release.md"; then
  echo "Command already up to date at ${TARGET_CMD_DIR}/release.md"
else
  cp "${SOURCE_CMD}" "${TARGET_CMD_DIR}/release.md"
  chmod 0644 "${TARGET_CMD_DIR}/release.md"
  echo "Installed Grok Build /release command to ${TARGET_CMD_DIR}/release.md"
fi

echo ""
echo "Grok Build MCP registration:"
echo "1. Project-scoped CLI registration:"
echo "   grok mcp add --scope project release_orchestrator -- node \"${REPO_ROOT}/packages/mcp-server/src/stdio.ts\""
echo ""
echo "2. Or copy into .grok/config.toml (project or ~/.grok/config.toml):"
sed "s|<repo>|${REPO_ROOT}|g" "${SCRIPT_DIR}/.grok/config.toml"

if [[ "${1:-}" == "--register" ]]; then
  if command -v grok >/dev/null 2>&1; then
    grok mcp add --scope project release_orchestrator -- node "${REPO_ROOT}/packages/mcp-server/src/stdio.ts"
  else
    echo "Warning: 'grok' CLI not found in PATH; skipped automatic 'grok mcp add --scope project'." >&2
  fi
fi
