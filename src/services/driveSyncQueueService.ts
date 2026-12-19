import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type {
  PendingUploadRecord,
  StoredShift,
  StoredTransaction,
  SyncStateRecord,
} from '../db/types';
import type { BranchInventoryRecord, StockLedgerEntry, StoreBranch } from '../types/pos';
import type { NusaPosUserRole } from '../types/googleDrive';
import { getStoreBranchId, validateRegisteredBranchId } from '../utils/branchIdentity';
import {
  computeSha256Hex,
  performBackupToGoogleDrive,
  pullAndMergeLatestFromDrive,
  stableStringify,
  type DrivePullMergeResult,
} from './backupRestoreService';
import {
  DriveApiError,
  ensureNusaPosRootFolder,
  type DriveClientOptions,
} from './googleDriveService';
import {
  ensureActiveDriveToken,
  getInMemoryGoogleProfile,
  markGoogleTokenInvalid,
} from './googleAuthService';
import {
  getGoogleDriveLinkState,
  updateGoogleDriveLinkStatus,
} from './googleAccountLinker';
import { syncMenuImagesWithGoogleDrive } from './menuImageSyncService';
import { isNativeCapacitor, saveBackupPackageToDeviceStorage } from './deviceStorageService';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DRIVE_FULL_BACKUP_PENDING_KEY = 'drive_full_backup_pending';

export async function hasPendingFullDriveBackup(db: DatabaseAdapter): Promise<boolean> {
  try {
    const rec = await db.get<SyncStateRecord>('sync_state', DRIVE_FULL_BACKUP_PENDING_KEY);
    if (!rec || !rec.value || typeof rec.value !== 'object') return false;
    return Boolean((rec.value as { pending?: boolean }).pending);
  } catch {
    return false;
  }
}

export interface BranchMonitorMetrics {
  totalTransactions: number;
  todayTransactions: number;
  totalRevenue: number;
  todayRevenue: number;
  pendingQueueCount: number;
  productCount: number;
  lowStockCount: number;
  outOfStockCount: number;
}

export interface BranchSyncSnapshot {
  format: 'nusapos-branch-sync';
  formatVersion: 1;
  branchId: string;
  branchName: string;
  deviceId: string;
  cashierName: string;
  syncedAt: string;
  lastTxDate: string | null;
  activeShift: {
    id: string;
    cashier: string;
    startTime: string;
  } | null;
  metrics: BranchMonitorMetrics;
  recentTransactions: StoredTransaction[];
  branchInventory: BranchInventoryRecord[];
  checksumSha256: string;
}

export interface BranchMonitorEntry {
  branchId: string;
  branchName: string;
  syncedAt: string;
  lastTxDate: string | null;
  cashierName: string;
  activeShift: BranchSyncSnapshot['activeShift'];
  metrics: BranchMonitorMetrics;
  checksumValid: boolean;
  driveFileId: string;
  staleMinutes: number;
  recentTransactions?: StoredTransaction[];
}

export interface PacedSyncProgress {
  phase: 'settling' | 'syncing_batches' | 'uploading_snapshot' | 'completed' | 'paused';
  branchId: string;
  branchName: string;
  currentBatch: number;
  totalBatches: number;
  processedItems: number;
  totalItems: number;
  message: string;
}

export interface PacedSyncResult {
  ok: boolean;
  skippedReason?: 'OFFLINE' | 'NO_TOKEN' | 'INVALID_BRANCH' | 'ALREADY_RUNNING';
  errorCode?: string;
  errorMessage?: string;
  batchesProcessed: number;
  itemsMarkedSynced: number;
  pulledTransactions?: number;
  pulledInventory?: number;
  mergedRemote?: boolean;
  syncedTransactionIds?: string[];
  syncedLedgerIds?: string[];
  snapshotUploaded: boolean;
  driveFileId?: string;
  backupFileId?: string;
  spreadsheetFileId?: string | null;
  syncedAt?: string;
}

function escapeQueryVal(val: string): string {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function syncDriveFetch(
  url: string,
  accessToken: string,
  init: RequestInit = {},
  options?: DriveClientOptions
): Promise<Response> {
  if (!accessToken || !accessToken.trim()) {
    markGoogleTokenInvalid('expired');
    throw new DriveApiError('AUTH_EXPIRED', 401, 'Token Google Drive tidak aktif atau kedaluwarsa.');
  }
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init.headers ?? {}),
      },
    });
  } catch (err) {
    throw new DriveApiError(
      'NETWORK',
      0,
      `Koneksi Google Drive terputus: ${err instanceof Error ? err.message : 'jaringan bermasalah'}`
    );
  }
  if (res.status === 401) {
    markGoogleTokenInvalid('expired');
    throw new DriveApiError('AUTH_EXPIRED', 401, 'Sesi Google Drive kedaluwarsa.');
  }
  if (res.status === 403) {
    markGoogleTokenInvalid('revoked');
    throw new DriveApiError('AUTH_REVOKED', 403, 'Izin Google Drive dicabut.');
  }
  if (!res.ok) {
    throw new DriveApiError('API_ERROR', res.status, `Drive API error HTTP ${res.status}`);
  }
  return res;
}

/**
 * Pure helper: splits queued offline records into small paced batches so offline-to-online
 * sync never freezes the UI thread or floods Drive API quotas.
 */
export function computePacedSyncBatches<T>(items: readonly T[], chunkSize = 5): T[][] {
  const safeSize = Math.max(1, Math.min(50, Math.floor(chunkSize) || 5));
  if (!items || items.length === 0) return [];
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    batches.push(items.slice(i, i + safeSize));
  }
  return batches;
}

export function computeSyncRetryDelayMs(attemptCount: number, baseMs = 2000): number {
  const exp = Math.min(6, Math.max(0, Math.floor(attemptCount)));
  return Math.min(120_000, baseMs * Math.pow(2, exp));
}

/**
 * Builds a deterministic, SHA-256 checksummed branch telemetry & inventory snapshot
 * strictly scoped to a single registered permanent `branch_id`.
 */
export async function buildBranchSyncSnapshot(
  db: DatabaseAdapter,
  options: {
    branchId: string;
    deviceId: string;
    nowIso?: string;
  }
): Promise<BranchSyncSnapshot> {
  await db.open();
  const stores = await db.getAll<StoreBranch>('stores');
  const branchCheck = validateRegisteredBranchId(options.branchId, stores);
  if (!branchCheck.ok) {
    throw new Error(`${branchCheck.code}: ${branchCheck.message}`);
  }
  const branchId = branchCheck.branchId;
  const store = stores.find((s) => getStoreBranchId(s) === branchId);
  const branchName = store?.name ?? branchId;
  const syncedAt = options.nowIso ?? new Date().toISOString();
  const todayPrefix = syncedAt.slice(0, 10);

  const [txAll, invAll, shiftsAll, pendingAll] = await Promise.all([
    db.getAll<StoredTransaction>('transactions'),
    db.getBranchInventory({ branchId }),
    db.getAll<StoredShift>('shift'),
    db.getAll<PendingUploadRecord>('pending_uploads'),
  ]);

  const branchTxs = txAll
    .filter((t) => (t.branch_id || t.storeId) === branchId)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));

  const validTxs = branchTxs.filter((t) => t.status !== 'cancelled');
  const todayTxs = validTxs.filter((t) => String(t.date || '').startsWith(todayPrefix));

  const totalRevenue = validTxs.reduce((sum, t) => sum + (Number(t.total) || 0), 0);
  const todayRevenue = todayTxs.reduce((sum, t) => sum + (Number(t.total) || 0), 0);

  const branchPending = pendingAll.filter((p) => (p.branch_id || p.storeId) === branchId);
  const branchShifts = shiftsAll.filter((sh) => (sh.branch_id || sh.storeId) === branchId);
  const activeShiftRow = branchShifts.find((sh) => !sh.endTime) ?? null;

  let lowStockCount = 0;
  let outOfStockCount = 0;
  for (const inv of invAll) {
    if (inv.quantity === null || inv.quantity === undefined) continue;
    if (inv.quantity <= 0) outOfStockCount++;
    else if (inv.quantity <= 5) lowStockCount++;
  }

  const bodyWithoutChecksum = {
    format: 'nusapos-branch-sync' as const,
    formatVersion: 1 as const,
    branchId,
    branchName,
    deviceId: options.deviceId,
    cashierName: store?.cashierName ?? 'Kasir',
    syncedAt,
    lastTxDate: branchTxs[0]?.date ?? null,
    activeShift: activeShiftRow
      ? {
          id: String(activeShiftRow.id),
          cashier: activeShiftRow.cashier || store?.cashierName || 'Kasir',
          startTime: activeShiftRow.startTime,
        }
      : null,
    metrics: {
      totalTransactions: validTxs.length,
      todayTransactions: todayTxs.length,
      totalRevenue,
      todayRevenue,
      pendingQueueCount: branchPending.length,
      productCount: invAll.length,
      lowStockCount,
      outOfStockCount,
    },
    recentTransactions: branchTxs.slice(0, 50),
    branchInventory: invAll,
  };

  const checksumSha256 = await computeSha256Hex(stableStringify(bodyWithoutChecksum));
  return {
    ...bodyWithoutChecksum,
    checksumSha256,
  };
}

export async function verifyBranchSyncSnapshotChecksum(
  snapshot: Partial<BranchSyncSnapshot>
): Promise<boolean> {
  if (!snapshot || snapshot.format !== 'nusapos-branch-sync' || !snapshot.checksumSha256) {
    return false;
  }
  const { checksumSha256, ...rest } = snapshot;
  const computed = await computeSha256Hex(stableStringify(rest));
  return computed.toLowerCase() === String(checksumSha256).toLowerCase();
}

export async function ensureBranchSyncFolder(
  accessToken: string,
  rootFolderId: string,
  options?: DriveClientOptions
): Promise<string> {
  const safeParent = escapeQueryVal(rootFolderId);
  const q = `mimeType='${FOLDER_MIME}' and name='branch_sync' and '${safeParent}' in parents and trashed=false`;
  const searchRes = await syncDriveFetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`,
    accessToken,
    { method: 'GET' },
    options
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    return searchData.files[0].id;
  }

  const createRes = await syncDriveFetch(
    `${DRIVE_API_BASE}/files?fields=id,name`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'branch_sync',
        mimeType: FOLDER_MIME,
        parents: [rootFolderId],
        appProperties: {
          nusaposSyncFolder: 'true',
          app: 'NUSAPOS',
        },
      }),
    },
    options
  );
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

export async function upsertBranchSyncSnapshotToDrive(
  accessToken: string,
  syncFolderId: string,
  snapshot: BranchSyncSnapshot,
  options?: DriveClientOptions
): Promise<{ id: string; name: string }> {
  const safeBranch = snapshot.branchId.replace(/[^A-Za-z0-9_-]/g, '_');
  const fileName = `branch_sync_${safeBranch}.json`;
  const safeName = escapeQueryVal(fileName);
  const safeParent = escapeQueryVal(syncFolderId);

  const searchQ = `name='${safeName}' and '${safeParent}' in parents and trashed=false`;
  const searchRes = await syncDriveFetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(searchQ)}&fields=files(id,name)&pageSize=3`,
    accessToken,
    { method: 'GET' },
    options
  );
  const found = ((await searchRes.json()) as { files?: Array<{ id: string }> }).files ?? [];
  const existingId = found[0]?.id ?? null;

  const boundary = `nusapos_sync_${Date.now().toString(36)}`;
  const metadata: Record<string, unknown> = {
    name: fileName,
    mimeType: 'application/json',
    appProperties: {
      nusaposBranchSync: 'true',
      branchId: snapshot.branchId,
      branchName: snapshot.branchName.slice(0, 60),
      syncedAt: snapshot.syncedAt,
      checksumSha256: snapshot.checksumSha256,
    },
  };
  if (!existingId) {
    metadata.parents = [syncFolderId];
  }

  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(snapshot),
    `--${boundary}--`,
  ].join('\r\n');

  const endpoint = existingId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name`;

  const uploadRes = await syncDriveFetch(
    endpoint,
    accessToken,
    {
      method: existingId ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
    options
  );
  return (await uploadRes.json()) as { id: string; name: string };
}

let activePacedSyncInFlight = false;

async function finalizeSyncedBranchRecords(
  db: DatabaseAdapter,
  branchId: string,
  syncedTxIds: readonly string[],
  syncedLedgerIds: readonly string[]
): Promise<number> {
  let markedCount = 0;
  if (syncedTxIds.length > 0) {
    const txSet = new Set(syncedTxIds);
    const txAll = await db.getAll<StoredTransaction>('transactions');
    for (const tx of txAll) {
      if (txSet.has(tx.id) && !tx.synced) {
        await db.put('transactions', { ...tx, synced: true });
        markedCount++;
      } else if (txSet.has(tx.id)) {
        markedCount++;
      }
    }
  }
  if (syncedLedgerIds.length > 0) {
    const ledgerSet = new Set(syncedLedgerIds);
    const ledgerAll = await db.getAll<StockLedgerEntry>('stock_ledger');
    for (const entry of ledgerAll) {
      if (ledgerSet.has(entry.id) && !entry.synced) {
        await db.put('stock_ledger', { ...entry, synced: true });
        markedCount++;
      } else if (ledgerSet.has(entry.id)) {
        markedCount++;
      }
    }
  }

  try {
    const pendingAll = await db.getAll<PendingUploadRecord>('pending_uploads');
    for (const op of pendingAll) {
      const opBranch = op.branch_id || op.storeId;
      const belongsToBranch =
        opBranch === branchId ||
        !opBranch ||
        op.type === 'store' ||
        op.type === 'product' ||
        op.type === 'setting' ||
        op.type === 'settings';
      if (belongsToBranch && op.id) {
        await db.delete('pending_uploads', op.id);
      }
    }
  } catch {
    // Non-fatal pending cleanup
  }

  return markedCount;
}

/**
 * Executes an incremental, throttled offline-to-online sync to Google Drive.
 * Processes queued records in small chunks with pacing delays so low-end Android devices
 * and WebViews NEVER freeze ("agar tidak macet") when connectivity returns after offline work.
 */
export async function runPacedDriveSyncQueue(
  db: DatabaseAdapter,
  accessToken: string | null,
  options: {
    branchId: string;
    deviceId: string;
    chunkSize?: number;
    paceDelayMs?: number;
    settleDelayMs?: number;
    isOnline?: boolean;
    deferPendingDrain?: boolean;
    onProgress?: (progress: PacedSyncProgress) => void;
    driveOptions?: DriveClientOptions;
  }
): Promise<PacedSyncResult> {
  if (options.isOnline === false || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return {
      ok: false,
      skippedReason: 'OFFLINE',
      batchesProcessed: 0,
      itemsMarkedSynced: 0,
      snapshotUploaded: false,
    };
  }
  if (!accessToken || !accessToken.trim()) {
    return {
      ok: false,
      skippedReason: 'NO_TOKEN',
      batchesProcessed: 0,
      itemsMarkedSynced: 0,
      snapshotUploaded: false,
    };
  }
  if (activePacedSyncInFlight) {
    return {
      ok: false,
      skippedReason: 'ALREADY_RUNNING',
      batchesProcessed: 0,
      itemsMarkedSynced: 0,
      snapshotUploaded: false,
    };
  }

  activePacedSyncInFlight = true;
  try {
    await db.open();
    const stores = await db.getAll<StoreBranch>('stores');
    const branchCheck = validateRegisteredBranchId(options.branchId, stores);
    if (!branchCheck.ok) {
      return {
        ok: false,
        skippedReason: 'INVALID_BRANCH',
        errorCode: branchCheck.code,
        errorMessage: branchCheck.message,
        batchesProcessed: 0,
        itemsMarkedSynced: 0,
        snapshotUploaded: false,
      };
    }

    const branchId = branchCheck.branchId;
    const branchName = stores.find((s) => getStoreBranchId(s) === branchId)?.name ?? branchId;
    const settleDelayMs = options.settleDelayMs ?? 1200;
    const paceDelayMs = options.paceDelayMs ?? 1200;
    const chunkSize = options.chunkSize ?? 5;
    const deferDrain = Boolean(options.deferPendingDrain);

    if (settleDelayMs > 0) {
      options.onProgress?.({
        phase: 'settling',
        branchId,
        branchName,
        currentBatch: 0,
        totalBatches: 0,
        processedItems: 0,
        totalItems: 0,
        message: `Menstabilkan koneksi sebelum sinkronisasi Drive (${branchName})...`,
      });
      await sleepMs(settleDelayMs);
    }

    // Gather unsynced transactions & stock ledger for this branch ONLY
    const [txAll, ledgerAll] = await Promise.all([
      db.getAll<StoredTransaction>('transactions'),
      db.getAll<StockLedgerEntry>('stock_ledger'),
    ]);

    const unsyncedTxs = txAll.filter(
      (t) => (t.branch_id || t.storeId) === branchId && !t.synced
    );
    const unsyncedLedger = ledgerAll.filter(
      (l) => (l.branch_id || l.storeId) === branchId && !l.synced
    );

    type QueuedItem =
      | { kind: 'tx'; record: StoredTransaction }
      | { kind: 'ledger'; record: StockLedgerEntry };

    const queue: QueuedItem[] = [
      ...unsyncedTxs.map((record) => ({ kind: 'tx' as const, record })),
      ...unsyncedLedger.map((record) => ({ kind: 'ledger' as const, record })),
    ];

    const batches = computePacedSyncBatches(queue, chunkSize);
    let processedItems = 0;
    const syncedTxIds: string[] = [];
    const syncedLedgerIds: string[] = [];

    // Upload snapshot folder once before marking batches synced
    const rootId = await ensureNusaPosRootFolder(accessToken, 'NUSAPOS_Backups', options.driveOptions);
    const syncFolderId = await ensureBranchSyncFolder(accessToken, rootId, options.driveOptions);

    for (let i = 0; i < batches.length; i++) {
      // Stop immediately if device drops offline mid-sync so local state remains safe
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        options.onProgress?.({
          phase: 'paused',
          branchId,
          branchName,
          currentBatch: i,
          totalBatches: batches.length,
          processedItems,
          totalItems: queue.length,
          message: 'Koneksi terputus — sinkronisasi dijeda aman.',
        });
        return {
          ok: false,
          errorCode: 'NETWORK',
          errorMessage: 'Koneksi terputus di tengah sinkronisasi bertahap.',
          batchesProcessed: i,
          itemsMarkedSynced: deferDrain ? 0 : processedItems,
          syncedTransactionIds: deferDrain ? [] : syncedTxIds,
          syncedLedgerIds: deferDrain ? [] : syncedLedgerIds,
          snapshotUploaded: false,
        };
      }

      const batch = batches[i];
      for (const item of batch) {
        if (item.kind === 'tx') {
          if (!deferDrain) {
            await db.put('transactions', { ...item.record, synced: true });
          }
          syncedTxIds.push(item.record.id);
        } else {
          if (!deferDrain) {
            await db.put('stock_ledger', { ...item.record, synced: true });
          }
          syncedLedgerIds.push(item.record.id);
        }
        processedItems++;
      }

      options.onProgress?.({
        phase: 'syncing_batches',
        branchId,
        branchName,
        currentBatch: i + 1,
        totalBatches: batches.length,
        processedItems,
        totalItems: queue.length,
        message: `Menyinkronkan data cabang ${branchName} secara bertahap (${i + 1}/${batches.length})...`,
      });

      if (i < batches.length - 1 && paceDelayMs > 0) {
        await sleepMs(paceDelayMs);
      }
    }

    // Upload branch snapshot to Google Drive
    options.onProgress?.({
      phase: 'uploading_snapshot',
      branchId,
      branchName,
      currentBatch: batches.length,
      totalBatches: batches.length,
      processedItems,
      totalItems: queue.length,
      message: `Mengirim ringkasan cabang ${branchName} ke Google Drive...`,
    });

    const snapshot = await buildBranchSyncSnapshot(db, {
      branchId,
      deviceId: options.deviceId,
    });
    const uploaded = await upsertBranchSyncSnapshotToDrive(
      accessToken,
      syncFolderId,
      snapshot,
      options.driveOptions
    );

    if (!deferDrain) {
      await finalizeSyncedBranchRecords(db, branchId, [], []);
    }

    options.onProgress?.({
      phase: 'completed',
      branchId,
      branchName,
      currentBatch: batches.length,
      totalBatches: batches.length,
      processedItems,
      totalItems: queue.length,
      message: deferDrain
        ? `Ringkasan cabang ${branchName} terkirim — memperbarui backup & Spreadsheet...`
        : `Sinkronisasi Google Drive cabang ${branchName} selesai.`,
    });

    return {
      ok: true,
      batchesProcessed: batches.length,
      itemsMarkedSynced: processedItems,
      syncedTransactionIds: syncedTxIds,
      syncedLedgerIds,
      snapshotUploaded: true,
      driveFileId: uploaded.id,
      syncedAt: snapshot.syncedAt,
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: err instanceof DriveApiError ? err.code : 'SYNC_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Sinkronisasi Google Drive gagal.',
      batchesProcessed: 0,
      itemsMarkedSynced: 0,
      syncedTransactionIds: [],
      syncedLedgerIds: [],
      snapshotUploaded: false,
    };
  } finally {
    activePacedSyncInFlight = false;
  }
}

let activeUnifiedSyncPromise: Promise<PacedSyncResult> | null = null;
let pendingUnifiedSyncRequest: {
  db: DatabaseAdapter;
  options: Parameters<typeof syncBranchNowToGoogleDrive>[1];
} | null = null;

/**
 * Unified live Google Drive sync orchestrator:
 * 1. Recovers active token (in-memory or silent Android Play Services sign-in, or interactive if requested)
 * 2. Pulls & merges remote transactions/inventory before pushing
 * 3. Uploads branch sync telemetry (`branch_sync_*.json`)
 * 4. Updates the canonical live Drive JSON backup + Google Sheets spreadsheet (`NUSAPOS_Laporan_...`)
 * 5. Only AFTER backup & Spreadsheet succeed, marks transactions/stock_ledger `synced: true`,
 *    drains `pending_uploads`, and clears `drive_full_backup_pending`.
 */
export async function syncBranchNowToGoogleDrive(
  db: DatabaseAdapter,
  options: {
    branchId: string;
    deviceId: string;
    role: NusaPosUserRole;
    accessToken?: string | null;
    allowInteractiveAuth?: boolean;
    includeSpreadsheetAndBackup?: boolean;
    skipSpreadsheet?: boolean;
    fast?: boolean;
    mergeRemoteBeforeUpload?: boolean;
    chunkSize?: number;
    paceDelayMs?: number;
    settleDelayMs?: number;
    isOnline?: boolean;
    onProgress?: (progress: PacedSyncProgress) => void;
    driveOptions?: DriveClientOptions;
  }
): Promise<PacedSyncResult> {
  if (options.isOnline === false || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return {
      ok: false,
      skippedReason: 'OFFLINE',
      errorMessage: 'Perangkat sedang offline. Data aman di lokal dan akan disinkronkan saat online.',
      batchesProcessed: 0,
      itemsMarkedSynced: 0,
      syncedTransactionIds: [],
      syncedLedgerIds: [],
      snapshotUploaded: false,
    };
  }

  if (activeUnifiedSyncPromise) {
    const prevSkipSheet = pendingUnifiedSyncRequest?.options.skipSpreadsheet;
    pendingUnifiedSyncRequest = {
      db,
      options: {
        ...options,
        skipSpreadsheet:
          prevSkipSheet === false || options.skipSpreadsheet === false
            ? false
            : options.skipSpreadsheet,
      },
    };
    return activeUnifiedSyncPromise.then(async (prevResult) => {
      const queued = pendingUnifiedSyncRequest;
      if (queued && !activeUnifiedSyncPromise) {
        pendingUnifiedSyncRequest = null;
        return syncBranchNowToGoogleDrive(queued.db, queued.options);
      }
      return prevResult;
    });
  }

  activeUnifiedSyncPromise = (async (): Promise<PacedSyncResult> => {
    try {
      await db.open();
      const linkState = await getGoogleDriveLinkState(db);
      const token =
        options.accessToken?.trim() ||
        (await ensureActiveDriveToken({
          emailHint: linkState.googleEmail,
          allowInteractive: Boolean(options.allowInteractiveAuth),
        }));

      if (!token) {
        return {
          ok: false,
          skippedReason: 'NO_TOKEN',
          errorMessage: linkState.googleEmail
            ? 'Sesi izin Google Drive kedaluwarsa. Klik "Hubungkan Kembali" di Pengaturan Google Drive.'
            : 'Akun Google Drive belum terhubung di perangkat ini.',
          batchesProcessed: 0,
          itemsMarkedSynced: 0,
          syncedTransactionIds: [],
          syncedLedgerIds: [],
          snapshotUploaded: false,
        };
      }

      const shouldUploadFullBackupAndSheet = options.includeSpreadsheetAndBackup !== false;
      if (shouldUploadFullBackupAndSheet) {
        await db.put('sync_state', {
          key: DRIVE_FULL_BACKUP_PENDING_KEY,
          value: {
            pending: true,
            branchId: options.branchId,
            updatedAt: Date.now(),
          },
        });
      }

      // 1. Pull & merge-dedupe remote transactions/inventory from Drive BEFORE pushing,
      //    so concurrent cashiers/devices NEVER overwrite each other's transactions or stock.
      let pulledTransactions = 0;
      let pulledInventory = 0;
      let mergedRemote = false;
      if (options.mergeRemoteBeforeUpload !== false) {
        const pullRes = await pullAndMergeLatestFromDrive(db, token, {
          role: options.role,
          branchId: options.branchId,
          preserveCurrentBranch: true,
          driveOptions: options.driveOptions,
        });
        pulledTransactions = pullRes.mergedTransactions;
        pulledInventory = pullRes.mergedInventory;
        mergedRemote = Boolean(pullRes.merged);
      }

      // 1b. Sync pending WebP menu images & download missing/updated remote WebP thumbnails
      await syncMenuImagesWithGoogleDrive(db, token, options.driveOptions).catch((err) => {
        console.warn('[DriveSync] Menu image sync warning:', err);
      });

      // 2. Push local unsynced batches + branch telemetry snapshot
      //    (In fast Admin stock-push mode, skip redundant branch_sync telemetry upload to prioritize instant branch live JSON fan-out)
      const skipTelemetryUpload = Boolean(options.fast && options.role === 'admin' && shouldUploadFullBackupAndSheet);
      const pacedRes: PacedSyncResult = skipTelemetryUpload
        ? {
            ok: true,
            batchesProcessed: 0,
            itemsMarkedSynced: 0,
            syncedTransactionIds: [],
            syncedLedgerIds: [],
            snapshotUploaded: false,
          }
        : await runPacedDriveSyncQueue(db, token, {
            branchId: options.branchId,
            deviceId: options.deviceId,
            chunkSize: options.chunkSize ?? 5,
            paceDelayMs: options.paceDelayMs ?? 350,
            settleDelayMs: options.settleDelayMs ?? 250,
            isOnline: options.isOnline,
            deferPendingDrain: shouldUploadFullBackupAndSheet,
            onProgress: options.onProgress,
            driveOptions: options.driveOptions,
          });

      if (!pacedRes.ok) {
        if (pacedRes.errorCode === 'AUTH_EXPIRED' || pacedRes.errorCode === 'AUTH_REVOKED') {
          await updateGoogleDriveLinkStatus(
            db,
            pacedRes.errorCode === 'AUTH_REVOKED' ? 'revoked' : 'expired',
            pacedRes.errorMessage ?? null
          ).catch(() => {});
        }
        return {
          ...pacedRes,
          pulledTransactions,
          pulledInventory,
          mergedRemote,
        };
      }

      let backupFileId: string | undefined;
      let spreadsheetFileId: string | null = null;

      if (shouldUploadFullBackupAndSheet) {
        const profile = getInMemoryGoogleProfile();
        const backupRes = await performBackupToGoogleDrive(db, token, {
          branchId: options.branchId,
          scope: options.role === 'admin' ? 'full_database' : 'branch',
          reason: 'auto_sync',
          createdByRole: options.role,
          createdByGoogleEmail: profile?.email ?? linkState.googleEmail ?? null,
          upsertLive: true,
          skipSpreadsheet: Boolean(options.skipSpreadsheet),
          driveOptions: options.driveOptions,
        });
        backupFileId = backupRes.driveFile.id;
        spreadsheetFileId = backupRes.spreadsheetFile?.id ?? null;

        if (isNativeCapacitor() && backupRes.pkg) {
          void saveBackupPackageToDeviceStorage(backupRes.pkg, { liveUpsert: true }).catch(() => {});
        }

        // 3. Only now that live backup JSON + Google Sheets are safely uploaded,
        //    mark transactions/ledger synced, drain pending_uploads, and clear retry flag.
        await finalizeSyncedBranchRecords(
          db,
          options.branchId,
          pacedRes.syncedTransactionIds ?? [],
          pacedRes.syncedLedgerIds ?? []
        );
        await db.delete('sync_state', DRIVE_FULL_BACKUP_PENDING_KEY).catch(() => {});
      }

      return {
        ...pacedRes,
        pulledTransactions,
        pulledInventory,
        mergedRemote,
        backupFileId,
        spreadsheetFileId,
      };
    } catch (err) {
      if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
        await updateGoogleDriveLinkStatus(
          db,
          err.code === 'AUTH_REVOKED' ? 'revoked' : 'expired',
          err.message
        ).catch(() => {});
      }
      return {
        ok: false,
        errorCode: err instanceof DriveApiError ? err.code : 'SYNC_ERROR',
        errorMessage: err instanceof Error ? err.message : 'Sinkronisasi Google Drive gagal.',
        batchesProcessed: 0,
        itemsMarkedSynced: 0,
        syncedTransactionIds: [],
        syncedLedgerIds: [],
        snapshotUploaded: false,
      };
    } finally {
      activeUnifiedSyncPromise = null;
    }
  })();

  return activeUnifiedSyncPromise;
}

/**
 * Pulls the latest branch transactions & inventory updates from Google Drive when switching
 * branches or logging into an active branch from another device. Never blocks on auth errors
 * or offline state.
 */
export async function pullBranchUpdatesFromGoogleDrive(
  db: DatabaseAdapter,
  options: {
    branchId: string | null;
    role: NusaPosUserRole;
    accessToken?: string | null;
    isOnline?: boolean;
    driveOptions?: DriveClientOptions;
  }
): Promise<DrivePullMergeResult> {
  if (options.isOnline === false || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return {
      ok: false,
      merged: false,
      skippedReason: 'NETWORK',
      backupFileIds: [],
      mergedTransactions: 0,
      mergedInventory: 0,
      errorMessage: 'Perangkat sedang offline.',
    };
  }
  await db.open();
  const linkState = await getGoogleDriveLinkState(db);
  const token =
    options.accessToken?.trim() ||
    (await ensureActiveDriveToken({
      emailHint: linkState.googleEmail,
      allowInteractive: false,
    }).catch(() => null));

  if (!token) {
    return {
      ok: false,
      merged: false,
      skippedReason: 'NO_BACKUPS',
      backupFileIds: [],
      mergedTransactions: 0,
      mergedInventory: 0,
      errorMessage: 'Sesi Google Drive belum aktif.',
    };
  }

  try {
    const pullRes = await pullAndMergeLatestFromDrive(db, token, {
      role: options.role,
      branchId: options.branchId,
      preserveCurrentBranch: true,
      driveOptions: options.driveOptions,
    });
    if (pullRes.ok) {
      await syncMenuImagesWithGoogleDrive(db, token, options.driveOptions).catch((err) => {
        console.warn('[DrivePull] Menu image sync warning:', err);
      });
    }
    return pullRes;
  } catch (err) {
    if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
      await updateGoogleDriveLinkStatus(
        db,
        err.code === 'AUTH_REVOKED' ? 'revoked' : 'expired',
        err.message
      ).catch(() => {});
      return {
        ok: false,
        merged: false,
        skippedReason: err.code,
        backupFileIds: [],
        mergedTransactions: 0,
        mergedInventory: 0,
        errorMessage: err.message,
      };
    }
    return {
      ok: false,
      merged: false,
      skippedReason: 'NETWORK',
      backupFileIds: [],
      mergedTransactions: 0,
      mergedInventory: 0,
      errorMessage: err instanceof Error ? err.message : 'Gagal menarik data terbaru dari Drive.',
    };
  }
}

/**
 * Fetches all branch sync snapshots from `NUSAPOS_Backups/branch_sync/` so Admin can
 * monitor multi-branch sales, active shifts, and stock status via Google Drive when online.
 * Strictly blocked for non-Admin roles (Cashier cannot inspect other branches).
 */
export async function fetchAllBranchMonitorSnapshotsFromDrive(
  accessToken: string,
  actorRole: NusaPosUserRole,
  options?: {
    paceDelayMs?: number;
    driveOptions?: DriveClientOptions;
  }
): Promise<BranchMonitorEntry[]> {
  if (actorRole !== 'admin') {
    throw new Error('BRANCH_ACCESS_DENIED: Hanya Admin yang dapat memantau seluruh cabang dari Google Drive.');
  }

  const rootId = await ensureNusaPosRootFolder(accessToken, 'NUSAPOS_Backups', options?.driveOptions);
  const syncFolderId = await ensureBranchSyncFolder(accessToken, rootId, options?.driveOptions);
  const safeParent = escapeQueryVal(syncFolderId);

  const q = `'${safeParent}' in parents and trashed=false and mimeType='application/json'`;
  const listRes = await syncDriveFetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&orderBy=modifiedTime desc&pageSize=100&fields=files(id,name,modifiedTime,appProperties)`,
    accessToken,
    { method: 'GET' },
    options?.driveOptions
  );
  const files = ((await listRes.json()) as { files?: Array<{ id: string; name: string }> }).files ?? [];

  const paceDelayMs = options?.paceDelayMs ?? 200;
  const entries: BranchMonitorEntry[] = [];
  const nowMs = Date.now();

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const dlRes = await syncDriveFetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(f.id)}?alt=media`,
      accessToken,
      { method: 'GET' },
      options?.driveOptions
    );
    const parsed = (await dlRes.json()) as Partial<BranchSyncSnapshot>;
    if (parsed.format !== 'nusapos-branch-sync' || !parsed.branchId) continue;
    const checksumValid = await verifyBranchSyncSnapshotChecksum(parsed);
    const syncedMs = Date.parse(parsed.syncedAt || '');
    const staleMinutes = Number.isFinite(syncedMs)
      ? Math.max(0, Math.round((nowMs - syncedMs) / 60000))
      : 0;

    entries.push({
      branchId: parsed.branchId,
      branchName: parsed.branchName || parsed.branchId,
      syncedAt: parsed.syncedAt || '',
      lastTxDate: parsed.lastTxDate ?? null,
      cashierName: parsed.cashierName || 'Kasir',
      activeShift: parsed.activeShift ?? null,
      metrics: parsed.metrics ?? {
        totalTransactions: 0,
        todayTransactions: 0,
        totalRevenue: 0,
        todayRevenue: 0,
        pendingQueueCount: 0,
        productCount: 0,
        lowStockCount: 0,
        outOfStockCount: 0,
      },
      checksumValid,
      driveFileId: f.id,
      staleMinutes,
      recentTransactions: Array.isArray(parsed.recentTransactions) ? parsed.recentTransactions : [],
    });

    if (i < files.length - 1 && paceDelayMs > 0) {
      await sleepMs(paceDelayMs);
    }
  }

  return entries.sort((a, b) => a.branchName.localeCompare(b.branchName));
}
