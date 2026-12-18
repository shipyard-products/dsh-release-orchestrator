const SAFE_METADATA_KEYS = new Set([
  'vaultroleref',
  'asckeyidref',
  'keychainprofile',
  'githubauthmode',
  'credentialsready',
  'appleteamid',
  'vaultaddr',
  'signingprofile',
  'credentialrefs',
]);

const FORBIDDEN_SECRET_KEYS = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'privatekey',
  'private_key',
  'apikey',
  'api_key',
  'p8content',
  'p8_content',
  'keystorepassword',
  'keystore_password',
  'vaulttoken',
  'vault_token',
  'authtoken',
  'auth_token',
  'clientsecret',
  'client_secret',
  'signingkey',
  'signing_key',
  'accesskey',
  'access_key',
  'secretkey',
  'secret_key',
  'bearertoken',
  'bearer_token',
  'privatekeypem',
  'private_key_pem',
]);

const SECRET_STRING_PATTERNS: ReadonlyArray<{
  regex: RegExp;
  replace: string;
}> = [
  // PEM / PKCS8 private keys (multiline)
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED]',
  },
  // URLs with embedded user:password@
  {
    regex: /(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi,
    replace: '$1[REDACTED]@',
  },
  // Bearer tokens
  {
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    replace: 'Bearer [REDACTED]',
  },
  // X-Vault-Token header / kv
  {
    regex: /\b(X-Vault-Token)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    replace: '$1$2 [REDACTED]',
  },
  // GitHub tokens
  {
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g,
    replace: '[REDACTED]',
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
    replace: '[REDACTED]',
  },
  // HashiCorp Vault tokens
  {
    regex: /\b(?:hvs|hvb)\.[A-Za-z0-9._-]{8,}\b/g,
    replace: '[REDACTED]',
  },
  // AWS Access Key IDs
  {
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: '[REDACTED]',
  },
  // Generic key=value / key: value secrets
  {
    regex: /\b(password|passwd|secret|token|api[_-]?key|private[_-]?key|keystore[_-]?password|p8[_-]?content)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,&;]+)/gi,
    replace: '$1$2[REDACTED]',
  },
];

export function redactSecrets(input: string): string {
  if (!input) {
    return input;
  }
  let output = input;
  for (const pattern of SECRET_STRING_PATTERNS) {
    output = output.replace(pattern.regex, pattern.replace);
  }
  return output;
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (SAFE_METADATA_KEYS.has(normalized)) {
    return false;
  }
  if (FORBIDDEN_SECRET_KEYS.has(normalized)) {
    return true;
  }
  // Catch compound keys like dbPassword, githubToken, signingSecret, etc.,
  // while allowing *Ref, *Mode, *Ready, *Status, *Profile, *Url, *Path, *Id
  if (/(?:ref|mode|ready|status|profile|url|path|id)$/i.test(normalized)) {
    return false;
  }
  return /(?:password|passwd|secret|token|private_?key|api_?key|p8_?content)/i.test(normalized);
}

function redactRecursive(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSensitiveKey(key) && typeof val === 'string') {
      result[key] = '[REDACTED]';
    } else {
      result[key] = redactRecursive(val, seen);
    }
  }
  return result;
}

export function redactObject<T>(value: T): T {
  return redactRecursive(value, new WeakSet<object>()) as T;
}

function containsPlaintextSecretPattern(value: string): boolean {
  return redactSecrets(value) !== value;
}

function scanForPlaintextSecrets(
  value: unknown,
  path: string,
  seen: WeakSet<object>,
): void {
  if (typeof value === 'string') {
    if (containsPlaintextSecretPattern(value)) {
      throw new Error(
        `Plaintext secret pattern detected at "${path}". Store only safe references (e.g. vaultRoleRef, ascKeyIdRef, keychainProfile) instead of secret values.`,
      );
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanForPlaintextSecrets(value[i], `${path}[${i}]`, seen);
    }
    return;
  }

  for (const [key, val] of Object.entries(value)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (isSensitiveKey(key) && val !== undefined && val !== null && typeof val !== 'boolean') {
      throw new Error(
        `Forbidden secret field "${nextPath}" detected. Plaintext secrets, tokens, passwords, and private keys must never be persisted or passed in config payloads.`,
      );
    }
    scanForPlaintextSecrets(val, nextPath, seen);
  }
}

export function assertNoPlaintextSecrets(obj: unknown): void {
  scanForPlaintextSecrets(obj, 'payload', new WeakSet<object>());
}
