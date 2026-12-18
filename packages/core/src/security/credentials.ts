import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  NodeCommandRunner,
  type CommandRunner,
} from '../adapters/command-runner.ts';
import type { CredentialReadiness } from '../types.ts';
import { redactSecrets } from './redactor.ts';

function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  return line ? redactSecrets(line).slice(0, 160) : '';
}

async function safeRun(
  runner: CommandRunner,
  cmd: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    return await runner.run(cmd, args, { timeoutMs: 15_000 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 127, stdout: '', stderr: redactSecrets(message) };
  }
}

async function runWithRetry(
  runner: CommandRunner,
  cmd: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const first = await safeRun(runner, cmd, args);
  if (first.exitCode === 0) {
    return first;
  }
  return safeRun(runner, cmd, args);
}

export async function probeCredentialReadiness(
  runner?: CommandRunner,
): Promise<CredentialReadiness> {
  const cmdRunner = runner ?? new NodeCommandRunner(15_000);
  const checkedAt = new Date().toISOString();

  const [ghRes, npmRes, notaryRes, identityRes, fastforgeRes, fastlaneRes] =
    await Promise.all([
      // 1. GitHub CLI authentication status
      runWithRetry(cmdRunner, 'gh', ['auth', 'status']),
      // 2. NPM registry authentication status (never reads ~/.npmrc token)
      safeRun(cmdRunner, 'npm', ['whoami']),
      // 3a. Apple notarytool
      safeRun(cmdRunner, 'xcrun', ['notarytool', '--version']),
      // 3b. Apple signing identity
      safeRun(cmdRunner, 'security', [
        'find-identity',
        '-v',
        '-p',
        'codesigning',
      ]),
      // 4. Fastforge CLI
      safeRun(cmdRunner, 'fastforge', ['--version']),
      // 5. Fastlane CLI
      safeRun(cmdRunner, 'fastlane', ['--version']),
    ]);

  const githubCli =
    ghRes.exitCode === 0
      ? {
          ready: true,
          detail:
            firstLine(ghRes.stdout || ghRes.stderr) ||
            'GitHub CLI authenticated',
        }
      : {
          ready: false,
          detail:
            firstLine(ghRes.stderr || ghRes.stdout) ||
            'GitHub CLI not authenticated or unavailable',
        };

  // 2. Vault token presence (NEVER read file or env contents!)
  const vaultTokenPath = join(homedir(), '.vault-token');
  const hasVaultFile = existsSync(vaultTokenPath);
  const hasVaultEnv = Boolean(process.env.VAULT_TOKEN);
  const vaultToken = hasVaultFile
    ? {
        ready: true,
        detail: '~/.vault-token file present (contents never read)',
      }
    : hasVaultEnv
      ? {
          ready: true,
          detail: 'VAULT_TOKEN environment variable set (value never read)',
        }
      : {
          ready: false,
          detail: '~/.vault-token not found and VAULT_TOKEN not set',
        };

  const hasValidIdentity =
    identityRes.exitCode === 0 &&
    !/\b0 valid identities found\b/i.test(identityRes.stdout) &&
    identityRes.stdout.trim().length > 0;
  const appleNotaryKeychain =
    notaryRes.exitCode === 0 && hasValidIdentity
      ? {
          ready: true,
          detail: `notarytool available (${firstLine(notaryRes.stdout) || 'ok'}) and signing identity found`,
        }
      : {
          ready: false,
          detail:
            notaryRes.exitCode !== 0
              ? firstLine(notaryRes.stderr || notaryRes.stdout) ||
                'xcrun notarytool unavailable'
              : 'No valid macOS code signing identity found in keychain',
        };

  const fastforge =
    fastforgeRes.exitCode === 0
      ? {
          ready: true,
          detail:
            firstLine(fastforgeRes.stdout || fastforgeRes.stderr) ||
            'fastforge available',
        }
      : {
          ready: false,
          detail:
            firstLine(fastforgeRes.stderr || fastforgeRes.stdout) ||
            'fastforge CLI unavailable',
        };

  const fastlane =
    fastlaneRes.exitCode === 0
      ? {
          ready: true,
          detail:
            firstLine(fastlaneRes.stdout || fastlaneRes.stderr) ||
            'fastlane available',
        }
      : {
          ready: false,
          detail:
            firstLine(fastlaneRes.stderr || fastlaneRes.stdout) ||
            'fastlane CLI unavailable',
        };

  const npmCli =
    npmRes.exitCode === 0
      ? {
          ready: true,
          detail: `npm user: ${firstLine(npmRes.stdout) || 'authenticated'}`,
        }
      : {
          ready: false,
          detail:
            firstLine(npmRes.stderr || npmRes.stdout) ||
            'NPM not logged in (run npm login or configure Bypass 2FA Granular Token)',
        };

  return {
    checkedAt,
    githubCli,
    npmCli,
    vaultToken,
    appleNotaryKeychain,
    fastforge,
    fastlane,
  };
}
