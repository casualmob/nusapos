import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteAdapter, type SQLiteDriver, type SqlValue } from '../db/SQLiteAdapter';
import type { PendingUploadRecord, StoredProduct, StoredTransaction } from '../db/types';
import {
  authorizeBackupBranchAccess,
  disconnectGoogleDriveLink,
  ensureInternalAccountForGoogleUser,
  getGoogleDriveLinkState,
  isScheduledBackupDue,
  resetWorkspaceForNewOwnerAccount,
  resolveGoogleLoginAccountState,
  saveGoogleDriveLinkConnected,
  updateAutoBackupSchedule,
  updateInternalAccountAccess,
} from './googleAccountLinker';
import {
  buildBackupPackage,
  computeBackupPayloadChecksum,
  listBackupHistory,
  performBackupToGoogleDrive,
  performLocalOrShareBackup,
  restoreBackupPackage,
  selectAuthoritativeBackupsForMerge,
  selectAuthoritativeDriveBackup,
  transferBackupToNewGoogleAccount,
  validateBackupPackage,
} from './backupRestoreService';
import {
  buildLiveBackupFileName,
  DriveApiError,
  ensureNusaPosRootFolder,
  listDriveBackupFiles,
  verifyGoogleDriveAccess,
} from './googleDriveService';
import {
  loadMenuImageCacheMap,
  saveMenuImageToLocalCache,
  syncMenuImagesWithGoogleDrive,
} from './menuImageSyncService';
import {
  computePacedSyncBatches,
  fetchAllBranchMonitorSnapshotsFromDrive,
  hasPendingFullDriveBackup,
  pullBranchUpdatesFromGoogleDrive,
  runPacedDriveSyncQueue,
  syncBranchNowToGoogleDrive,
  type PacedSyncProgress,
} from './driveSyncQueueService';
import type { GoogleIdentityProfile, NusaPosBackupPackage } from '../types/googleDrive';
import { applyIncomingLanSyncPacket } from './lanSyncService';
import fs from 'node:fs';
import path from 'node:path';

class InMemorySqliteDriver implements SQLiteDriver {
  private db: DatabaseSync | null = null;
  async open(): Promise<void> {
    if (!this.db) this.db = new DatabaseSync(':memory:');
  }
  close(): void {
    this.db?.close();
    this.db = null;
  }
  async execute(sql: string): Promise<void> {
    this.db!.exec(sql);
  }
  async run(sql: string, params: SqlValue[] = []): Promise<{ changes: number; lastId?: number }> {
    const res = this.db!.prepare(sql).run(...params);
    return { changes: Number(res.changes ?? 0) };
  }
  async query<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.db!.prepare(sql).all(...params) as T[];
  }
  async beginTransaction(): Promise<void> {
    this.db!.exec('BEGIN IMMEDIATE');
  }
  async commitTransaction(): Promise<void> {
    this.db!.exec('COMMIT');
  }
  async rollbackTransaction(): Promise<void> {
    this.db!.exec('ROLLBACK');
  }
}

async function createSeededMultiBranchSqlite(): Promise<SQLiteAdapter> {
  const db = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await db.open();
  await db.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    passwordHash: 'secret_hash_pusat',
    passwordSalt: 'secret_salt_pusat',
    active: true,
  });
  await db.put('stores', {
    id: 'store_selatan',
    branch_id: 'store_selatan',
    name: 'Cabang Selatan',
    address: 'Jl. Selatan 2',
    passwordHash: 'secret_hash_selatan',
    passwordSalt: 'secret_salt_selatan',
    active: true,
  });

  const prod: StoredProduct = {
    id: 'PRD-1',
    name: 'Matcha Latte',
    barcode: '899001',
    category: 'Minuman',
    price: 25000,
    stock: 100,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  };
  await db.put('products', prod);
  await db.setBranchStock('store_pusat', 'PRD-1', 30);
  await db.setBranchStock('store_selatan', 'PRD-1', 60);

  const txA: StoredTransaction = {
    id: 'TRX-A-100',
    idempotencyKey: 'IDEMP-A-100',
    date: '2026-12-10T09:00:00.000Z',
    items: [
      {
        productId: 'PRD-1',
        name: 'Matcha Latte',
        price: 25000,
        category: 'Minuman',
        barcode: '899001',
        qty: 2,
        orderType: 'dine-in',
        notes: '',
        voucherIds: [],
        voucher: 0,
        splitSelected: false,
        splitCount: 0,
      },
    ],
    subtotal: 50000,
    tax: 0,
    service: 0,
    taxRate: 0,
    serviceRate: 0,
    total: 50000,
    payAmount: 50000,
    change: 0,
    method: 'cash',
    customer: 'Guest',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
    shiftId: null,
    branch: 'Pusat',
    storeId: 'store_pusat',
    branch_id: 'store_pusat',
    status: 'completed',
    synced: false,
  };
  await db.commitCheckoutAtomic({
    opId: 'OP-A-100',
    transaction: txA,
    itemsPaid: [{ productId: 'PRD-1', qty: 2 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });

  const txB: StoredTransaction = {
    ...txA,
    id: 'TRX-B-200',
    idempotencyKey: 'IDEMP-B-200',
    branch: 'Cabang Selatan',
    storeId: 'store_selatan',
    branch_id: 'store_selatan',
    cashier: 'Kasir Selatan',
    terminalId: 'K02',
  };
  await db.commitCheckoutAtomic({
    opId: 'OP-B-200',
    transaction: txB,
    itemsPaid: [{ productId: 'PRD-1', qty: 5 }],
    remainingCart: [],
    branchId: 'store_selatan',
    branchKey: 'selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Kasir Selatan',
    terminalId: 'K02',
  });

  return db;
}

const googleProfileA: GoogleIdentityProfile = {
  uid: 'google_uid_kasir_a',
  email: 'kasir.pusat@example.com',
  displayName: 'Kasir Pusat',
  photoURL: null,
  emailVerified: true,
};

const googleProfileAdmin: GoogleIdentityProfile = {
  uid: 'google_uid_owner',
  email: 'owner@example.com',
  displayName: 'Pemilik Usaha',
  photoURL: null,
  emailVerified: true,
};

test('GDRV-01: New Google user auto-creates internal NUSAPOS account bound to permanent branch_id without self-escalating to Admin', async () => {
  const db = await createSeededMultiBranchSqlite();

  const { account, created } = await ensureInternalAccountForGoogleUser(db, googleProfileA, {
    verifiedSessionRole: 'cashier',
    verifiedBranchId: 'store_pusat',
  });

  assert.equal(created, true);
  assert.equal(account.email, 'kasir.pusat@example.com');
  assert.equal(account.role, 'cashier');
  assert.deepEqual(account.allowedBranchIds, ['store_pusat']);
  assert.equal(account.defaultBranchId, 'store_pusat');

  // Non-admin CANNOT escalate themselves to Admin
  const denied = await updateInternalAccountAccess(
    db,
    account.id,
    { role: 'admin', allowedBranchIds: ['store_pusat', 'store_selatan'] },
    'cashier'
  );
  assert.equal(denied.ok, false);

  // Admin CAN update role & branch access
  const granted = await updateInternalAccountAccess(
    db,
    account.id,
    { allowedBranchIds: ['store_pusat', 'store_selatan'] },
    'admin'
  );
  assert.equal(granted.ok, true);
  assert.deepEqual(granted.account?.allowedBranchIds, ['store_pusat', 'store_selatan']);

  db.close();
});

test('GDRV-02: Disconnecting or switching Google account NEVER deletes local POS operational data', async () => {
  const db = await createSeededMultiBranchSqlite();

  await saveGoogleDriveLinkConnected(db, googleProfileA, { driveFolderId: 'folder_old' });
  assert.equal((await getGoogleDriveLinkState(db)).googleEmail, 'kasir.pusat@example.com');

  await disconnectGoogleDriveLink(db);
  const afterDisconnect = await getGoogleDriveLinkState(db);
  assert.equal(afterDisconnect.status, 'disconnected');
  assert.equal(afterDisconnect.googleEmail, null);

  // Local SQLite POS data MUST remain 100% intact
  assert.equal((await db.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 28);
  assert.equal((await db.getBranchStock('store_selatan', 'PRD-1'))?.quantity, 55);
  assert.equal((await db.getAll('transactions')).length, 2);

  db.close();
});

test('GDRV-03: Backup package computes real SHA-256 checksum, strips password hashes, and detects tampering before touching active DB', async () => {
  const db = await createSeededMultiBranchSqlite();

  const pkg = await buildBackupPackage(db, {
    branchId: 'store_pusat',
    scope: 'branch',
    reason: 'manual',
    createdByRole: 'cashier',
    createdByGoogleEmail: googleProfileA.email,
  });

  // Never leaks password hashes or other branch data
  assert.equal(pkg.payload.stores.length, 1);
  assert.equal(pkg.payload.stores[0].passwordHash, undefined);
  assert.equal(pkg.payload.branch_inventory.length, 1);
  assert.equal(pkg.payload.branch_inventory[0].branch_id, 'store_pusat');
  assert.equal(pkg.payload.transactions.length, 1);
  assert.equal(pkg.payload.transactions[0].id, 'TRX-A-100');
  assert.equal(pkg.checksumSha256.length, 64);

  // Tamper with a transaction total without updating checksum
  const tampered: NusaPosBackupPackage = JSON.parse(JSON.stringify(pkg));
  tampered.payload.transactions[0].total = 999999;

  const restoreRes = await restoreBackupPackage(db, tampered, {
    accessContext: { sessionRole: 'cashier', sessionBranchId: 'store_pusat' },
  });
  assert.equal(restoreRes.ok, false);
  assert.equal(restoreRes.errorCode, 'CHECKSUM_MISMATCH');
  assert.equal(restoreRes.validation.valid, false);

  // Active DB MUST remain untouched!
  const liveTx = await db.get<StoredTransaction>('transactions', 'TRX-A-100');
  assert.equal(liveTx?.total, 50000);

  db.close();
});

test('GDRV-04: Cashier of Branch A is strictly denied restoring/accessing Branch B backup or Admin full_database backup', async () => {
  const db = await createSeededMultiBranchSqlite();

  const branchBBackup = await buildBackupPackage(db, {
    branchId: 'store_selatan',
    scope: 'branch',
    reason: 'manual',
    createdByRole: 'admin',
    createdByGoogleEmail: googleProfileAdmin.email,
  });

  const fullBackup = await buildBackupPackage(db, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'manual',
    createdByRole: 'admin',
    createdByGoogleEmail: googleProfileAdmin.email,
  });

  // Cashier of store_pusat tries to validate/restore store_selatan backup -> DENIED
  const crossBranchVal = await validateBackupPackage(branchBBackup, {
    sessionRole: 'cashier',
    sessionBranchId: 'store_pusat',
  });
  assert.equal(crossBranchVal.valid, false);
  assert.ok(crossBranchVal.errorCodes.includes('BRANCH_ACCESS_DENIED'));

  // Cashier tries to validate/restore Admin full_database backup -> DENIED
  const fullDbVal = await validateBackupPackage(fullBackup, {
    sessionRole: 'cashier',
    sessionBranchId: 'store_pusat',
  });
  assert.equal(fullDbVal.valid, false);
  assert.ok(fullDbVal.errorCodes.includes('BRANCH_ACCESS_DENIED'));

  // Admin IS allowed to validate both
  const adminVal = await validateBackupPackage(branchBBackup, {
    sessionRole: 'admin',
    sessionBranchId: 'store_pusat',
  });
  assert.equal(adminVal.valid, true);

  // Direct RBAC helper check
  assert.equal(
    authorizeBackupBranchAccess({
      sessionRole: 'cashier',
      sessionBranchId: 'store_pusat',
      backupBranchId: 'store_selatan',
      backupScope: 'branch',
    }).allowed,
    false
  );

  db.close();
});

test('GDRV-05: Restore creates automatic pre_restore safety backup, avoids duplicate transactions, and restores cleanly to a new device', async () => {
  const sourceDb = await createSeededMultiBranchSqlite();
  const fullBackup = await buildBackupPackage(sourceDb, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'manual',
    createdByRole: 'admin',
    createdByGoogleEmail: googleProfileAdmin.email,
  });

  // 1. Restore onto the SAME DB with merge_dedupe -> pre_restore backup created, ZERO duplicate transactions!
  const mergeRes = await restoreBackupPackage(sourceDb, fullBackup, {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'merge_dedupe',
  });
  assert.equal(mergeRes.ok, true);
  assert.ok(mergeRes.preRestoreBackupId?.startsWith('SAFE-PRE_RESTORE-'));
  assert.equal(mergeRes.dedupeStats?.transactionsSkippedDuplicate, 2);
  assert.equal(mergeRes.dedupeStats?.transactionsRestored, 0);
  assert.equal((await sourceDb.getAll('transactions')).length, 2);
  // Existing local passwordHash preserved during restore!
  assert.equal(
    (await sourceDb.get<{ passwordHash?: string }>('stores', 'store_pusat'))?.passwordHash,
    'secret_hash_pusat'
  );

  // 2. Restore onto a BRAND NEW empty SQLite device!
  const newDeviceDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await newDeviceDb.open();
  const newDeviceRes = await restoreBackupPackage(newDeviceDb, fullBackup, {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'replace_clean',
  });
  assert.equal(newDeviceRes.ok, true);
  assert.equal(newDeviceRes.dedupeStats?.transactionsRestored, 2);
  assert.equal((await newDeviceDb.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 28);
  assert.equal((await newDeviceDb.getBranchStock('store_selatan', 'PRD-1'))?.quantity, 55);

  sourceDb.close();
  newDeviceDb.close();
});

test('GDRV-06: Drive API client detects 401 expired & 403 revoked, uploads with branch appProperties, and supports safe account transfer + auto-schedule', async () => {
  const db = await createSeededMultiBranchSqlite();

  // 1. 401 expired detection
  await assert.rejects(
    () =>
      verifyGoogleDriveAccess('expired_token', {
        fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
      }),
    (err: unknown) => err instanceof DriveApiError && err.code === 'AUTH_EXPIRED'
  );

  // 2. 403 revoked detection
  await assert.rejects(
    () =>
      listDriveBackupFiles(
        'revoked_token',
        { restrictToBranchId: 'store_pusat' },
        { fetchImpl: async () => new Response('Forbidden', { status: 403 }) }
      ),
    (err: unknown) => err instanceof DriveApiError && err.code === 'AUTH_REVOKED'
  );

  // 3. End-to-end backup upload + account transfer using HTTP transport stub
  const uploadedBodies: string[] = [];
  const stubFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/files?q=')) {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (url.includes('/upload/drive/v3/files')) {
      uploadedBodies.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({
          id: `drive_file_${uploadedBodies.length}`,
          name: 'nusapos_store_pusat.nusapos-backup.json',
          createdTime: '2026-12-10T12:00:00.000Z',
          modifiedTime: '2026-12-10T12:00:00.000Z',
          size: 2048,
        }),
        { status: 200 }
      );
    }
    // Folder creation POST
    return new Response(JSON.stringify({ id: 'folder_123', name: 'NUSAPOS_Backups' }), {
      status: 200,
    });
  };

  const bkp = await performBackupToGoogleDrive(db, 'valid_token_a', {
    branchId: 'store_pusat',
    scope: 'branch',
    reason: 'manual',
    createdByRole: 'cashier',
    createdByGoogleEmail: googleProfileA.email,
    driveOptions: { fetchImpl: stubFetch },
  });
  assert.equal(bkp.ok, true);
  assert.equal(bkp.driveFile.id, 'drive_file_1');
  assert.match(uploadedBodies[0], /"branchId":"store_pusat"/);

  // Safe backup transfer to a new Google account
  const transfer = await transferBackupToNewGoogleAccount(db, 'valid_token_b', googleProfileAdmin, {
    branchId: 'store_pusat',
    scope: 'branch',
    role: 'admin',
    driveOptions: { fetchImpl: stubFetch },
  });
  assert.equal(transfer.ok, true);
  assert.equal(transfer.entry.reason, 'account_transfer');
  assert.equal((await getGoogleDriveLinkState(db)).googleEmail, 'owner@example.com');

  // Auto-backup schedule check
  const scheduled = await updateAutoBackupSchedule(db, true, 6);
  assert.equal(isScheduledBackupDue(scheduled, Date.now() + 1000), false);
  assert.equal(isScheduledBackupDue(scheduled, Date.now() + 7 * 3600 * 1000), true);

  // History strictly filtered by RBAC
  const histPusat = await listBackupHistory(db, {
    sessionRole: 'cashier',
    sessionBranchId: 'store_pusat',
  });
  const histSelatan = await listBackupHistory(db, {
    sessionRole: 'cashier',
    sessionBranchId: 'store_selatan',
  });
  assert.equal(histPusat.length, 2);
  assert.equal(histSelatan.length, 0);

  db.close();
});

test('GDRV-07: Paced offline-to-online Drive sync processes records in small batches and uploads SHA-256 branch snapshot for Admin monitoring', async () => {
  const db = await createSeededMultiBranchSqlite();

  // Seed extra unsynced transactions so batching splits them cleanly
  for (let i = 1; i <= 7; i++) {
    await db.put('transactions', {
      id: `TRX-PACED-${i}`,
      idempotencyKey: `IDEMP-PACED-${i}`,
      date: '2026-12-10T10:00:00.000Z',
      items: [],
      subtotal: 10000,
      tax: 0,
      service: 0,
      taxRate: 0,
      serviceRate: 0,
      total: 10000,
      payAmount: 10000,
      change: 0,
      method: 'cash',
      customer: 'Guest',
      cashier: 'Kasir Pusat',
      terminalId: 'K01',
      shiftId: null,
      branch: 'Pusat',
      storeId: 'store_pusat',
      branch_id: 'store_pusat',
      status: 'completed',
      synced: false,
    });
  }

  assert.equal(computePacedSyncBatches([1, 2, 3, 4, 5, 6, 7], 3).length, 3);

  const storedFiles = new Map<string, string>();
  const stubFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/files?q=') && !url.includes('alt=media')) {
      if (url.includes('branch_sync_')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (url.includes("mimeType%3D'application%2Fjson'")) {
        return new Response(
          JSON.stringify({
            files: Array.from(storedFiles.keys()).map((id) => ({ id, name: `${id}.json` })),
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [{ id: 'folder_root', name: 'NUSAPOS_Backups' }] }), {
        status: 200,
      });
    }
    if (url.includes('alt=media')) {
      const m = url.match(/\/files\/([^?]+)/);
      const id = decodeURIComponent(m?.[1] ?? '');
      return new Response(storedFiles.get(id) ?? '{}', { status: 200 });
    }
    if (url.includes('/upload/drive/v3/files')) {
      const rawBody = String(init?.body ?? '');
      const parts = rawBody.split('\r\n\r\n');
      const jsonSnapshot = parts[2]?.split('\r\n--')[0] ?? '{}';
      const parsed = JSON.parse(jsonSnapshot) as { branchId?: string };
      const fileId = `sync_${parsed.branchId ?? 'unknown'}`;
      storedFiles.set(fileId, jsonSnapshot);
      return new Response(JSON.stringify({ id: fileId, name: `${fileId}.json` }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'folder_sync', name: 'branch_sync' }), { status: 200 });
  };

  const progressEvents: PacedSyncProgress[] = [];
  const resPusat = await runPacedDriveSyncQueue(db, 'valid_token', {
    branchId: 'store_pusat',
    deviceId: 'DEV-TEST',
    chunkSize: 3,
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    onProgress: (p) => progressEvents.push(p),
    driveOptions: { fetchImpl: stubFetch },
  });

  assert.equal(resPusat.ok, true);
  assert.equal(resPusat.snapshotUploaded, true);
  assert.ok(resPusat.batchesProcessed >= 3);
  assert.ok(resPusat.itemsMarkedSynced >= 8);
  assert.equal(progressEvents.at(-1)?.phase, 'completed');

  // Sync second branch as well
  const resSelatan = await runPacedDriveSyncQueue(db, 'valid_token', {
    branchId: 'store_selatan',
    deviceId: 'DEV-SEL',
    chunkSize: 5,
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: stubFetch },
  });
  assert.equal(resSelatan.ok, true);

  // Cashier MUST be denied monitoring across all branches
  await assert.rejects(
    () =>
      fetchAllBranchMonitorSnapshotsFromDrive('valid_token', 'cashier', {
        paceDelayMs: 0,
        driveOptions: { fetchImpl: stubFetch },
      }),
    /BRANCH_ACCESS_DENIED/
  );

  // Admin can monitor BOTH branches and both have valid SHA-256 checksums
  const monitors = await fetchAllBranchMonitorSnapshotsFromDrive('valid_token', 'admin', {
    paceDelayMs: 0,
    driveOptions: { fetchImpl: stubFetch },
  });
  assert.equal(monitors.length, 2);
  assert.ok(monitors.every((m) => m.checksumValid));
  const pusatMonitor = monitors.find((m) => m.branchId === 'store_pusat');
  assert.equal(pusatMonitor?.metrics.totalTransactions, 8);
  assert.equal(pusatMonitor?.metrics.totalRevenue, 120000);

  // Offline skips cleanly without erroring
  const offlineRes = await runPacedDriveSyncQueue(db, 'valid_token', {
    branchId: 'store_pusat',
    deviceId: 'DEV-TEST',
    isOnline: false,
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.skippedReason, 'OFFLINE');

  db.close();
});

test('GDRV-08: Package and source codebase contain ZERO Firebase SDK dependencies or imports', () => {
  const pkgJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  assert.equal(pkgJson.dependencies?.firebase, undefined);
  assert.equal(pkgJson.devDependencies?.firebase, undefined);

  const authServiceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/googleAuthService.ts'),
    'utf8'
  );
  assert.doesNotMatch(authServiceSrc, /from ['"]firebase/);
});

test('GDRV-09: resolveGoogleLoginAccountState distinguishes existing POS branches (with RBAC), Drive backup restore, and new account registration', async () => {
  const db = await createSeededMultiBranchSqlite();
  const stores = await db.getAll<import('../types/pos').StoreBranch>('stores');

  // 1. Existing local workspace for cashier restricted ONLY to store_pusat -> shows only Pusat
  const { account: kasirAcc } = await ensureInternalAccountForGoogleUser(db, googleProfileA, {
    verifiedSessionRole: 'cashier',
    verifiedBranchId: 'store_pusat',
  });
  const existingCashierRes = resolveGoogleLoginAccountState({
    profile: googleProfileA,
    linkedAccounts: [kasirAcc],
    localStores: stores,
    hasLocalWorkspaceSetup: true,
    driveBackups: [],
  });
  assert.equal(existingCashierRes.kind, 'existing_local_branches');
  if (existingCashierRes.kind === 'existing_local_branches') {
    assert.equal(existingCashierRes.selectableBranches.length, 1);
    assert.equal(existingCashierRes.selectableBranches[0].id, 'store_pusat');
  }

  // 2. Fresh device (no local setup) WITH backup found in Google Drive -> offers Drive restore
  const driveRestoreRes = resolveGoogleLoginAccountState({
    profile: googleProfileAdmin,
    linkedAccounts: [],
    localStores: [],
    hasLocalWorkspaceSetup: false,
    driveBackups: [
      {
        id: 'drive_bkp_1',
        name: 'nusapos_store_pusat.nusapos-backup.json',
        createdTime: '2026-12-10T10:00:00.000Z',
        modifiedTime: '2026-12-10T10:00:00.000Z',
        size: 1024,
      },
    ],
  });
  assert.equal(driveRestoreRes.kind, 'drive_backup_available');

  // 3. Brand-new user (no local setup & no Drive backups) -> directs to registration form
  const newUserRes = resolveGoogleLoginAccountState({
    profile: googleProfileAdmin,
    linkedAccounts: [],
    localStores: [],
    hasLocalWorkspaceSetup: false,
    driveBackups: [],
  });
  assert.equal(newUserRes.kind, 'new_account_registration');

  db.close();
});

test('GDRV-10: Zero-OAuth local/share backup records history with SHA-256 checksum and restores cleanly on a new device', async () => {
  const sourceDb = await createSeededMultiBranchSqlite();

  const backupRes = await performLocalOrShareBackup(sourceDb, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'manual',
    createdByRole: 'admin',
  });

  assert.equal(backupRes.ok, true);
  assert.equal(backupRes.entry.status, 'local_only');
  assert.equal(backupRes.entry.driveFileId, null);
  assert.equal(backupRes.pkg.checksumSha256, backupRes.entry.checksumSha256);

  const hist = await listBackupHistory(sourceDb, {
    sessionRole: 'admin',
    sessionBranchId: 'store_pusat',
  });
  assert.equal(hist.length, 1);
  assert.equal(hist[0].id, backupRes.entry.id);

  const freshDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await freshDb.open();
  const restoreRes = await restoreBackupPackage(freshDb, JSON.stringify(backupRes.pkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'replace_clean',
  });
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.dedupeStats?.transactionsRestored, 2);

  sourceDb.close();
  freshDb.close();
});

test('GDRV-11: APK markup removes all PWA install UI, keeps Google Owner Sign-In, and auto-provisions owner Drive root folder', async () => {
  const markup = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosMarkup.html'),
    'utf8'
  );
  assert.doesNotMatch(markup, /id="btn-login-pwa-install"/);
  assert.doesNotMatch(markup, /id="btn-pwa-install"/);
  assert.doesNotMatch(markup, /id="modal-pwa-guide"/);
  assert.match(markup, /id="btn-login-google-signin"/);
  assert.match(markup, /id="btn-login-register"/);

  // First login by a new business owner creates their private NUSAPOS_Backups folder
  let folderCreated = false;
  const ownerDriveFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/files?q=')) {
      return new Response(
        JSON.stringify({
          files: folderCreated ? [{ id: 'owner_folder_001', name: 'NUSAPOS_Backups' }] : [],
        }),
        { status: 200 }
      );
    }
    if (init?.method === 'POST') {
      folderCreated = true;
      return new Response(
        JSON.stringify({ id: 'owner_folder_001', name: 'NUSAPOS_Backups' }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 404 });
  };

  const createdId = await ensureNusaPosRootFolder('owner_token_1', 'NUSAPOS_Backups', {
    fetchImpl: ownerDriveFetch,
  });
  assert.equal(createdId, 'owner_folder_001');
  assert.equal(folderCreated, true);

  // Subsequent login reuses the same owner folder without creating duplicates
  const reusedId = await ensureNusaPosRootFolder('owner_token_1', 'NUSAPOS_Backups', {
    fetchImpl: ownerDriveFetch,
  });
  assert.equal(reusedId, 'owner_folder_001');
});

test('GDRV-12: Different Google account on same device never inherits previous owner workspace, resetWorkspaceForNewOwnerAccount wipes all stores, and login markup removes crossed-out elements', async () => {
  const db = await createSeededMultiBranchSqlite();
  await db.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'KOPERASI PPA SEJAHTERA SITE BIB',
    active: true,
  });
  const stores = await db.getAll<import('../types/pos').StoreBranch>('stores');

  const ownerA: GoogleIdentityProfile = {
    uid: 'uid_owner_a',
    email: 'koperasippasejahtera.bib@gmail.com',
    displayName: 'KOPERASI PPA SEJAHTERA SITE BIB',
    photoURL: null,
    emailVerified: true,
  };
  const ownerB: GoogleIdentityProfile = {
    uid: 'uid_owner_b',
    email: 'toko.baru@gmail.com',
    displayName: 'Toko Baru',
    photoURL: null,
    emailVerified: true,
  };

  const { account: accA } = await ensureInternalAccountForGoogleUser(db, ownerA, {
    verifiedSessionRole: 'admin',
    verifiedBranchId: 'store_pusat',
  });

  // Account B (brand new, no Drive backups) on Account A's device -> MUST register new workspace, NEVER enter Account A's branches
  const resBNew = resolveGoogleLoginAccountState({
    profile: ownerB,
    linkedAccounts: [accA],
    localStores: stores,
    hasLocalWorkspaceSetup: true,
    localWorkspaceOwnerEmail: ownerA.email,
    driveBackups: [],
  });
  assert.equal(resBNew.kind, 'new_account_registration');
  if (resBNew.kind === 'new_account_registration') {
    assert.equal(resBNew.switchingOwner, true);
  }

  // Account B WITH their own Drive backup on Account A's device -> MUST restore Account B's backup, NEVER enter Account A's branches
  const resBRestore = resolveGoogleLoginAccountState({
    profile: ownerB,
    linkedAccounts: [accA],
    localStores: stores,
    hasLocalWorkspaceSetup: true,
    localWorkspaceOwnerEmail: ownerA.email,
    driveBackups: [
      {
        id: 'bkp_owner_b',
        name: 'nusapos_owner_b.nusapos-backup.json',
        createdTime: '2026-12-11T10:00:00.000Z',
        modifiedTime: '2026-12-11T10:00:00.000Z',
        size: 512,
      },
    ],
  });
  assert.equal(resBRestore.kind, 'drive_backup_available');
  if (resBRestore.kind === 'drive_backup_available') {
    assert.equal(resBRestore.switchingOwner, true);
  }

  // Account A returning to their own device -> enters existing local branches cleanly
  const resASame = resolveGoogleLoginAccountState({
    profile: ownerA,
    linkedAccounts: [accA],
    localStores: stores,
    hasLocalWorkspaceSetup: true,
    localWorkspaceOwnerEmail: ownerA.email,
    driveBackups: [],
  });
  assert.equal(resASame.kind, 'existing_local_branches');

  // Full wipe before registering Account B removes every stale branch, product, transaction, and setting
  await resetWorkspaceForNewOwnerAccount(db);
  assert.equal((await db.getAll('stores')).length, 0);
  assert.equal((await db.getAll('products')).length, 0);
  assert.equal((await db.getAll('transactions')).length, 0);
  assert.equal((await db.getAll('settings')).length, 0);
  assert.equal((await db.getBranchInventory()).length, 0);

  // Login screen markup uses responsive split card branding and excludes removed elements
  const markup = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosMarkup.html'),
    'utf8'
  );
  assert.doesNotMatch(markup, /id="login-store-title"/);
  assert.doesNotMatch(markup, /Pemilik Usaha \/ Perangkat Baru/);
  assert.match(markup, /md:grid-cols-2/);
  assert.match(markup, /NUSAPOS/);
  assert.match(markup, /© 2026 eight studio/);
  assert.match(markup, /id="login-username"/);
  assert.match(markup, /id="login-password"/);
  assert.match(markup, /id="btn-kasir-login"/);

  db.close();
});

test('GDRV-13: Android APK uses native NusaPosGoogleAuth plugin (Play Services AuthorizationClient) with deterministic debug.keystore signing instead of broken WebView popups', () => {
  const authServiceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/googleAuthService.ts'),
    'utf8'
  );
  assert.match(authServiceSrc, /registerPlugin<NativeCapacitorGooglePlugin>\('NusaPosGoogleAuth'\)/);
  assert.match(authServiceSrc, /Capacitor\.isPluginAvailable\('NusaPosGoogleAuth'\)/);

  const mainActivitySrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/MainActivity.java'),
    'utf8'
  );
  assert.match(mainActivitySrc, /registerPlugin\(NusaPosGoogleAuthPlugin\.class\)/);
  assert.match(mainActivitySrc, /launchGoogleAuthIntentSender/);

  const pluginSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/NusaPosGoogleAuthPlugin.java'),
    'utf8'
  );
  assert.match(pluginSrc, /@CapacitorPlugin\(name = "NusaPosGoogleAuth"\)/);
  assert.match(pluginSrc, /Identity\.getAuthorizationClient/);
  assert.match(pluginSrc, /AccountManager\.newChooseAccountIntent/);

  const gradleSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/build.gradle'),
    'utf8'
  );
  assert.match(gradleSrc, /com\.google\.android\.gms:play-services-auth/);
  assert.match(gradleSrc, /debug\.keystore/);
});

test('GDRV-14: syncBranchNowToGoogleDrive marks unsynced tx & ledger synced, drains pending_uploads, upserts live Drive backup JSON, and upserts Google Sheets (with PATCH->POST+DELETE fallback)', async () => {
  const db = await createSeededMultiBranchSqlite();
  await db.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    username: 'pusat',
    cashierName: 'Owner',
    active: true,
    offlineVerifier: {
      salt: 'salt_1',
      verifierHash: 'hash_1',
      algorithm: 'PBKDF2-SHA256',
      iterations: 100000,
    },
  });

  // Add 1 unsynced transaction & matching pending_uploads row
  const unsyncedTx: StoredTransaction = {
    id: 'TRX-LIVE-01',
    idempotencyKey: 'IDEMP-LIVE-01',
    date: '2026-12-12T02:27:00.000Z',
    items: [
      {
        productId: 'PRD-1',
        name: 'Matcha Latte',
        price: 25000,
        category: 'Minuman',
        barcode: '899001',
        qty: 2,
        orderType: 'dine-in',
        notes: '',
        voucherIds: [],
        voucher: 0,
        splitSelected: false,
        splitCount: 0,
      },
    ],
    subtotal: 50000,
    tax: 0,
    service: 0,
    taxRate: 0,
    serviceRate: 0,
    total: 50000,
    payAmount: 50000,
    change: 0,
    method: 'cash',
    customer: 'Guest',
    cashier: 'Kasir 1',
    terminalId: 'K01',
    shiftId: null,
    branch: 'Pusat',
    storeId: 'store_pusat',
    branch_id: 'store_pusat',
    status: 'completed',
    synced: false,
  };
  await db.put('transactions', unsyncedTx);
  await db.put('pending_uploads', {
    id: 'PND-LIVE-01',
    opId: 'OP-LIVE-01',
    idempotencyKey: 'IDEMP-LIVE-01',
    type: 'transaction',
    action: 'saveTransaction',
    branch_id: 'store_pusat',
    storeId: 'store_pusat',
    payload: { id: 'TRX-LIVE-01' },
    createdAt: Date.now(),
    retryCount: 0,
  });

  const apiCalls: Array<{ method: string; url: string; bodyText: string }> = [];
  let sheetPatchShouldFail400 = false;

  const mockDriveFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : '';
    apiCalls.push({ method, url, bodyText });

    // Folder lookup
    if (method === 'GET' && url.includes('/files?q=')) {
      if (url.includes(encodeURIComponent("name='NUSAPOS_Backups'")) || url.includes("NUSAPOS_Backups")) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_root', name: 'NUSAPOS_Backups' }] }), {
          status: 200,
        });
      }
      if (url.includes('branch_sync')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_sync', name: 'branch_sync' }] }), {
          status: 200,
        });
      }
      if (url.includes('nusaposLiveBackup')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'live_bkp_1',
                name: 'nusapos_FULL_LIVE_v3.nusapos-backup.json',
                modifiedTime: '2026-12-12T02:00:00.000Z',
                size: 1200,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('nusaposSpreadsheet')) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'sheet_old_1', name: 'NUSAPOS_Laporan_FULL_Pusat.xlsx' }],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }

    // Sheet PATCH -> test normal PATCH and 400 fallback
    if (method === 'PATCH' && url.includes('/files/sheet_old_1')) {
      if (sheetPatchShouldFail400) {
        return new Response('Bad conversion', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          id: 'sheet_old_1',
          name: 'NUSAPOS_Laporan_FULL_Pusat',
          webViewLink: 'https://docs.google.com/spreadsheets/d/sheet_old_1',
        }),
        { status: 200 }
      );
    }

    // Live JSON PATCH
    if (method === 'PATCH' && url.includes('/files/live_bkp_1')) {
      return new Response(
        JSON.stringify({
          id: 'live_bkp_1',
          name: 'nusapos_FULL_LIVE_v3.nusapos-backup.json',
          createdTime: '2026-12-12T01:00:00.000Z',
          modifiedTime: '2026-12-12T02:28:00.000Z',
          size: 2048,
        }),
        { status: 200 }
      );
    }

    if (method === 'POST' && url.includes('/upload/drive/v3/files')) {
      if (bodyText.includes('nusaposSpreadsheet')) {
        return new Response(
          JSON.stringify({
            id: 'sheet_new_2',
            name: 'NUSAPOS_Laporan_FULL_Pusat',
            webViewLink: 'https://docs.google.com/spreadsheets/d/sheet_new_2',
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ id: 'sync_snap_1', name: 'branch_sync_store_pusat.json' }),
        { status: 200 }
      );
    }

    if (method === 'DELETE' && url.includes('/files/sheet_old_1')) {
      return new Response('', { status: 204 });
    }

    return new Response('{}', { status: 200 });
  };

  // Run 1: Normal PATCH upsert of live backup JSON and existing Sheet
  const res1 = await syncBranchNowToGoogleDrive(db, {
    branchId: 'store_pusat',
    deviceId: 'dev_01',
    role: 'admin',
    accessToken: 'tok_live_sync',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: mockDriveFetch },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.snapshotUploaded, true);
  assert.ok(res1.syncedTransactionIds?.includes('TRX-LIVE-01'));
  assert.equal(res1.backupFileId, 'live_bkp_1');
  assert.equal(res1.spreadsheetFileId, 'sheet_old_1');

  const txAfter = await db.get<StoredTransaction>('transactions', 'TRX-LIVE-01');
  assert.equal(txAfter?.synced, true);
  const pendingAfter = await db.getAll<import('../db/types').PendingUploadRecord>('pending_uploads');
  assert.equal(
    pendingAfter.filter((p) => (p.branch_id || p.storeId) === 'store_pusat').length,
    0
  );
  assert.ok(pendingAfter.every((p) => (p.branch_id || p.storeId) === 'store_selatan'));

  // Verify live backup PATCH metadata carries productCount & txCount + nusaposLiveBackup=true
  const livePatchCall = apiCalls.find(
    (c) => c.method === 'PATCH' && c.url.includes('/files/live_bkp_1')
  );
  assert.ok(livePatchCall);
  assert.match(livePatchCall.bodyText, /"nusaposLiveBackup":"true"/);
  assert.match(livePatchCall.bodyText, /"productCount":"1"/);

  // Run 2: If Sheet PATCH returns HTTP 400, fallback creates new Sheet via POST and deletes stale old Sheet
  sheetPatchShouldFail400 = true;
  apiCalls.length = 0;
  const res2 = await syncBranchNowToGoogleDrive(db, {
    branchId: 'store_pusat',
    deviceId: 'dev_01',
    role: 'admin',
    accessToken: 'tok_live_sync',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: mockDriveFetch },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.spreadsheetFileId, 'sheet_new_2');
  assert.ok(
    apiCalls.some((c) => c.method === 'DELETE' && c.url.includes('/files/sheet_old_1')),
    'Old spreadsheet must be deleted after fallback POST succeeds'
  );

  db.close();
});

test('GDRV-15: Cross-device restore ignores empty pre_restore snapshots, never pollutes Drive with empty pre_restore on fresh Device 2, and restores safe workspace settings', async () => {
  // 1. Device 1 creates authoritative backup with products, transactions, and workspace settings
  const device1Db = await createSeededMultiBranchSqlite();
  await device1Db.put('settings', {
    key: 'app_settings',
    value: { storeName: 'Warung Maju Jaya', receiptFooter: 'Terima kasih!' },
  });
  await device1Db.put('settings', {
    key: 'storeName',
    value: 'Warung Maju Jaya',
  });
  await device1Db.put('settings', {
    key: 'admin_pin_verifier',
    value: { salt: 's', verifierHash: 'h', algorithm: 'PBKDF2-SHA256', iterations: 100000 },
  });

  const authoritativePkg = await buildBackupPackage(device1Db, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
    createdByGoogleEmail: 'owner@nusapos.id',
  });
  device1Db.close();

  // 2. Drive listing contains a newer empty pre_restore snapshot + an older live backup -> live backup MUST win
  const chosen = selectAuthoritativeDriveBackup([
    {
      id: 'bkp_pre_restore_empty',
      name: 'nusapos_store_pusat_pre_restore_2026-12-12.nusapos-backup.json',
      createdTime: '2026-12-12T03:00:00.000Z',
      modifiedTime: '2026-12-12T03:00:00.000Z',
      size: 400,
      appProperties: {
        nusaposBackup: 'true',
        reason: 'pre_restore',
        productCount: '0',
        txCount: '0',
      },
    },
    {
      id: 'bkp_live_real',
      name: 'nusapos_FULL_LIVE_v3.nusapos-backup.json',
      createdTime: '2026-12-11T09:00:00.000Z',
      modifiedTime: '2026-12-12T02:30:00.000Z',
      size: 4200,
      appProperties: {
        nusaposBackup: 'true',
        nusaposLiveBackup: 'true',
        reason: 'auto_sync',
        productCount: '1',
        txCount: '1',
      },
    },
  ]);
  assert.equal(chosen?.id, 'bkp_live_real');

  // 3. Fresh Device 2 has ONLY default empty store_pusat (no products, no transactions, no offlineVerifier)
  const device2Db = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await device2Db.open();
  await device2Db.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    active: true,
  });

  let driveUploadsAttempted = 0;
  const spyFetch: typeof fetch = async () => {
    driveUploadsAttempted++;
    return new Response(JSON.stringify({ id: 'unexpected_upload' }), { status: 200 });
  };

  const restoreRes = await restoreBackupPackage(device2Db, JSON.stringify(authoritativePkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: null },
    mode: 'replace_clean',
    accessTokenForSafetyUpload: 'tok_device2',
    googleEmail: 'owner@nusapos.id',
    driveOptions: { fetchImpl: spyFetch },
  });

  assert.equal(restoreRes.ok, true);
  assert.equal(
    driveUploadsAttempted,
    0,
    'Fresh empty Device 2 must NEVER upload an empty pre_restore snapshot to Drive'
  );

  // Verify operational tables + safe workspace settings restored, while protected keys are NOT overwritten
  const restoredProds = await device2Db.getAll('products');
  const restoredTxs = await device2Db.getAll('transactions');
  const restoredAppSettings = await device2Db.get<{ key: string; value: { storeName?: string } }>(
    'settings',
    'app_settings'
  );
  const restoredStoreName = await device2Db.get<{ key: string; value: string }>(
    'settings',
    'storeName'
  );
  const restoredPinVerifier = await device2Db.get('settings', 'admin_pin_verifier');

  assert.equal(restoredProds.length, 1);
  assert.ok(restoredTxs.length >= 2);
  assert.equal(restoredAppSettings?.value?.storeName, 'Warung Maju Jaya');
  assert.equal(restoredStoreName?.value, 'Warung Maju Jaya');
  assert.equal(restoredPinVerifier, undefined);

  device2Db.close();
});

test('GDRV-16: Silent Android token recovery & standalone Drive UI controls exist end-to-end', () => {
  const pluginSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/NusaPosGoogleAuthPlugin.java'),
    'utf8'
  );
  assert.match(pluginSrc, /@PluginMethod\s+public void silentSignIn/);

  const authSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/googleAuthService.ts'),
    'utf8'
  );
  assert.match(authSrc, /export async function trySilentGoogleDriveSignIn/);
  assert.match(authSrc, /export async function ensureActiveDriveToken/);

  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  assert.match(engineSrc, /syncWithGoogleDrive/);
  assert.match(engineSrc, /onDriveSyncCompleted/);
  assert.match(engineSrc, /scheduleDriveSync/);

  const markupSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosMarkup.html'),
    'utf8'
  );
  assert.match(markupSrc, /id="btn-history-sync-now"/);
  assert.match(markupSrc, /id="btn-kasir-sync-now"/);
});

test('GDRV-17: Full database Drive sync uploads monthly master sheet + isolated per-branch folder sheets and drains store pending uploads', async () => {
  const db = await createSeededMultiBranchSqlite();
  await db.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Cabang Pusat',
    username: 'pusat',
    cashierName: 'Owner',
    active: true,
  });
  await db.put('stores', {
    id: 'store_barat',
    branch_id: 'store_barat',
    name: 'Cabang Barat',
    username: 'barat',
    cashierName: 'Kasir Barat',
    active: true,
  });
  await db.put('pending_uploads', {
    id: 'PND-STORE-1',
    opId: 'OP-STORE-1',
    idempotencyKey: 'IDEMP-STORE-1',
    type: 'store',
    action: 'create',
    branch_id: 'store_barat',
    storeId: 'store_barat',
    payload: { id: 'store_barat', name: 'Cabang Barat' },
    createdAt: Date.now(),
    retryCount: 0,
  });

  const uploadedSheetNames: string[] = [];
  const createdFolderNames: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : '';

    if (method === 'GET' && url.includes('/files?q=')) {
      if (url.includes('NUSAPOS_Backups')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_root', name: 'NUSAPOS_Backups' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (method === 'POST' && url.includes('/drive/v3/files') && !url.includes('/upload/')) {
      const parsed = JSON.parse(bodyText || '{}');
      createdFolderNames.push(String(parsed.name || ''));
      return new Response(JSON.stringify({ id: `fld_${parsed.name}`, name: parsed.name }), { status: 200 });
    }
    if (method === 'POST' && url.includes('/upload/drive/v3/files')) {
      const match = bodyText.match(/"name":"([^"]+)"/);
      if (match && bodyText.includes('nusaposSpreadsheet')) {
        uploadedSheetNames.push(match[1]);
      }
      return new Response(
        JSON.stringify({ id: `file_${uploadedSheetNames.length}`, name: match?.[1] || 'file' }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 200 });
  };

  const syncRes = await syncBranchNowToGoogleDrive(db, {
    branchId: 'store_pusat',
    deviceId: 'dev_01',
    role: 'admin',
    accessToken: 'tok_multi_branch',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: mockFetch },
  });

  assert.equal(syncRes.ok, true);
  // Master spreadsheet + per-branch isolated spreadsheets created
  assert.ok(uploadedSheetNames.some((n) => /^NUSAPOS_Laporan_SemuaCabang_\d{4}-\d{2}$/.test(n)));
  assert.ok(uploadedSheetNames.some((n) => /^NUSAPOS_Laporan_Cabang_Pusat_\d{4}-\d{2}$/.test(n)));
  assert.ok(uploadedSheetNames.some((n) => /^NUSAPOS_Laporan_Cabang_Barat_\d{4}-\d{2}$/.test(n)));
  // Isolated branch folders requested/created
  assert.ok(createdFolderNames.includes('branch_store_pusat'));
  assert.ok(createdFolderNames.includes('branch_store_barat'));

  // Store pending upload was drained
  const remainingPending = await db.getAll<import('../db/types').PendingUploadRecord>('pending_uploads');
  assert.ok(!remainingPending.some((p) => p.id === 'PND-STORE-1'));

  db.close();
});

test('GDRV-18: UI integrates pagination across 4 heavy views, durable session persistence across restarts, and offline-to-online sync recovery', () => {
  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  const markupSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosMarkup.html'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const linkerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/googleAccountLinker.ts'),
    'utf8'
  );

  // 1. Pagination across 4 views (Cashier History, Admin Products, Admin Approval, Admin Reports)
  assert.match(markupSrc, /id="history-pagination"/);
  assert.match(engineSrc, /setHistoryPage\(/);
  assert.match(engineSrc, /setProductsPage\(/);
  assert.match(engineSrc, /setApprovalPage\(/);
  assert.match(engineSrc, /setReportPage\(/);
  assert.match(engineSrc, /id="rpt-pagination"/);

  // 2. Durable persistent login session across restarts & clean clear on owner switch
  assert.match(engineSrc, /nusapos_active_session_v1/);
  assert.match(engineSrc, /nusapos_kasir_session_v1/);
  assert.match(engineSrc, /readPersistedActiveSession/);
  assert.match(engineSrc, /persistActiveSession/);
  assert.match(linkerSrc, /nusapos_kasir_session_v1/);

  // 3. Offline->online sync recovery in both standalone Drive mode and legacy engine
  assert.match(engineSrc, /isDeviceOnline\(/);
  assert.match(engineSrc, /hasUnsyncedDriveData\(/);
  assert.match(appSrc, /handleOnlineReconnect/);
  assert.match(appSrc, /visibilitychange/);
});

test('GDRV-19: selectBranch updates persistent session via persistActiveSession before loadFromIndexedDB so branch switching never reverts', () => {
  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );

  // selectBranch must never write only to sessionStorage (which caused loadFromIndexedDB to revert to old branch)
  const selectBranchMatch = engineSrc.match(/async selectBranch\([^)]*\)\s*\{[\s\S]*?\n\s{12}\},/);
  assert.ok(selectBranchMatch, 'selectBranch method must exist');
  const selectBranchBody = selectBranchMatch[0];
  assert.match(selectBranchBody, /await this\.persistActiveSession\(updatedSession/);
  assert.doesNotMatch(selectBranchBody, /sessionStorage\.setItem\('nusapos_kasir_session'/);

  const persistIdx = selectBranchBody.indexOf('await this.persistActiveSession(');
  const reloadIdx = selectBranchBody.indexOf('await this.loadFromIndexedDB(');
  assert.ok(persistIdx > -1 && reloadIdx > -1 && persistIdx < reloadIdx, 'persistActiveSession must run before loadFromIndexedDB');
});

test('GDRV-20: Android APK outputs as NUSAPOS.apk and uses custom NUSAPOS launcher icons instead of Capacitor defaults', () => {
  const gradleSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/build.gradle'),
    'utf8'
  );
  assert.match(gradleSrc, /outputFileName\s*=\s*"NUSAPOS\.apk"/);

  const workflowSrc = fs.readFileSync(
    path.resolve(process.cwd(), '.github/workflows/android-apk.yml'),
    'utf8'
  );
  assert.match(workflowSrc, /path:\s*android\/app\/build\/outputs\/apk\/debug\/NUSAPOS\.apk/);
  assert.match(workflowSrc, /name:\s*NUSAPOS/);

  const bgXml = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/res/values/ic_launcher_background.xml'),
    'utf8'
  );
  assert.match(bgXml, /#0061FF/i);

  for (const dens of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
    for (const file of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) {
      const p = path.resolve(process.cwd(), `android/app/src/main/res/mipmap-${dens}/${file}`);
      assert.ok(fs.existsSync(p) && fs.statSync(p).size > 500, `Expected custom icon ${dens}/${file}`);
    }
  }
});

test('GDRV-21: Concurrent two-device transactions merge cleanly via pull-before-push without overwriting transactions or losing stock deltas', async () => {
  const createDeviceDb = async () => {
    const d = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
    await d.open();
    await d.put('stores', {
      id: 'store_pusat',
      branch_id: 'store_pusat',
      name: 'Cabang Pusat',
      username: 'pusat',
      terminalId: 'K01',
      cashierName: 'Kasir',
      active: true,
    });
    await d.put('products', {
      id: 'PRD-COF',
      name: 'Kopi Aren',
      barcode: '899100',
      category: 'Minuman',
      price: 20000,
      stock: 10,
      storeId: 'store_pusat',
      version: 1,
      updatedAt: 1000,
    });
    await d.put('branch_inventory', {
      id: 'store_pusat::PRD-COF',
      branch_id: 'store_pusat',
      product_id: 'PRD-COF',
      quantity: 10,
      updated_at: 1000,
      version: 1,
    });
    return d;
  };

  const devA = await createDeviceDb();
  const devB = await createDeviceDb();

  // Simulated Google Drive store in memory
  interface StoredCloudFile {
    id: string;
    name: string;
    modifiedTime: string;
    appProperties: Record<string, string>;
    content: string;
  }
  const cloudBackups = new Map<string, StoredCloudFile>();
  let fileSeq = 1;

  const sharedDriveFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : '';

    if (method === 'GET' && url.includes('alt=media')) {
      const m = url.match(/\/files\/([^?]+)/);
      const fid = decodeURIComponent(m?.[1] ?? '');
      const f = cloudBackups.get(fid);
      return new Response(f ? f.content : '{}', { status: f ? 200 : 404 });
    }

    if (method === 'GET' && url.includes('/files?q=')) {
      if (url.includes('NUSAPOS_Backups')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_root', name: 'NUSAPOS_Backups' }] }), { status: 200 });
      }
      if (url.includes('branch_store_pusat')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_b1', name: 'branch_store_pusat' }] }), { status: 200 });
      }
      if (url.includes('branch_sync')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_sync', name: 'branch_sync' }] }), { status: 200 });
      }
      if (url.includes('nusaposLiveBackup') || url.includes('nusaposBackup')) {
        const list = Array.from(cloudBackups.values()).filter((f) =>
          url.includes('nusaposLiveBackup') ? f.appProperties?.nusaposLiveBackup === 'true' : f.appProperties?.nusaposBackup === 'true'
        );
        return new Response(
          JSON.stringify({
            files: list.map((f) => ({
              id: f.id,
              name: f.name,
              createdTime: f.modifiedTime,
              modifiedTime: f.modifiedTime,
              size: f.content.length,
              appProperties: f.appProperties,
            })),
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }

    if ((method === 'POST' || method === 'PATCH') && url.includes('/upload/drive/v3/files')) {
      if (bodyText.includes('nusaposSpreadsheet') || bodyText.includes('nusapos-branch-sync')) {
        return new Response(JSON.stringify({ id: `aux_${fileSeq++}`, name: 'aux' }), { status: 200 });
      }
      const parts = bodyText.split('\r\n\r\n');
      const metaRaw = parts[1]?.split('\r\n--')[0] ?? '{}';
      const jsonRaw = parts[2]?.split('\r\n--')[0] ?? '{}';
      const meta = JSON.parse(metaRaw) as { name?: string; appProperties?: Record<string, string> };
      const patchMatch = url.match(/\/files\/([^?]+)/);
      const fid = method === 'PATCH' && patchMatch ? decodeURIComponent(patchMatch[1]) : `bkp_${fileSeq++}`;
      const nowIso = new Date().toISOString();
      const rec: StoredCloudFile = {
        id: fid,
        name: meta.name ?? 'backup.json',
        modifiedTime: nowIso,
        appProperties: meta.appProperties ?? {},
        content: jsonRaw,
      };
      cloudBackups.set(fid, rec);
      return new Response(
        JSON.stringify({
          id: rec.id,
          name: rec.name,
          createdTime: rec.modifiedTime,
          modifiedTime: rec.modifiedTime,
          size: rec.content.length,
          appProperties: rec.appProperties,
        }),
        { status: 200 }
      );
    }

    if (method === 'POST' && url.includes('/drive/v3/files')) {
      return new Response(JSON.stringify({ id: `fld_${fileSeq++}`, name: 'folder' }), { status: 200 });
    }

    return new Response('{}', { status: 200 });
  };

  // Device A (K01) sells 2 cups -> stock 10 -> 8, syncs to Drive
  const resA = await devA.commitCheckoutAtomic({
    opId: 'OP-DEV-A1',
    transaction: {
      id: 'TRX-DEV-A1',
      idempotencyKey: 'OP-DEV-A1',
      date: '2026-12-12T10:00:00.000Z',
      items: [],
      subtotal: 40000,
      tax: 0,
      service: 0,
      taxRate: 0,
      serviceRate: 0,
      total: 40000,
      payAmount: 40000,
      change: 0,
      method: 'cash',
      customer: 'Guest',
      cashier: 'Kasir A',
      terminalId: 'K01',
      shiftId: null,
      branch: 'Cabang Pusat',
      storeId: 'store_pusat',
      branch_id: 'store_pusat',
      status: 'completed',
      synced: false,
    },
    itemsPaid: [{ id: 'PRD-COF', productId: 'PRD-COF', name: 'Kopi Aren', qty: 2 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'cabang_pusat',
    branchName: 'Cabang Pusat',
    cashier: 'Kasir A',
    terminalId: 'K01',
    nowMs: 2000,
  });
  assert.equal(resA.ok, true);

  const syncA = await syncBranchNowToGoogleDrive(devA, {
    branchId: 'store_pusat',
    deviceId: 'dev_A',
    role: 'cashier',
    accessToken: 'tok_a',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: sharedDriveFetch },
  });
  assert.equal(syncA.ok, true);

  // Device B (K02) concurrently sells 1 cup offline before seeing Device A -> local stock 10 -> 9
  const resB = await devB.commitCheckoutAtomic({
    opId: 'OP-DEV-B1',
    transaction: {
      id: 'TRX-DEV-B1',
      idempotencyKey: 'OP-DEV-B1',
      date: '2026-12-12T10:00:05.000Z',
      items: [],
      subtotal: 20000,
      tax: 0,
      service: 0,
      taxRate: 0,
      serviceRate: 0,
      total: 20000,
      payAmount: 20000,
      change: 0,
      method: 'cash',
      customer: 'Guest',
      cashier: 'Kasir B',
      terminalId: 'K02',
      shiftId: null,
      branch: 'Cabang Pusat',
      storeId: 'store_pusat',
      branch_id: 'store_pusat',
      status: 'completed',
      synced: false,
    },
    itemsPaid: [{ id: 'PRD-COF', productId: 'PRD-COF', name: 'Kopi Aren', qty: 1 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'cabang_pusat',
    branchName: 'Cabang Pusat',
    cashier: 'Kasir B',
    terminalId: 'K02',
    nowMs: 3000,
  });
  assert.equal(resB.ok, true);

  // Device B syncs: MUST pull TRX-DEV-A1 first, reconcile stock 10 - 2 - 1 = 7, and upload BOTH transactions!
  const syncB = await syncBranchNowToGoogleDrive(devB, {
    branchId: 'store_pusat',
    deviceId: 'dev_B',
    role: 'cashier',
    accessToken: 'tok_b',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: sharedDriveFetch },
  });
  assert.equal(syncB.ok, true);
  assert.equal(syncB.pulledTransactions, 1);

  const devBTxs = await devB.getAll<StoredTransaction>('transactions');
  assert.equal(devBTxs.length, 2);
  assert.ok(devBTxs.some((t) => t.id === 'TRX-DEV-A1' && t.synced));
  assert.ok(devBTxs.some((t) => t.id === 'TRX-DEV-B1' && t.synced));

  const devBInv = await devB.getBranchInventory({ branchId: 'store_pusat', productId: 'PRD-COF' });
  assert.equal(devBInv[0]?.quantity, 7);

  // Cloud live backup MUST now preserve BOTH transactions and stock = 7
  const cloudFile = Array.from(cloudBackups.values())[0];
  assert.ok(cloudFile);
  const cloudPkg = JSON.parse(cloudFile.content) as NusaPosBackupPackage;
  assert.equal(cloudPkg.payload.transactions.length, 2);
  assert.equal(cloudPkg.payload.branch_inventory[0]?.quantity, 7);

  // Device C (Admin switching into branch Pusat from another location) pulls via pullBranchUpdatesFromGoogleDrive
  const devC = await createDeviceDb();
  const pullC = await pullBranchUpdatesFromGoogleDrive(devC, {
    branchId: 'store_pusat',
    role: 'admin',
    accessToken: 'tok_c',
    isOnline: true,
    driveOptions: { fetchImpl: sharedDriveFetch },
  });
  assert.equal(pullC.ok, true);
  assert.equal(pullC.merged, true);
  assert.equal(pullC.mergedTransactions, 2);
  const devCTxs = await devC.getAll<StoredTransaction>('transactions');
  assert.equal(devCTxs.length, 2);
  const devCInv = await devC.getBranchInventory({ branchId: 'store_pusat', productId: 'PRD-COF' });
  assert.equal(devCInv[0]?.quantity, 7);

  devA.close();
  devB.close();
  devC.close();
});

test('GDRV-22: selectBranch shows fullscreen loading overlay while pulling branch updates and Admin Panel switching leaves Cashier cart & shift untouched', () => {
  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');

  const selectBranchMatch = engineSrc.match(/async selectBranch\([^)]*\)\s*\{[\s\S]*?\n\s{12}\},/);
  assert.ok(selectBranchMatch, 'selectBranch method must exist');
  const selectBranchBody = selectBranchMatch[0];

  assert.match(selectBranchBody, /this\.setLoading\(true/);
  assert.match(selectBranchBody, /finally\s*\{[\s\S]*this\.setLoading\(false\)/);
  assert.match(selectBranchBody, /googleDriveBridge\.pullLatestForBranch/);
  assert.match(appSrc, /pullLatestForBranch:/);

  const showAdminMatch = engineSrc.match(/showAdminMode\(\)\s*\{[\s\S]*?\n\s{12}\},/);
  assert.ok(showAdminMatch, 'showAdminMode method must exist');
  assert.doesNotMatch(showAdminMatch[0], /this\.state\.cart\s*=/);
  assert.doesNotMatch(showAdminMatch[0], /this\.state\.shift\s*=/);
});

test('GDRV-23: Transient failure during Drive backup/Spreadsheet upload keeps pending queue & tx.synced=false until retry succeeds', async () => {
  const db = await createSeededMultiBranchSqlite();
  await db.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Cabang Pusat',
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'Kasir',
    active: true,
  });
  await db.put('pending_uploads', {
    id: 'PND-CUST-1',
    opId: 'OP-CUST-1',
    idempotencyKey: 'OP-CUST-1',
    type: 'customer',
    action: 'create',
    branch_id: 'store_pusat',
    storeId: 'store_pusat',
    payload: { id: 'CUST-1', name: 'Budi' },
    createdAt: Date.now(),
    retryCount: 0,
  });

  // First sync attempt: branch_sync succeeds, then full JSON/Spreadsheet backup fails with network drop
  let dropFullBackup = true;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : '';

    if (method === 'GET' && url.includes('/files?q=')) {
      if (url.includes('NUSAPOS_Backups')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_root', name: 'NUSAPOS_Backups' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (method === 'POST' && url.includes('/drive/v3/files') && !url.includes('/upload/')) {
      return new Response(JSON.stringify({ id: 'fld_sub', name: 'sub' }), { status: 200 });
    }
    if ((method === 'POST' || method === 'PATCH') && url.includes('/upload/drive/v3/files')) {
      if (bodyText.includes('nusapos-branch-sync')) {
        return new Response(JSON.stringify({ id: 'sync_1', name: 'branch_sync_store_pusat.json' }), { status: 200 });
      }
      if (dropFullBackup) {
        throw new TypeError('Simulated mid-sync network drop');
      }
      return new Response(
        JSON.stringify({ id: 'bkp_ok_1', name: 'upload_ok', createdTime: new Date().toISOString() }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 200 });
  };

  const firstAttempt = await syncBranchNowToGoogleDrive(db, {
    branchId: 'store_pusat',
    deviceId: 'dev_01',
    role: 'admin',
    accessToken: 'tok_retry',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: flakyFetch },
  });

  assert.equal(firstAttempt.ok, false);
  assert.equal(firstAttempt.errorCode, 'NETWORK');
  // Pending uploads, unsynced transactions, and retry flag MUST still be intact
  assert.equal(await hasPendingFullDriveBackup(db), true);
  const pendingAfterFail = await db.getAll<PendingUploadRecord>('pending_uploads');
  assert.ok(pendingAfterFail.some((p) => p.id === 'PND-CUST-1'));
  const txsAfterFail = await db.getAll<StoredTransaction>('transactions');
  assert.ok(txsAfterFail.some((t) => t.branch_id === 'store_pusat' && !t.synced));

  // Second attempt after network stabilizes -> completes & drains cleanly
  dropFullBackup = false;
  const secondAttempt = await syncBranchNowToGoogleDrive(db, {
    branchId: 'store_pusat',
    deviceId: 'dev_01',
    role: 'admin',
    accessToken: 'tok_retry',
    paceDelayMs: 0,
    settleDelayMs: 0,
    isOnline: true,
    driveOptions: { fetchImpl: flakyFetch },
  });

  assert.equal(secondAttempt.ok, true);
  assert.equal(await hasPendingFullDriveBackup(db), false);
  const pendingAfterRetry = await db.getAll<PendingUploadRecord>('pending_uploads');
  assert.ok(!pendingAfterRetry.some((p) => p.id === 'PND-CUST-1'));
  const txsAfterRetry = await db.getAll<StoredTransaction>('transactions');
  assert.ok(txsAfterRetry.filter((t) => t.branch_id === 'store_pusat').every((t) => Boolean(t.synced)));

  // Verify standalone sync hooks on saveCustomer, confirmStartShift, and endShift
  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  const saveCustomerMatch = engineSrc.match(/async saveCustomer\([^)]*\)\s*\{[\s\S]*?\n\s{12}\},/);
  assert.ok(saveCustomerMatch);
  assert.match(saveCustomerMatch[0], /scheduleDriveSync/);
  assert.match(engineSrc, /_driveFullBackupPending/);

  db.close();
});

test('GDRV-24: Cross-device login on Device B finds existing full database backup in Drive via root folder fallback and extracts branch slice successfully', async () => {
  const adminDb = await createSeededMultiBranchSqlite();
  const fullPkg = await buildBackupPackage(adminDb, {
    branchId: 'store_selatan',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
    createdByGoogleEmail: 'owner@nusapos.id',
  });
  adminDb.close();

  const deviceBDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await deviceBDb.open();

  const mockDriveFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/files?q=')) {
      if (url.includes('NUSAPOS_Backups') || url.includes('nusaposRoot')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_root', name: 'NUSAPOS_Backups' }] }), { status: 200 });
      }
      if (url.includes('fld_root') || url.includes('in parents')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'full_file_1',
                name: 'nusapos_FULL_v3_2026-12-12.nusapos-backup.json',
                createdTime: '2026-12-12T10:00:00.000Z',
                modifiedTime: '2026-12-12T10:00:00.000Z',
                size: 5000,
                appProperties: { nusaposBackup: 'true', scope: 'full_database' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (url.includes('/files/full_file_1?alt=media')) {
      return new Response(JSON.stringify(fullPkg), { status: 200 });
    }
    return new Response(JSON.stringify({ files: [] }), { status: 200 });
  };

  // List drive files (testing fallback)
  const files = await listDriveBackupFiles(
    'tok_device_b',
    { restrictToBranchId: 'store_selatan' },
    { fetchImpl: mockDriveFetch }
  );

  assert.equal(files.length, 1);
  assert.equal(files[0].id, 'full_file_1');

  // Restore as admin from the full_database backup
  const restoreRes = await restoreBackupPackage(deviceBDb, JSON.stringify(fullPkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_selatan' },
    mode: 'replace_clean',
    skipPreRestoreBackup: true,
  });

  assert.equal(restoreRes.ok, true);
  const restoredStores = await deviceBDb.getAll('stores');
  assert.ok(restoredStores.length >= 1);
  const restoredTxs = await deviceBDb.getAll('transactions');
  assert.ok(restoredTxs.length >= 1);

  deviceBDb.close();
});

test('GDRV-25: listDriveBackupFiles ignores Drive folders and Google Sheets so cross-device restore always picks the real JSON backup', async () => {
  const mixedDriveFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        files: [
          {
            id: 'folder_root',
            name: 'NUSAPOS_Backups',
            mimeType: 'application/vnd.google-apps.folder',
            createdTime: '2026-12-12T06:00:00Z',
            modifiedTime: '2026-12-12T06:05:00Z',
            appProperties: { nusaposRoot: 'true' },
          },
          {
            id: 'sheet_rekap',
            name: 'NUSAPOS_Rekap_Pusat',
            mimeType: 'application/vnd.google-apps.spreadsheet',
            createdTime: '2026-12-12T06:01:00Z',
            modifiedTime: '2026-12-12T06:04:00Z',
            appProperties: { nusaposSpreadsheet: 'true' },
          },
          {
            id: 'sync_telemetry',
            name: 'branch_sync_store_pusat.json',
            mimeType: 'application/json',
            createdTime: '2026-12-12T06:02:00Z',
            modifiedTime: '2026-12-12T06:03:00Z',
            appProperties: { nusaposBranchSync: 'true' },
          },
          {
            id: 'real_backup_json',
            name: 'nusapos_FULL_LIVE_v1.nusapos-backup.json',
            mimeType: 'application/json',
            createdTime: '2026-12-12T06:00:30Z',
            modifiedTime: '2026-12-12T06:02:30Z',
            size: 2048,
            appProperties: { nusaposBackup: 'true', scope: 'full_database' },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const listed = await listDriveBackupFiles('tok-device2', {}, { fetchImpl: mixedDriveFetch });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'real_backup_json');

  const chosen = selectAuthoritativeDriveBackup(listed);
  assert.ok(chosen);
  assert.equal(chosen.id, 'real_backup_json');
});

test('GDRV-26: Two cashiers in the same branch use isolated per-device LIVE backups and merge both devices cleanly', () => {
  const pkgK1 = {
    branchId: 'store_pusat',
    scope: 'branch' as const,
    schemaVersion: 1,
    deviceId: 'dev_kasir_1',
  } as Parameters<typeof buildLiveBackupFileName>[0];
  const pkgK2 = {
    branchId: 'store_pusat',
    scope: 'branch' as const,
    schemaVersion: 1,
    deviceId: 'dev_kasir_2',
  } as Parameters<typeof buildLiveBackupFileName>[0];

  const name1 = buildLiveBackupFileName(pkgK1);
  const name2 = buildLiveBackupFileName(pkgK2);
  assert.notEqual(name1, name2);
  assert.match(name1, /dev_kasir_1_LIVE/);
  assert.match(name2, /dev_kasir_2_LIVE/);

  const selected = selectAuthoritativeBackupsForMerge(
    [
      {
        id: 'f_k1',
        name: name1,
        createdTime: '2026-12-12T06:00:00Z',
        modifiedTime: '2026-12-12T06:01:00Z',
        size: 1024,
        appProperties: {
          nusaposBackup: 'true',
          branchId: 'store_pusat',
          deviceId: 'dev_kasir_1',
          scope: 'branch',
        },
      },
      {
        id: 'f_k2',
        name: name2,
        createdTime: '2026-12-12T06:00:30Z',
        modifiedTime: '2026-12-12T06:02:00Z',
        size: 1024,
        appProperties: {
          nusaposBackup: 'true',
          branchId: 'store_pusat',
          deviceId: 'dev_kasir_2',
          scope: 'branch',
        },
      },
    ],
    { role: 'cashier', branchId: 'store_pusat' }
  );

  assert.deepEqual(
    selected.map((f) => f.id),
    ['f_k1', 'f_k2']
  );
});

test('GDRV-27: Portable workspace_admin_pin_verifier is restored across devices while device-bound admin_pin_verifier stays protected', async () => {
  const dev1 = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  const dev2 = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await dev1.open();
  await dev2.open();

  await dev1.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Cabang Pusat',
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'Admin',
    active: true,
  });
  await dev1.put('settings', {
    key: 'admin_pin_verifier',
    value: { version: 'v3', domain: 'offline:admin:DEV-1', hash: 'secret-dev1', salt: 'saltsaltsaltsalt', issuedAt: 1, expiresAt: 9999999999999 },
  });
  await dev1.put('settings', {
    key: 'workspace_admin_pin_verifier',
    value: { version: 'v3', domain: 'workspace:admin:owner@example.com', hash: 'v3$120000$abcd', salt: 'saltsaltsaltsalt', issuedAt: 1, expiresAt: 9999999999999 },
  });

  const pkg = await buildBackupPackage(dev1, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
    createdByGoogleEmail: 'owner@example.com',
  });

  const restoreRes = await restoreBackupPackage(dev2, JSON.stringify(pkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: null },
    mode: 'replace_clean',
    skipPreRestoreBackup: true,
  });

  assert.equal(restoreRes.ok, true);
  assert.equal(await dev2.get('settings', 'admin_pin_verifier'), undefined);
  const wsVerifier = await dev2.get<{ key: string; value?: { domain?: string } }>(
    'settings',
    'workspace_admin_pin_verifier'
  );
  assert.equal(wsVerifier?.value?.domain, 'workspace:admin:owner@example.com');

  dev1.close();
  dev2.close();
});

test('GDRV-28: restoreBackupPackage preserves device-local nusapos_active_session_v1 so branch switching never reverts after Drive pull', async () => {
  const dev1 = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  const dev2 = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await dev1.open();
  await dev2.open();

  const stores = [
    { id: 'store_pusat', branch_id: 'store_pusat', name: 'Cabang Pusat', username: 'pusat', terminalId: 'K01', cashierName: 'Admin', active: true },
    { id: 'store_utara', branch_id: 'store_utara', name: 'Cabang Utara', username: 'utara', terminalId: 'K02', cashierName: 'Kasir U', active: true },
  ];
  for (const s of stores) {
    await dev1.put('stores', s);
    await dev2.put('stores', s);
  }
  await dev1.put('settings', {
    key: 'nusapos_active_session_v1',
    value: { storeId: 'store_pusat', branch: 'Cabang Pusat', username: 'pusat', mode: 'admin' },
  });
  await dev2.put('settings', {
    key: 'nusapos_active_session_v1',
    value: { storeId: 'store_utara', branch: 'Cabang Utara', username: 'utara', mode: 'admin' },
  });

  const pkg = await buildBackupPackage(dev1, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
    createdByGoogleEmail: 'owner@example.com',
  });

  const mergeRes = await restoreBackupPackage(dev2, JSON.stringify(pkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_utara' },
    mode: 'merge_dedupe',
    skipPreRestoreBackup: true,
    preserveCurrentBranchSetting: true,
  });

  assert.equal(mergeRes.ok, true);
  const dev2Sess = await dev2.get<{ key: string; value?: { storeId?: string; branch?: string } }>(
    'settings',
    'nusapos_active_session_v1'
  );
  assert.equal(dev2Sess?.value?.storeId, 'store_utara');
  assert.equal(dev2Sess?.value?.branch, 'Cabang Utara');

  dev1.close();
  dev2.close();
});

test('GDRV-29: Native Android Bluetooth SPP printer plugin and Capacitor PDF/Excel file export are wired end-to-end', () => {
  const btPluginSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/NusaPosBluetoothPrinterPlugin.java'),
    'utf8'
  );
  assert.match(btPluginSrc, /@CapacitorPlugin\([\s\S]*name\s*=\s*"NusaPosBluetoothPrinter"/);
  assert.match(btPluginSrc, /public void listPairedDevices/);
  assert.match(btPluginSrc, /public void connect/);
  assert.match(btPluginSrc, /public void write/);

  const mainActivitySrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/MainActivity.java'),
    'utf8'
  );
  assert.match(mainActivitySrc, /registerPlugin\(NusaPosBluetoothPrinterPlugin\.class\)/);

  const storageSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/deviceStorageService.ts'),
    'utf8'
  );
  assert.match(storageSrc, /export async function exportFileToDevice/);

  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  assert.match(engineSrc, /googleDriveBridge\.nativeBluetoothPrinter/);
  assert.match(engineSrc, /exportDeviceFile\(/);
  assert.match(engineSrc, /saveJsPdfDocument\(/);
});

test('GDRV-30: merge_dedupe never overwrites newer local app_settings (appLogo/qrisImage) with an older Drive backup', async () => {
  const remoteDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  const localDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await remoteDb.open();
  await localDb.open();

  const store = {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Cabang Pusat',
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'Admin',
    active: true,
    updatedAt: 1000,
  };
  await remoteDb.put('stores', store);
  await localDb.put('stores', store);

  await remoteDb.put('settings', {
    key: 'app_settings',
    value: {
      storeName: 'Toko Lama',
      appLogo: 'data:image/jpeg;base64,OLD_LOGO',
      qrisImage: 'data:image/jpeg;base64,OLD_QRIS',
      updatedAt: 1000,
    },
  });
  await localDb.put('settings', {
    key: 'app_settings',
    value: {
      storeName: 'Toko Baru',
      appLogo: 'data:image/jpeg;base64,NEW_LOGO',
      qrisImage: 'data:image/jpeg;base64,NEW_QRIS',
      updatedAt: 2000,
    },
  });

  const remotePkg = await buildBackupPackage(remoteDb, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
  });

  const mergeRes = await restoreBackupPackage(localDb, JSON.stringify(remotePkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'merge_dedupe',
    skipPreRestoreBackup: true,
    preserveCurrentBranchSetting: true,
  });

  assert.equal(mergeRes.ok, true);
  const after = await localDb.get<{ key: string; value?: { appLogo?: string; qrisImage?: string } }>(
    'settings',
    'app_settings'
  );
  assert.equal(after?.value?.appLogo, 'data:image/jpeg;base64,NEW_LOGO');
  assert.equal(after?.value?.qrisImage, 'data:image/jpeg;base64,NEW_QRIS');

  remoteDb.close();
  localDb.close();
});

test('GDRV-31: Native Android NusaPosImagePickerPlugin is registered and wired for Logo, QRIS, and Receipt Logo', () => {
  const pickerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/NusaPosImagePickerPlugin.java'),
    'utf8'
  );
  assert.match(pickerSrc, /@CapacitorPlugin\([\s\S]*?name\s*=\s*"NusaPosImagePicker"/);
  assert.match(pickerSrc, /public void pickImage/);
  assert.match(pickerSrc, /inSampleSize/);

  const mainActivitySrc = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/nusapos/app/MainActivity.java'),
    'utf8'
  );
  assert.match(mainActivitySrc, /registerPlugin\(NusaPosImagePickerPlugin\.class\)/);
  assert.match(mainActivitySrc, /ActivityResultContracts\.GetContent/);

  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  assert.match(engineSrc, /googleDriveBridge\.nativeImagePicker\.pickImage/);
  assert.match(engineSrc, /app\.pickImage\('logo'\)/);
  assert.match(engineSrc, /app\.pickImage\('qris'\)/);
  assert.match(engineSrc, /app\.pickImage\('receipt_logo'\)/);
});

test('GDRV-32: Payment modal prevents accidental Tunai -> QRIS switch and auto-reverts to cash on quick-cash/numpad', () => {
  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  const markupSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosMarkup.html'),
    'utf8'
  );

  // Guard switching from cash -> non-cash when cash nominal already entered
  assert.match(
    engineSrc,
    /!options\.force\s*&&\s*prevMethod\s*===\s*'cash'\s*&&\s*method\s*!==\s*'cash'\s*&&\s*currentCashAmount\s*>\s*0/
  );
  assert.match(engineSrc, /Uang tunai Rp \$\{currentCashAmount\.toLocaleString\(\)\} sudah diinput/);

  // Auto-switch back to cash when tapping quick cash or numpad
  assert.match(engineSrc, /setQuickCash\(amount\)\s*\{[\s\S]*?if\s*\(this\.state\.paymentMethod\s*!==\s*'cash'\)\s*\{\s*this\.selectPaymentMethod\('cash',\s*\{\s*force:\s*true\s*\}\);/);
  assert.match(engineSrc, /numpad\(val\)\s*\{[\s\S]*?if\s*\(this\.state\.paymentMethod\s*!==\s*'cash'\)\s*\{\s*this\.selectPaymentMethod\('cash',\s*\{\s*force:\s*true\s*\}\);/);

  // Explicit active payment method label on Pay button
  assert.match(engineSrc, /btnProcess\.innerText\s*=\s*`BAYAR \$\{methodLabel\}`/);

  // Mobile QRIS/Transfer popup has explicit Batal (Tunai) cancel action
  assert.match(engineSrc, /cancelMobilePaymentDetail\(\)/);
  assert.match(markupSrc, /onclick="app\.cancelMobilePaymentDetail\(\)"/);
  assert.match(markupSrc, /Batal \(Tunai\)/);
  assert.match(markupSrc, /id="btn-confirm-mobile-pay-method"/);
});

test('GDRV-33: Admin full_database backup fans out isolated branch live JSONs so Cashiers pull Admin updates without accessing full_database', async () => {
  const adminDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  const cashierDb = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await adminDb.open();
  await cashierDb.open();

  await adminDb.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: '',
    active: true,
  });
  await adminDb.put('stores', {
    id: 'store_cabang_2',
    branch_id: 'store_cabang_2',
    name: 'Cabang 2',
    address: '',
    active: true,
  });
  await adminDb.put('products', {
    id: 'PRD-ADM-1',
    name: 'Kopi Admin Baru',
    barcode: '899111',
    category: 'Minuman',
    price: 24000,
    costPrice: 11000,
    stock: 0,
    storeId: 'all',
    version: 2,
    updatedAt: 5000,
  });
  await adminDb.setBranchStock('store_pusat', 'PRD-ADM-1', 15, { nowMs: 5000 });
  await adminDb.setBranchStock('store_cabang_2', 'PRD-ADM-1', 40, { nowMs: 5000 });

  // Cashier starts with stale product & stock in store_cabang_2
  await cashierDb.put('stores', {
    id: 'store_cabang_2',
    branch_id: 'store_cabang_2',
    name: 'Cabang 2',
    address: '',
    active: true,
  });
  await cashierDb.put('products', {
    id: 'PRD-ADM-1',
    name: 'Kopi Lama',
    barcode: '899111',
    category: 'Minuman',
    price: 18000,
    costPrice: 9000,
    stock: 0,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  });
  await cashierDb.setBranchStock('store_cabang_2', 'PRD-ADM-1', 5, { nowMs: 1000 });

  const uploadedByName = new Map<string, { id: string; appProperties: Record<string, string>; body: string }>();
  let fileSeq = 1;
  const stubFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    if (url.includes('/files?q=') && method === 'GET') {
      const files = Array.from(uploadedByName.entries()).map(([name, entry]) => ({
        id: entry.id,
        name,
        mimeType: name.endsWith('.json') ? 'application/json' : 'application/vnd.google-apps.spreadsheet',
        createdTime: '2026-12-17T06:00:00Z',
        modifiedTime: '2026-12-17T06:05:00Z',
        size: entry.body.length,
        appProperties: entry.appProperties,
      }));
      return new Response(JSON.stringify({ files }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/files/') && url.includes('alt=media') && method === 'GET') {
      const fileId = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
      const match = Array.from(uploadedByName.values()).find((e) => e.id === fileId);
      if (!match) return new Response('Not found', { status: 404 });
      return new Response(match.body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/upload/drive/v3/files') && (method === 'POST' || method === 'PATCH')) {
      const rawBody = typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
      const parts = rawBody.split(/\r\n--[^\r\n]+\r\n|\r\n--[^\r\n]+--/);
      const metaPart = parts[0] || '';
      const metaJson = metaPart.includes('\r\n\r\n') ? JSON.parse(metaPart.split('\r\n\r\n')[1]) : {};
      const payloadPart = parts[1] || '';
      const payloadBody = payloadPart.includes('\r\n\r\n') ? payloadPart.split('\r\n\r\n')[1] : '';
      const name = String(metaJson.name || `file_${fileSeq}`);
      const id = `drv_${fileSeq++}`;
      if (name.endsWith('.json')) {
        uploadedByName.set(name, {
          id,
          appProperties: metaJson.appProperties || {},
          body: payloadBody,
        });
      }
      return new Response(JSON.stringify({ id, name }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/drive/v3/files') && method === 'POST') {
      const meta = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ id: `fld_${fileSeq++}`, name: meta.name }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  await performBackupToGoogleDrive(adminDb, 'tok-admin', {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
    upsertLive: true,
    skipSpreadsheet: true,
    driveOptions: { fetchImpl: stubFetch },
  });

  // Verify branch-scoped live JSONs were pushed for BOTH store_pusat and store_cabang_2
  const pushedBranchIds = Array.from(uploadedByName.values())
    .filter((e) => e.appProperties.scope === 'branch' && e.appProperties.deviceId === 'admin_push')
    .map((e) => e.appProperties.branchId);
  assert.ok(pushedBranchIds.includes('store_pusat'));
  assert.ok(pushedBranchIds.includes('store_cabang_2'));

  // Cashier in store_cabang_2 pulls updates with role='cashier' (RBAC denies full_database, reads branch JSON)
  const pullRes = await pullBranchUpdatesFromGoogleDrive(cashierDb, {
    branchId: 'store_cabang_2',
    role: 'cashier',
    accessToken: 'tok-cashier',
    isOnline: true,
    driveOptions: { fetchImpl: stubFetch },
  });
  assert.equal(pullRes.ok, true);
  assert.equal(pullRes.merged, true);

  const updatedProducts = await cashierDb.getProductsForBranch('store_cabang_2');
  const updatedProd = updatedProducts.find((p) => p.id === 'PRD-ADM-1');
  assert.equal(updatedProd?.name, 'Kopi Admin Baru');
  assert.equal(updatedProd?.price, 24000);
  assert.equal(updatedProd?.stock, 40);

  adminDb.close();
  cashierDb.close();
});

test('GDRV-34: LAN Wi-Fi sync packet applies Kasir A stock deduction to Kasir B immediately, deduplicates opId, and isolates other branches', async () => {
  const kasirB = new SQLiteAdapter({ driver: new InMemorySqliteDriver() });
  await kasirB.open();

  await kasirB.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: '',
    active: true,
  });
  await kasirB.put('products', {
    id: 'PRD-LAN-1',
    name: 'Nasi Goreng',
    barcode: '899001',
    category: 'Makanan',
    price: 25000,
    stock: 0,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  });
  await kasirB.setBranchStock('store_pusat', 'PRD-LAN-1', 10, { nowMs: 1000 });

  // Kasir A sells 3 items -> remaining 7
  const packetJson = JSON.stringify({
    v: 1,
    opId: 'OP-LAN-1',
    deviceId: 'DEV-KASIR-A',
    branchId: 'store_pusat',
    scope: 'branch',
    kind: 'checkout',
    sentAt: 2000,
    branchInventory: [
      {
        id: 'store_pusat::PRD-LAN-1',
        branch_id: 'store_pusat',
        product_id: 'PRD-LAN-1',
        quantity: 7,
        updated_at: 2000,
        version: 2,
      },
    ],
    transaction: {
      id: 'TRX-LAN-1',
      idempotencyKey: 'OP-LAN-1',
      date: '2026-12-17T08:00:00.000Z',
      items: [],
      subtotal: 75000,
      tax: 0,
      service: 0,
      taxRate: 0,
      serviceRate: 0,
      total: 75000,
      payAmount: 100000,
      change: 25000,
      method: 'cash',
      customer: 'Guest',
      cashier: 'Kasir A',
      terminalId: 'K01',
      shiftId: null,
      branch: 'Pusat',
      storeId: 'store_pusat',
      branch_id: 'store_pusat',
      status: 'completed',
      synced: false,
    },
  });

  const res1 = await applyIncomingLanSyncPacket(kasirB, packetJson, {
    activeBranchId: 'store_pusat',
    localDeviceId: 'DEV-KASIR-B',
  });
  assert.equal(res1.applied, true);
  assert.equal(res1.updatedInventory, 1);
  assert.equal(res1.addedTransactions, 1);

  const prodsAfter = await kasirB.getProductsForBranch('store_pusat');
  assert.equal(prodsAfter.find((p) => p.id === 'PRD-LAN-1')?.stock, 7);

  // Duplicate opId is ignored
  const resDup = await applyIncomingLanSyncPacket(kasirB, packetJson, {
    activeBranchId: 'store_pusat',
    localDeviceId: 'DEV-KASIR-B',
  });
  assert.equal(resDup.applied, false);
  assert.equal(resDup.duplicate, true);

  // Other branch packet is isolated & ignored
  const otherBranchJson = JSON.stringify({
    v: 1,
    opId: 'OP-LAN-OTHER',
    deviceId: 'DEV-KASIR-C',
    branchId: 'store_cabang_2',
    scope: 'branch',
    kind: 'checkout',
    sentAt: 3000,
    branchInventory: [
      {
        id: 'store_cabang_2::PRD-LAN-1',
        branch_id: 'store_cabang_2',
        product_id: 'PRD-LAN-1',
        quantity: 0,
        updated_at: 3000,
        version: 3,
      },
    ],
  });
  const resOther = await applyIncomingLanSyncPacket(kasirB, otherBranchJson, {
    activeBranchId: 'store_pusat',
    localDeviceId: 'DEV-KASIR-B',
  });
  assert.equal(resOther.applied, false);

  kasirB.close();
});

test('GDRV-35: syncMenuImagesWithGoogleDrive uploads local WebP to Drive, updates product Drive metadata, and downloads to Device B offline cache', async () => {
  const devA = await createSeededMultiBranchSqlite();
  const devB = await createSeededMultiBranchSqlite();

  // Seed same product on Device A & Device B
  const prodBase: StoredProduct = {
    id: 'PRD-LATTE',
    name: 'Kopi Latte',
    barcode: '899123456',
    category: 'Minuman',
    price: 22000,
    costPrice: 9000,
    stock: 20,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  };
  await devA.put('products', prodBase);
  await devB.put('products', prodBase);

  const sampleWebpBytes = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const sampleDataUrl = `data:image/webp;base64,${Buffer.from(sampleWebpBytes).toString('base64')}`;

  await saveMenuImageToLocalCache(devA, 'PRD-LATTE', {
    dataUrl: sampleDataUrl,
    updatedAt: 2000,
    pendingUpload: true,
  });

  // In-memory mock Google Drive server supporting folders + multipart WebP upload + alt=media download
  const driveFiles = new Map<string, { id: string; name: string; mimeType: string; bytes?: Uint8Array; webViewLink?: string }>();
  let nextSeq = 1;
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();

    if (method === 'GET' && url.includes('/files?')) {
      const folderMatch = Array.from(driveFiles.values()).find((f) => f.mimeType === 'application/vnd.google-apps.folder' && url.includes(encodeURIComponent(f.name)));
      return new Response(JSON.stringify({ files: folderMatch ? [{ id: folderMatch.id, name: folderMatch.name }] : [] }), { status: 200 });
    }
    if (method === 'POST' && url.includes('googleapis.com/drive/v3/files')) {
      const meta = JSON.parse(String(init?.body || '{}')) as { name: string; mimeType: string };
      const id = `drv-folder-${nextSeq++}`;
      driveFiles.set(id, { id, name: meta.name, mimeType: meta.mimeType });
      return new Response(JSON.stringify({ id, name: meta.name }), { status: 200 });
    }
    if ((method === 'POST' || method === 'PATCH') && url.includes('upload/drive/v3/files')) {
      const raw = String(init?.body || '');
      const parts = raw.split('\r\n\r\n');
      const b64Part = (parts[2] || '').split('\r\n--')[0].trim();
      const bytes = Uint8Array.from(Buffer.from(b64Part, 'base64'));
      const id = `drv-webp-${nextSeq++}`;
      const webViewLink = `https://drive.google.com/file/d/${id}/view`;
      driveFiles.set(id, { id, name: 'menu_PRD-LATTE.webp', mimeType: 'image/webp', bytes, webViewLink });
      return new Response(JSON.stringify({ id, name: 'menu_PRD-LATTE.webp', webViewLink }), { status: 200 });
    }
    if (method === 'GET' && url.includes('alt=media')) {
      const match = url.match(/\/files\/([^?]+)/);
      const fid = match ? decodeURIComponent(match[1]) : '';
      const file = driveFiles.get(fid);
      if (!file || !file.bytes) return new Response('Not found', { status: 404 });
      return new Response(Buffer.from(file.bytes), { status: 200, headers: { 'Content-Type': 'image/webp' } });
    }
    return new Response('{}', { status: 200 });
  };

  // Device A syncs -> uploads WebP & updates product metadata
  const resA = await syncMenuImagesWithGoogleDrive(devA, 'tok_a', { fetchImpl: mockFetch });
  assert.equal(resA.uploaded, 1);
  assert.equal(resA.failed, 0);

  const prodAfterA = await devA.get<StoredProduct>('products', 'PRD-LATTE');
  assert.ok(prodAfterA?.imageDriveFileId);
  assert.ok(prodAfterA?.imageDriveUrl?.includes(prodAfterA.imageDriveFileId!));

  const cacheA = await loadMenuImageCacheMap(devA);
  assert.equal(cacheA['PRD-LATTE']?.pendingUpload, false);

  // Device B receives lightweight product metadata (no base64 in backup JSON) and syncs -> downloads WebP into local offline cache
  await devB.put('products', prodAfterA!);
  const resB = await syncMenuImagesWithGoogleDrive(devB, 'tok_b', { fetchImpl: mockFetch });
  assert.equal(resB.downloaded, 1);
  assert.equal(resB.failed, 0);

  const cacheB = await loadMenuImageCacheMap(devB);
  assert.equal(cacheB['PRD-LATTE']?.dataUrl, sampleDataUrl);
  assert.equal(cacheB['PRD-LATTE']?.pendingUpload, false);

  devA.close();
  devB.close();
});

test('GDRV-36: Product deletion and Admin forced stock set on Device A propagate cleanly to Device B via Google Drive merge_dedupe', async () => {
  const devA = await createSeededMultiBranchSqlite();
  const devB = await createSeededMultiBranchSqlite();

  const p1: StoredProduct = {
    id: 'PRD-DEL-1',
    name: 'Es Teh',
    barcode: '111',
    category: 'Minuman',
    price: 5000,
    costPrice: 2000,
    stock: 20,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  };
  const p2: StoredProduct = {
    id: 'PRD-SET-1',
    name: 'Kopi Susu',
    barcode: '222',
    category: 'Minuman',
    price: 15000,
    costPrice: 7000,
    stock: 20,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  };
  for (const d of [devA, devB]) {
    await d.put('products', p1);
    await d.put('products', p2);
    await d.put('branch_inventory', {
      id: 'store_pusat::PRD-DEL-1',
      branch_id: 'store_pusat',
      product_id: 'PRD-DEL-1',
      quantity: 20,
      updated_at: 1000,
      version: 1,
    });
    await d.put('branch_inventory', {
      id: 'store_pusat::PRD-SET-1',
      branch_id: 'store_pusat',
      product_id: 'PRD-SET-1',
      quantity: 20,
      updated_at: 1000,
      version: 1,
    });
  }

  // Device A deletes PRD-DEL-1 and forces PRD-SET-1 stock to 3
  const delRes = await devA.commitProductDeleteAtomic({
    opId: 'OP-DEL-A',
    productId: 'PRD-DEL-1',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
    note: 'Forced stock set',
  });
  assert.equal(delRes.ok, true);

  const setRes = await devA.commitStockMutationAtomic({
    opId: 'OP-SET-A',
    productId: 'PRD-SET-1',
    mode: 'set',
    qty: 3,
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
    note: 'Forced stock set',
  });
  assert.equal(setRes.ok, true);

  const pkgFromA = await buildBackupPackage(devA, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
  });

  // Device B (on a different network) pulls and merges backup from Device A
  const restoreRes = await restoreBackupPackage(devB, pkgFromA, {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'merge_dedupe',
    skipPreRestoreBackup: true,
  });
  assert.equal(restoreRes.ok, true);

  const devBDeletedProd = await devB.get<StoredProduct>('products', 'PRD-DEL-1');
  assert.equal(devBDeletedProd, undefined);

  const devBInv = await devB.getProductsForBranch('store_pusat');
  assert.equal(devBInv.find((p) => p.id === 'PRD-DEL-1'), undefined);
  assert.equal(devBInv.find((p) => p.id === 'PRD-SET-1')?.stock, 3);

  devA.close();
  devB.close();
});

test('GDRV-37: LAN Wi-Fi sync preserves simultaneous Kasir A + Kasir B deductions even under clock skew and propagates cancel updates', async () => {
  const kasirB = await createSeededMultiBranchSqlite();
  await kasirB.put('products', {
    id: 'PRD-LAN-2',
    name: 'Teh Tarik',
    barcode: '8882',
    category: 'Minuman',
    price: 12000,
    costPrice: 5000,
    stock: 10,
    storeId: 'store_pusat',
    updatedAt: 1000,
  });
  // Kasir B already had a local sale at newer timestamp (5000) leaving stock = 9
  await kasirB.put('branch_inventory', {
    id: 'store_pusat::PRD-LAN-2',
    branch_id: 'store_pusat',
    product_id: 'PRD-LAN-2',
    quantity: 9,
    updated_at: 5000,
    version: 2,
  });
  await kasirB.put('transactions', {
    id: 'TRX-K1',
    date: new Date(4000).toISOString(),
    items: [],
    subtotal: 24000,
    discount: 0,
    voucherDiscount: 0,
    taxRate: 0,
    tax: 0,
    serviceRate: 0,
    total: 24000,
    payAmount: 24000,
    change: 0,
    method: 'cash',
    customer: 'Guest',
    cashier: 'Kasir A',
    terminalId: 'K01',
    shiftId: null,
    branch: 'Pusat',
    storeId: 'store_pusat',
    branch_id: 'store_pusat',
    status: 'completed',
    synced: false,
  });

  // Kasir A sends a checkout packet with older timestamp (4000, clock skew) deducting 2 pcs
  const skewCheckoutJson = JSON.stringify({
    v: 1,
    opId: 'OP-SKEW-1',
    deviceId: 'DEV-KASIR-A',
    branchId: 'store_pusat',
    scope: 'branch',
    kind: 'checkout',
    sentAt: 4000,
    branchInventory: [
      {
        id: 'store_pusat::PRD-LAN-2',
        branch_id: 'store_pusat',
        product_id: 'PRD-LAN-2',
        quantity: 8,
        updated_at: 4000,
        version: 2,
      },
    ],
    ledgerEntries: [
      {
        id: 'LED-SKEW-1',
        opId: 'OP-SKEW-1',
        productId: 'PRD-LAN-2',
        productName: 'Teh Tarik',
        delta: -2,
        mode: 'sale',
        previousStock: 10,
        newStock: 8,
        cashier: 'Kasir A',
        terminalId: 'K01',
        branch: 'Pusat',
        storeId: 'store_pusat',
        branch_id: 'store_pusat',
        createdAt: new Date(4000).toISOString(),
        synced: false,
      },
    ],
  });

  const skewRes = await applyIncomingLanSyncPacket(kasirB, skewCheckoutJson, {
    activeBranchId: 'store_pusat',
    localDeviceId: 'DEV-KASIR-B',
  });
  assert.equal(skewRes.applied, true);
  assert.equal(skewRes.updatedInventory, 1);
  const invAfterSkew = await kasirB.getBranchInventory({ branchId: 'store_pusat', productId: 'PRD-LAN-2' });
  assert.equal(invAfterSkew[0]?.quantity, 7);

  // Cancel packet updates existing TRX-K1 to cancelled and restores stock
  const cancelJson = JSON.stringify({
    v: 1,
    opId: 'OP-CANCEL-LAN-1',
    deviceId: 'DEV-KASIR-A',
    branchId: 'store_pusat',
    scope: 'branch',
    kind: 'cancel',
    sentAt: 6000,
    branchInventory: [
      {
        id: 'store_pusat::PRD-LAN-2',
        branch_id: 'store_pusat',
        product_id: 'PRD-LAN-2',
        quantity: 9,
        updated_at: 6000,
        version: 3,
      },
    ],
    transaction: {
      id: 'TRX-K1',
      date: new Date(4000).toISOString(),
      items: [],
      subtotal: 24000,
      discount: 0,
      voucherDiscount: 0,
      taxRate: 0,
      tax: 0,
      serviceRate: 0,
      total: 24000,
      payAmount: 24000,
      change: 0,
      method: 'cash',
      customer: 'Guest',
      cashier: 'Kasir A',
      terminalId: 'K01',
      shiftId: null,
      branch: 'Pusat',
      storeId: 'store_pusat',
      branch_id: 'store_pusat',
      status: 'cancelled',
      synced: false,
    },
  });

  const cancelRes = await applyIncomingLanSyncPacket(kasirB, cancelJson, {
    activeBranchId: 'store_pusat',
    localDeviceId: 'DEV-KASIR-B',
  });
  assert.equal(cancelRes.applied, true);
  assert.equal(cancelRes.addedTransactions, 1);
  const txAfterCancel = await kasirB.get<StoredTransaction>('transactions', 'TRX-K1');
  assert.equal(txAfterCancel?.status, 'cancelled');

  kasirB.close();
});

test('GDRV-38: Deleting a product on Device A is NEVER resurrected by pull-before-push during syncBranchNowToGoogleDrive', async () => {
  const devA = await createSeededMultiBranchSqlite();
  await devA.put('products', {
    id: 'PRD-GONE-1',
    name: 'Roti Bakar',
    barcode: '7771',
    category: 'Makanan',
    price: 15000,
    costPrice: 6000,
    stock: 10,
    storeId: 'store_pusat',
    updatedAt: 1000,
  });
  await devA.put('branch_inventory', {
    id: 'store_pusat::PRD-GONE-1',
    branch_id: 'store_pusat',
    product_id: 'PRD-GONE-1',
    quantity: 10,
    updated_at: 1000,
    version: 1,
  });

  // Cloud initially holds the old backup containing PRD-GONE-1
  const oldCloudPkg = await buildBackupPackage(devA, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
  });
  let cloudBackupJson = JSON.stringify(oldCloudPkg);

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/files?')) {
      if (url.includes('folder')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld-1', name: 'NUSAPOS_Backups' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'bkp-live-1',
              name: 'nusapos_backup_full_store_pusat_LIVE.json',
              mimeType: 'application/json',
              modifiedTime: new Date(2000).toISOString(),
              appProperties: {
                nusaposBackup: 'true',
                nusaposLiveBackup: 'true',
                branchId: 'store_pusat',
                scope: 'full_database',
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (method === 'GET' && url.includes('alt=media')) {
      return new Response(cloudBackupJson, { status: 200 });
    }
    if ((method === 'POST' || method === 'PATCH') && url.includes('upload/drive/v3/files')) {
      const raw = String(init?.body || '');
      const parts = raw.split('\r\n\r\n');
      const bodyPayload = (parts[2] || '').split('\r\n--')[0];
      if (bodyPayload && bodyPayload.includes('nusapos-backup')) {
        cloudBackupJson = bodyPayload;
      }
      return new Response(JSON.stringify({ id: 'bkp-live-1', name: 'nusapos_backup_full_store_pusat_LIVE.json' }), { status: 200 });
    }
    if (method === 'POST' && url.includes('googleapis.com/drive/v3/files')) {
      return new Response(JSON.stringify({ id: 'fld-new', name: 'branch' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  // Now Admin deletes PRD-GONE-1 locally and syncs to Google Drive
  const delRes = await devA.commitProductDeleteAtomic({
    opId: 'OP-GONE-DEL',
    productId: 'PRD-GONE-1',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
    note: 'Forced stock set',
  });
  assert.equal(delRes.ok, true);

  const syncRes = await syncBranchNowToGoogleDrive(devA, {
    branchId: 'store_pusat',
    deviceId: 'DEV-A',
    role: 'admin',
    accessToken: 'tok_a',
    skipSpreadsheet: true,
    fast: true,
    isOnline: true,
    paceDelayMs: 0,
    settleDelayMs: 0,
    driveOptions: { fetchImpl: mockFetch },
  });
  assert.equal(syncRes.ok, true);

  // PRD-GONE-1 MUST stay deleted locally AND MUST be removed from the uploaded cloud backup JSON!
  const localAfter = await devA.get<StoredProduct>('products', 'PRD-GONE-1');
  assert.equal(localAfter, undefined);
  const uploadedPkg = JSON.parse(cloudBackupJson) as NusaPosBackupPackage;
  assert.equal(uploadedPkg.payload.products.some((p) => p.id === 'PRD-GONE-1'), false);
  assert.equal(uploadedPkg.payload.branch_inventory.some((i) => i.product_id === 'PRD-GONE-1'), false);

  devA.close();
});

test('GDRV-39: Backup JSON excludes menu_image_cache_v1::*, restore never reverts newer local photo, and selectAuthoritativeDriveBackup prefers full_database', async () => {
  const db = await createSeededMultiBranchSqlite();
  await saveMenuImageToLocalCache(db, 'PRD-IMG-NEW', {
    dataUrl: 'data:image/webp;base64,NEWPHOTO',
    updatedAt: 5000,
    pendingUpload: true,
  });

  const pkg = await buildBackupPackage(db, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'auto_sync',
    createdByRole: 'admin',
  });
  assert.equal(
    pkg.payload.settings.some((s) => s.key.startsWith('menu_image_cache_v1::')),
    false
  );

  // Even if an older legacy backup JSON contains an old menu_image_cache_v1:: entry, restore must NOT overwrite local cache
  const legacyPkgWithOldCache: NusaPosBackupPackage = {
    ...pkg,
    payload: {
      ...pkg.payload,
      settings: [
        ...pkg.payload.settings,
        {
          key: 'menu_image_cache_v1::PRD-IMG-NEW',
          value: { dataUrl: 'data:image/webp;base64,OLDPHOTO', updatedAt: 1000, pendingUpload: false },
        },
      ],
    },
  };
  legacyPkgWithOldCache.checksumSha256 = await computeBackupPayloadChecksum(legacyPkgWithOldCache.payload);

  const res = await restoreBackupPackage(db, legacyPkgWithOldCache, {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'merge_dedupe',
    skipPreRestoreBackup: true,
  });
  assert.equal(res.ok, true);

  const cacheAfter = await loadMenuImageCacheMap(db);
  assert.equal(cacheAfter['PRD-IMG-NEW']?.dataUrl, 'data:image/webp;base64,NEWPHOTO');

  const picked = selectAuthoritativeDriveBackup([
    {
      id: 'branch-newer',
      name: 'nusapos_backup_branch_store_pusat_DEV2_LIVE.json',
      createdTime: '2026-12-20T01:00:00Z',
      modifiedTime: '2026-12-20T01:05:00Z',
      size: 100,
      appProperties: { nusaposBackup: 'true', scope: 'branch', branchId: 'store_pusat' },
    },
    {
      id: 'full-older',
      name: 'nusapos_backup_full_store_pusat_LIVE.json',
      createdTime: '2026-12-20T01:00:00Z',
      modifiedTime: '2026-12-20T01:04:00Z',
      size: 200,
      appProperties: { nusaposBackup: 'true', scope: 'full_database', branchId: 'store_pusat' },
    },
  ]);
  assert.equal(picked?.id, 'full-older');

  db.close();
});

test('GDRV-40: Admin selectAuthoritativeBackupsForMerge pulls latest LIVE backups from ALL branches, not only active branch', () => {
  const files = [
    {
      id: 'full-1',
      name: 'nusapos_backup_full_store_pusat_LIVE.json',
      createdTime: '2026-12-22T01:00:00Z',
      modifiedTime: '2026-12-22T01:00:00Z',
      size: 500,
      appProperties: { nusaposBackup: 'true', scope: 'full_database' as const, branchId: 'store_pusat', deviceId: 'DEV-ADM' },
    },
    {
      id: 'pusat-1',
      name: 'nusapos_backup_branch_store_pusat_DEV1_LIVE.json',
      createdTime: '2026-12-22T01:01:00Z',
      modifiedTime: '2026-12-22T01:01:00Z',
      size: 200,
      appProperties: { nusaposBackup: 'true', scope: 'branch' as const, branchId: 'store_pusat', deviceId: 'DEV-1' },
    },
    {
      id: 'cabang-b-1',
      name: 'nusapos_backup_branch_br_cabang_b_DEV2_LIVE.json',
      createdTime: '2026-12-22T01:02:00Z',
      modifiedTime: '2026-12-22T01:02:00Z',
      size: 220,
      appProperties: { nusaposBackup: 'true', scope: 'branch' as const, branchId: 'br_cabang_b', deviceId: 'DEV-2' },
    },
    {
      id: 'cabang-b-admin-push',
      name: 'nusapos_backup_branch_br_cabang_b_admin_push_LIVE.json',
      createdTime: '2026-12-22T01:00:05Z',
      modifiedTime: '2026-12-22T01:00:05Z',
      size: 200,
      appProperties: { nusaposBackup: 'true', scope: 'branch' as const, branchId: 'br_cabang_b', deviceId: 'admin_push' },
    },
  ];

  const selectedAdmin = selectAuthoritativeBackupsForMerge(files, {
    role: 'admin',
    branchId: 'store_pusat',
  });
  const adminIds = selectedAdmin.map((f) => f.id);
  assert.ok(adminIds.includes('full-1'));
  assert.ok(adminIds.includes('pusat-1'));
  assert.ok(adminIds.includes('cabang-b-1'));
  assert.equal(adminIds.includes('cabang-b-admin-push'), false);

  // Cashier in store_pusat still only merges full + store_pusat (strict branch isolation)
  const selectedCashier = selectAuthoritativeBackupsForMerge(files, {
    role: 'cashier',
    branchId: 'store_pusat',
  });
  assert.deepEqual(
    selectedCashier.map((f) => f.id),
    ['pusat-1']
  );
});

