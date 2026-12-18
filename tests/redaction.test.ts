import { describe, expect, it } from 'vitest'
import {
  REDACTED,
  SecretPersistenceError,
  assertNoPlaintextSecrets,
  buildScrubbedAcpEnv,
  redactReleaseText,
  sanitizeValueForOutput,
} from '../src/redaction.js'

describe('redaction and fail-closed secret guards', () => {
  it('redacts GitHub, Vault, AWS/R2/OSS, Bearer, JWT, and CLI password flags', () => {
    const raw = [
      'token=ghp_1234567890abcdef123456',
      'vault=hvs.CAESIFakeVaultTokenValue123456',
      'auth=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'signtool sign /p SuperSecretPfxPass /f cert.pfx',
      'keytool --store-pass my-keystore-pass',
      'APPLE_APP_SPECIFIC_PASSWORD="abcd-efgh-ijkl-mnop"',
    ].join('\n')

    const redacted = redactReleaseText(raw)
    expect(redacted).not.toContain('ghp_1234567890abcdef123456')
    expect(redacted).not.toContain('hvs.CAESIFakeVaultTokenValue123456')
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(redacted).not.toContain('my-keystore-pass')
    expect(redacted).not.toContain('abcd-efgh-ijkl-mnop')
    expect(redacted).toContain(REDACTED)
  })

  it('scrubs all release/signing/cloud secrets from ACP child environment', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/tester',
      LANG: 'en_US.UTF-8',
      VAULT_TOKEN: 'hvs.secret',
      GITHUB_TOKEN: 'ghp_secret1234567890',
      GH_TOKEN: 'ghp_secret1234567890',
      ASC_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----',
      APPLE_CERTIFICATE_PASSWORD: 'cert-password',
      GOOGLE_PLAY_JSON_KEY: '{"type":"service_account"}',
      WINDOWS_CERT_PASSWORD: 'win-password',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      R2_SECRET_ACCESS_KEY: 'r2-secret',
      OSS_ACCESS_KEY_SECRET: 'oss-secret',
      DSH_SECRET_SOCKET: '/tmp/dsh.sock',
    }

    const scrubbed = buildScrubbedAcpEnv(
      {
        VAULT_TOKEN: 'override-should-not-pass',
        CUSTOM_SAFE: 'allowed-explicit',
      },
      dirtyEnv,
    )

    expect(scrubbed.PATH).toBe('/usr/local/bin:/usr/bin')
    expect(scrubbed.HOME).toBe('/Users/tester')
    expect(scrubbed.CUSTOM_SAFE).toBe('allowed-explicit')
    expect(scrubbed.VAULT_TOKEN).toBeUndefined()
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined()
    expect(scrubbed.GH_TOKEN).toBeUndefined()
    expect(scrubbed.ASC_PRIVATE_KEY).toBeUndefined()
    expect(scrubbed.APPLE_CERTIFICATE_PASSWORD).toBeUndefined()
    expect(scrubbed.GOOGLE_PLAY_JSON_KEY).toBeUndefined()
    expect(scrubbed.WINDOWS_CERT_PASSWORD).toBeUndefined()
    expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(scrubbed.R2_SECRET_ACCESS_KEY).toBeUndefined()
    expect(scrubbed.OSS_ACCESS_KEY_SECRET).toBeUndefined()
    expect(scrubbed.DSH_SECRET_SOCKET).toBeUndefined()
  })

  it('blocks persistence of forbidden secret fields or raw PEM/tokens', () => {
    expect(() =>
      assertNoPlaintextSecrets({
        projectId: 'xconnect',
        ascPrivateKey: 'abc',
      }),
    ).toThrow(SecretPersistenceError)

    expect(() =>
      assertNoPlaintextSecrets({
        note: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhki\n-----END PRIVATE KEY-----',
      }),
    ).toThrow(SecretPersistenceError)

    // Readiness booleans are allowed
    expect(() =>
      assertNoPlaintextSecrets({
        credentialsReady: {
          appleCert: true,
          ascApiKey: true,
          googlePlayKey: false,
          windowsCert: false,
          vault: true,
          github: true,
        },
      }),
    ).not.toThrow()
  })

  it('sanitizes nested objects before returning to client', () => {
    const output = sanitizeValueForOutput({
      message: 'Failed with token ghp_1234567890abcdef123456',
      password: 'plain-password',
      nested: {
        vaultToken: 'hvs.1234567890abcdef',
        ok: true,
      },
    })
    expect(output.message).not.toContain('ghp_1234567890abcdef123456')
    expect(output.password).toBe(REDACTED)
    expect(output.nested.vaultToken).toBe(REDACTED)
    expect(output.nested.ok).toBe(true)
  })
})
