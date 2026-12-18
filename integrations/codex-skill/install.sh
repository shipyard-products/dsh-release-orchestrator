#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
SOURCE_SKILL="${SCRIPT_DIR}/skills/release-orchestrator/SKILL.md"
TARGET_DIR="${HOME}/.agents/skills/release-orchestrator"
TARGET_SKILL="${TARGET_DIR}/SKILL.md"

if [[ ! -f "${SOURCE_SKILL}" ]]; then
  echo "Error: source skill not found at ${SOURCE_SKILL}" >&2
  exit 1
fi

mkdir -p "${TARGET_DIR}"

if [[ -f "${TARGET_SKILL}" ]] && cmp -s "${SOURCE_SKILL}" "${TARGET_SKILL}"; then
  echo "Skill already up to date at ${TARGET_SKILL}"
else
  cp "${SOURCE_SKILL}" "${TARGET_SKILL}"
  chmod 0644 "${TARGET_SKILL}"
  echo "Installed skill to ${TARGET_SKILL}"
fi

echo ""
echo "Next steps:"
echo "1. For Codex (~/.codex/config.toml), add:"
sed "s|<repo>|${REPO_ROOT}|g" "${SCRIPT_DIR}/codex.config.snippet.toml"
echo ""
echo "2. For Claude Code (.mcp.json or ~/.claude.json), merge:"
sed "s|<repo>|${REPO_ROOT}|g" "${SCRIPT_DIR}/claude-mcp.snippet.json"
