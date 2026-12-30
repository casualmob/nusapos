import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type {
  CartRecord,
  PendingUploadRecord,
  SettingRecord,
  StoredBill,
  StoredCustomer,
  StoredProduct,
  StoredShift,
  StoredTransaction,
  StoredVoucher,
  SyncStateRecord,
} from '../db/types';
import type { BranchInventoryRecord, StockLedgerEntry, StoreBranch } from '../types/pos';
import type {
  BackupDatabasePayload,
  BackupHistoryEntry,
  BackupReason,
  BackupRecordCounts,
  BackupScope,
  BackupValidationErrorCode,
  BackupValidationResult,
  DriveRemoteBackupFile,
  GoogleIdentityProfile,
  NusaPosBackupPackage,
  NusaPosInternalAccount,
  NusaPosUserRole,
  RestoreDedupeStats,
  RestoreExecutionResult,
  RestoreMode,
} from '../types/googleDrive';
import {
  buildBranchInventoryKey,
  getStoreBranchId,
  isCanonicalPermanentBranchId,
  validateRegisteredBranchId,
} from '../utils/branchIdentity';
import {
  authorizeBackupBranchAccess,
  getGoogleDriveLinkState,
  GOOGLE_DRIVE_LINK_SETTING_KEY,
  saveGoogleDriveLinkConnected,
} from './googleAccountLinker';
import { VELO_FLOW_SETTING_KEY } from '../types/veloFlow';
import { mergeVeloFlowDatasets } from '../utils/veloFlowEngine';
import {
  buildBackupFileName,
  downloadDriveBackupFile,
  DriveApiError,
  ensureBranchBackupFolder,
  ensureNusaPosRootFolder,
  listDriveBackupFiles,
  uploadBackupPackageToDrive,
  uploadBackupSpreadsheetToDrive,
  type DriveClientOptions,
} from './googleDriveService';

export const BACKUP_HISTORY_SETTING_KEY = 'nusapos_backup_history_v1';
export const PRE_OPERATION_SAFETY_BACKUP_KEY = 'nusapos_last_safety_backup_v1';
export const NUSAPOS_APP_VERSION = '2.0.0-nextgen';
const MAX_HISTORY_ENTRIES = 100;
const SUPPORTED_MIN_SCHEMA_VERSION = 1;
const SUPPORTED_MAX_SCHEMA_VERSION = 3;

/**
 * Deterministic canonical JSON serialization so SHA-256 checksums are identical across
 * Android WebView, desktop browsers, and Node.js runtimes.
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * Real SHA-256 hex digest using standard Web Crypto API (`crypto.subtle`).
 */
export async function computeSha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeBackupPayloadChecksum(
  payload: BackupDatabasePayload
): Promise<string> {
  return computeSha256Hex(stableStringify(payload));
}

function countPayloadRecords(payload: BackupDatabasePayload): BackupRecordCounts {
  return {
    stores: payload.stores.length,
    products: payload.products.length,
    branch_inventory: payload.branch_inventory.length,
    transactions: payload.transactions.length,
    stock_ledger: payload.stock_ledger.length,
    customers: payload.customers.length,
    vouchers: payload.vouchers.length,
    bills: payload.bills.length,
    shift: payload.shift.length,
    pending_uploads: payload.pending_uploads.length,
    settings: payload.settings.length,
    sync_state: payload.sync_state.length,
    cart: payload.cart.length,
  };
}

/**
 * Strips transient/sensitive local-only settings keys from exported backup payloads
 * (never exports backup blobs recursively or auth session tokens).
 */
function sanitizeSettingsForBackup(settings: SettingRecord[]): SettingRecord[] {
  const excludedKeys = new Set([
    PRE_OPERATION_SAFETY_BACKUP_KEY,
    'admin_pin',
    'adminPin',
  ]);
  return settings.filter(
    (s) => !excludedKeys.has(s.key) && !String(s.key || '').startsWith('menu_image_cache_v1::')
  );
}

function sanitizeStoreForBackup(store: StoreBranch): StoreBranch {
  // Never export raw password hashes or device-bound offline verifiers to cloud Drive backup files
  const copy: StoreBranch = { ...store };
  delete copy.passwordHash;
  delete copy.passwordSalt;
  delete copy.offlineVerifier;
  return copy;
}

export function extractBranchScopedPackageFromFull(
  fullPkg: NusaPosBackupPackage,
  branchId: string
): NusaPosBackupPackage {
  const branchStores = fullPkg.payload.stores.filter((s) => getStoreBranchId(s) === branchId);
  const branchInv = (fullPkg.payload.branch_inventory || []).filter((i) => i.branch_id === branchId);
  const branchInvIds = new Set(branchInv.map((i) => i.product_id));
  const branchProducts = (fullPkg.payload.products || []).filter(
    (p) => !p.storeId || p.storeId === 'all' || p.storeId === branchId || p.branch_id === branchId || branchInvIds.has(p.id)
  );
  const branchTxs = (fullPkg.payload.transactions || []).filter((t) => (t.branch_id || t.storeId) === branchId);
  const branchLedger = (fullPkg.payload.stock_ledger || []).filter((l) => (l.branch_id || l.storeId) === branchId);
  const branchCustomers = (fullPkg.payload.customers || []).filter(
    (c) => !c.branch_id || c.branch_id === branchId || c.storeId === branchId
  );
  const branchVouchers = (fullPkg.payload.vouchers || []).filter(
    (v) => !v.branch_id || v.branch_id === branchId || v.storeId === branchId
  );
  const branchBills = (fullPkg.payload.bills || []).filter((b) => (b.branch_id || b.storeId) === branchId);
  const branchShifts = (fullPkg.payload.shift || []).filter((sh) => (sh.branch_id || sh.storeId) === branchId);

  const payload: BackupDatabasePayload = {
    stores: branchStores.length > 0 ? branchStores : fullPkg.payload.stores,
    products: branchProducts,
    branch_inventory: branchInv,
    transactions: branchTxs,
    stock_ledger: branchLedger,
    customers: branchCustomers,
    vouchers: branchVouchers,
    bills: branchBills,
    shift: branchShifts,
    pending_uploads: [],
    settings: fullPkg.payload.settings,
    sync_state: fullPkg.payload.sync_state,
    cart: [],
  };

  return {
    ...fullPkg,
    branchId,
    branchName: branchStores[0]?.name || branchId,
    scope: 'branch',
    recordCounts: countPayloadRecords(payload),
    payload,
  };
}

export interface BuildBackupOptions {
  branchId: string;
  scope: BackupScope;
  reason: BackupReason;
  createdByRole: NusaPosUserRole;
  createdByGoogleEmail?: string | null;
  nowIso?: string;
}

/**
 * Builds a complete, integrity-checksummed backup package directly from the active DatabaseAdapter
 * (SQLite on Android or IndexedDB on Web), strictly bound to a registered permanent `branch_id`.
 */
export async function buildBackupPackage(
  db: DatabaseAdapter,
  options: BuildBackupOptions
): Promise<NusaPosBackupPackage> {
  await db.open();
  const caps = db.getCapabilities();
  const storesAll = await db.getAll<StoreBranch>('stores');
  const branchCheck = validateRegisteredBranchId(options.branchId, storesAll);
  if (!branchCheck.ok) {
    throw new Error(`${branchCheck.code}: ${branchCheck.message}`);
  }
  const branchId = branchCheck.branchId;
  const branchStore = storesAll.find((s) => getStoreBranchId(s) === branchId);
  const branchName = branchStore?.name ?? branchId;

  if (options.scope === 'full_database' && options.createdByRole !== 'admin') {
    throw new Error('BRANCH_ACCESS_DENIED: Hanya Admin yang dapat membuat backup penuh semua cabang.');
  }

  const [
    productsAll,
    inventoryAll,
    transactionsAll,
    ledgerAll,
    customersAll,
    vouchersAll,
    billsAll,
    shiftAll,
    pendingAll,
    settingsAll,
    syncStateAll,
    cartAll,
  ] = await Promise.all([
    db.getAll<StoredProduct>('products'),
    db.getAll<BranchInventoryRecord>('branch_inventory'),
    db.getAll<StoredTransaction>('transactions'),
    db.getAll<StockLedgerEntry>('stock_ledger'),
    db.getAll<StoredCustomer>('customers'),
    db.getAll<StoredVoucher>('vouchers'),
    db.getAll<StoredBill>('bills'),
    db.getAll<StoredShift>('shift'),
    db.getAll<PendingUploadRecord>('pending_uploads'),
    db.getAll<SettingRecord>('settings'),
    db.getAll<SyncStateRecord>('sync_state'),
    db.getAll<CartRecord>('cart'),
  ]);

  let payload: BackupDatabasePayload;
  if (options.scope === 'full_database') {
    payload = {
      stores: storesAll.map(sanitizeStoreForBackup),
      products: productsAll,
      branch_inventory: inventoryAll,
      transactions: transactionsAll,
      stock_ledger: ledgerAll,
      customers: customersAll,
      vouchers: vouchersAll,
      bills: billsAll,
      shift: shiftAll,
      pending_uploads: pendingAll,
      settings: sanitizeSettingsForBackup(settingsAll),
      sync_state: syncStateAll,
      cart: cartAll,
    };
  } else {
    // Strictly branch-isolated export: NEVER leaks other branches' inventory, transactions, or stores
    const branchInv = inventoryAll.filter((i) => i.branch_id === branchId);
    const branchInvProductIds = new Set(branchInv.map((i) => i.product_id));
    const branchProducts = productsAll.filter(
      (p) =>
        p.branch_id === branchId ||
        p.storeId === branchId ||
        p.storeId === 'all' ||
        branchInvProductIds.has(p.id)
    );
    payload = {
      stores: storesAll
        .filter((s) => getStoreBranchId(s) === branchId)
        .map(sanitizeStoreForBackup),
      products: branchProducts,
      branch_inventory: branchInv,
      transactions: transactionsAll.filter(
        (t) => (t.branch_id || t.storeId) === branchId
      ),
      stock_ledger: ledgerAll.filter(
        (l) => (l.branch_id || l.storeId) === branchId
      ),
      customers: customersAll.filter(
        (c) => !c.branch_id || c.branch_id === branchId || c.storeId === branchId
      ),
      vouchers: vouchersAll.filter(
        (v) => !v.branch_id || v.branch_id === branchId || v.storeId === branchId
      ),
      bills: billsAll.filter((b) => (b.branch_id || b.storeId) === branchId),
      shift: shiftAll.filter((sh) => (sh.branch_id || sh.storeId) === branchId),
      pending_uploads: pendingAll.filter((op) => (op.branch_id || op.storeId) === branchId),
      settings: sanitizeSettingsForBackup(settingsAll),
      sync_state: syncStateAll,
      cart: cartAll.filter((c) => c.branch_id === branchId),
    };
  }

  const checksumSha256 = await computeBackupPayloadChecksum(payload);
  const createdAt = options.nowIso ?? new Date().toISOString();

  return {
    format: 'nusapos-backup',
    formatVersion: 1,
    appVersion: NUSAPOS_APP_VERSION,
    dbEngine: caps.engine,
    schemaVersion: caps.schemaVersion,
    branchId,
    branchName,
    scope: options.scope,
    createdAt,
    createdByGoogleEmail: options.createdByGoogleEmail ?? null,
    createdByRole: options.createdByRole,
    reason: options.reason,
    recordCounts: countPayloadRecords(payload),
    checksumSha256,
    payload,
  };
}

export interface BackupAccessContext {
  sessionRole: NusaPosUserRole;
  sessionBranchId: string | null;
  linkedAccount?: NusaPosInternalAccount | null;
}

/**
 * Validates backup file integrity, schema compatibility, permanent branch_id, timestamp,
 * real SHA-256 checksum, AND RBAC branch access purely in memory — NEVER mutates active DB!
 */
export async function validateBackupPackage(
  rawInput: string | NusaPosBackupPackage,
  accessContext: BackupAccessContext
): Promise<BackupValidationResult> {
  const errorCodes: BackupValidationErrorCode[] = [];
  const errors: string[] = [];

  let parsed: unknown;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      return {
        valid: false,
        errorCodes: ['INVALID_JSON'],
        errors: ['File backup bukan format JSON yang valid.'],
        computedChecksum: null,
        expectedChecksum: null,
        packageMeta: null,
      };
    }
  } else {
    parsed = rawInput;
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      valid: false,
      errorCodes: ['INVALID_FORMAT'],
      errors: ['Struktur file backup tidak valid.'],
      computedChecksum: null,
      expectedChecksum: null,
      packageMeta: null,
    };
  }

  const pkg = parsed as Partial<NusaPosBackupPackage>;

  if (pkg.format !== 'nusapos-backup') {
    errorCodes.push('INVALID_FORMAT');
    errors.push('Header format bukan paket backup resmi NUSAPOS.');
  }
  if (pkg.formatVersion !== 1) {
    errorCodes.push('UNSUPPORTED_FORMAT_VERSION');
    errors.push(`Versi format backup (${String(pkg.formatVersion)}) tidak didukung.`);
  }
  const schemaVer = Number(pkg.schemaVersion);
  if (
    !Number.isInteger(schemaVer) ||
    schemaVer < SUPPORTED_MIN_SCHEMA_VERSION ||
    schemaVer > SUPPORTED_MAX_SCHEMA_VERSION
  ) {
    errorCodes.push('UNSUPPORTED_SCHEMA_VERSION');
    errors.push(`Versi skema database (${String(pkg.schemaVersion)}) tidak kompatibel.`);
  }
  if (!pkg.branchId || !isCanonicalPermanentBranchId(pkg.branchId)) {
    errorCodes.push('MISSING_BRANCH_ID');
    errors.push('Identitas cabang permanen (branchId) hilang atau tidak valid.');
  }
  if (!pkg.createdAt || !Number.isFinite(Date.parse(pkg.createdAt))) {
    errorCodes.push('INVALID_TIMESTAMP');
    errors.push('Timestamp backup tidak valid.');
  }
  if (!pkg.payload || typeof pkg.payload !== 'object' || !Array.isArray(pkg.payload.stores)) {
    errorCodes.push('EMPTY_PAYLOAD');
    errors.push('Payload data backup kosong atau rusak.');
  }

  // RBAC & branch isolation validation
  if (pkg.branchId && (pkg.scope === 'branch' || pkg.scope === 'full_database')) {
    const authz = authorizeBackupBranchAccess({
      sessionRole: accessContext.sessionRole,
      sessionBranchId: accessContext.sessionBranchId,
      backupBranchId: pkg.branchId,
      backupScope: pkg.scope,
      linkedAccount: accessContext.linkedAccount,
    });
    if (!authz.allowed) {
      errorCodes.push('BRANCH_ACCESS_DENIED');
      errors.push(authz.reason ?? 'Akses ke backup cabang ini ditolak.');
    }
  }

  // Real SHA-256 integrity verification
  let computedChecksum: string | null = null;
  const expectedChecksum = typeof pkg.checksumSha256 === 'string' ? pkg.checksumSha256 : null;
  if (pkg.payload && typeof pkg.payload === 'object') {
    computedChecksum = await computeBackupPayloadChecksum(pkg.payload as BackupDatabasePayload);
    if (!expectedChecksum || computedChecksum.toLowerCase() !== expectedChecksum.toLowerCase()) {
      errorCodes.push('CHECKSUM_MISMATCH');
      errors.push(
        'Checksum SHA-256 tidak cocok! File backup kemungkinan korup atau telah dimodifikasi.'
      );
    }
  } else {
    errorCodes.push('CHECKSUM_MISMATCH');
    errors.push('Checksum SHA-256 tidak dapat diverifikasi.');
  }

  const packageMeta =
    pkg.branchId && pkg.scope && pkg.createdAt && pkg.payload
      ? {
          branchId: pkg.branchId,
          branchName: pkg.branchName ?? pkg.branchId,
          scope: pkg.scope,
          schemaVersion: schemaVer,
          dbEngine: pkg.dbEngine ?? 'indexeddb',
          createdAt: pkg.createdAt,
          reason: pkg.reason ?? 'manual',
          recordCounts: pkg.recordCounts ?? countPayloadRecords(pkg.payload as BackupDatabasePayload),
        }
      : null;

  return {
    valid: errorCodes.length === 0,
    errorCodes,
    errors,
    computedChecksum,
    expectedChecksum,
    packageMeta,
  };
}

// ==================== BACKUP HISTORY ====================

export async function recordBackupHistory(
  db: DatabaseAdapter,
  entry: BackupHistoryEntry
): Promise<BackupHistoryEntry[]> {
  const existing = await db.get<SettingRecord<BackupHistoryEntry[]>>(
    'settings',
    BACKUP_HISTORY_SETTING_KEY
  );
  const list = Array.isArray(existing?.value) ? existing.value : [];
  const next = [entry, ...list.filter((item) => item.id !== entry.id)].slice(
    0,
    MAX_HISTORY_ENTRIES
  );
  await db.put('settings', { key: BACKUP_HISTORY_SETTING_KEY, value: next });
  return next;
}

export async function listBackupHistory(
  db: DatabaseAdapter,
  accessContext: BackupAccessContext
): Promise<BackupHistoryEntry[]> {
  const existing = await db.get<SettingRecord<BackupHistoryEntry[]>>(
    'settings',
    BACKUP_HISTORY_SETTING_KEY
  );
  const list = Array.isArray(existing?.value) ? existing.value : [];
  return list.filter(
    (entry) =>
      authorizeBackupBranchAccess({
        sessionRole: accessContext.sessionRole,
        sessionBranchId: accessContext.sessionBranchId,
        backupBranchId: entry.branchId,
        backupScope: entry.scope,
        linkedAccount: accessContext.linkedAccount,
      }).allowed
  );
}

/**
 * Creates a pre-operation safety backup (used automatically BEFORE migration or restore).
 */
export async function createPreOperationSafetyBackup(
  db: DatabaseAdapter,
  options: {
    branchId: string;
    role: NusaPosUserRole;
    reason: 'pre_migration' | 'pre_restore';
    googleEmail?: string | null;
    accessToken?: string | null;
    driveOptions?: DriveClientOptions;
  }
): Promise<{ backupId: string; pkg: NusaPosBackupPackage; driveFileId: string | null }> {
  const stores = await db.getAll<StoreBranch>('stores');
  const resolvedBranchId = validateRegisteredBranchId(options.branchId, stores).ok
    ? options.branchId
    : stores[0]
      ? getStoreBranchId(stores[0])
      : options.branchId;

  const scope: BackupScope = options.role === 'admin' ? 'full_database' : 'branch';
  const pkg = await buildBackupPackage(db, {
    branchId: resolvedBranchId,
    scope,
    reason: options.reason,
    createdByRole: options.role,
    createdByGoogleEmail: options.googleEmail ?? null,
  });

  const backupId = `SAFE-${options.reason.toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
  const jsonBytes = new TextEncoder().encode(JSON.stringify(pkg)).byteLength;

  // Persist local safety snapshot so recovery is always possible even offline
  await db.put('settings', {
    key: PRE_OPERATION_SAFETY_BACKUP_KEY,
    value: { backupId, createdAt: pkg.createdAt, package: pkg },
  });

  let driveFileId: string | null = null;
  if (options.accessToken) {
    try {
      const rootId = await ensureNusaPosRootFolder(
        options.accessToken,
        'NUSAPOS_Backups',
        options.driveOptions
      );
      const branchFolderId = await ensureBranchBackupFolder(
        options.accessToken,
        rootId,
        pkg.branchId,
        options.driveOptions
      );
      const uploaded = await uploadBackupPackageToDrive(
        options.accessToken,
        branchFolderId,
        pkg,
        options.driveOptions
      );
      driveFileId = uploaded.id;
    } catch {
      // Local safety backup succeeded; Drive upload failure must not block offline safety backup
      driveFileId = null;
    }
  }

  await recordBackupHistory(db, {
    id: backupId,
    driveFileId,
    fileName: buildBackupFileName(pkg),
    branchId: pkg.branchId,
    branchName: pkg.branchName,
    scope: pkg.scope,
    dbEngine: pkg.dbEngine,
    schemaVersion: pkg.schemaVersion,
    checksumSha256: pkg.checksumSha256,
    sizeBytes: jsonBytes,
    recordCounts: pkg.recordCounts,
    reason: options.reason,
    status: driveFileId ? 'success' : 'local_only',
    googleEmail: options.googleEmail ?? null,
    createdByRole: options.role,
    createdAt: pkg.createdAt,
  });

  return { backupId, pkg, driveFileId };
}

/**
 * Builds a SHA-256 verified backup package and persists its audit entry in `backup_history`
 * without requiring any Google OAuth login (used for Android "Simpan ke Drive" / local file backup).
 */
export async function performLocalOrShareBackup(
  db: DatabaseAdapter,
  options: BuildBackupOptions
): Promise<{
  ok: true;
  entry: BackupHistoryEntry;
  pkg: NusaPosBackupPackage;
}> {
  const pkg = await buildBackupPackage(db, options);
  const fileName = buildBackupFileName(pkg);
  const jsonBytes = new TextEncoder().encode(JSON.stringify(pkg)).byteLength;

  const entry: BackupHistoryEntry = {
    id: `BKP-${Date.now().toString(36).toUpperCase()}-${pkg.checksumSha256.slice(0, 6).toUpperCase()}`,
    driveFileId: null,
    fileName,
    branchId: pkg.branchId,
    branchName: pkg.branchName,
    scope: pkg.scope,
    dbEngine: pkg.dbEngine,
    schemaVersion: pkg.schemaVersion,
    checksumSha256: pkg.checksumSha256,
    sizeBytes: jsonBytes,
    recordCounts: pkg.recordCounts,
    reason: pkg.reason,
    status: 'local_only',
    googleEmail: options.createdByGoogleEmail ?? null,
    createdByRole: options.createdByRole,
    createdAt: pkg.createdAt,
  };

  await recordBackupHistory(db, entry);
  const linkState = await getGoogleDriveLinkState(db);
  await db.put('settings', {
    key: GOOGLE_DRIVE_LINK_SETTING_KEY,
    value: {
      ...linkState,
      lastBackupAt: pkg.createdAt,
      updatedAt: new Date().toISOString(),
    },
  });

  return { ok: true, entry, pkg };
}

/**
 * Picks the most authoritative remote backup for cross-device auto-restore:
 * - Excludes `pre_restore` / `pre_migration` safety snapshots whenever primary backups exist
 * - Sorts by `modifiedTime || createdTime` descending (so live PATCHed backups win)
 */
export function selectAuthoritativeDriveBackup(
  backups: DriveRemoteBackupFile[]
): DriveRemoteBackupFile | null {
  if (!backups || backups.length === 0) return null;
  const jsonBackups = backups.filter((f) => {
    if (f.appProperties?.nusaposBackup === 'true') return true;
    const lower = String(f.name || '').toLowerCase();
    return lower.endsWith('.json');
  });
  const usable = jsonBackups.length > 0 ? jsonBackups : backups;
  const isSafetySnapshot = (f: DriveRemoteBackupFile): boolean => {
    const r = f.appProperties?.reason;
    if (r === 'pre_restore' || r === 'pre_migration') return true;
    const lower = String(f.name || '').toLowerCase();
    return lower.includes('pre_restore') || lower.includes('pre_migration');
  };
  const primary = usable.filter((f) => !isSafetySnapshot(f));
  const candidates = primary.length > 0 ? primary : usable;
  const fullCandidates = candidates.filter(
    (f) => f.appProperties?.scope === 'full_database' || String(f.name || '').includes('_FULL_')
  );
  const pool = fullCandidates.length > 0 ? fullCandidates : candidates;
  const sorted = [...pool].sort((a, b) => {
    const tA = String(a.modifiedTime || a.createdTime || '');
    const tB = String(b.modifiedTime || b.createdTime || '');
    return tB.localeCompare(tA);
  });
  return sorted[0] ?? null;
}

/**
 * Selects authoritative backup files needed to merge the latest state across devices
 * without losing either full-database Admin edits or branch-scoped Cashier transactions.
 * Returned sorted chronologically ASCENDING (oldest -> newest) so newest updates apply last.
 */
export function selectAuthoritativeBackupsForMerge(
  backups: DriveRemoteBackupFile[],
  options: {
    role: NusaPosUserRole;
    branchId?: string | null;
  }
): DriveRemoteBackupFile[] {
  if (!backups || backups.length === 0) return [];
  const isSafetySnapshot = (f: DriveRemoteBackupFile): boolean => {
    const r = f.appProperties?.reason;
    if (r === 'pre_restore' || r === 'pre_migration') return true;
    const lower = String(f.name || '').toLowerCase();
    return lower.includes('pre_restore') || lower.includes('pre_migration');
  };
  const primary = backups.filter((f) => !isSafetySnapshot(f));
  const pool = primary.length > 0 ? primary : backups;

  const sortDesc = (arr: DriveRemoteBackupFile[]) =>
    [...arr].sort((a, b) =>
      String(b.modifiedTime || b.createdTime || '').localeCompare(
        String(a.modifiedTime || a.createdTime || '')
      )
    );

  const selected: DriveRemoteBackupFile[] = [];
  const seenIds = new Set<string>();
  const addUnique = (file: DriveRemoteBackupFile | undefined) => {
    if (file && !seenIds.has(file.id)) {
      seenIds.add(file.id);
      selected.push(file);
    }
  };

  if (options.role === 'admin') {
    const fullBackups = sortDesc(
      pool.filter(
        (f) =>
          f.appProperties?.scope === 'full_database' ||
          String(f.name || '').includes('_FULL_')
      )
    );
    const hasFullBackup = Boolean(fullBackups[0]);
    addUnique(fullBackups[0]);

    // Admin must pull latest branch-scoped LIVE backups from ALL branches & devices,
    // not only the currently active branch, so Dashboard & Inventory reflect every branch accurately.
    const allBranchBackups = sortDesc(
      pool.filter((f) => f.appProperties?.scope !== 'full_database')
    );
    const seenBranchDevices = new Set<string>();
    for (const bf of allBranchBackups) {
      const devKey = String(bf.appProperties?.deviceId || 'default');
      if (hasFullBackup && devKey === 'admin_push') continue;
      const bKey = `${String(bf.appProperties?.branchId || 'unknown')}::${devKey}`;
      if (!seenBranchDevices.has(bKey)) {
        seenBranchDevices.add(bKey);
        addUnique(bf);
      }
    }
  } else if (options.branchId) {
    const branchBackups = sortDesc(
      pool.filter(
        (f) =>
          f.appProperties?.branchId === options.branchId &&
          f.appProperties?.scope !== 'full_database'
      )
    );
    // Include the latest backup from EACH distinct device/terminal in this branch so
    // two cashiers working concurrently in the same branch merge cleanly without clobbering.
    const seenDevices = new Set<string>();
    for (const bf of branchBackups) {
      const devKey = String(bf.appProperties?.deviceId || 'default');
      if (!seenDevices.has(devKey)) {
        seenDevices.add(devKey);
        addUnique(bf);
      }
    }
  }

  if (selected.length === 0) {
    const top = selectAuthoritativeDriveBackup(pool);
    if (top) addUnique(top);
  }

  return selected.sort((a, b) =>
    String(a.modifiedTime || a.createdTime || '').localeCompare(
      String(b.modifiedTime || b.createdTime || '')
    )
  );
}

export interface DrivePullMergeResult {
  ok: boolean;
  merged: boolean;
  skippedReason?: 'NO_BACKUPS' | 'AUTH_EXPIRED' | 'AUTH_REVOKED' | 'NETWORK' | 'PARSE_ERROR';
  backupFileIds: string[];
  mergedTransactions: number;
  mergedInventory: number;
  errorMessage?: string;
}

/**
 * Full end-to-end backup workflow: build checksummed package -> upload to Google Drive ->
 * persist backup history & update auto-backup schedule timestamps.
 */
export async function performBackupToGoogleDrive(
  db: DatabaseAdapter,
  accessToken: string,
  options: BuildBackupOptions & {
    driveOptions?: DriveClientOptions;
    skipSpreadsheet?: boolean;
    upsertLive?: boolean;
  }
): Promise<{
  ok: true;
  entry: BackupHistoryEntry;
  driveFile: DriveRemoteBackupFile;
  spreadsheetFile: { id: string; name: string; webViewLink: string | null } | null;
  pkg: NusaPosBackupPackage;
}> {
  const pkg = await buildBackupPackage(db, options);
  const jsonBytes = new TextEncoder().encode(JSON.stringify(pkg)).byteLength;

  const rootFolderId = await ensureNusaPosRootFolder(
    accessToken,
    'NUSAPOS_Backups',
    options.driveOptions
  );
  const targetFolderId =
    pkg.scope === 'full_database'
      ? rootFolderId
      : await ensureBranchBackupFolder(
          accessToken,
          rootFolderId,
          pkg.branchId,
          options.driveOptions
        );

  const shouldUpsertLive =
    options.upsertLive !== undefined
      ? options.upsertLive
      : options.reason === 'auto_sync' || options.reason === 'scheduled';

  const driveFile = await uploadBackupPackageToDrive(
    accessToken,
    targetFolderId,
    pkg,
    {
      ...options.driveOptions,
      upsertLive: shouldUpsertLive,
    }
  );

  // Also upload/update human-readable monthly Google Sheets spreadsheets:
  // 1) Master/scoped sheet (`NUSAPOS_Laporan_SemuaCabang_YYYY-MM` or `NUSAPOS_Laporan_<Branch>_YYYY-MM`)
  // 2) For `full_database`, also upsert each branch's own isolated monthly sheet inside `branch_<branchId>/`
  //    so multiple branches under one Google account NEVER mix transaction sheets.
  let spreadsheetFile: { id: string; name: string; webViewLink: string | null } | null = null;
  let spreadsheetError: string | null = null;
  if (!options.skipSpreadsheet) {
    try {
      spreadsheetFile = await uploadBackupSpreadsheetToDrive(
        accessToken,
        targetFolderId,
        pkg,
        options.driveOptions
      );
    } catch (err) {
      if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
        throw err;
      }
      spreadsheetError = err instanceof Error ? err.message : String(err);
      console.error('[GoogleDriveBackup] Gagal mengunggah Spreadsheet laporan:', err);
      spreadsheetFile = null;
    }
  }

  // For `full_database` Admin backups, fan out isolated per-branch live JSON + monthly spreadsheet
  // into each `branch_<branchId>/` folder so all cashiers pull Admin's changes without accessing `full_database`.
  if (
    pkg.scope === 'full_database' &&
    (shouldUpsertLive || !options.skipSpreadsheet) &&
    Array.isArray(pkg.payload.stores) &&
    pkg.payload.stores.length > 0
  ) {
    await Promise.all(
      pkg.payload.stores.map(async (st) => {
        const bid = getStoreBranchId(st);
        const branchInv = (pkg.payload.branch_inventory || []).filter((i) => i.branch_id === bid);
        const branchInvIds = new Set(branchInv.map((i) => i.product_id));
        const branchProducts = (pkg.payload.products || []).filter(
          (p) => !p.storeId || p.storeId === 'all' || p.storeId === bid || p.branch_id === bid || branchInvIds.has(p.id)
        );
        const branchTxs = (pkg.payload.transactions || []).filter((t) => (t.branch_id || t.storeId) === bid);
        const branchLedger = (pkg.payload.stock_ledger || []).filter((l) => (l.branch_id || l.storeId) === bid);
        const branchCustomers = (pkg.payload.customers || []).filter(
          (c) => !c.branch_id || c.branch_id === bid || c.storeId === bid
        );
        const branchVouchers = (pkg.payload.vouchers || []).filter(
          (v) => !v.branch_id || v.branch_id === bid || v.storeId === bid
        );
        const branchBills = (pkg.payload.bills || []).filter((b) => (b.branch_id || b.storeId) === bid);
        const branchShifts = (pkg.payload.shift || []).filter((sh) => (sh.branch_id || sh.storeId) === bid);

        const branchPayload: BackupDatabasePayload = {
          stores: [st],
          products: branchProducts,
          branch_inventory: branchInv,
          transactions: branchTxs,
          stock_ledger: branchLedger,
          customers: branchCustomers,
          vouchers: branchVouchers,
          bills: branchBills,
          shift: branchShifts,
          pending_uploads: [],
          settings: pkg.payload.settings,
          sync_state: pkg.payload.sync_state,
          cart: [],
        };
        const branchChecksum = await computeBackupPayloadChecksum(branchPayload);
        const branchPkg: NusaPosBackupPackage = {
          ...pkg,
          branchId: bid,
          branchName: st.name || bid,
          deviceId: 'admin_push',
          scope: 'branch',
          checksumSha256: branchChecksum,
          recordCounts: countPayloadRecords(branchPayload),
          payload: branchPayload,
        };
        try {
          const bFolderId = await ensureBranchBackupFolder(
            accessToken,
            rootFolderId,
            bid,
            options.driveOptions
          );
          if (shouldUpsertLive) {
            await uploadBackupPackageToDrive(
              accessToken,
              bFolderId,
              branchPkg,
              {
                ...options.driveOptions,
                upsertLive: true,
              }
            );
          }
          if (!options.skipSpreadsheet) {
            await uploadBackupSpreadsheetToDrive(
              accessToken,
              bFolderId,
              branchPkg,
              options.driveOptions
            );
          }
        } catch (err) {
          if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
            throw err;
          }
        }
      })
    );
  }

  const entry: BackupHistoryEntry = {
    id: `BKP-${Date.now().toString(36).toUpperCase()}-${pkg.checksumSha256.slice(0, 6).toUpperCase()}`,
    driveFileId: driveFile.id,
    fileName: driveFile.name,
    branchId: pkg.branchId,
    branchName: pkg.branchName,
    scope: pkg.scope,
    dbEngine: pkg.dbEngine,
    schemaVersion: pkg.schemaVersion,
    checksumSha256: pkg.checksumSha256,
    sizeBytes: driveFile.size || jsonBytes,
    recordCounts: pkg.recordCounts,
    reason: pkg.reason,
    status: 'success',
    googleEmail: options.createdByGoogleEmail ?? null,
    createdByRole: options.createdByRole,
    createdAt: pkg.createdAt,
  };

  await recordBackupHistory(db, entry);

  // Update link state's folder ID, lastBackupAt, and nextBackupAt
  const linkState = await getGoogleDriveLinkState(db);
  const nextBackupAt = linkState.autoBackupEnabled
    ? new Date(Date.now() + linkState.autoBackupIntervalHours * 3600 * 1000).toISOString()
    : null;
  await db.put('settings', {
    key: GOOGLE_DRIVE_LINK_SETTING_KEY,
    value: {
      ...linkState,
      driveFolderId: rootFolderId,
      lastBackupAt: pkg.createdAt,
      nextBackupAt,
      updatedAt: new Date().toISOString(),
      lastError: spreadsheetError,
    },
  });

  return { ok: true, entry, driveFile, spreadsheetFile, pkg };
}

/**
 * Safe backup migration to a newly chosen Google account:
 * - Links the new Google account WITHOUT deleting any local operational data.
 * - Creates and uploads a fresh checksummed backup (`reason: 'account_transfer'`) to the new account's Drive.
 */
export async function transferBackupToNewGoogleAccount(
  db: DatabaseAdapter,
  newAccessToken: string,
  newProfile: GoogleIdentityProfile,
  options: {
    branchId: string;
    scope: BackupScope;
    role: NusaPosUserRole;
    driveOptions?: DriveClientOptions;
  }
): Promise<{
  ok: true;
  entry: BackupHistoryEntry;
  driveFile: DriveRemoteBackupFile;
}> {
  await saveGoogleDriveLinkConnected(db, newProfile);
  const res = await performBackupToGoogleDrive(db, newAccessToken, {
    branchId: options.branchId,
    scope: options.scope,
    reason: 'account_transfer',
    createdByRole: options.role,
    createdByGoogleEmail: newProfile.email,
    driveOptions: options.driveOptions,
  });
  return { ok: true, entry: res.entry, driveFile: res.driveFile };
}

/**
 * Validated, deduplicated database restore:
 * 1. Validates JSON, schema version, permanent branch_id, timestamp, real SHA-256 checksum, & RBAC.
 *    Active DB is NEVER modified if validation fails!
 * 2. Automatically creates a pre-restore safety backup (when local stores exist).
 * 3. Restores in foreign-key safe order while deduplicating transactions (`id` + `idempotencyKey`),
 *    stock_ledger (`id` + `opId::productId::mode`), and pending_uploads (`opId`).
 */
export async function restoreBackupPackage(
  db: DatabaseAdapter,
  rawInput: string | NusaPosBackupPackage,
  options: {
    accessContext: BackupAccessContext;
    mode?: RestoreMode;
    skipPreRestoreBackup?: boolean;
    preserveCurrentBranchSetting?: boolean;
    accessTokenForSafetyUpload?: string | null;
    googleEmail?: string | null;
    driveOptions?: DriveClientOptions;
  }
): Promise<RestoreExecutionResult> {
  const validation = await validateBackupPackage(rawInput, options.accessContext);
  if (!validation.valid) {
    return {
      ok: false,
      errorCode: validation.errorCodes[0] ?? 'INVALID_FORMAT',
      errorMessage: validation.errors.join(' '),
      validation,
    };
  }

  const pkg: NusaPosBackupPackage =
    typeof rawInput === 'string'
      ? (JSON.parse(rawInput) as NusaPosBackupPackage)
      : rawInput;

  const effectivePkg =
    options.accessContext.sessionRole === 'cashier' && pkg.scope === 'full_database'
      ? extractBranchScopedPackageFromFull(pkg, options.accessContext.sessionBranchId || pkg.branchId)
      : pkg;

  const mode: RestoreMode = options.mode ?? 'merge_dedupe';
  await db.open();

  // Step 2: Mandatory pre-restore safety backup if local DB already has registered stores.
  // CRITICAL: Only upload pre_restore safety backup to Drive when local DB contains real operational
  // data (products/transactions/configured credentials), so a fresh Device 2 never overwrites Drive
  // with an empty pre_restore snapshot!
  let preRestoreBackupId: string | undefined;
  const [existingStores, existingProductsCheck, existingTxsCheck] = await Promise.all([
    db.getAll<StoreBranch>('stores'),
    db.getAll<StoredProduct>('products'),
    db.getAll<StoredTransaction>('transactions'),
  ]);
  const hasRealLocalData =
    existingProductsCheck.length > 0 ||
    existingTxsCheck.length > 0 ||
    existingStores.some((s) => Boolean(s.offlineVerifier));

  if (!options.skipPreRestoreBackup && existingStores.length > 0) {
    try {
      const safetyBranchId =
        options.accessContext.sessionBranchId &&
        validateRegisteredBranchId(options.accessContext.sessionBranchId, existingStores).ok
          ? options.accessContext.sessionBranchId
          : getStoreBranchId(existingStores[0]);

      const safety = await createPreOperationSafetyBackup(db, {
        branchId: safetyBranchId,
        role: options.accessContext.sessionRole,
        reason: 'pre_restore',
        googleEmail: options.googleEmail ?? null,
        accessToken: hasRealLocalData ? (options.accessTokenForSafetyUpload ?? null) : null,
        driveOptions: options.driveOptions,
      });
      preRestoreBackupId = safety.backupId;
    } catch (err) {
      return {
        ok: false,
        errorCode: 'PRE_RESTORE_BACKUP_FAILED',
        errorMessage: `Gagal membuat safety backup sebelum restore: ${err instanceof Error ? err.message : String(err)}`,
        validation,
      };
    }
  }

  const stats: RestoreDedupeStats = {
    transactionsSkippedDuplicate: 0,
    transactionsRestored: 0,
    ledgerSkippedDuplicate: 0,
    ledgerRestored: 0,
    pendingSkippedDuplicate: 0,
    pendingRestored: 0,
    branchInventoryUpserted: 0,
    productsUpserted: 0,
    storesUpserted: 0,
  };

  try {
    const localAppSettingsBefore = await db.get<SettingRecord<Record<string, unknown>>>(
      'settings',
      'app_settings'
    );

    // If clean restore on a new device (Admin full_database only), clear operational tables safely
    if (mode === 'replace_clean' && effectivePkg.scope === 'full_database' && options.accessContext.sessionRole === 'admin') {
      const clearOrder = [
        'pending_uploads',
        'stock_ledger',
        'transactions',
        'bills',
        'shift',
        'cart',
        'branch_inventory',
        'customers',
        'vouchers',
        'products',
        'stores',
      ] as const;
      for (const sName of clearOrder) {
        await db.clear(sName);
      }
    }

    // Read existing records to preserve credentials & deduplicate strictly
    const [
      currentStores,
      currentProducts,
      currentBranchInv,
      currentCustomers,
      currentVouchers,
      currentShifts,
      currentTxs,
      currentLedger,
      currentPending,
    ] = await Promise.all([
      db.getAll<StoreBranch>('stores'),
      db.getAll<StoredProduct>('products'),
      db.getBranchInventory(),
      db.getAll<StoredCustomer>('customers'),
      db.getAll<StoredVoucher>('vouchers'),
      db.getAll<StoredShift>('shift'),
      db.getAll<StoredTransaction>('transactions'),
      db.getAll<StockLedgerEntry>('stock_ledger'),
      db.getAll<PendingUploadRecord>('pending_uploads'),
    ]);

    const currentStoreMap = new Map<string, StoreBranch>();
    for (const st of currentStores) {
      currentStoreMap.set(getStoreBranchId(st), st);
    }

    const isMergeMode = mode === 'merge_dedupe';
    const localProductMap = new Map(currentProducts.map((p) => [String(p.id), p]));
    const pendingProductIds = new Set<string>();
    const pendingStoreIds = new Set<string>();
    for (const op of currentPending) {
      if (op.type === 'product' && op.data && typeof op.data === 'object' && 'id' in op.data) {
        pendingProductIds.add(String((op.data as { id: unknown }).id));
      } else if (op.type === 'store' && op.data && typeof op.data === 'object' && 'id' in op.data) {
        pendingStoreIds.add(String((op.data as { id: unknown }).id));
      }
    }

    const getLedgerTimeMs = (l: Partial<StockLedgerEntry> & { timestamp?: number; createdAt?: string }): number => {
      const rawTs = Number(l.timestamp || 0);
      if (Number.isFinite(rawTs) && rawTs > 0) return rawTs;
      const parsed = l.createdAt ? Date.parse(l.createdAt) : 0;
      return Number.isFinite(parsed) ? parsed : 0;
    };

    const deletedAtByProductId = new Map<string, number>();
    if (isMergeMode) {
      for (const l of [...currentLedger, ...(effectivePkg.payload.stock_ledger ?? [])]) {
        if (l.mode === 'delete' && l.productId) {
          const pid = String(l.productId);
          const ts = getLedgerTimeMs(l);
          const prev = deletedAtByProductId.get(pid) ?? -1;
          if (ts > prev) deletedAtByProductId.set(pid, ts);
        }
      }
    }

    // 1. Restore Stores (preserving existing local passwordHash/Salt/offlineVerifier so auth is never broken,
    //    and never clobbering locally updated store passwords/settings queued in pending_uploads!)
    for (const store of effectivePkg.payload.stores) {
      const bid = getStoreBranchId(store);
      const localExisting = currentStoreMap.get(bid);
      if (
        isMergeMode &&
        localExisting &&
        (pendingStoreIds.has(String(localExisting.id)) ||
          pendingStoreIds.has(bid) ||
          (localExisting.updatedAt ?? 0) > (store.updatedAt ?? 0))
      ) {
        continue;
      }
      const mergedStore: StoreBranch = localExisting
        ? {
            ...store,
            id: localExisting.id,
            branch_id: bid,
            passwordHash: localExisting.passwordHash,
            passwordSalt: localExisting.passwordSalt,
            offlineVerifier: localExisting.offlineVerifier,
            workspaceVerifier: store.workspaceVerifier ?? localExisting.workspaceVerifier,
          }
        : { ...store, branch_id: bid };
      await db.put('stores', mergedStore);
      stats.storesUpserted++;
    }

    // 2. Restore Master Products (in merge_dedupe, never clobber newer local edits, pending deletes/edits,
    //    and propagate both local & remote product deletions recorded in stock_ledger)
    for (const prod of effectivePkg.payload.products) {
      const pid = String(prod.id);
      if (isMergeMode) {
        if (pendingProductIds.has(pid)) {
          continue;
        }
        const deletedAt = deletedAtByProductId.get(pid);
        if (deletedAt !== undefined && deletedAt >= (prod.updatedAt ?? 0)) {
          continue;
        }
        const localProd = localProductMap.get(pid);
        if (localProd && (localProd.updatedAt ?? 0) > (prod.updatedAt ?? 0)) {
          continue;
        }
      }
      await db.put('products', prod);
      stats.productsUpserted++;
    }

    if (isMergeMode && deletedAtByProductId.size > 0) {
      for (const [delPid, deletedAt] of deletedAtByProductId.entries()) {
        if (pendingProductIds.has(delPid)) continue;
        const localProd = localProductMap.get(delPid);
        if (localProd && (localProd.updatedAt ?? 0) > deletedAt) continue;
        if (localProd) {
          await db.delete('products', delPid);
        }
        for (const inv of currentBranchInv) {
          if (String(inv.product_id) === delPid) {
            const key = inv.id || buildBranchInventoryKey(inv.branch_id, inv.product_id);
            await db.delete('branch_inventory', key);
          }
        }
      }
    }

    // 3. Restore Branch Inventory (strictly scoped to effectivePkg.branchId for branch backups;
    //    in merge_dedupe mode, reconcile remote stock changes with local unsynced stock_ledger deltas)
    const ledgerKey = (l: Pick<StockLedgerEntry, 'opId' | 'productId' | 'mode' | 'branch_id' | 'storeId'>) =>
      `${l.opId}::${l.productId}::${l.mode}::${l.branch_id ?? l.storeId ?? ''}`;

    const localInvMap = new Map(
      currentBranchInv.map((inv) => [
        inv.id || buildBranchInventoryKey(inv.branch_id, inv.product_id),
        inv,
      ])
    );
    const localLedgerKeys = new Set(currentLedger.map(ledgerKey));
    const remoteLedgerKeys = new Set((effectivePkg.payload.stock_ledger ?? []).map(ledgerKey));

    const unsyncedLocalLedgerByInv = new Map<string, StockLedgerEntry[]>();
    for (const l of currentLedger) {
      if (l.synced || remoteLedgerKeys.has(ledgerKey(l))) continue;
      const bid = l.branch_id || l.storeId;
      if (!bid) continue;
      const k = buildBranchInventoryKey(bid, String(l.productId));
      const list = unsyncedLocalLedgerByInv.get(k) ?? [];
      list.push(l);
      unsyncedLocalLedgerByInv.set(k, list);
    }

    const remoteUnseenLedgerByInv = new Map<string, StockLedgerEntry[]>();
    for (const l of effectivePkg.payload.stock_ledger ?? []) {
      if (localLedgerKeys.has(ledgerKey(l))) continue;
      const bid = l.branch_id || l.storeId;
      if (!bid) continue;
      const k = buildBranchInventoryKey(bid, String(l.productId));
      const list = remoteUnseenLedgerByInv.get(k) ?? [];
      list.push(l);
      remoteUnseenLedgerByInv.set(k, list);
    }

    for (const inv of effectivePkg.payload.branch_inventory) {
      if (effectivePkg.scope === 'branch' && inv.branch_id !== effectivePkg.branchId) continue;
      if (isMergeMode) {
        const delAt = deletedAtByProductId.get(String(inv.product_id));
        if (delAt !== undefined && delAt >= (inv.updated_at ?? 0)) continue;
      }
      const key = buildBranchInventoryKey(inv.branch_id, inv.product_id);
      if (!isMergeMode) {
        await db.put('branch_inventory', { ...inv, id: key });
        stats.branchInventoryUpserted++;
        continue;
      }

      const localInv = localInvMap.get(key);
      if (!localInv && pendingProductIds.has(String(inv.product_id))) {
        continue;
      }
      const localOps = unsyncedLocalLedgerByInv.get(key) ?? [];
      const remoteOps = remoteUnseenLedgerByInv.get(key) ?? [];
      const hasLocalOverride = localOps.some(
        (l) => l.mode === 'set' || l.mode === 'unlimited' || l.mode === 'delete'
      );

      if (hasLocalOverride && localInv) {
        if ((inv.updated_at ?? 0) <= (localInv.updated_at ?? 0)) {
          continue;
        }
      }

      let latestRemoteOverrideTs = 0;
      for (const rl of remoteOps) {
        if (rl.mode === 'set' || rl.mode === 'unlimited') {
          latestRemoteOverrideTs = Math.max(latestRemoteOverrideTs, getLedgerTimeMs(rl));
        }
      }

      const localUnsyncedDelta = localOps.reduce((sum, l) => {
        if (
          (l.mode === 'sale' || l.mode === 'add' || l.mode === 'cancel_restore') &&
          getLedgerTimeMs(l) >= latestRemoteOverrideTs
        ) {
          return sum + (Number(l.delta) || 0);
        }
        return sum;
      }, 0);

      if (!localInv) {
        const reconciledQty =
          inv.quantity === null
            ? null
            : Math.max(0, Number(inv.quantity) + localUnsyncedDelta);
        await db.put('branch_inventory', { ...inv, id: key, quantity: reconciledQty });
        stats.branchInventoryUpserted++;
      } else if (localOps.length > 0 && remoteOps.length > 0) {
        // Concurrent mutations across two devices: preserve remote baseline + replay local unsynced delta
        const reconciledQty =
          inv.quantity === null
            ? null
            : Math.max(0, Number(inv.quantity) + localUnsyncedDelta);
        await db.put('branch_inventory', {
          ...inv,
          id: key,
          quantity: reconciledQty,
          updated_at: Math.max(localInv.updated_at || 0, inv.updated_at || 0),
          version: Math.max(localInv.version || 0, inv.version || 0) + 1,
        });
        stats.branchInventoryUpserted++;
      } else if (localOps.length > 0 && remoteOps.length === 0) {
        // Only local device modified stock and Drive has no unseen ledger updates
        continue;
      } else if (remoteOps.length > 0 || (inv.updated_at ?? 0) >= (localInv.updated_at ?? 0)) {
        await db.put('branch_inventory', { ...inv, id: key });
        stats.branchInventoryUpserted++;
      }
    }

    // 4. Restore Customers, Vouchers, Bills, Shifts (never reopen closed shifts or clobber newer edits)
    const localCustMap = new Map(currentCustomers.map((c) => [String(c.id), c]));
    for (const c of effectivePkg.payload.customers ?? []) {
      if (isMergeMode) {
        const localC = localCustMap.get(String(c.id));
        if (localC && (localC.updatedAt ?? 0) > (c.updatedAt ?? 0)) continue;
      }
      await db.put('customers', c);
    }

    const localVoucherMap = new Map(currentVouchers.map((v) => [String(v.id), v]));
    for (const v of effectivePkg.payload.vouchers ?? []) {
      if (isMergeMode) {
        const localV = localVoucherMap.get(String(v.id));
        if (localV && (localV.updatedAt ?? 0) > (v.updatedAt ?? 0)) continue;
      }
      await db.put('vouchers', v);
    }

    for (const b of effectivePkg.payload.bills ?? []) {
      if (effectivePkg.scope === 'branch' && (b.branch_id || b.storeId) !== effectivePkg.branchId) continue;
      await db.put('bills', b);
    }

    const localShiftMap = new Map(currentShifts.map((sh) => [String(sh.id), sh]));
    for (const sh of effectivePkg.payload.shift ?? []) {
      if (effectivePkg.scope === 'branch' && (sh.branch_id || sh.storeId) !== effectivePkg.branchId) continue;
      if (isMergeMode) {
        const localSh = localShiftMap.get(String(sh.id));
        if (localSh && localSh.endTime && !sh.endTime) {
          continue;
        }
      }
      await db.put('shift', sh);
    }

    // 5. Deduplicated Transactions restore (checks BOTH `id` AND `idempotencyKey`, upgrades status/synced safely)
    const existingTxById = new Map(currentTxs.map((t) => [t.id, t]));
    const existingTxByIdemp = new Map<string, StoredTransaction>();
    for (const t of currentTxs) {
      if (t.idempotencyKey) existingTxByIdemp.set(t.idempotencyKey, t);
    }
    const statusRank = (st?: string): number =>
      st === 'cancelled' ? 3 : st === 'pending_cancel' ? 2 : 1;

    for (const tx of effectivePkg.payload.transactions ?? []) {
      if (effectivePkg.scope === 'branch' && (tx.branch_id || tx.storeId) !== effectivePkg.branchId) continue;
      const existingMatch =
        existingTxById.get(tx.id) ??
        (tx.idempotencyKey ? existingTxByIdemp.get(tx.idempotencyKey) : undefined);

      if (existingMatch) {
        const shouldUpgradeStatus =
          isMergeMode && statusRank(tx.status) > statusRank(existingMatch.status);
        const shouldUpgradeSynced = isMergeMode && !existingMatch.synced && Boolean(tx.synced);
        if (shouldUpgradeStatus || shouldUpgradeSynced) {
          const mergedTx: StoredTransaction = {
            ...existingMatch,
            status: shouldUpgradeStatus ? tx.status : existingMatch.status,
            synced: Boolean(existingMatch.synced || tx.synced),
            cancelOpId: tx.cancelOpId ?? existingMatch.cancelOpId,
            cancelOpKey: tx.cancelOpKey ?? existingMatch.cancelOpKey,
          };
          await db.put('transactions', mergedTx);
          existingTxById.set(mergedTx.id, mergedTx);
          if (mergedTx.idempotencyKey) existingTxByIdemp.set(mergedTx.idempotencyKey, mergedTx);
        }
        stats.transactionsSkippedDuplicate++;
        continue;
      }

      await db.put('transactions', tx);
      existingTxById.set(tx.id, tx);
      if (tx.idempotencyKey) existingTxByIdemp.set(tx.idempotencyKey, tx);
      stats.transactionsRestored++;
    }

    // 6. Deduplicated Stock Ledger restore (`id` AND `opId::productId::mode`)
    const existingLedgerIds = new Set(currentLedger.map((l) => l.id));
    const existingLedgerComposite = new Set(
      currentLedger.map((l) => `${l.opId}::${l.productId}::${l.mode}::${l.branch_id ?? ''}`)
    );
    for (const entry of effectivePkg.payload.stock_ledger ?? []) {
      if (effectivePkg.scope === 'branch' && (entry.branch_id || entry.storeId) !== effectivePkg.branchId) continue;
      const comp = `${entry.opId}::${entry.productId}::${entry.mode}::${entry.branch_id ?? ''}`;
      if (existingLedgerIds.has(entry.id) || existingLedgerComposite.has(comp)) {
        stats.ledgerSkippedDuplicate++;
        continue;
      }
      await db.put('stock_ledger', entry);
      existingLedgerIds.add(entry.id);
      existingLedgerComposite.add(comp);
      stats.ledgerRestored++;
    }

    // 7. Deduplicated Pending Uploads restore (`opId`)
    const existingOpIds = new Set(currentPending.map((p) => p.opId));
    for (const op of effectivePkg.payload.pending_uploads ?? []) {
      if (effectivePkg.scope === 'branch' && (op.branch_id || op.storeId) !== effectivePkg.branchId) continue;
      if (existingOpIds.has(op.opId)) {
        stats.pendingSkippedDuplicate++;
        continue;
      }
      await db.put('pending_uploads', op);
      existingOpIds.add(op.opId);
      stats.pendingRestored++;
    }

    // 8. Restore safe workspace settings (`app_settings`, `storeName`, `appLogo`, `qrisImage`,
    // `receiptConfig`, `customCategories`, etc.) while keeping device-local auth/backup metadata intact.
    const protectedSettingKeys = new Set([
      'admin_pin',
      'adminPin',
      'admin_pin_verifier',
      'idb_to_sqlite_migration_v1',
      'api_config',
      GOOGLE_DRIVE_LINK_SETTING_KEY,
      BACKUP_HISTORY_SETTING_KEY,
      PRE_OPERATION_SAFETY_BACKUP_KEY,
      'nusapos_google_accounts_v1',
      'nusapos_workspace_onboarding_v1',
      'nusapos_active_session_v1',
    ]);
    const hasPendingLocalSettings = currentPending.some(
      (op) =>
        op.type === 'settings' ||
        op.type === 'setting' ||
        (op as { action?: string }).action === 'updateSetting'
    );
    const localAppSettingsUpdatedAt = Number(
      (localAppSettingsBefore?.value as { updatedAt?: number } | undefined)?.updatedAt ?? 0
    );

    for (const s of effectivePkg.payload.settings ?? []) {
      if (
        !s ||
        typeof s.key !== 'string' ||
        protectedSettingKeys.has(s.key) ||
        s.key.startsWith('menu_image_cache_v1::')
      ) {
        continue;
      }
      if (isMergeMode && s.key === VELO_FLOW_SETTING_KEY) {
        const localVelo = await db.get<SettingRecord>('settings', VELO_FLOW_SETTING_KEY);
        const mergedVelo = mergeVeloFlowDatasets(localVelo?.value, s.value);
        await db.put('settings', {
          key: VELO_FLOW_SETTING_KEY,
          value: mergedVelo,
        });
        continue;
      }
      if (isMergeMode && s.key === 'app_settings') {
        const remoteUpdatedAt = Number(
          (s.value as { updatedAt?: number } | undefined)?.updatedAt ?? 0
        );
        if (
          hasPendingLocalSettings ||
          (localAppSettingsUpdatedAt > 0 && localAppSettingsUpdatedAt >= remoteUpdatedAt)
        ) {
          continue;
        }
      }
      if (
        options.preserveCurrentBranchSetting &&
        s.key === 'app_settings' &&
        s.value &&
        typeof s.value === 'object' &&
        localAppSettingsBefore?.value?.currentBranch
      ) {
        await db.put('settings', {
          key: 'app_settings',
          value: {
            ...(s.value as Record<string, unknown>),
            currentBranch: localAppSettingsBefore.value.currentBranch,
          },
        });
        continue;
      }
      await db.put('settings', s);
    }

    return {
      ok: true,
      validation,
      preRestoreBackupId,
      dedupeStats: stats,
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'RESTORE_FAILED',
      errorMessage: `Restore gagal: ${err instanceof Error ? err.message : String(err)}`,
      validation,
      preRestoreBackupId,
    };
  }
}

const lastPullModifiedByDb = new WeakMap<DatabaseAdapter, Map<string, string>>();

/**
 * Pulls authoritative live/primary backups from Google Drive and safely merges them into
 * local DB (`merge_dedupe`) without overwriting local unsynced transactions/stock deltas,
 * local credentials, or the device's currently selected branch.
 * Safe to invoke before pushing live backups and during branch switching.
 */
export async function pullAndMergeLatestFromDrive(
  db: DatabaseAdapter,
  accessToken: string,
  options: {
    role: NusaPosUserRole;
    branchId?: string | null;
    preserveCurrentBranch?: boolean;
    skipModifiedCache?: boolean;
    driveOptions?: DriveClientOptions;
  }
): Promise<DrivePullMergeResult> {
  await db.open();
  const backups = await listDriveBackupFiles(
    accessToken,
    {
      restrictToBranchId: options.role === 'admin' ? null : (options.branchId ?? null),
      pageSize: 20,
    },
    options.driveOptions
  );

  if (!backups || backups.length === 0) {
    return {
      ok: true,
      merged: false,
      skippedReason: 'NO_BACKUPS',
      backupFileIds: [],
      mergedTransactions: 0,
      mergedInventory: 0,
    };
  }

  const targets = selectAuthoritativeBackupsForMerge(backups, {
    role: options.role,
    branchId: options.branchId,
  });
  if (targets.length === 0) {
    return {
      ok: true,
      merged: false,
      skippedReason: 'NO_BACKUPS',
      backupFileIds: [],
      mergedTransactions: 0,
      mergedInventory: 0,
    };
  }

  let mergedTransactions = 0;
  let mergedInventory = 0;
  const mergedIds: string[] = [];
  let seenMap = lastPullModifiedByDb.get(db);
  if (!seenMap) {
    seenMap = new Map<string, string>();
    lastPullModifiedByDb.set(db, seenMap);
  }
  let skippedByCache = 0;

  for (const file of targets) {
    const cacheKey = `${options.role}:${options.branchId || 'all'}:${file.id}`;
    const modStamp = String(file.modifiedTime || file.createdTime || '');
    if (!options.skipModifiedCache && modStamp && seenMap.get(cacheKey) === modStamp) {
      skippedByCache++;
      continue;
    }

    const rawJson = await downloadDriveBackupFile(accessToken, file.id, options.driveOptions);
    const res = await restoreBackupPackage(db, rawJson, {
      accessContext: {
        sessionRole: options.role,
        sessionBranchId: options.branchId ?? null,
      },
      mode: 'merge_dedupe',
      skipPreRestoreBackup: true,
      preserveCurrentBranchSetting: options.preserveCurrentBranch !== false,
      driveOptions: options.driveOptions,
    });

    if (res.ok && res.dedupeStats) {
      mergedIds.push(file.id);
      mergedTransactions += res.dedupeStats.transactionsRestored;
      mergedInventory += res.dedupeStats.branchInventoryUpserted;
      if (modStamp) {
        seenMap.set(cacheKey, modStamp);
      }
    }
  }

  if (mergedIds.length === 0) {
    if (skippedByCache === targets.length) {
      return {
        ok: true,
        merged: false,
        backupFileIds: targets.map((f) => f.id),
        mergedTransactions: 0,
        mergedInventory: 0,
      };
    }
    return {
      ok: true,
      merged: false,
      skippedReason: 'PARSE_ERROR',
      backupFileIds: [],
      mergedTransactions: 0,
      mergedInventory: 0,
    };
  }

  return {
    ok: true,
    merged: true,
    backupFileIds: mergedIds,
    mergedTransactions,
    mergedInventory,
  };
}
