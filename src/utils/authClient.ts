export type SessionRole = 'cashier' | 'admin';

export interface SessionTokenRecord {
  token: string;
  role: SessionRole;
  expiresAt: number;
  issuedAt: number;
  storeId?: string;
  branch?: string;
  deviceId?: string;
}

export interface OfflineVerifierRecord {
  version: 'v3';
  domain: string;
  hash: string;
  salt: string;
  issuedAt: number;
  expiresAt: number;
  storeId?: string;
  username?: string;
  scope?: string;
}

export interface OfflineVerifierCheckResult {
  ok: boolean;
  reason?: 'MISSING' | 'INVALID_FORMAT' | 'DOMAIN_MISMATCH' | 'EXPIRED' | 'INVALID_SECRET';
}

export interface OfflineLockEntry {
  count: number;
  lockLevel: number;
  lockedUntil: number;
  updatedAt: number;
}

export const PBKDF2_ITERATIONS_V3 = 100000;
export const PBKDF2_MIN_ITERATIONS_V3 = 10000;
export const PBKDF2_MAX_ITERATIONS_V3 = 1000000;

/**
 * Legacy v2 iteration count retained strictly for verifying legacy hashes during migration.
 * Never used to generate new password hashes.
 */
export const HASH_ITERATIONS_V2 = 1000;

export const OFFLINE_CASHIER_VERIFIER_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari
export const OFFLINE_ADMIN_VERIFIER_TTL_MS = 24 * 60 * 60 * 1000; // 24 jam
export const OFFLINE_MAX_FAILED_ATTEMPTS = 5;
export const OFFLINE_LOCKOUT_BASE_MS = 5 * 60 * 1000; // 5 menit
export const OFFLINE_LOCKOUT_MAX_MS = 15 * 60 * 1000; // maks 15 menit (tidak pernah permanen)

export const WEAK_CREDENTIAL_SET = new Set([
  '1234',
  '0000',
  '1111',
  '12345',
  '123456',
  '000000',
  '111111',
  'admin',
  'password',
  'kasir',
]);

export const AUTH_REJECTION_CODES = new Set([
  'AUTH_REQUIRED',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
  'TOKEN_REVOKED',
  'FORBIDDEN_ROLE',
  'FORBIDDEN_BRANCH',
  'BRANCH_INACTIVE',
  'RATE_LIMITED',
]);

export function isWeakCredential(value: string): boolean {
  const clean = String(value ?? '').trim().toLowerCase();
  if (!clean || clean.length < 6) return true;
  return WEAK_CREDENTIAL_SET.has(clean);
}

export function isAuthRejectionCode(code?: string | null): boolean {
  if (!code) return false;
  return AUTH_REJECTION_CODES.has(String(code).trim().toUpperCase());
}

export function isValidV1Sha256(hash?: string | null): boolean {
  return /^[a-f0-9]{64}$/i.test(String(hash ?? '').trim());
}

export function isValidV2Hash(hash?: string | null): boolean {
  return /^v2\$\d{3,6}\$[a-f0-9]{64}$/i.test(String(hash ?? '').trim());
}

export function isValidV3Hash(hash?: string | null): boolean {
  const clean = String(hash ?? '').trim();
  const match = /^v3\$pbkdf2-sha256\$(\d{5,7})\$[a-f0-9]{64}$/i.exec(clean);
  if (!match) return false;
  const rounds = Number(match[1]);
  return (
    Number.isFinite(rounds) &&
    rounds >= PBKDF2_MIN_ITERATIONS_V3 &&
    rounds <= PBKDF2_MAX_ITERATIONS_V3
  );
}

export function isSupportedPasswordHash(hash?: string | null): boolean {
  return isValidV3Hash(hash) || isValidV2Hash(hash) || isValidV1Sha256(hash);
}

export function generateCryptoSalt(byteLength = 16): string {
  const bytes = new Uint8Array(Math.max(16, byteLength));
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(String(input));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Computes RFC 2898 PBKDF2-HMAC-SHA256 (256-bit derived key, 64-char hex) using
 * native Web Crypto API. Output matches `cloudflare-deploy/kode.gs:pbkdf2HmacSha256Hex_`
 * and OpenSSL `crypto.pbkdf2Sync(..., 'sha256')` bit-for-bit.
 */
export async function pbkdf2HmacSha256Hex(
  secret: string,
  salt: string,
  iterations = PBKDF2_ITERATIONS_V3
): Promise<string> {
  const rounds = Math.min(
    PBKDF2_MAX_ITERATIONS_V3,
    Math.max(PBKDF2_MIN_ITERATIONS_V3, Math.floor(Number(iterations) || PBKDF2_ITERATIONS_V3))
  );
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: enc.encode(String(salt)),
      iterations: rounds,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(derived))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Computes standard v3 PBKDF2-HMAC-SHA256 credential hash matching
 * `cloudflare-deploy/kode.gs:hashSecretV3_` (`v3$pbkdf2-sha256$<rounds>$<64-hex>`).
 */
export async function hashSecretV3(
  secret: string,
  salt?: string,
  iterations = PBKDF2_ITERATIONS_V3
): Promise<{ hash: string; salt: string }> {
  const usedSalt = salt && salt.trim().length > 0 ? salt.trim() : generateCryptoSalt(16);
  const rounds = Math.min(
    PBKDF2_MAX_ITERATIONS_V3,
    Math.max(PBKDF2_MIN_ITERATIONS_V3, Math.floor(Number(iterations) || PBKDF2_ITERATIONS_V3))
  );
  const dkHex = await pbkdf2HmacSha256Hex(String(secret), usedSalt, rounds);
  return {
    hash: `v3$pbkdf2-sha256$${rounds}$${dkHex}`,
    salt: usedSalt,
  };
}

/**
 * Legacy v2 stretched SHA-256 hash retained ONLY for verifying pre-Phase-2.6.1 hashes.
 * Do NOT use for creating new credentials; use `hashSecretV3` instead.
 */
export async function hashSecretV2(
  secret: string,
  salt?: string,
  iterations = HASH_ITERATIONS_V2
): Promise<{ hash: string; salt: string }> {
  const usedSalt = salt && salt.trim().length > 0 ? salt.trim() : generateCryptoSalt(16);
  const rounds = Math.max(100, Math.floor(Number(iterations) || HASH_ITERATIONS_V2));
  let digest = await sha256Hex(`${usedSalt}:${String(secret)}`);
  for (let i = 1; i < rounds; i++) {
    digest = await sha256Hex(`${digest}:${usedSalt}`);
  }
  return {
    hash: `v2$${rounds}$${digest}`,
    salt: usedSalt,
  };
}

/**
 * Verifies a secret against a stored v3 PBKDF2-HMAC-SHA256 hash, or legacy v2/v1 hashes.
 * Strictly rejects plaintext values, missing salts, and default fallbacks like '1234'.
 */
export async function verifySecretHash(
  secret: string,
  storedHash?: string | null,
  salt?: string | null
): Promise<boolean> {
  const h = String(storedHash ?? '').trim();
  const s = String(salt ?? '').trim();
  if (!h || !s) return false;

  if (isValidV3Hash(h)) {
    const parts = h.split('$');
    const rounds = Number(parts[2] || PBKDF2_ITERATIONS_V3);
    const { hash: computed } = await hashSecretV3(secret, s, rounds);
    return constantTimeEqual(computed.toLowerCase(), h.toLowerCase());
  }

  if (isValidV2Hash(h)) {
    const parts = h.split('$');
    const rounds = Number(parts[1] || HASH_ITERATIONS_V2);
    const { hash: computed } = await hashSecretV2(secret, s, rounds);
    return constantTimeEqual(computed.toLowerCase(), h.toLowerCase());
  }

  if (isValidV1Sha256(h)) {
    const computed = await sha256Hex(`${s}:${String(secret)}`);
    return constantTimeEqual(computed.toLowerCase(), h.toLowerCase());
  }

  // Strictly reject plaintext comparisons
  return false;
}

export function buildCashierOfflineDomain(storeId: string, deviceId: string): string {
  return `offline:cashier:${String(storeId || '').trim()}:${String(deviceId || 'DEV-UNKNOWN').trim()}`;
}

export function buildAdminOfflineDomain(deviceId: string): string {
  return `offline:admin:${String(deviceId || 'DEV-UNKNOWN').trim()}`;
}

export function buildWorkspaceAdminDomain(ownerEmail?: string | null): string {
  const norm = String(ownerEmail || '').trim().toLowerCase();
  return `workspace:admin:${norm || 'default'}`;
}

export function buildWorkspaceCashierDomain(
  storeId: string,
  ownerEmail?: string | null
): string {
  const normEmail = String(ownerEmail || '').trim().toLowerCase();
  return `workspace:cashier:${String(storeId || '').trim()}:${normEmail || 'default'}`;
}

export function isValidOfflineVerifierRecord(
  verifier: unknown
): verifier is OfflineVerifierRecord {
  if (!verifier || typeof verifier !== 'object') return false;
  const v = verifier as Partial<OfflineVerifierRecord>;
  return (
    v.version === 'v3' &&
    typeof v.domain === 'string' &&
    v.domain.trim().length > 0 &&
    typeof v.salt === 'string' &&
    v.salt.trim().length >= 16 &&
    isValidV3Hash(v.hash) &&
    Number.isFinite(Number(v.issuedAt)) &&
    Number.isFinite(Number(v.expiresAt)) &&
    Number(v.expiresAt) > Number(v.issuedAt)
  );
}

/**
 * Derives a separate domain-bound, fresh-salt, time-bounded v3 offline verifier
 * matching `cloudflare-deploy/kode.gs:deriveOfflineVerifier_` byte-for-bit.
 */
export async function deriveOfflineVerifier(
  secret: string,
  domain: string,
  ttlMs = OFFLINE_ADMIN_VERIFIER_TTL_MS,
  nowMs = Date.now()
): Promise<OfflineVerifierRecord> {
  const freshSalt = generateCryptoSalt(16);
  const domainSalt = `${String(domain)}|${freshSalt}`;
  const { hash } = await hashSecretV3(secret, domainSalt, PBKDF2_ITERATIONS_V3);
  return {
    version: 'v3',
    domain: String(domain),
    hash,
    salt: freshSalt,
    issuedAt: nowMs,
    expiresAt: nowMs + Math.max(60 * 1000, Number(ttlMs) || OFFLINE_ADMIN_VERIFIER_TTL_MS),
  };
}

/**
 * Verifies a secret against a domain-bound, time-bounded v3 offline verifier.
 * Rejects weak/legacy formats, domain/device mismatches, and expired verifiers.
 */
export async function verifyOfflineVerifier(
  secret: string,
  verifier: OfflineVerifierRecord | null | undefined,
  expectedDomain: string,
  nowMs = Date.now()
): Promise<OfflineVerifierCheckResult> {
  if (!verifier || typeof verifier !== 'object') {
    return { ok: false, reason: 'MISSING' };
  }
  if (!isValidOfflineVerifierRecord(verifier)) {
    return { ok: false, reason: 'INVALID_FORMAT' };
  }
  if (String(verifier.domain) !== String(expectedDomain)) {
    return { ok: false, reason: 'DOMAIN_MISMATCH' };
  }
  if (Number(verifier.expiresAt) <= nowMs) {
    return { ok: false, reason: 'EXPIRED' };
  }
  const domainSalt = `${verifier.domain}|${verifier.salt}`;
  const matched = await verifySecretHash(secret, verifier.hash, domainSalt);
  return matched ? { ok: true } : { ok: false, reason: 'INVALID_SECRET' };
}

/**
 * Evaluates temporary local offline auth throttling (progressive backoff, never permanent).
 */
export function evaluateOfflineLock(
  entry: OfflineLockEntry | null | undefined,
  nowMs = Date.now()
): { blocked: boolean; retryAfterSec: number } {
  if (!entry || !entry.lockedUntil || entry.lockedUntil <= nowMs) {
    return { blocked: false, retryAfterSec: 0 };
  }
  return {
    blocked: true,
    retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - nowMs) / 1000)),
  };
}

export function recordOfflineFailure(
  entry: OfflineLockEntry | null | undefined,
  nowMs = Date.now()
): OfflineLockEntry {
  const prev: OfflineLockEntry = entry
    ? { ...entry }
    : { count: 0, lockLevel: 0, lockedUntil: 0, updatedAt: nowMs };

  if (prev.lockedUntil && prev.lockedUntil <= nowMs) {
    prev.count = 0;
    prev.lockedUntil = 0;
  }

  prev.count = (Number(prev.count) || 0) + 1;
  prev.updatedAt = nowMs;

  if (prev.count >= OFFLINE_MAX_FAILED_ATTEMPTS) {
    prev.lockLevel = Math.min(3, (Number(prev.lockLevel) || 0) + 1);
    const duration = Math.min(
      OFFLINE_LOCKOUT_MAX_MS,
      OFFLINE_LOCKOUT_BASE_MS * prev.lockLevel
    );
    prev.lockedUntil = nowMs + duration;
    prev.count = 0;
  }

  return prev;
}

const FORBIDDEN_PENDING_KEYS = new Set([
  'password',
  'pin',
  'currentPin',
  'newPin',
  'adminPin',
  'admin_pin',
  'sessionToken',
  'offlineVerifier',
  'token',
]);

function stripSensitiveKeysDeep(
  value: unknown,
  allowStorePasswordHash: boolean
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveKeysDeep(item, allowStorePasswordHash));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (FORBIDDEN_PENDING_KEYS.has(key)) {
      continue;
    }
    if (key === 'passwordHash' || key === 'passwordSalt') {
      if (!allowStorePasswordHash) continue;
      if (key === 'passwordHash' && !isSupportedPasswordHash(String(src[key] ?? ''))) {
        // Never allow plaintext or unsupported passwordHash in pending_uploads
        continue;
      }
    }
    out[key] = stripSensitiveKeysDeep(src[key], allowStorePasswordHash);
  }
  return out;
}

/**
 * Sanitizes any operation before persisting it into IndexedDB `pending_uploads`.
 * Guarantees plaintext passwords, PINs, session tokens, and offline verifiers
 * can never enter the offline sync queue.
 */
export function sanitizePendingOperation<T extends Record<string, unknown>>(op: T): T {
  const allowStorePasswordHash = String(op?.type || '') === 'store';
  return stripSensitiveKeysDeep(op, allowStorePasswordHash) as T;
}

/**
 * Returns a non-secret random device identifier for rate-limiting and token revocation.
 * Never stores secrets or tokens.
 */
export function getOrCreateDeviceId(storage?: Pick<Storage, 'getItem' | 'setItem'> | null): string {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
      ? localStorage
      : null;

  const key = 'nusapos_device_id';
  if (targetStorage) {
    try {
      const existing = targetStorage.getItem(key);
      if (existing && /^DEV-[A-Za-z0-9_-]{8,48}$/.test(existing)) {
        return existing;
      }
    } catch {
      // Ignore storage access errors
    }
  }

  const generated = `DEV-${generateCryptoSalt(8).toUpperCase()}`;
  if (targetStorage) {
    try {
      targetStorage.setItem(key, generated);
    } catch {
      // Ignore storage access errors
    }
  }
  return generated;
}

/**
 * Removes any legacy plaintext admin PIN from browser storage.
 */
export function purgeLegacyPlaintextCredentials(storage?: Pick<Storage, 'removeItem'> | null): void {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
      ? localStorage
      : null;

  if (!targetStorage) return;
  try {
    targetStorage.removeItem('nusapos_admin_pin');
  } catch {
    // Ignore storage access errors
  }
}

export interface SessionTokenStore {
  setToken: (
    role: SessionRole,
    input: {
      token: string;
      expiresAt: number;
      storeId?: string;
      branch?: string;
      deviceId?: string;
    },
    nowMs?: number
  ) => void;
  getRecord: (role: SessionRole) => SessionTokenRecord | null;
  getToken: (role: SessionRole, nowMs?: number) => string | null;
  getActiveToken: (
    preferredRole?: SessionRole,
    options?: { strictRole?: boolean; nowMs?: number }
  ) => { token: string | null; role: SessionRole | null };
  isExpired: (role: SessionRole, nowMs?: number) => boolean;
  clearToken: (role?: SessionRole) => void;
}

/**
 * Pure in-memory session token store. Tokens are NEVER written to localStorage,
 * sessionStorage, IndexedDB, or source code.
 * Enforces strict role separation by default (`strictRole = true`): Cashier operations
 * can NEVER silently inherit an active Admin session token.
 */
export function createSessionTokenStore(): SessionTokenStore {
  const slots: Record<SessionRole, SessionTokenRecord | null> = {
    cashier: null,
    admin: null,
  };

  const isRecordValid = (rec: SessionTokenRecord | null, nowMs: number): boolean => {
    if (!rec || !rec.token) return false;
    // Apply 15s skew buffer
    return rec.expiresAt > nowMs + 15000;
  };

  return {
    setToken(role, input, nowMs = Date.now()) {
      if (!input || !input.token) {
        slots[role] = null;
        return;
      }
      slots[role] = {
        token: String(input.token),
        role,
        expiresAt: Number(input.expiresAt || nowMs + 60 * 60 * 1000),
        issuedAt: nowMs,
        storeId: input.storeId,
        branch: input.branch,
        deviceId: input.deviceId,
      };
    },

    getRecord(role) {
      return slots[role] ? { ...slots[role]! } : null;
    },

    getToken(role, nowMs = Date.now()) {
      const rec = slots[role];
      return isRecordValid(rec, nowMs) ? rec!.token : null;
    },

    getActiveToken(preferredRole = 'cashier', options = {}) {
      const nowMs = options.nowMs ?? Date.now();
      const strictRole = options.strictRole !== false; // Strict role separation by default!
      const primary = slots[preferredRole];
      if (isRecordValid(primary, nowMs)) {
        return { token: primary!.token, role: preferredRole };
      }
      if (strictRole) {
        return { token: null, role: null };
      }
      const fallbackRole: SessionRole = preferredRole === 'admin' ? 'cashier' : 'admin';
      const fallback = slots[fallbackRole];
      if (isRecordValid(fallback, nowMs)) {
        return { token: fallback!.token, role: fallbackRole };
      }
      return { token: null, role: null };
    },

    isExpired(role, nowMs = Date.now()) {
      const rec = slots[role];
      if (!rec) return true;
      return !isRecordValid(rec, nowMs);
    },

    clearToken(role) {
      if (role) {
        slots[role] = null;
      } else {
        slots.cashier = null;
        slots.admin = null;
      }
    },
  };
}

export const sessionTokenStore = createSessionTokenStore();

/**
 * When merging sanitized `stores` from the server (which never include `passwordHash`,
 * `passwordSalt`, or `offlineVerifier`), preserves the locally cached domain-bound `v3`
 * `offlineVerifier` ONLY for the authenticated branch on this device so offline login
 * continues working without exposing other branches' credentials or server primary hashes.
 */
export function mergeSanitizedStoresPreservingVerifier<
  T extends {
    id: string;
    passwordHash?: string;
    passwordSalt?: string;
    offlineVerifier?: OfflineVerifierRecord | null;
  }
>(localStores: T[], serverStores: T[], authenticatedStoreId?: string | null): T[] {
  const localById = new Map<string, T>();
  for (const st of localStores || []) {
    if (st && st.id) localById.set(String(st.id), st);
  }
  const authId = authenticatedStoreId ? String(authenticatedStoreId) : '';

  return (serverStores || []).map((srv) => {
    const clean: T = { ...srv };
    delete clean.passwordHash;
    delete clean.passwordSalt;
    delete clean.offlineVerifier;
    if (authId && String(srv.id) === authId) {
      const prev = localById.get(authId);
      if (prev && isValidOfflineVerifierRecord(prev.offlineVerifier)) {
        clean.offlineVerifier = { ...prev.offlineVerifier };
      }
    }
    return clean;
  });
}
