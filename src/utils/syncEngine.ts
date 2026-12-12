import type {
  PendingOperation,
  Product,
  StockConflict,
  SyncTimestamps,
} from '../types/pos';

const LOCK_NAME = 'nusapos_sync_mutex_v2';
const CHANNEL_NAME = 'nusapos_multi_tab_channel';

let inMemoryLocked = false;

/**
 * Executes an async critical section under an exclusive cross-tab Web Lock (if available)
 * plus an in-memory mutex fallback so two tabs or rapid button taps never race on sync/stock.
 */
export async function withExclusiveLock<T>(fn: () => Promise<T>): Promise<T> {
  const navLocks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (navLocks && typeof navLocks.request === 'function') {
    return navLocks.request(LOCK_NAME, { mode: 'exclusive' }, async () => {
      return await fn();
    });
  }

  while (inMemoryLocked) {
    await new Promise((r) => setTimeout(r, 30));
  }
  inMemoryLocked = true;
  try {
    return await fn();
  } finally {
    inMemoryLocked = false;
  }
}

export function broadcastStateChange(type: string, payload?: unknown) {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(CHANNEL_NAME);
    ch.postMessage({ type, payload, ts: Date.now() });
    ch.close();
  } catch {
    // Ignore unsupported environments
  }
}

export function subscribeMultiTabSync(
  onRemoteChange: (type: string, payload?: unknown) => void
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  try {
    const ch = new BroadcastChannel(CHANNEL_NAME);
    ch.onmessage = (e) => {
      if (e.data?.type) onRemoteChange(e.data.type, e.data.payload);
    };
    return () => ch.close();
  } catch {
    return () => {};
  }
}

export interface SyncAuthContext {
  sessionToken?: string | null;
  deviceId?: string;
}

export async function postToAppsScript<T = Record<string, unknown>>(
  apiUrl: string,
  action: string,
  payload: unknown,
  timeoutMs = 15000,
  auth?: SyncAuthContext
): Promise<{
  success: boolean;
  data?: T;
  message?: string;
  code?: string;
  conflicts?: StockConflict[];
  duplicate?: boolean;
}> {
  if (!apiUrl) {
    return { success: false, message: 'URL Google Apps Script belum diisi.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const enrichedPayload =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? {
          ...(payload as Record<string, unknown>),
          ...(auth?.sessionToken ? { sessionToken: auth.sessionToken } : {}),
          ...(auth?.deviceId ? { deviceId: auth.deviceId } : {}),
        }
      : payload;

  try {
    // Use text/plain to avoid CORS preflight failures with Google Apps Script Web Apps
    const res = await fetch(apiUrl, {
      method: 'POST',
      redirect: 'follow',
      credentials: 'omit',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify({
        action,
        ...(auth?.sessionToken ? { sessionToken: auth.sessionToken } : {}),
        payload: enrichedPayload,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const rawText = await res.text();
    if (!res.ok) {
      return { success: false, message: `HTTP ${res.status}` };
    }
    try {
      return JSON.parse(rawText);
    } catch {
      return { success: false, message: 'Respon server bukan JSON valid' };
    }
  } catch (err: unknown) {
    clearTimeout(timer);
    const msg =
      err instanceof DOMException && err.name === 'AbortError'
        ? 'Koneksi ke Google Sheets timeout.'
        : err instanceof Error
        ? err.message
        : 'Gagal menghubungi server.';
    return { success: false, message: msg };
  }
}

export interface BatchSyncOutcome {
  uploadedCount: number;
  remainingCount: number;
  conflicts: StockConflict[];
  freshProducts?: Product[];
  error?: string;
  code?: string;
}

export interface PendingQueueAdapter {
  getAllPending: () => Promise<PendingOperation[]>;
  markProcessed: (op: PendingOperation) => Promise<void>;
}

/**
 * Serialized, idempotent batch uploader under exclusive cross-tab lock.
 * Sends pending operations in chronological order so external Apps Script
 * applies sales & camera restock deltas cleanly without race conditions.
 */
export async function flushPendingQueue(
  apiUrl: string,
  branch: string,
  adapter: PendingQueueAdapter,
  batchSize = 15,
  auth?: SyncAuthContext
): Promise<BatchSyncOutcome> {
  if (!apiUrl || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    const pending = await adapter.getAllPending();
    return { uploadedCount: 0, remainingCount: pending.length, conflicts: [] };
  }

  return withExclusiveLock(async () => {
    const allPending = await adapter.getAllPending();
    allPending.sort((a, b) => a.createdAt - b.createdAt);

    if (allPending.length === 0) {
      return { uploadedCount: 0, remainingCount: 0, conflicts: [] };
    }

    const batch = allPending.slice(0, batchSize);
    const result = await postToAppsScript<{
      processedOpIds?: string[];
      conflicts?: StockConflict[];
      products?: Product[];
    }>(
      apiUrl,
      'uploadPending',
      {
        branch,
        operations: batch,
        data: batch,
      },
      15000,
      auth
    );

    if (!result.success) {
      return {
        uploadedCount: 0,
        remainingCount: allPending.length,
        conflicts: result.conflicts || [],
        error: result.message || 'Gagal sinkronisasi batch',
        code: result.code,
      };
    }

    const processedSet = new Set(result.data?.processedOpIds || batch.map((b) => b.opId));
    for (const op of batch) {
      if (processedSet.has(op.opId)) {
        await adapter.markProcessed(op);
      }
    }

    const remaining = await adapter.getAllPending();
    broadcastStateChange('sync_completed');

    return {
      uploadedCount: processedSet.size,
      remainingCount: remaining.length,
      conflicts: result.data?.conflicts || result.conflicts || [],
      freshProducts: result.data?.products,
    };
  });
}

export async function pullServerDelta(
  apiUrl: string,
  branch: string,
  timestamps: SyncTimestamps,
  auth?: SyncAuthContext
) {
  return postToAppsScript<{
    products?: Product[];
    customers?: unknown[];
    vouchers?: unknown[];
    stores?: unknown[];
    transactions?: unknown[];
    settings?: Record<string, unknown>;
    activeTerminals?: Array<{ terminalId: string; cashier: string; branch: string; lastSeen: string }>;
    serverTime?: number;
  }>(apiUrl, 'getChanges', { branch, timestamps }, 15000, auth);
}
