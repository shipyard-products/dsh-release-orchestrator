import type { CommandRunner } from '../adapters/command-runner.ts';
import type { AcpEngineId, AcpModelSpec } from '../types.ts';

export const DEFAULT_ACP_MODEL_MAP: Record<AcpEngineId, AcpModelSpec> = {
  'codex-acp': {
    engine: 'codex-acp',
    displayName: 'Codex ACP (GPT 6.1 terra light)',
    model: 'gpt-6.1-terra',
    reasoningEffort: 'light',
    binaryCandidates: ['codex', 'codex-acp'],
  },
  'grok-build-acp': {
    engine: 'grok-build-acp',
    displayName: 'Grok Build ACP (Grok 4.7)',
    model: 'grok-4.7',
    binaryCandidates: ['grok', 'grok-build'],
  },
  'antigravity-acp': {
    engine: 'antigravity-acp',
    displayName: 'Antigravity ACP (Gemini 4 Hydrogen low)',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    binaryCandidates: ['agy', 'antigravity'],
  },
  'gemini-acp': {
    engine: 'gemini-acp',
    displayName: 'Gemini CLI ACP (Gemini 4 Hydrogen low)',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    binaryCandidates: ['gemini'],
  },
};

const SENSITIVE_ENV_PREFIXES = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'VAULT_TOKEN',
  'APPLE_',
  'ASC_',
  'ANDROID_KEYSTORE',
  'KEYSTORE_',
  'AWS_',
  'R2_',
  'OSS_',
  'MSSTORE_',
  'DSH_SLACK_',
  'PLAY_',
];

export function scrubAcpEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const sensitive = SENSITIVE_ENV_PREFIXES.some(
      (prefix) => upper === prefix || upper.startsWith(prefix),
    );
    if (!sensitive) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export async function detectAcpEngines(runner: CommandRunner): Promise<{
  checkedAt: string;
  availableEngines: AcpEngineId[];
  modelMap: Record<AcpEngineId, AcpModelSpec>;
}> {
  const checkedAt = new Date().toISOString();
  const entries = Object.values(DEFAULT_ACP_MODEL_MAP);
  const results = await Promise.all(
    entries.map(async (spec) => {
      for (const bin of spec.binaryCandidates) {
        try {
          const res = await runner.run('which', [bin], { timeoutMs: 5_000 });
          if (res.exitCode === 0 && res.stdout.trim()) {
            return spec.engine;
          }
        } catch {
          // binary unavailable
        }
      }
      return null;
    }),
  );

  return {
    checkedAt,
    availableEngines: results.filter((id): id is AcpEngineId => id !== null),
    modelMap: DEFAULT_ACP_MODEL_MAP,
  };
}
