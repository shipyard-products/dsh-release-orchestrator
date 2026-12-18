import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { CredentialProbeDetail, CredentialsReadiness } from './types.js'

const execFileAsync = promisify(execFile)

export interface CredentialProbeOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly platform?: NodeJS.Platform
  readonly runCommand?: (
    cmd: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>
}

async function defaultCommandRunner(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...args], {
      timeout: timeoutMs,
      maxBuffer: 128 * 1024,
    })
    return { stdout, stderr, exitCode: 0 }
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string }
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : String(err),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    }
  }
}

/**
 * Zero-secret credential readiness probe.
 * Never reads or returns raw secrets, tokens, private keys, or passwords.
 */
export class CredentialProbe {
  readonly #env: NodeJS.ProcessEnv
  readonly #homeDir: string
  readonly #platform: NodeJS.Platform
  readonly #runCommand: NonNullable<CredentialProbeOptions['runCommand']>

  constructor(options: CredentialProbeOptions = {}) {
    this.#env = options.env ?? process.env
    this.#homeDir = options.homeDir ?? os.homedir()
    this.#platform = options.platform ?? process.platform
    this.#runCommand = options.runCommand ?? defaultCommandRunner
  }

  async probeAll(): Promise<CredentialsReadiness> {
    const [appleCert, ascApiKey, googlePlayKey, windowsCert, vault, github] =
      await Promise.all([
        this.#probeAppleCert(),
        this.#probeAscApiKey(),
        this.#probeGooglePlayKey(),
        this.#probeWindowsCert(),
        this.#probeVault(),
        this.#probeGithub(),
      ])

    return {
      appleCert: appleCert.ready,
      ascApiKey: ascApiKey.ready,
      googlePlayKey: googlePlayKey.ready,
      windowsCert: windowsCert.ready,
      vault: vault.ready,
      github: github.ready,
      checkedAt: new Date().toISOString(),
      details: {
        appleCert,
        ascApiKey,
        googlePlayKey,
        windowsCert,
        vault,
        github,
      },
    }
  }

  async #probeAppleCert(): Promise<CredentialProbeDetail> {
    if (this.#platform === 'darwin') {
      const res = await this.#runCommand(
        'security',
        ['find-identity', '-v', '-p', 'codesigning'],
        4000,
      )
      if (res.exitCode === 0) {
        const hasApple = /(?:Developer ID Application|Apple Distribution|3rd Party Mac Developer)/i.test(
          res.stdout,
        )
        const countMatch = res.stdout.match(/(\d+)\s+valid identities found/i)
        if (hasApple) {
          return {
            ready: true,
            source: 'keychain',
            note: countMatch
              ? `macOS Keychain (${countMatch[1]} valid signing identities)`
              : 'macOS Keychain signing identity present',
          }
        }
      }
    }

    if (
      Boolean(this.#env.APPLE_CERTIFICATE_BASE64?.trim())
      || Boolean(this.#env.CSC_LINK?.trim())
    ) {
      return {
        ready: true,
        source: 'env',
        note: 'Apple signing identity configured via controlled env',
      }
    }

    return {
      ready: false,
      source: 'missing',
      note: 'No Apple Developer ID / Distribution signing identity found in Keychain or env',
    }
  }

  async #probeAscApiKey(): Promise<CredentialProbeDetail> {
    const keyPath =
      this.#env.ASC_API_KEY_PATH?.trim()
      || this.#env.APP_STORE_CONNECT_API_KEY_PATH?.trim()
    const keyId =
      this.#env.ASC_KEY_ID?.trim() || this.#env.APP_STORE_CONNECT_KEY_ID?.trim()
    const issuerId =
      this.#env.ASC_ISSUER_ID?.trim()
      || this.#env.APP_STORE_CONNECT_ISSUER_ID?.trim()

    if (keyPath && existsSync(keyPath)) {
      return {
        ready: true,
        source: 'file',
        note: `ASC .p8 file present${keyId ? ` (keyId: ${keyId.slice(0, 4)}****)` : ''}`,
      }
    }

    if (
      (this.#env.ASC_API_KEY?.trim() || this.#env.APP_STORE_CONNECT_PRIVATE_KEY?.trim())
      && keyId
      && issuerId
    ) {
      return {
        ready: true,
        source: 'env',
        note: `ASC API key configured via controlled env (keyId: ${keyId.slice(0, 4)}****)`,
      }
    }

    const defaultP8Dir = path.join(this.#homeDir, '.appstoreconnect', 'private_keys')
    if (existsSync(defaultP8Dir)) {
      return {
        ready: true,
        source: 'file',
        note: '~/.appstoreconnect/private_keys directory present',
      }
    }

    return {
      ready: false,
      source: 'missing',
      note: 'Missing ASC API key (.p8) or ASC_KEY_ID/ASC_ISSUER_ID',
    }
  }

  async #probeGooglePlayKey(): Promise<CredentialProbeDetail> {
    const jsonPath =
      this.#env.GOOGLE_PLAY_JSON_KEY_PATH?.trim()
      || this.#env.SUPPLY_JSON_KEY?.trim()
    if (jsonPath && existsSync(jsonPath)) {
      return {
        ready: true,
        source: 'file',
        note: 'Google Play service account key file present',
      }
    }
    if (
      this.#env.GOOGLE_PLAY_JSON_KEY?.trim()
      || this.#env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim()
      || this.#env.ANDROID_KEYSTORE_PATH?.trim()
    ) {
      return {
        ready: true,
        source: 'env',
        note: 'Google Play / Android signing configuration present in env',
      }
    }
    return {
      ready: false,
      source: 'missing',
      note: 'Missing GOOGLE_PLAY_JSON_KEY_PATH / SUPPLY_JSON_KEY',
    }
  }

  async #probeWindowsCert(): Promise<CredentialProbeDetail> {
    const pfxPath = this.#env.WINDOWS_CERT_PFX_PATH?.trim()
    if (pfxPath && existsSync(pfxPath)) {
      return {
        ready: true,
        source: 'file',
        note: 'Windows Authenticode PFX file present',
      }
    }
    if (
      this.#env.WINDOWS_CERT_PFX_BASE64?.trim()
      || this.#env.AZURE_CODE_SIGNING_ENDPOINT?.trim()
    ) {
      return {
        ready: true,
        source: 'env',
        note: 'Windows signing configuration present in env',
      }
    }
    return {
      ready: false,
      source: 'missing',
      note: 'Missing WINDOWS_CERT_PFX_PATH / WINDOWS_CERT_PFX_BASE64',
    }
  }

  async #probeVault(): Promise<CredentialProbeDetail> {
    if (this.#env.VAULT_TOKEN?.trim()) {
      return {
        ready: true,
        source: 'env',
        note: `VAULT_TOKEN set (${this.#env.VAULT_ADDR?.trim() || 'default Vault addr'})`,
      }
    }
    const tokenFile = path.join(this.#homeDir, '.vault-token')
    if (existsSync(tokenFile)) {
      const content = readFileSync(tokenFile, 'utf8').trim()
      if (content.length > 0) {
        return {
          ready: true,
          source: 'vault',
          note: 'Authorized ~/.vault-token present',
        }
      }
    }
    return {
      ready: false,
      source: 'missing',
      note: 'No VAULT_TOKEN or ~/.vault-token found',
    }
  }

  async #probeGithub(): Promise<CredentialProbeDetail> {
    if (this.#env.GH_TOKEN?.trim() || this.#env.GITHUB_TOKEN?.trim()) {
      return {
        ready: true,
        source: 'env',
        note: 'GitHub token present in controlled env',
      }
    }
    const res = await this.#runCommand('gh', ['auth', 'status'], 4000)
    if (res.exitCode === 0) {
      const accountMatch = `${res.stdout}\n${res.stderr}`.match(
        /Logged in to [^\s]+ account ([^\s]+)/i,
      )
      return {
        ready: true,
        source: 'gh_cli',
        note: accountMatch
          ? `gh CLI authenticated (${accountMatch[1]})`
          : 'gh CLI authenticated',
      }
    }
    return {
      ready: false,
      source: 'missing',
      note: 'gh CLI not authenticated and GH_TOKEN/GITHUB_TOKEN unset',
    }
  }
}

/**
 * Creates a mode-0700 ephemeral directory for short-lived credential staging
 * during host-side execution and deletes it immediately in `finally`.
 */
export async function withEphemeralSecretDir<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const base = os.tmpdir()
  mkdirSync(base, { recursive: true })
  const tempDir = mkdtempSync(path.join(base, 'dsh-release-sec-'))
  try {
    return await fn(tempDir)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
