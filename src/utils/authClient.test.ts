import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildAdminOfflineDomain,
  buildCashierOfflineDomain,
  buildWorkspaceCashierDomain,
  createSessionTokenStore,
  deriveOfflineVerifier,
  evaluateOfflineLock,
  generateCryptoSalt,
  getOrCreateDeviceId,
  hashSecretV2,
  hashSecretV3,
  isAuthRejectionCode,
  isValidV3Hash,
  isWeakCredential,
  mergeSanitizedStoresPreservingVerifier,
  OFFLINE_ADMIN_VERIFIER_TTL_MS,
  OFFLINE_CASHIER_VERIFIER_TTL_MS,
  PBKDF2_ITERATIONS_V3,
  purgeLegacyPlaintextCredentials,
  recordOfflineFailure,
  sanitizePendingOperation,
  sha256Hex,
  verifyOfflineVerifier,
  verifySecretHash,
  type OfflineVerifierRecord,
} from './authClient';

test('hashSecretV3 produces RFC 2898 PBKDF2-HMAC-SHA256 matching Node OpenSSL bit-for-bit and verifies legacy v2/v1', async () => {
  const s1 = generateCryptoSalt();
  const s2 = generateCryptoSalt();
  assert.equal(s1.length, 32);
  assert.notEqual(s1, s2);

  const hashed = await hashSecretV3('KasirAman#2026', s1);
  assert.match(hashed.hash, /^v3\$pbkdf2-sha256\$100000\$[a-f0-9]{64}$/);
  assert.equal(isValidV3Hash(hashed.hash), true);

  // Bit-for-bit parity with OpenSSL PBKDF2-HMAC-SHA256
  const opensslHex = crypto
    .pbkdf2Sync('KasirAman#2026', s1, PBKDF2_ITERATIONS_V3, 32, 'sha256')
    .toString('hex');
  assert.equal(hashed.hash, `v3$pbkdf2-sha256$100000$${opensslHex}`);

  assert.equal(await verifySecretHash('KasirAman#2026', hashed.hash, hashed.salt), true);
  assert.equal(await verifySecretHash('SalahPassword', hashed.hash, hashed.salt), false);

  // Rejects out-of-bounds v3 iteration counts (e.g. downgraded to 100 rounds)
  assert.equal(isValidV3Hash(`v3$pbkdf2-sha256$100$${opensslHex}`), false);
  assert.equal(await verifySecretHash('KasirAman#2026', `v3$pbkdf2-sha256$100$${opensslHex}`, s1), false);

  // Legacy v2 verification still works during migration
  const legacyV2 = await hashSecretV2('LegacyV2#99');
  assert.equal(await verifySecretHash('LegacyV2#99', legacyV2.hash, legacyV2.salt), true);
  assert.equal(await verifySecretHash('wrong', legacyV2.hash, legacyV2.salt), false);

  // Legacy v1 salted SHA-256 verification still works during migration
  const legacySalt = '0123456789abcdef';
  const legacyHash = await sha256Hex(`${legacySalt}:LegacyKuat99`);
  assert.equal(await verifySecretHash('LegacyKuat99', legacyHash, legacySalt), true);
  assert.equal(await verifySecretHash('wrong', legacyHash, legacySalt), false);

  // Plaintext and '1234' must NEVER pass
  assert.equal(await verifySecretHash('1234', '1234', '1234'), false);
  assert.equal(await verifySecretHash('1234', '1234', ''), false);
  assert.equal(await verifySecretHash('anything', '', legacySalt), false);
});

test('deriveOfflineVerifier & verifyOfflineVerifier enforce domain binding, device binding, and strict TTL', async () => {
  const t0 = 1_750_000_000_000;
  const cashierDomain = buildCashierOfflineDomain('store_pusat', 'DEV-AABBCCDDEEFF0011');
  const cashierVerifier = await deriveOfflineVerifier(
    'Pusat#2026!',
    cashierDomain,
    OFFLINE_CASHIER_VERIFIER_TTL_MS,
    t0
  );

  // Valid within 7d on exact device + store domain
  const okRes = await verifyOfflineVerifier('Pusat#2026!', cashierVerifier, cashierDomain, t0 + 3600_000);
  assert.equal(okRes.ok, true);

  // Wrong secret rejected
  const badSecret = await verifyOfflineVerifier('WrongPass!', cashierVerifier, cashierDomain, t0 + 3600_000);
  assert.equal(badSecret.ok, false);
  assert.equal(badSecret.reason, 'INVALID_SECRET');

  // Stolen verifier replayed on another deviceId rejected (DOMAIN_MISMATCH)
  const otherDeviceDomain = buildCashierOfflineDomain('store_pusat', 'DEV-ATTACKER00001111');
  const domainMismatch = await verifyOfflineVerifier('Pusat#2026!', cashierVerifier, otherDeviceDomain, t0 + 3600_000);
  assert.equal(domainMismatch.ok, false);
  assert.equal(domainMismatch.reason, 'DOMAIN_MISMATCH');

  // Expired verifier (> 7d) rejected
  const expiredCashier = await verifyOfflineVerifier(
    'Pusat#2026!',
    cashierVerifier,
    cashierDomain,
    t0 + OFFLINE_CASHIER_VERIFIER_TTL_MS + 1000
  );
  assert.equal(expiredCashier.ok, false);
  assert.equal(expiredCashier.reason, 'EXPIRED');

  // Admin offline verifier enforces 24h TTL
  const adminDomain = buildAdminOfflineDomain('DEV-AABBCCDDEEFF0011');
  const adminVerifier = await deriveOfflineVerifier('849201', adminDomain, OFFLINE_ADMIN_VERIFIER_TTL_MS, t0);
  assert.equal((await verifyOfflineVerifier('849201', adminVerifier, adminDomain, t0 + 12 * 3600_000)).ok, true);
  const expiredAdmin = await verifyOfflineVerifier('849201', adminVerifier, adminDomain, t0 + 25 * 3600_000);
  assert.equal(expiredAdmin.ok, false);
  assert.equal(expiredAdmin.reason, 'EXPIRED');

  // Legacy/weak verifier format rejected
  const weakLegacy = {
    version: 'v2',
    domain: adminDomain,
    hash: 'v2$1000$' + 'a'.repeat(64),
    salt: '0123456789abcdef0123456789abcdef',
    issuedAt: t0,
    expiresAt: t0 + 3600_000,
  } as unknown as OfflineVerifierRecord;
  const weakRes = await verifyOfflineVerifier('849201', weakLegacy, adminDomain, t0 + 1000);
  assert.equal(weakRes.ok, false);
  assert.equal(weakRes.reason, 'INVALID_FORMAT');
});

test('Offline local lockout applies temporary progressive throttling and auto-recovers (never permanent)', () => {
  const t0 = 1_750_000_000_000;
  let state = null as ReturnType<typeof recordOfflineFailure> | null;

  for (let i = 0; i < 4; i++) {
    state = recordOfflineFailure(state, t0 + i * 1000);
    assert.equal(evaluateOfflineLock(state, t0 + i * 1000).blocked, false);
  }
  // 5th failure triggers 5-minute temporary lock
  state = recordOfflineFailure(state, t0 + 5000);
  const locked = evaluateOfflineLock(state, t0 + 6000);
  assert.equal(locked.blocked, true);
  assert.ok(locked.retryAfterSec >= 290);

  // After 5m + 1s, lock automatically clears
  const recovered = evaluateOfflineLock(state, t0 + 5000 + 5 * 60 * 1000 + 1000);
  assert.equal(recovered.blocked, false);
});

test('sanitizePendingOperation strips plaintext password, PIN, tokens, and offlineVerifier before queueing', async () => {
  const v3 = await hashSecretV3('CabangBaru#2026');
  const sanitizedTx = sanitizePendingOperation({
    opId: 'OP-1',
    type: 'transaction',
    action: 'create',
    sessionToken: 'eyJ-secret-token',
    pin: '849201',
    password: 'SecretPassword',
    data: {
      id: 'TRX-1',
      total: 25000,
      admin_pin: '849201',
      passwordHash: v3.hash,
      passwordSalt: v3.salt,
    },
  });
  assert.equal('sessionToken' in sanitizedTx, false);
  assert.equal('pin' in sanitizedTx, false);
  assert.equal('password' in sanitizedTx, false);
  assert.equal('admin_pin' in sanitizedTx.data, false);
  assert.equal('passwordHash' in sanitizedTx.data, false);
  assert.equal('passwordSalt' in sanitizedTx.data, false);
  assert.equal(sanitizedTx.data.total, 25000);

  // Store operation keeps valid v3 passwordHash+salt for server persistence, but strips plaintext & offlineVerifier
  const sanitizedStore = sanitizePendingOperation({
    opId: 'OP-STORE-1',
    type: 'store',
    action: 'update',
    data: {
      id: 'store_b',
      name: 'Cabang B',
      password: 'SHOULD-BE-STRIPPED',
      passwordHash: v3.hash,
      passwordSalt: v3.salt,
      offlineVerifier: { version: 'v3', hash: v3.hash },
    },
  });
  assert.equal('password' in sanitizedStore.data, false);
  assert.equal('offlineVerifier' in sanitizedStore.data, false);
  assert.equal(sanitizedStore.data.passwordHash, v3.hash);
  assert.equal(sanitizedStore.data.passwordSalt, v3.salt);

  // Store operation with accidental plaintext passwordHash is stripped
  const badStore = sanitizePendingOperation({
    opId: 'OP-STORE-BAD',
    type: 'store',
    action: 'update',
    data: {
      id: 'store_b',
      passwordHash: 'plaintext123',
    },
  });
  assert.equal('passwordHash' in badStore.data, false);
});

test('isWeakCredential blocks default/weak PINs and short passwords', () => {
  assert.equal(isWeakCredential('1234'), true);
  assert.equal(isWeakCredential('123456'), true);
  assert.equal(isWeakCredential('admin'), true);
  assert.equal(isWeakCredential('abc12'), true);
  assert.equal(isWeakCredential('849201'), false);
  assert.equal(isWeakCredential('Pusat#2026!'), false);
});

test('SessionTokenStore enforces strict role isolation by default (Cashier never inherits Admin token)', () => {
  const store = createSessionTokenStore();
  const t0 = 1_700_000_000_000;

  assert.equal(store.getToken('cashier', t0), null);
  assert.equal(store.isExpired('admin', t0), true);

  store.setToken('admin', { token: 'tok-admin-only', expiresAt: t0 + 3600_000 }, t0);

  // Strict role isolation by default: requesting cashier token MUST NOT return admin token!
  assert.equal(store.getActiveToken('cashier', { nowMs: t0 }).token, null);
  assert.equal(store.getActiveToken('admin', { nowMs: t0 }).token, 'tok-admin-only');

  store.setToken(
    'cashier',
    { token: 'tok-cashier-1', expiresAt: t0 + 12 * 3600_000, storeId: 'store_pusat', branch: 'Pusat' },
    t0
  );
  assert.equal(store.getActiveToken('cashier', { nowMs: t0 }).token, 'tok-cashier-1');

  // After 2 hours: admin expired, cashier still valid; strict default returns null for admin
  const t2h = t0 + 2 * 3600_000;
  assert.equal(store.getToken('admin', t2h), null);
  assert.equal(store.getActiveToken('admin', { nowMs: t2h }).token, null);
  assert.equal(store.getActiveToken('cashier', { nowMs: t2h }).token, 'tok-cashier-1');

  store.clearToken('cashier');
  assert.equal(store.getActiveToken('cashier', { nowMs: t2h }).token, null);
});

test('getOrCreateDeviceId & purgeLegacyPlaintextCredentials manage non-secret ID and scrub legacy PIN', () => {
  const backing = new Map<string, string>([['nusapos_admin_pin', '1234']]);
  const mockStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => { backing.set(k, v); },
    removeItem: (k: string) => { backing.delete(k); },
  };

  purgeLegacyPlaintextCredentials(mockStorage);
  assert.equal(backing.has('nusapos_admin_pin'), false);

  const id1 = getOrCreateDeviceId(mockStorage);
  const id2 = getOrCreateDeviceId(mockStorage);
  assert.match(id1, /^DEV-[A-F0-9]{16,32}$/);
  assert.equal(id1, id2);
});

test('mergeSanitizedStoresPreservingVerifier keeps domain-bound v3 offlineVerifier ONLY for authenticated branch and strips all raw passwordHash/Salt', async () => {
  const verA = await deriveOfflineVerifier('Pusat#2026!', buildCashierOfflineDomain('store_pusat', 'DEV-1'));
  const verB = await deriveOfflineVerifier('Selatan#2026!', buildCashierOfflineDomain('store_b', 'DEV-1'));

  type StoreItem = {
    id: string;
    name: string;
    passwordHash?: string;
    passwordSalt?: string;
    offlineVerifier?: OfflineVerifierRecord | null;
  };
  const localStores: StoreItem[] = [
    { id: 'store_pusat', name: 'Pusat', passwordHash: 'legacy-raw', passwordSalt: 'legacy-salt', offlineVerifier: verA },
    { id: 'store_b', name: 'Cabang B', passwordHash: 'other-raw', passwordSalt: 'other-salt', offlineVerifier: verB },
  ];
  const serverSanitizedStores: StoreItem[] = [
    { id: 'store_pusat', name: 'Pusat Baru' },
    { id: 'store_b', name: 'Cabang B' },
  ];

  const merged = mergeSanitizedStoresPreservingVerifier(localStores, serverSanitizedStores, 'store_pusat');
  const pusat = merged.find((s) => s.id === 'store_pusat')!;
  const cabangB = merged.find((s) => s.id === 'store_b')!;

  // Authenticated branch preserves its domain-bound v3 offlineVerifier, NEVER raw passwordHash/Salt
  assert.equal(pusat.name, 'Pusat Baru');
  assert.equal(pusat.passwordHash, undefined);
  assert.equal(pusat.passwordSalt, undefined);
  assert.equal(pusat.offlineVerifier?.hash, verA.hash);
  const verifyA = await verifyOfflineVerifier('Pusat#2026!', pusat.offlineVerifier, buildCashierOfflineDomain('store_pusat', 'DEV-1'));
  assert.equal(verifyA.ok, true);

  // Other branch MUST NOT retain any offlineVerifier or password hash/salt
  assert.equal(cabangB.passwordHash, undefined);
  assert.equal(cabangB.passwordSalt, undefined);
  assert.equal(cabangB.offlineVerifier, undefined);
});

test('isAuthRejectionCode identifies server auth/RBAC error codes accurately', () => {
  for (const code of ['AUTH_REQUIRED', 'INVALID_TOKEN', 'TOKEN_EXPIRED', 'TOKEN_REVOKED', 'FORBIDDEN_ROLE', 'FORBIDDEN_BRANCH', 'RATE_LIMITED']) {
    assert.equal(isAuthRejectionCode(code), true);
  }
  assert.equal(isAuthRejectionCode('INTERNAL_ERROR'), false);
  assert.equal(isAuthRejectionCode(undefined), false);
});

test('buildWorkspaceCashierDomain creates portable owner-bound branch verifier across devices', async () => {
  const domain = buildWorkspaceCashierDomain('store_pusat', 'Owner@Example.com');
  assert.equal(domain, 'workspace:cashier:store_pusat:owner@example.com');

  const now = 1_700_000_000_000;
  const wsVerifier = await deriveOfflineVerifier('Kasir#2026!', domain, 365 * 86400_000, now);
  const okRes = await verifyOfflineVerifier('Kasir#2026!', wsVerifier, domain, now + 1000);
  assert.equal(okRes.ok, true);

  const wrongPass = await verifyOfflineVerifier('Salah123', wsVerifier, domain, now + 1000);
  assert.equal(wrongPass.ok, false);
  assert.equal(wrongPass.reason, 'INVALID_SECRET');

  const wrongBranch = await verifyOfflineVerifier(
    'Kasir#2026!',
    wsVerifier,
    buildWorkspaceCashierDomain('store_cabang_2', 'Owner@Example.com'),
    now + 1000
  );
  assert.equal(wrongBranch.ok, false);
  assert.equal(wrongBranch.reason, 'DOMAIN_MISMATCH');
});
