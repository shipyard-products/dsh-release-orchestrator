/**
 * Fail-Closed secret redaction, disk-write secret guard, and ACP env-scrubbing.
 */

export const REDACTED = '[REDACTED]'

/**
 * Env keys and JSON field names that must NEVER be persisted to disk,
 * returned via HTTP/UI, logged, or leaked to ACP child processes.
 */
export const FORBIDDEN_SECRET_KEYS = [
  'VAULT_TOKEN',
  'VAULT_SECRET_ID',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'OSS_ACCESS_KEY_ID',
  'OSS_ACCESS_KEY_SECRET',
  'CLOUDFLARE_API_TOKEN',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_ID_PASSWORD',
  'ASC_API_KEY',
  'ASC_PRIVATE_KEY',
  'APP_STORE_CONNECT_API_KEY',
  'APP_STORE_CONNECT_PRIVATE_KEY',
  'APPLE_CERTIFICATE_BASE64',
  'APPLE_CERTIFICATE_PASSWORD',
  'KEYCHAIN_PASSWORD',
  'MATCH_PASSWORD',
  'GOOGLE_PLAY_JSON_KEY',
  'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
  'PLAY_STORE_CONFIG_JSON',
  'WINDOWS_CERT_PFX_BASE64',
  'WINDOWS_CERT_PASSWORD',
  'SIGNTOOL_PASSWORD',
  'GPG_PRIVATE_KEY',
  'GPG_PASSPHRASE',
  'SSH_PRIVATE_KEY',
  'FASTLANE_PASSWORD',
  'FASTLANE_SESSION',
] as const

const FORBIDDEN_KEY_EXACT = new Set<string>(
  FORBIDDEN_SECRET_KEYS.map((k) => k.toLowerCase()),
)

const FORBIDDEN_KEY_SUBSTRINGS = [
  'password',
  'passphrase',
  'secret',
  'private_key',
  'privatekey',
  'keystore_pass',
  'api_key',
  'apikey',
  'auth_token',
  'vault_token',
  'pfx_base64',
  'p8_content',
  'p12_base64',
  'signing_key',
] as const

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bhvs\.[A-Za-z0-9._-]{12,}\b/g,
  /\bhvb\.[A-Za-z0-9._-]{12,}\b/g,
  /\bsk-[A-Za-z0-9._-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:AKIA|ASIA|LTAI)[0-9A-Za-z]{12,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*\b/gi,
  /(--password|--passphrase|--key-password|--store-pass|--ks-pass|--pfx-password|-p:Password|-p)\s+(?:"[^"]+"|'[^']+'|\S+)/gi,
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|PRIVATE_KEY|API_KEY|PFX_BASE64))=([^\s'"]+|"[^"]*"|'[^']*')/g,
]

const ACP_ALLOWED_EXACT = new Set<string>([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'CODEX_HOME',
])

const ACP_ALLOWED_PREFIXES = ['XDG_', 'LC_'] as const

const ACP_DENIED_PREFIXES = [
  'DSH_',
  'APPLE_',
  'ASC_',
  'KEYCHAIN_',
  'VAULT_',
  'GITHUB_',
  'GH_',
  'AWS_',
  'R2_',
  'OSS_',
  'GOOGLE_PLAY_',
  'WINDOWS_CERT_',
  'MATCH_',
  'FASTLANE_',
  'GPG_',
  'SIGNTOOL_',
] as const

export function isForbiddenSecretKeyName(key: string): boolean {
  const lower = key.trim().toLowerCase()
  if (!lower) return false
  if (FORBIDDEN_KEY_EXACT.has(lower)) return true
  // Allow boolean readiness flag containers & non-secret metadata fields
  if (
    lower === 'credentialsready'
    || lower === 'rolloutrevisionannotation'
    || lower === 'vaultoidcrole'
  ) {
    return false
  }
  return FORBIDDEN_KEY_SUBSTRINGS.some((sub) => lower.includes(sub))
}

export function isDeniedAcpEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (isForbiddenSecretKeyName(key)) return true
  if (ACP_DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true
  return false
}

export function isAllowedAcpEnvKey(key: string): boolean {
  if (isDeniedAcpEnvKey(key)) return false
  if (ACP_ALLOWED_EXACT.has(key)) return true
  return ACP_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))
}

/**
 * Build a scrubbed child environment for ACP Code Agent subprocesses.
 */
export function buildScrubbedAcpEnv(
  extraEnv?: Record<string, string | undefined>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {}

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue
    if (isAllowedAcpEnvKey(key)) {
      result[key] = value
    }
  }

  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (isDeniedAcpEnvKey(key)) {
        delete result[key]
        continue
      }
      if (value === undefined) {
        delete result[key]
      } else {
        result[key] = value
      }
    }
  }

  for (const denied of FORBIDDEN_SECRET_KEYS) {
    delete result[denied]
  }

  return result
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redactReleaseText(
  text: string,
  extraSecrets: readonly string[] = [],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): string {
  if (!text) return text
  let out = text

  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, (match, g1?: string) => {
      if (typeof g1 === 'string' && g1.startsWith('-')) {
        return `${g1} ${REDACTED}`
      }
      if (typeof g1 === 'string' && g1.length > 0 && match.includes(`${g1}=`)) {
        return `${g1}=${REDACTED}`
      }
      return REDACTED
    })
  }

  const literals = new Set<string>()
  for (const key of FORBIDDEN_SECRET_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.trim().length >= 6) {
      literals.add(val.trim())
    }
  }
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      literals.add(secret.trim())
    }
  }

  for (const secret of literals) {
    out = out.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED)
  }

  return out
}

export function containsRawSecretValue(value: string): boolean {
  if (!value) return false
  for (const pattern of SECRET_VALUE_PATTERNS) {
    const cloned = new RegExp(pattern.source, pattern.flags.replace('g', ''))
    if (cloned.test(value)) return true
  }
  return false
}

export class SecretPersistenceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SecretPersistenceError'
  }
}

/**
 * Guard invoked before persisting JSON payloads or returning config objects to UI.
 * Rejects any forbidden secret field names or raw credential blobs.
 */
export function assertNoPlaintextSecrets(
  value: unknown,
  pathPrefix = '$',
): void {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    if (containsRawSecretValue(value)) {
      throw new SecretPersistenceError(
        `Refused to store or emit raw credential material at ${pathPrefix}`,
      )
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertNoPlaintextSecrets(item, `${pathPrefix}[${index}]`),
    )
    return
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${pathPrefix}.${key}`
      const isReadinessEntry =
        pathPrefix.endsWith('.credentialsReady')
        || pathPrefix.endsWith('.credentialsReady.details')
      const isAllowedReadinessBoolean = isReadinessEntry && typeof entry === 'boolean'
      const isAllowedReadinessDetail =
        pathPrefix.endsWith('.credentialsReady.details')
        && typeof entry === 'object'
        && entry !== null
      if (
        !isAllowedReadinessBoolean
        && !isAllowedReadinessDetail
        && isForbiddenSecretKeyName(key)
        && entry !== undefined
        && entry !== null
        && entry !== ''
      ) {
        throw new SecretPersistenceError(
          `Forbidden secret field "${nextPath}" cannot be stored in release orchestrator state or sent to client`,
        )
      }
      assertNoPlaintextSecrets(entry, nextPath)
    }
  }
}

export function sanitizeValueForOutput<T>(value: T, pathPrefix = '$'): T {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    return redactReleaseText(value) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      sanitizeValueForOutput(item, `${pathPrefix}[${idx}]`),
    ) as unknown as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const isReadinessEntry =
        pathPrefix.endsWith('.credentialsReady')
        || pathPrefix.endsWith('.credentialsReady.details')
      const isAllowedReadinessValue =
        isReadinessEntry && (typeof entry === 'boolean' || (typeof entry === 'object' && entry !== null))
      if (!isAllowedReadinessValue && isForbiddenSecretKeyName(key)) {
        out[key] = REDACTED
      } else {
        out[key] = sanitizeValueForOutput(entry, `${pathPrefix}.${key}`)
      }
    }
    return out as T
  }
  return value
}
