import type {
  BranchInventoryRecord,
  BranchMigrationOptions,
  BranchMigrationReport,
  BranchMigrationSnapshot,
  GlobalProductMigrationItem,
  GlobalProductMigrationPolicy,
  GlobalProductsMigrationSummary,
  StockConflict,
  StockLedgerEntry,
  StoreBranch,
  UnmappedMigrationRecord,
} from '../types/pos';
import {
  buildBranchInventoryKey,
  ensureStorePermanentBranchId,
  isValidPermanentBranchId,
  projectProductsForBranch,
  resolvePermanentBranchId,
  validateRegisteredBranchId,
  type RegisteredBranchValidationResult,
} from '../utils/branchIdentity';
import type { DatabaseAdapter } from './DatabaseAdapter';
import { NUSAPOS_IDB_NAME, NUSAPOS_IDB_VERSION, runIndexedDBMigrations } from './migrations';
import type {
  AtomicCancelInput,
  AtomicCancelResult,
  AtomicCheckoutInput,
  AtomicCheckoutResult,
  AtomicCustomerSaveInput,
  AtomicCustomerSaveResult,
  AtomicProductDeleteInput,
  AtomicProductDeleteResult,
  AtomicProductImportInput,
  AtomicProductImportResult,
  AtomicProductSaveInput,
  AtomicProductSaveResult,
  AtomicStockMutationInput,
  AtomicStockMutationResult,
  BranchInventoryFilter,
  DatabaseCapabilities,
  PendingUploadRecord,
  SettingRecord,
  StockDeltaDescriptor,
  StockLedgerFilter,
  StoredBill,
  StoredCustomer,
  StoredProduct,
  StoredShift,
  StoredTransaction,
  StoredVoucher,
  StoreName,
  SyncStateRecord,
  SyncStateValue,
} from './types';

const MAX_PROCESSED_OP_IDS = 2000;
const MIGRATION_REPORT_SETTING_KEY = 'branch_migration_report';

export interface IndexedDBAdapterOptions {
  dbName?: string;
  version?: number;
  indexedDB?: IDBFactory;
  /**
   * Optional test-only hook invoked inside an active multi-store IDBTransaction
   * right after writes are queued and before commit, allowing deterministic
   * verification of transaction abort & rollback semantics.
   */
  beforeCommitHook?: (operationName: string, tx: IDBTransaction) => void;
}

export function normalizeStockValue(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed);
}

/**
 * Strictly resolves and validates permanent `branch_id` against registered `stores`.
 * Phase 2.7.1 Hardening:
 * - NEVER synthesizes a permanent ID from `branchKey` or display name.
 * - NEVER falls back silently to `'store_pusat'`.
 * - Rejects missing, `'all'`, slug, or unregistered branch IDs with clear error codes.
 */
function resolveStrictBranchId(
  explicitBranchId: string | null | undefined,
  fallbackPermanentIds: Array<string | null | undefined>,
  stores: StoreBranch[]
): RegisteredBranchValidationResult {
  if (explicitBranchId !== undefined) {
    return validateRegisteredBranchId(explicitBranchId, stores);
  }
  for (const candidate of fallbackPermanentIds) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const trimmed = candidate.trim();
      if (trimmed.toLowerCase() === 'all' || trimmed.toLowerCase() === 'semua') {
        continue;
      }
      return validateRegisteredBranchId(trimmed, stores);
    }
  }
  return validateRegisteredBranchId(undefined, stores);
}

function defaultSyncStateValue(): SyncStateValue {
  return {
    lastSyncTimestamps: {
      products: 0,
      customers: 0,
      vouchers: 0,
      stores: 0,
      settings: 0,
      transactions: 0,
    },
    isInitialSyncComplete: false,
    processedOpIds: [],
  };
}

function extractSyncStateValue(row: SyncStateRecord | undefined): SyncStateValue {
  if (row && row.value && typeof row.value === 'object') {
    const val = row.value as Partial<SyncStateValue>;
    const defaults = defaultSyncStateValue();
    return {
      lastSyncTimestamps: {
        ...defaults.lastSyncTimestamps,
        ...(val.lastSyncTimestamps || {}),
      },
      isInitialSyncComplete: Boolean(val.isInitialSyncComplete),
      processedOpIds: Array.isArray(val.processedOpIds)
        ? val.processedOpIds.map(String)
        : [],
    };
  }
  return defaultSyncStateValue();
}

function appendUniqueOpIds(existing: string[], additions: string[]): string[] {
  const seen = new Set(existing.map(String));
  const merged = [...existing.map(String)];
  for (const id of additions) {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    merged.push(clean);
  }
  return merged.slice(-MAX_PROCESSED_OP_IDS);
}

function readAllKeysInsideTx<T>(
  store: IDBObjectStore,
  keys: IDBValidKey[],
  onDone: (map: Map<string, T>) => void,
  onError: (err: unknown) => void
): void {
  const result = new Map<string, T>();
  if (keys.length === 0) {
    onDone(result);
    return;
  }

  let remaining = keys.length;
  let failed = false;

  for (const key of keys) {
    const req = store.get(key);
    req.onerror = () => {
      if (failed) return;
      failed = true;
      onError(req.error || new Error(`Failed reading key ${String(key)}`));
    };
    req.onsuccess = () => {
      if (failed) return;
      if (req.result !== undefined) {
        result.set(String(key), req.result as T);
      }
      remaining -= 1;
      if (remaining === 0) {
        onDone(result);
      }
    };
  }
}

function readAllByIndexInsideTx<T>(
  store: IDBObjectStore,
  indexName: string,
  keys: IDBValidKey[],
  onDone: (map: Map<string, T[]>) => void,
  onError: (err: unknown) => void
): void {
  const result = new Map<string, T[]>();
  if (keys.length === 0) {
    onDone(result);
    return;
  }

  const index = store.index(indexName);
  let remaining = keys.length;
  let failed = false;

  for (const key of keys) {
    const req = index.getAll(key);
    req.onerror = () => {
      if (failed) return;
      failed = true;
      onError(req.error || new Error(`Failed reading index ${indexName} for key ${String(key)}`));
    };
    req.onsuccess = () => {
      if (failed) return;
      result.set(String(key), (req.result as T[]) || []);
      remaining -= 1;
      if (remaining === 0) {
        onDone(result);
      }
    };
  }
}

function readAllStoresInsideTx(
  tx: IDBTransaction,
  storeNames: StoreName[],
  onDone: (map: Record<string, unknown[]>) => void,
  onError: (err: unknown) => void
): void {
  const result: Record<string, unknown[]> = {};
  if (storeNames.length === 0) {
    onDone(result);
    return;
  }

  let remaining = storeNames.length;
  let failed = false;

  for (const name of storeNames) {
    const req = tx.objectStore(name).getAll();
    req.onerror = () => {
      if (failed) return;
      failed = true;
      onError(req.error || new Error(`Failed reading store ${name}`));
    };
    req.onsuccess = () => {
      if (failed) return;
      result[name] = (req.result as unknown[]) || [];
      remaining -= 1;
      if (remaining === 0) {
        onDone(result);
      }
    };
  }
}

function buildMigrationSnapshot(data: {
  stores: StoreBranch[];
  products: StoredProduct[];
  branchInventory: BranchInventoryRecord[];
  transactions: StoredTransaction[];
  ledger: StockLedgerEntry[];
  pending: PendingUploadRecord[];
}): BranchMigrationSnapshot {
  return {
    storesCount: data.stores.length,
    storesWithBranchId: data.stores.filter((s) => isValidPermanentBranchId(s.branch_id)).length,
    productsCount: data.products.length,
    branchInventoryCount: data.branchInventory.length,
    transactionsCount: data.transactions.length,
    transactionsWithBranchId: data.transactions.filter((t) => isValidPermanentBranchId(t.branch_id)).length,
    ledgerCount: data.ledger.length,
    ledgerWithBranchId: data.ledger.filter((l) => isValidPermanentBranchId(l.branch_id)).length,
    pendingCount: data.pending.length,
    pendingWithBranchId: data.pending.filter((p) => isValidPermanentBranchId(p.branch_id)).length,
  };
}

export class IndexedDBAdapter implements DatabaseAdapter {
  private readonly dbName: string;
  private readonly version: number;
  private readonly idbFactory: IDBFactory | undefined;
  private readonly beforeCommitHook?: (operationName: string, tx: IDBTransaction) => void;
  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: IndexedDBAdapterOptions = {}) {
    this.dbName = options.dbName ?? NUSAPOS_IDB_NAME;
    this.version = options.version ?? NUSAPOS_IDB_VERSION;
    this.idbFactory = options.indexedDB;
    this.beforeCommitHook = options.beforeCommitHook;
  }

  private getFactory(): IDBFactory {
    const factory = this.idbFactory || (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
    if (!factory) {
      throw new Error('IndexedDB tidak tersedia pada lingkungan ini');
    }
    return factory;
  }

  getCapabilities(): DatabaseCapabilities {
    return {
      engine: 'indexeddb',
      schemaVersion: this.version,
      supportsAtomicTransactions: true,
      supportsStockLedger: true,
      supportsBranchInventory: true,
    };
  }

  async open(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (this.openPromise) return this.openPromise;

    const factory = this.getFactory();
    this.openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(this.dbName, this.version);

      request.onerror = () => {
        this.openPromise = null;
        reject(request.error || new Error('Gagal membuka IndexedDB'));
      };

      request.onupgradeneeded = (event) => {
        const database = request.result;
        const upgradeTx = request.transaction;
        if (!upgradeTx) return;
        runIndexedDBMigrations(database, upgradeTx, event.oldVersion, event.newVersion);
      };

      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          if (this.db === database) {
            this.db = null;
          }
        };
        this.db = database;
        this.openPromise = null;
        resolve(database);
      };
    });

    return this.openPromise;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.openPromise = null;
  }

  /**
   * Serializes local write transactions on the same device instance so two
   * concurrent stock operations execute strictly in order and read fresh DB state.
   */
  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async runMultiStoreTx<T>(
    storeNames: StoreName[],
    mode: IDBTransactionMode,
    operationName: string,
    executor: (
      tx: IDBTransaction,
      done: (result: T) => void,
      abortWithResult: (result: T) => void,
      fail: (err: unknown) => void
    ) => void
  ): Promise<T> {
    const database = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = database.transaction(storeNames, mode);
      let settled = false;
      let pendingResult: T | undefined;
      let hasResult = false;
      let controlledAbortResult: T | undefined;
      let isControlledAbort = false;
      let failureError: unknown = null;

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const finishResolve = (res: T) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      tx.oncomplete = () => {
        if (hasResult) {
          finishResolve(pendingResult as T);
        } else {
          finishReject(new Error(`Transaksi ${operationName} selesai tanpa hasil`));
        }
      };

      tx.onabort = () => {
        if (isControlledAbort) {
          finishResolve(controlledAbortResult as T);
          return;
        }
        finishReject(failureError || tx.error || new Error(`Transaksi ${operationName} dibatalkan`));
      };

      tx.onerror = () => {
        if (!failureError) {
          failureError = tx.error || new Error(`Kesalahan transaksi ${operationName}`);
        }
      };

      const done = (result: T) => {
        if (settled) return;
        try {
          if (this.beforeCommitHook && mode === 'readwrite') {
            this.beforeCommitHook(operationName, tx);
          }
          pendingResult = result;
          hasResult = true;
        } catch (hookErr) {
          failureError = hookErr;
          try {
            tx.abort();
          } catch {
            finishReject(hookErr);
          }
        }
      };

      const abortWithResult = (result: T) => {
        if (settled) return;
        isControlledAbort = true;
        controlledAbortResult = result;
        try {
          tx.abort();
        } catch {
          finishResolve(result);
        }
      };

      const fail = (err: unknown) => {
        if (settled) return;
        failureError = err;
        try {
          tx.abort();
        } catch {
          finishReject(err);
        }
      };

      try {
        executor(tx, done, abortWithResult, fail);
      } catch (err) {
        fail(err);
      }
    });
  }

  // ============================================================================
  // LEGACY-COMPATIBLE LOW-LEVEL PRIMITIVES
  // ============================================================================

  async getAll<T = unknown>(storeName: StoreName): Promise<T[]> {
    const database = await this.open();
    return new Promise<T[]>((resolve, reject) => {
      const tx = database.transaction([storeName], 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve((req.result as T[]) || []);
    });
  }

  async get<T = unknown>(storeName: StoreName, key: IDBValidKey): Promise<T | undefined> {
    const database = await this.open();
    return new Promise<T | undefined>((resolve, reject) => {
      const tx = database.transaction([storeName], 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result as T | undefined);
    });
  }

  async add<T = unknown>(storeName: StoreName, item: T): Promise<IDBValidKey> {
    return this.enqueueWrite(async () => {
      const database = await this.open();
      return new Promise<IDBValidKey>((resolve, reject) => {
        const tx = database.transaction([storeName], 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.add(item);
        let key: IDBValidKey;
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          key = req.result;
        };
        tx.oncomplete = () => resolve(key);
        tx.onabort = () => reject(tx.error || new Error(`add(${storeName}) aborted`));
      });
    });
  }

  async put<T = unknown>(storeName: StoreName, item: T): Promise<IDBValidKey> {
    return this.enqueueWrite(async () => {
      const database = await this.open();
      return new Promise<IDBValidKey>((resolve, reject) => {
        const tx = database.transaction([storeName], 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.put(item);
        let key: IDBValidKey;
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          key = req.result;
        };
        tx.oncomplete = () => resolve(key);
        tx.onabort = () => reject(tx.error || new Error(`put(${storeName}) aborted`));
      });
    });
  }

  async delete(storeName: StoreName, key: IDBValidKey): Promise<void> {
    return this.enqueueWrite(async () => {
      const database = await this.open();
      return new Promise<void>((resolve, reject) => {
        const tx = database.transaction([storeName], 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.delete(key);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error(`delete(${storeName}) aborted`));
      });
    });
  }

  async clear(storeName: StoreName): Promise<void> {
    return this.enqueueWrite(async () => {
      const database = await this.open();
      return new Promise<void>((resolve, reject) => {
        const tx = database.transaction([storeName], 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.clear();
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error(`clear(${storeName}) aborted`));
      });
    });
  }

  async getByIndex<T = unknown>(
    storeName: StoreName,
    indexName: string,
    key: IDBValidKey
  ): Promise<T[]> {
    const database = await this.open();
    return new Promise<T[]>((resolve, reject) => {
      const tx = database.transaction([storeName], 'readonly');
      const store = tx.objectStore(storeName);
      const index = store.index(indexName);
      const req = index.getAll(key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve((req.result as T[]) || []);
    });
  }

  async count(storeName: StoreName): Promise<number> {
    const database = await this.open();
    return new Promise<number>((resolve, reject) => {
      const tx = database.transaction([storeName], 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.count();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
  }

  // ============================================================================
  // BRANCH-SPECIFIC INVENTORY QUERIES & DIRECT MUTATIONS (PHASE 2.7)
  // ============================================================================

  async getBranchInventory(filter: BranchInventoryFilter = {}): Promise<BranchInventoryRecord[]> {
    let rows: BranchInventoryRecord[];
    if (filter.branchId) {
      rows = await this.getByIndex<BranchInventoryRecord>(
        'branch_inventory',
        'by_branch_id',
        filter.branchId
      );
    } else if (filter.productId) {
      rows = await this.getByIndex<BranchInventoryRecord>(
        'branch_inventory',
        'by_product_id',
        filter.productId
      );
    } else {
      rows = await this.getAll<BranchInventoryRecord>('branch_inventory');
    }

    return rows.filter((row) => {
      if (filter.branchId && String(row.branch_id) !== String(filter.branchId)) return false;
      if (filter.productId && String(row.product_id) !== String(filter.productId)) return false;
      return true;
    });
  }

  async getBranchStock(
    branchId: string,
    productId: string
  ): Promise<BranchInventoryRecord | undefined> {
    const key = buildBranchInventoryKey(branchId, productId);
    return this.get<BranchInventoryRecord>('branch_inventory', key);
  }

  async setBranchStock(
    branchId: string,
    productId: string,
    quantity: number | null,
    options: { nowMs?: number } = {}
  ): Promise<BranchInventoryRecord> {
    const cleanBranchId = String(branchId || '').trim();
    const cleanProductId = String(productId || '').trim();
    const key = buildBranchInventoryKey(cleanBranchId, cleanProductId);
    const nowMs = options.nowMs ?? Date.now();
    const normalizedQty = normalizeStockValue(quantity);

    return this.enqueueWrite(() =>
      this.runMultiStoreTx<BranchInventoryRecord>(
        ['stores', 'branch_inventory'],
        'readwrite',
        'setBranchStock',
        (tx, done, _abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const invStore = tx.objectStore('branch_inventory');
          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];
            const branchCheck = validateRegisteredBranchId(cleanBranchId, registeredStores);
            if (!branchCheck.ok) {
              fail(new Error(`[${branchCheck.code}] ${branchCheck.message}`));
              return;
            }
            const req = invStore.get(key);
            req.onerror = () => fail(req.error);
            req.onsuccess = () => {
              const existing = req.result as BranchInventoryRecord | undefined;
              const nextRecord: BranchInventoryRecord = {
                id: key,
                branch_id: branchCheck.branchId,
                product_id: cleanProductId,
                quantity: normalizedQty,
                updated_at: nowMs,
                version: existing ? (Number(existing.version) || 1) + 1 : 1,
              };
              invStore.put(nextRecord);
              done(nextRecord);
            };
          };
        }
      )
    );
  }

  async getProductsForBranch(
    branchId: string,
    options?: { includeUnassignedGlobal?: boolean }
  ): Promise<StoredProduct[]> {
    const [products, branchInv] = await Promise.all([
      this.getAll<StoredProduct>('products'),
      this.getBranchInventory({ branchId }),
    ]);
    return projectProductsForBranch(products, branchInv, branchId, options);
  }

  // ============================================================================
  // HIGH-LEVEL ATOMIC MULTI-STORE DOMAIN TRANSACTIONS (BRANCH-ISOLATED)
  // ============================================================================

  async commitCheckoutAtomic(input: AtomicCheckoutInput): Promise<AtomicCheckoutResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicCheckoutResult>(
        [
          'stores',
          'products',
          'branch_inventory',
          'transactions',
          'stock_ledger',
          'pending_uploads',
          'sync_state',
          'cart',
        ],
        'readwrite',
        'commitCheckoutAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const productsStore = tx.objectStore('products');
          const invStore = tx.objectStore('branch_inventory');
          const txStore = tx.objectStore('transactions');
          const ledgerStore = tx.objectStore('stock_ledger');
          const pendingStore = tx.objectStore('pending_uploads');
          const syncStore = tx.objectStore('sync_state');
          const cartStore = tx.objectStore('cart');

          const nowMs = input.nowMs ?? Date.now();
          const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

          // Aggregate requested quantities per productId (handles split lines of same product)
          const aggregatedQty = new Map<string, number>();
          for (const item of input.itemsPaid) {
            const pid = String(item.id || item.productId || '');
            const qty = Math.max(0, Number(item.qty || 0));
            if (!pid || qty <= 0) continue;
            aggregatedQty.set(pid, (aggregatedQty.get(pid) || 0) + qty);
          }

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];
            const branchCheck = resolveStrictBranchId(
              input.branchId,
              [input.transaction.branch_id, input.transaction.storeId],
              registeredStores
            );
            if (!branchCheck.ok) {
              abortWithResult({
                ok: false,
                duplicate: false,
                errorCode: branchCheck.code,
                errorMessage: branchCheck.message,
                updatedProducts: [],
                updatedInventory: [],
                ledgerEntries: [],
                pendingOps: [],
                conflicts: [],
                processedOpIds: [],
              });
              return;
            }
            const branchId = branchCheck.branchId;

            const syncReq = syncStore.get('sync_state');
            syncReq.onerror = () => fail(syncReq.error);
            syncReq.onsuccess = () => {
              const syncVal = extractSyncStateValue(syncReq.result as SyncStateRecord | undefined);
              if (syncVal.processedOpIds.includes(input.opId)) {
                abortWithResult({
                  ok: true,
                  duplicate: true,
                  branchId,
                  updatedProducts: [],
                  updatedInventory: [],
                  ledgerEntries: [],
                  pendingOps: [],
                  conflicts: [],
                  processedOpIds: syncVal.processedOpIds,
                });
                return;
              }

              const productKeys = Array.from(aggregatedQty.keys());
              readAllKeysInsideTx<StoredProduct>(
                productsStore,
                productKeys,
                (productMap) => {
                  readAllByIndexInsideTx<BranchInventoryRecord>(
                    invStore,
                    'by_product_id',
                    productKeys,
                    (invByProductMap) => {
                      // Phase 1: Strictly verify that EVERY item has an explicit `branch_inventory`
                      // record for `branchId` (ZERO fallback to global `prod.stock`!) and validate stock.
                      const missingInventoryProductIds: string[] = [];
                      const missingNames: string[] = [];
                      const conflicts: StockConflict[] = [];

                      for (const [pid, reqQty] of aggregatedQty.entries()) {
                        const prod = productMap.get(pid);
                        if (!prod) continue;
                        const allInv = invByProductMap.get(pid) || [];
                        const branchInv = allInv.find((r) => r.branch_id === branchId);

                        if (branchInv === undefined) {
                          missingInventoryProductIds.push(pid);
                          missingNames.push(prod.name || pid);
                          continue;
                        }

                        if (!input.allowNegative) {
                          const currentStock = normalizeStockValue(branchInv.quantity);
                          if (currentStock !== null && currentStock < reqQty) {
                            conflicts.push({
                              productId: String(prod.id),
                              productName: prod.name,
                              requestedQty: reqQty,
                              availableStock: currentStock,
                            });
                          }
                        }
                      }

                      if (missingInventoryProductIds.length > 0) {
                        abortWithResult({
                          ok: false,
                          duplicate: false,
                          branchId,
                          errorCode: 'MISSING_BRANCH_INVENTORY',
                          errorMessage: `Inventori cabang (${branchId}) belum diinisialisasi untuk produk: ${missingNames.join(', ')}. Transaksi dihentikan agar tidak memakai stok global.`,
                          missingInventoryProductIds,
                          updatedProducts: [],
                          updatedInventory: [],
                          ledgerEntries: [],
                          pendingOps: [],
                          conflicts: [],
                          processedOpIds: syncVal.processedOpIds,
                        });
                        return;
                      }

                      if (conflicts.length > 0) {
                        abortWithResult({
                          ok: false,
                          duplicate: false,
                          branchId,
                          errorCode: 'CONFLICT',
                          errorMessage: `Stok cabang (${branchId}) tidak mencukupi untuk ${conflicts[0].productName}.`,
                          updatedProducts: [],
                          updatedInventory: [],
                          ledgerEntries: [],
                          pendingOps: [],
                          conflicts,
                          processedOpIds: syncVal.processedOpIds,
                        });
                        return;
                      }

                      // Phase 2: Mutate ONLY this branch's `branch_inventory` (never mutating global `products.stock`)
                      const updatedProducts: StoredProduct[] = [];
                      const updatedInventory: BranchInventoryRecord[] = [];
                      const ledgerEntries: StockLedgerEntry[] = [];
                      const pendingOps: PendingUploadRecord[] = [];
                      const stockDeltas: StockDeltaDescriptor[] = [];

                      for (const [pid, reqQty] of aggregatedQty.entries()) {
                        const prod = productMap.get(pid);
                        if (!prod) continue;

                        const allInv = invByProductMap.get(pid) || [];
                        const branchInv = allInv.find((r) => r.branch_id === branchId);
                        if (!branchInv) continue; // Guarded by Phase 1 above

                        const prevStock = normalizeStockValue(branchInv.quantity);

                        // Preserve unlimited stock (null) untouched during sale
                        if (prevStock === null) {
                          continue;
                        }

                        const newStock = input.allowNegative
                          ? prevStock - reqQty
                          : Math.max(0, prevStock - reqQty);
                        const delta = newStock - prevStock;

                        const invKey = buildBranchInventoryKey(branchId, pid);
                        const nextInv: BranchInventoryRecord = {
                          id: invKey,
                          branch_id: branchId,
                          product_id: pid,
                          quantity: newStock,
                          updated_at: nowMs,
                          version: (Number(branchInv.version) || 1) + 1,
                        };
                        invStore.put(nextInv);
                        updatedInventory.push(nextInv);

                        const projectedProd: StoredProduct = {
                          ...prod,
                          stock: newStock,
                          branch_id: branchId,
                          inventoryInitialized: true,
                          version: nextInv.version,
                          updatedAt: nowMs,
                          branch: prod.branch || input.branchKey,
                        };
                        updatedProducts.push(projectedProd);

                        const ledgerEntry: StockLedgerEntry = {
                          id: `LED-${input.opId}-${pid}`,
                          opId: input.opId,
                          productId: pid,
                          productName: prod.name,
                          barcode: prod.barcode || '',
                          delta,
                          mode: 'sale',
                          previousStock: prevStock,
                          newStock,
                          note: input.note || `Penjualan #${input.transaction.id}`,
                          referenceTxId: input.transaction.id,
                          cashier: input.cashier || 'Kasir',
                          terminalId: input.terminalId || 'K01',
                          branch: input.branchName,
                          storeId: branchId,
                          branch_id: branchId,
                          createdAt: nowIso,
                          synced: false,
                        };
                        ledgerStore.put(ledgerEntry);
                        ledgerEntries.push(ledgerEntry);

                        stockDeltas.push({
                          productId: pid,
                          branch_id: branchId,
                          delta: -Math.abs(reqQty),
                          mode: 'sale',
                        });
                      }

                      const txToSave: StoredTransaction = {
                        ...input.transaction,
                        storeId: branchId,
                        branch_id: branchId,
                        opId: input.opId,
                        idempotencyKey: input.transaction.idempotencyKey || input.opId,
                        synced: false,
                      };
                      txStore.put(txToSave);

                      const txPendingOp: PendingUploadRecord = {
                        id: input.opId,
                        opId: input.opId,
                        idempotencyKey: input.opId,
                        type: 'transaction',
                        action: 'create',
                        branch: input.branchName,
                        branch_id: branchId,
                        storeId: branchId,
                        terminalId: input.terminalId || 'K01',
                        cashier: input.cashier || 'Kasir',
                        createdAt: nowMs,
                        stockDeltas,
                        data: txToSave,
                      };
                      pendingStore.put(txPendingOp);
                      pendingOps.push(txPendingOp);

                      // Keep legacy per-product sale delta fallback ops compatible with kode.gs
                      for (const updatedProd of updatedProducts) {
                        const reqQty = aggregatedQty.get(String(updatedProd.id)) || 0;
                        const prodOpId = `${input.opId}-PRD-${updatedProd.id}`;
                        const prodPendingOp: PendingUploadRecord = {
                          id: prodOpId,
                          opId: prodOpId,
                          idempotencyKey: prodOpId,
                          type: 'product',
                          action: 'update',
                          branch: input.branchName,
                          branch_id: branchId,
                          storeId: branchId,
                          terminalId: input.terminalId || 'K01',
                          cashier: input.cashier || 'Kasir',
                          createdAt: nowMs + 1,
                          stockDelta: -Math.abs(reqQty),
                          stockMode: 'sale',
                          data: updatedProd,
                        };
                        pendingStore.put(prodPendingOp);
                        pendingOps.push(prodPendingOp);
                      }

                      if (input.remainingCart.length > 0) {
                        cartStore.put({
                          branch: input.branchKey,
                          branch_id: branchId,
                          items: input.remainingCart,
                        });
                      } else {
                        cartStore.delete(input.branchKey);
                      }

                      const nextProcessed = appendUniqueOpIds(syncVal.processedOpIds, [input.opId]);
                      syncStore.put({
                        key: 'sync_state',
                        value: {
                          ...syncVal,
                          processedOpIds: nextProcessed,
                        },
                      });

                      done({
                        ok: true,
                        duplicate: false,
                        branchId,
                        transaction: txToSave,
                        updatedProducts,
                        updatedInventory,
                        ledgerEntries,
                        pendingOps,
                        conflicts: [],
                        processedOpIds: nextProcessed,
                      });
                    },
                    fail
                  );
                },
                fail
              );
            };
          };
        }
      )
    );
  }

  async commitCancelApprovalAtomic(input: AtomicCancelInput): Promise<AtomicCancelResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicCancelResult>(
        [
          'stores',
          'transactions',
          'products',
          'branch_inventory',
          'stock_ledger',
          'pending_uploads',
          'sync_state',
        ],
        'readwrite',
        'commitCancelApprovalAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const txStore = tx.objectStore('transactions');
          const productsStore = tx.objectStore('products');
          const invStore = tx.objectStore('branch_inventory');
          const ledgerStore = tx.objectStore('stock_ledger');
          const pendingStore = tx.objectStore('pending_uploads');
          const syncStore = tx.objectStore('sync_state');

          const nowMs = input.nowMs ?? Date.now();
          const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];

            const txReq = txStore.get(input.transactionId);
            txReq.onerror = () => fail(txReq.error);
            txReq.onsuccess = () => {
              const freshTx = txReq.result as StoredTransaction | undefined;
              if (!freshTx) {
                abortWithResult({
                  ok: false,
                  duplicate: false,
                  notFound: true,
                  errorCode: 'NOT_FOUND',
                  errorMessage: `Transaksi ${input.transactionId} tidak ditemukan.`,
                  restoredProducts: [],
                  restoredInventory: [],
                  ledgerEntries: [],
                  processedOpIds: [],
                });
                return;
              }

              // CRITICAL (Phase 2.7.1): Always validate the ORIGINAL transaction's registered
              // permanent `branch_id` — NEVER synthesize from branchKey/name or default to store_pusat!
              const branchCheck = resolveStrictBranchId(
                undefined,
                [freshTx.branch_id, freshTx.storeId],
                registeredStores
              );
              if (!branchCheck.ok) {
                abortWithResult({
                  ok: false,
                  duplicate: false,
                  errorCode: branchCheck.code,
                  errorMessage: `Pembatalan ditolak karena transaksi #${input.transactionId} tidak memiliki permanent branch_id terdaftar: ${branchCheck.message}`,
                  restoredProducts: [],
                  restoredInventory: [],
                  ledgerEntries: [],
                  processedOpIds: [],
                });
                return;
              }
              const targetBranchId = branchCheck.branchId;

              const syncReq = syncStore.get('sync_state');
              syncReq.onerror = () => fail(syncReq.error);
              syncReq.onsuccess = () => {
                const syncVal = extractSyncStateValue(syncReq.result as SyncStateRecord | undefined);
                const cancelOpKey = `${input.transactionId}:CANCEL_RESTORE`;
                const opId =
                  input.opId ||
                  (input.approve
                    ? `CANCEL-${input.transactionId}`
                    : `REJECT-CANCEL-${input.transactionId}-${nowMs}`);

                // Reject cancellation path: simply revert status back to 'completed'
                if (!input.approve) {
                  if (freshTx.status === 'cancelled') {
                    abortWithResult({
                      ok: false,
                      duplicate: true,
                      branchId: targetBranchId,
                      transaction: freshTx,
                      restoredProducts: [],
                      restoredInventory: [],
                      ledgerEntries: [],
                      processedOpIds: syncVal.processedOpIds,
                    });
                    return;
                  }

                  const rejectedTx: StoredTransaction = {
                    ...freshTx,
                    storeId: targetBranchId,
                    branch_id: targetBranchId,
                    status: 'completed',
                    synced: false,
                  };
                  txStore.put(rejectedTx);

                  const rejectOp: PendingUploadRecord = {
                    id: opId,
                    opId,
                    idempotencyKey: opId,
                    type: 'transaction',
                    action: 'update',
                    branch: freshTx.branch || input.branchName,
                    branch_id: targetBranchId,
                    storeId: targetBranchId,
                    terminalId: input.terminalId || 'K01',
                    cashier: input.cashier || 'Admin',
                    createdAt: nowMs,
                    data: rejectedTx,
                  };
                  pendingStore.put(rejectOp);

                  done({
                    ok: true,
                    duplicate: false,
                    branchId: targetBranchId,
                    transaction: rejectedTx,
                    restoredProducts: [],
                    restoredInventory: [],
                    ledgerEntries: [],
                    pendingOp: rejectOp,
                    processedOpIds: syncVal.processedOpIds,
                  });
                  return;
                }

                // Approve cancellation path: strict idempotency guard against double stock restore
                if (
                  freshTx.status === 'cancelled' ||
                  syncVal.processedOpIds.includes(opId) ||
                  syncVal.processedOpIds.includes(cancelOpKey)
                ) {
                  abortWithResult({
                    ok: true,
                    duplicate: true,
                    branchId: targetBranchId,
                    transaction: freshTx,
                    restoredProducts: [],
                    restoredInventory: [],
                    ledgerEntries: [],
                    processedOpIds: syncVal.processedOpIds,
                  });
                  return;
                }

                // Also guard via stock_ledger index in case processedOpIds rotated on very old devices
                const ledgerOpIdx = ledgerStore.index('by_opId');
                const existingLedgerReq = ledgerOpIdx.getAll(opId);
                existingLedgerReq.onerror = () => fail(existingLedgerReq.error);
                existingLedgerReq.onsuccess = () => {
                  const existingLedger = (existingLedgerReq.result as StockLedgerEntry[]) || [];
                  if (existingLedger.some((entry) => entry.mode === 'cancel_restore')) {
                    abortWithResult({
                      ok: true,
                      duplicate: true,
                      branchId: targetBranchId,
                      transaction: freshTx,
                      restoredProducts: [],
                      restoredInventory: [],
                      ledgerEntries: [],
                      processedOpIds: syncVal.processedOpIds,
                    });
                    return;
                  }

                  // Aggregate quantities per productId from transaction items
                  const restoreMap = new Map<string, number>();
                  const items = Array.isArray(freshTx.items) ? freshTx.items : [];
                  for (const item of items) {
                    const rawItem = item as unknown as {
                      id?: string;
                      productId?: string;
                      qty?: number;
                    };
                    const pid = String(rawItem.id || rawItem.productId || '');
                    const qty = Math.abs(Number(rawItem.qty || 0));
                    if (!pid || qty <= 0) continue;
                    restoreMap.set(pid, (restoreMap.get(pid) || 0) + qty);
                  }

                  const restoreKeys = Array.from(restoreMap.keys());
                  readAllKeysInsideTx<StoredProduct>(
                    productsStore,
                    restoreKeys,
                    (productMap) => {
                      readAllByIndexInsideTx<BranchInventoryRecord>(
                        invStore,
                        'by_product_id',
                        restoreKeys,
                        (invByProductMap) => {
                          // Phase 1: Ensure every still-existing product has explicit branch_inventory
                          // for targetBranchId (ZERO fallback to global prod.stock!)
                          const missingInventoryProductIds: string[] = [];
                          const missingNames: string[] = [];

                          for (const pid of restoreMap.keys()) {
                            const prod = productMap.get(pid);
                            if (!prod) continue;
                            const allInv = invByProductMap.get(pid) || [];
                            const branchInv = allInv.find((r) => r.branch_id === targetBranchId);
                            if (branchInv === undefined) {
                              missingInventoryProductIds.push(pid);
                              missingNames.push(prod.name || pid);
                            }
                          }

                          if (missingInventoryProductIds.length > 0) {
                            abortWithResult({
                              ok: false,
                              duplicate: false,
                              branchId: targetBranchId,
                              errorCode: 'MISSING_BRANCH_INVENTORY',
                              errorMessage: `Pembatalan dihentikan: inventori cabang (${targetBranchId}) belum diinisialisasi untuk produk ${missingNames.join(', ')}.`,
                              missingInventoryProductIds,
                              restoredProducts: [],
                              restoredInventory: [],
                              ledgerEntries: [],
                              processedOpIds: syncVal.processedOpIds,
                            });
                            return;
                          }

                          // Phase 2: Restore ONLY targetBranchId's `branch_inventory`
                          const restoredProducts: StoredProduct[] = [];
                          const restoredInventory: BranchInventoryRecord[] = [];
                          const ledgerEntries: StockLedgerEntry[] = [];
                          const stockDeltas: StockDeltaDescriptor[] = [];

                          for (const [pid, restoreQty] of restoreMap.entries()) {
                            const prod = productMap.get(pid);
                            if (!prod) continue;

                            const allInv = invByProductMap.get(pid) || [];
                            const branchInv = allInv.find((r) => r.branch_id === targetBranchId);
                            if (!branchInv) continue; // Guarded by Phase 1 above

                            const prevStock = normalizeStockValue(branchInv.quantity);

                            // Unlimited stock stays null (never coerced to 0)
                            if (prevStock === null) {
                              continue;
                            }

                            const newStock = Math.max(0, prevStock + restoreQty);
                            const invKey = buildBranchInventoryKey(targetBranchId, pid);
                            const nextInv: BranchInventoryRecord = {
                              id: invKey,
                              branch_id: targetBranchId,
                              product_id: pid,
                              quantity: newStock,
                              updated_at: nowMs,
                              version: (Number(branchInv.version) || 1) + 1,
                            };
                            invStore.put(nextInv);
                            restoredInventory.push(nextInv);

                            const projectedProd: StoredProduct = {
                              ...prod,
                              stock: newStock,
                              branch_id: targetBranchId,
                              inventoryInitialized: true,
                              version: nextInv.version,
                              updatedAt: nowMs,
                              branch: prod.branch || input.branchKey,
                            };
                            restoredProducts.push(projectedProd);

                            const ledgerEntry: StockLedgerEntry = {
                              id: `LED-${cancelOpKey}-${pid}`,
                              opId,
                              productId: pid,
                              productName: prod.name,
                              barcode: prod.barcode || '',
                              delta: restoreQty,
                              mode: 'cancel_restore',
                              previousStock: prevStock,
                              newStock,
                              note: input.note || `Batal transaksi #${input.transactionId}`,
                              referenceTxId: input.transactionId,
                              cashier: input.cashier || 'Admin',
                              terminalId: input.terminalId || 'K01',
                              branch: freshTx.branch || input.branchName,
                              storeId: targetBranchId,
                              branch_id: targetBranchId,
                              createdAt: nowIso,
                              synced: false,
                            };
                            ledgerStore.put(ledgerEntry);
                            ledgerEntries.push(ledgerEntry);

                            stockDeltas.push({
                              productId: pid,
                              branch_id: targetBranchId,
                              delta: restoreQty,
                              mode: 'cancel_restore',
                            });
                          }

                          const cancelledTx: StoredTransaction = {
                            ...freshTx,
                            storeId: targetBranchId,
                            branch_id: targetBranchId,
                            status: 'cancelled',
                            cancelOpId: opId,
                            cancelOpKey,
                            synced: false,
                          };
                          txStore.put(cancelledTx);

                          // Queue ONLY ONE transaction update op so legacy GAS restores stock 1x
                          const cancelPendingOp: PendingUploadRecord = {
                            id: opId,
                            opId,
                            idempotencyKey: opId,
                            type: 'transaction',
                            action: 'update',
                            branch: freshTx.branch || input.branchName,
                            branch_id: targetBranchId,
                            storeId: targetBranchId,
                            terminalId: input.terminalId || 'K01',
                            cashier: input.cashier || 'Admin',
                            createdAt: nowMs,
                            cancelOpKey,
                            stockDeltas,
                            data: cancelledTx,
                          };
                          pendingStore.put(cancelPendingOp);

                          const nextProcessed = appendUniqueOpIds(syncVal.processedOpIds, [
                            opId,
                            cancelOpKey,
                          ]);
                          syncStore.put({
                            key: 'sync_state',
                            value: {
                              ...syncVal,
                              processedOpIds: nextProcessed,
                            },
                          });

                          done({
                            ok: true,
                            duplicate: false,
                            branchId: targetBranchId,
                            transaction: cancelledTx,
                            restoredProducts,
                            restoredInventory,
                            ledgerEntries,
                            pendingOp: cancelPendingOp,
                            processedOpIds: nextProcessed,
                          });
                        },
                        fail
                      );
                    },
                    fail
                  );
                };
              };
            };
          };
        }
      )
    );
  }

  async commitStockMutationAtomic(
    input: AtomicStockMutationInput
  ): Promise<AtomicStockMutationResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicStockMutationResult>(
        ['stores', 'products', 'branch_inventory', 'stock_ledger', 'pending_uploads', 'sync_state'],
        'readwrite',
        'commitStockMutationAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const productsStore = tx.objectStore('products');
          const invStore = tx.objectStore('branch_inventory');
          const ledgerStore = tx.objectStore('stock_ledger');
          const pendingStore = tx.objectStore('pending_uploads');
          const syncStore = tx.objectStore('sync_state');

          const nowMs = input.nowMs ?? Date.now();
          const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];

            const syncReq = syncStore.get('sync_state');
            syncReq.onerror = () => fail(syncReq.error);
            syncReq.onsuccess = () => {
              const syncVal = extractSyncStateValue(syncReq.result as SyncStateRecord | undefined);
              if (syncVal.processedOpIds.includes(input.opId)) {
                abortWithResult({
                  ok: true,
                  duplicate: true,
                  branchId: input.branchId,
                  previousStock: null,
                  newStock: null,
                  delta: 0,
                  processedOpIds: syncVal.processedOpIds,
                });
                return;
              }

              const prodReq = productsStore.get(input.productId);
              prodReq.onerror = () => fail(prodReq.error);
              prodReq.onsuccess = () => {
                const prod = prodReq.result as StoredProduct | undefined;
                if (!prod) {
                  abortWithResult({
                    ok: false,
                    duplicate: false,
                    notFound: true,
                    errorCode: 'NOT_FOUND',
                    errorMessage: `Produk ${input.productId} tidak ditemukan.`,
                    branchId: input.branchId,
                    previousStock: null,
                    newStock: null,
                    delta: 0,
                    processedOpIds: syncVal.processedOpIds,
                  });
                  return;
                }

                const branchCheck = resolveStrictBranchId(
                  input.branchId,
                  [prod.storeId],
                  registeredStores
                );
                if (!branchCheck.ok) {
                  abortWithResult({
                    ok: false,
                    duplicate: false,
                    errorCode: branchCheck.code,
                    errorMessage: branchCheck.message,
                    previousStock: null,
                    newStock: null,
                    delta: 0,
                    processedOpIds: syncVal.processedOpIds,
                  });
                  return;
                }
                const branchId = branchCheck.branchId;

                const invIndexReq = invStore.index('by_product_id').getAll(String(prod.id));
                invIndexReq.onerror = () => fail(invIndexReq.error);
                invIndexReq.onsuccess = () => {
                  const allInv = (invIndexReq.result as BranchInventoryRecord[]) || [];
                  const branchInv = allInv.find((r) => r.branch_id === branchId);

                  // CRITICAL (Phase 2.7.1): Relative 'add' adjustment REQUIRES existing branch_inventory!
                  // NEVER fall back to global `prod.stock`!
                  if (input.mode === 'add' && branchInv === undefined) {
                    abortWithResult({
                      ok: false,
                      duplicate: false,
                      branchId,
                      errorCode: 'MISSING_BRANCH_INVENTORY',
                      errorMessage: `Stok cabang (${branchId}) untuk produk "${prod.name}" belum diinisialisasi. Gunakan mode Set Stok atau Unlimited untuk inisialisasi eksplisit.`,
                      previousStock: null,
                      newStock: null,
                      delta: 0,
                      processedOpIds: syncVal.processedOpIds,
                    });
                    return;
                  }

                  // Explicit initialization ('set' / 'limited' / 'unlimited') uses null previousStock
                  // when uninitialized — NEVER reading global `prod.stock`!
                  const prevStock =
                    branchInv !== undefined ? normalizeStockValue(branchInv.quantity) : null;

                  let newStock: number | null;
                  let ledgerMode: StockLedgerEntry['mode'];

                  if (input.mode === 'unlimited') {
                    newStock = null;
                    ledgerMode = 'unlimited';
                  } else if (input.mode === 'add') {
                    const base = prevStock ?? 0;
                    newStock = Math.max(0, base + Math.round(input.qty));
                    ledgerMode = 'add';
                  } else {
                    // 'set' or 'limited'
                    newStock = Math.max(0, Math.round(input.qty));
                    ledgerMode = 'set';
                  }

                  const delta =
                    newStock === null
                      ? prevStock === null
                        ? 0
                        : -prevStock
                      : prevStock === null
                      ? newStock
                      : newStock - prevStock;

                  const invKey = buildBranchInventoryKey(branchId, String(prod.id));
                  const nextInv: BranchInventoryRecord = {
                    id: invKey,
                    branch_id: branchId,
                    product_id: String(prod.id),
                    quantity: newStock,
                    updated_at: nowMs,
                    version: branchInv ? (Number(branchInv.version) || 1) + 1 : 1,
                  };
                  invStore.put(nextInv);

                  const projectedProd: StoredProduct = {
                    ...prod,
                    stock: newStock,
                    branch_id: branchId,
                    inventoryInitialized: true,
                    version: nextInv.version,
                    updatedAt: nowMs,
                    branch: prod.branch || input.branchKey,
                  };

                  const ledgerEntry: StockLedgerEntry = {
                    id: `LED-${input.opId}-${prod.id}`,
                    opId: input.opId,
                    productId: String(prod.id),
                    productName: prod.name,
                    barcode: prod.barcode || '',
                    delta,
                    mode: ledgerMode,
                    previousStock: prevStock,
                    newStock,
                    note: input.note || `Update stok (${input.mode})`,
                    cashier: input.cashier || 'Admin',
                    terminalId: input.terminalId || 'K01',
                    branch: input.branchName,
                    storeId: branchId,
                    branch_id: branchId,
                    createdAt: nowIso,
                    synced: false,
                  };
                  ledgerStore.put(ledgerEntry);

                  const pendingOp: PendingUploadRecord = {
                    id: input.opId,
                    opId: input.opId,
                    idempotencyKey: input.opId,
                    type: 'product',
                    action: 'update',
                    branch: input.branchName,
                    branch_id: branchId,
                    storeId: branchId,
                    terminalId: input.terminalId || 'K01',
                    cashier: input.cashier || 'Admin',
                    createdAt: nowMs,
                    stockMode: input.mode,
                    stockDelta: delta,
                    previousStock: prevStock,
                    newStock,
                    note: ledgerEntry.note,
                    data: projectedProd,
                  };
                  pendingStore.put(pendingOp);

                  const nextProcessed = appendUniqueOpIds(syncVal.processedOpIds, [input.opId]);
                  syncStore.put({
                    key: 'sync_state',
                    value: {
                      ...syncVal,
                      processedOpIds: nextProcessed,
                    },
                  });

                  done({
                    ok: true,
                    duplicate: false,
                    branchId,
                    product: projectedProd,
                    inventory: nextInv,
                    previousStock: prevStock,
                    newStock,
                    delta,
                    ledgerEntry,
                    pendingOp,
                    processedOpIds: nextProcessed,
                  });
                };
              };
            };
          };
        }
      )
    );
  }

  async commitProductSaveAtomic(input: AtomicProductSaveInput): Promise<AtomicProductSaveResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicProductSaveResult>(
        ['stores', 'products', 'branch_inventory', 'stock_ledger', 'pending_uploads', 'sync_state'],
        'readwrite',
        'commitProductSaveAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const productsStore = tx.objectStore('products');
          const invStore = tx.objectStore('branch_inventory');
          const ledgerStore = tx.objectStore('stock_ledger');
          const pendingStore = tx.objectStore('pending_uploads');
          const syncStore = tx.objectStore('sync_state');

          const nowMs = input.nowMs ?? Date.now();
          const nowIso = input.nowIso ?? new Date(nowMs).toISOString();
          const opId = input.opId || `OP-PRD-${input.product.id}-${nowMs}`;

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];
            const branchCheck = resolveStrictBranchId(
              input.branchId,
              [input.product.storeId],
              registeredStores
            );
            if (!branchCheck.ok) {
              abortWithResult({
                ok: false,
                errorCode: branchCheck.code,
                errorMessage: branchCheck.message,
                previousStock: null,
                stockChanged: false,
                processedOpIds: [],
              });
              return;
            }
            const branchId = branchCheck.branchId;

            const existingReq = productsStore.get(input.product.id);
            existingReq.onerror = () => fail(existingReq.error);
            existingReq.onsuccess = () => {
              const existingProd = existingReq.result as StoredProduct | undefined;
              const syncReq = syncStore.get('sync_state');
              syncReq.onerror = () => fail(syncReq.error);
              syncReq.onsuccess = () => {
                const syncVal = extractSyncStateValue(syncReq.result as SyncStateRecord | undefined);

                const invIdxReq = invStore.index('by_product_id').getAll(String(input.product.id));
                invIdxReq.onerror = () => fail(invIdxReq.error);
                invIdxReq.onsuccess = () => {
                  const allInv = (invIdxReq.result as BranchInventoryRecord[]) || [];
                  const existingBranchInv = allInv.find((r) => r.branch_id === branchId);

                  // NEVER fall back to global `existingProd.stock` when `branch_inventory` is missing!
                  const prevStock =
                    existingBranchInv !== undefined
                      ? normalizeStockValue(existingBranchInv.quantity)
                      : null;
                  const nextStock = normalizeStockValue(input.product.stock);
                  const isCreate = input.action === 'create' || !existingProd;
                  const stockChanged =
                    isCreate || existingBranchInv === undefined
                      ? nextStock !== null
                      : prevStock !== nextStock;

                  const invKey = buildBranchInventoryKey(branchId, String(input.product.id));
                  const nextInv: BranchInventoryRecord = {
                    id: invKey,
                    branch_id: branchId,
                    product_id: String(input.product.id),
                    quantity: nextStock,
                    updated_at: nowMs,
                    version: existingBranchInv ? (Number(existingBranchInv.version) || 1) + 1 : 1,
                  };
                  invStore.put(nextInv);

                  // Preserve existing legacy master `stock` on update so other branches aren't polluted.
                  const storedMasterStock =
                    !isCreate && existingProd ? normalizeStockValue(existingProd.stock) : nextStock;

                  const masterRecord: StoredProduct = {
                    ...input.product,
                    stock: storedMasterStock,
                    version: existingProd
                      ? (Number(existingProd.version) || 1) + 1
                      : Number(input.product.version || 1),
                    updatedAt: nowMs,
                    branch: input.product.branch || input.branchKey,
                  };
                  productsStore.put(masterRecord);

                  const returnedProduct: StoredProduct = {
                    ...masterRecord,
                    stock: nextStock,
                    branch_id: branchId,
                    inventoryInitialized: true,
                    version: nextInv.version,
                  };

                  let ledgerEntry: StockLedgerEntry | undefined;
                  if (stockChanged || ((isCreate || existingBranchInv === undefined) && nextStock === null)) {
                    const mode: StockLedgerEntry['mode'] = nextStock === null ? 'unlimited' : 'set';
                    const delta =
                      nextStock === null
                        ? prevStock === null
                          ? 0
                          : -prevStock
                        : prevStock === null
                        ? nextStock
                        : nextStock - prevStock;

                    ledgerEntry = {
                      id: `LED-${opId}-${masterRecord.id}`,
                      opId,
                      productId: String(masterRecord.id),
                      productName: masterRecord.name,
                      barcode: masterRecord.barcode || '',
                      delta,
                      mode,
                      previousStock: existingBranchInv !== undefined ? prevStock : null,
                      newStock: nextStock,
                      note:
                        input.note ||
                        (isCreate
                          ? nextStock === null
                            ? 'Produk baru (Stok Unlimited)'
                            : 'Stok awal produk baru'
                          : nextStock === null
                          ? 'Edit produk: ubah ke Stok Unlimited'
                          : 'Edit stok produk'),
                      cashier: input.cashier || 'Admin',
                      terminalId: input.terminalId || 'K01',
                      branch: input.branchName,
                      storeId: branchId,
                      branch_id: branchId,
                      createdAt: nowIso,
                      synced: false,
                    };
                    ledgerStore.put(ledgerEntry);
                  }

                  // Keep full product payload without stockMode so legacy kode.gs updates ALL metadata + stock
                  const pendingOp: PendingUploadRecord = {
                    id: opId,
                    opId,
                    idempotencyKey: opId,
                    type: 'product',
                    action: isCreate ? 'create' : 'update',
                    branch: input.branchName,
                    branch_id: branchId,
                    storeId: branchId,
                    terminalId: input.terminalId || 'K01',
                    cashier: input.cashier || 'Admin',
                    createdAt: nowMs,
                    previousStock: existingBranchInv !== undefined ? prevStock : null,
                    newStock: nextStock,
                    data: returnedProduct,
                  };
                  pendingStore.put(pendingOp);

                  const nextProcessed = appendUniqueOpIds(syncVal.processedOpIds, [opId]);
                  syncStore.put({
                    key: 'sync_state',
                    value: {
                      ...syncVal,
                      processedOpIds: nextProcessed,
                    },
                  });

                  done({
                    ok: true,
                    branchId,
                    product: returnedProduct,
                    inventory: nextInv,
                    previousStock: prevStock,
                    stockChanged,
                    ledgerEntry,
                    pendingOp,
                    processedOpIds: nextProcessed,
                  });
                };
              };
            };
          };
        }
      )
    );
  }

  async commitProductImportAtomic(
    input: AtomicProductImportInput
  ): Promise<AtomicProductImportResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicProductImportResult>(
        ['stores', 'products', 'branch_inventory', 'stock_ledger', 'pending_uploads', 'sync_state'],
        'readwrite',
        'commitProductImportAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const productsStore = tx.objectStore('products');
          const invStore = tx.objectStore('branch_inventory');
          const ledgerStore = tx.objectStore('stock_ledger');
          const pendingStore = tx.objectStore('pending_uploads');
          const syncStore = tx.objectStore('sync_state');

          const nowMs = input.nowMs ?? Date.now();
          const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];

            const syncReq = syncStore.get('sync_state');
            syncReq.onerror = () => fail(syncReq.error);
            syncReq.onsuccess = () => {
              const syncVal = extractSyncStateValue(syncReq.result as SyncStateRecord | undefined);
              if (syncVal.processedOpIds.includes(input.opId)) {
                abortWithResult({
                  ok: true,
                  duplicate: true,
                  importedProducts: [],
                  createdInventory: [],
                  skippedExistingBranchInventory: 0,
                  ledgerEntries: [],
                  pendingOps: [],
                  processedOpIds: syncVal.processedOpIds,
                });
                return;
              }

              const resolvedItems: Array<{
                item: AtomicProductImportInput['items'][number];
                targetBranchId: string;
                pid: string;
                invKey: string;
              }> = [];

              for (const item of input.items || []) {
                const candidateCheck =
                  item.branchId !== undefined
                    ? validateRegisteredBranchId(item.branchId, registeredStores)
                    : resolveStrictBranchId(
                        undefined,
                        [item.product.storeId, input.branchId],
                        registeredStores
                      );
                if (!candidateCheck.ok) {
                  abortWithResult({
                    ok: false,
                    duplicate: false,
                    errorCode: candidateCheck.code,
                    errorMessage: `Import dibatalkan untuk produk "${item.product.name || item.product.id}": ${candidateCheck.message}`,
                    importedProducts: [],
                    createdInventory: [],
                    skippedExistingBranchInventory: 0,
                    ledgerEntries: [],
                    pendingOps: [],
                    processedOpIds: syncVal.processedOpIds,
                  });
                  return;
                }
                const targetBranchId = candidateCheck.branchId;
                const pid = String(item.product.id);
                const invKey = buildBranchInventoryKey(targetBranchId, pid);
                resolvedItems.push({ item, targetBranchId, pid, invKey });
              }

              const uniqueProductIds = Array.from(new Set(resolvedItems.map((r) => r.pid)));
              const uniqueInvKeys = Array.from(new Set(resolvedItems.map((r) => r.invKey)));

              readAllKeysInsideTx<StoredProduct>(
                productsStore,
                uniqueProductIds,
                (existingProdMap) => {
                  readAllKeysInsideTx<BranchInventoryRecord>(
                    invStore,
                    uniqueInvKeys,
                    (existingInvMap) => {
                      const importedProducts: StoredProduct[] = [];
                      const createdInventory: BranchInventoryRecord[] = [];
                      const ledgerEntries: StockLedgerEntry[] = [];
                      const pendingOps: PendingUploadRecord[] = [];
                      let skippedExistingBranchInventory = 0;

                      for (let idx = 0; idx < resolvedItems.length; idx++) {
                        const { item, targetBranchId, pid, invKey } = resolvedItems[idx];
                        const existingProd = existingProdMap.get(pid);
                        const existingInv = existingInvMap.get(invKey);
                        const importStock = normalizeStockValue(item.product.stock);

                        // Create master product if missing; never wipe other branches' stock if it exists
                        if (!existingProd) {
                          const masterProd: StoredProduct = {
                            ...item.product,
                            id: pid,
                            stock: importStock,
                            storeId: item.product.storeId || targetBranchId,
                            version: Number(item.product.version || 1),
                            updatedAt: nowMs,
                            branch: item.product.branch || input.branchKey,
                          };
                          productsStore.put(masterProd);
                          existingProdMap.set(pid, masterProd);
                        }

                        // Protect existing target branch inventory unless overwrite explicitly opted-in
                        if (existingInv && !input.overwriteExistingTargetBranch) {
                          skippedExistingBranchInventory += 1;
                          continue;
                        }

                        const prevQty = existingInv ? normalizeStockValue(existingInv.quantity) : null;
                        const nextInv: BranchInventoryRecord = {
                          id: invKey,
                          branch_id: targetBranchId,
                          product_id: pid,
                          quantity: importStock,
                          updated_at: nowMs,
                          version: existingInv ? (Number(existingInv.version) || 1) + 1 : 1,
                        };
                        invStore.put(nextInv);
                        existingInvMap.set(invKey, nextInv);
                        createdInventory.push(nextInv);

                        const projectedProd: StoredProduct = {
                          ...(existingProdMap.get(pid) || item.product),
                          id: pid,
                          stock: importStock,
                          branch_id: targetBranchId,
                          inventoryInitialized: true,
                          version: nextInv.version,
                          updatedAt: nowMs,
                        };
                        importedProducts.push(projectedProd);

                        const delta =
                          importStock === null
                            ? prevQty === null
                              ? 0
                              : -prevQty
                            : prevQty === null
                            ? importStock
                            : importStock - prevQty;

                        const ledgerEntry: StockLedgerEntry = {
                          id: `LED-${input.opId}-${idx}-${pid}`,
                          opId: input.opId,
                          productId: pid,
                          productName: projectedProd.name,
                          barcode: projectedProd.barcode || '',
                          delta,
                          mode: 'import',
                          previousStock: prevQty,
                          newStock: importStock,
                          note: input.note || `Import produk (${input.branchName})`,
                          cashier: input.cashier || 'Admin',
                          terminalId: input.terminalId || 'K01',
                          branch: input.branchName,
                          storeId: targetBranchId,
                          branch_id: targetBranchId,
                          createdAt: nowIso,
                          synced: false,
                        };
                        ledgerStore.put(ledgerEntry);
                        ledgerEntries.push(ledgerEntry);

                        const rowOpId = `${input.opId}-${idx}-${pid}`;
                        const pendingOp: PendingUploadRecord = {
                          id: rowOpId,
                          opId: rowOpId,
                          idempotencyKey: rowOpId,
                          type: 'product',
                          action: existingProd ? 'update' : 'create',
                          branch: input.branchName,
                          branch_id: targetBranchId,
                          storeId: targetBranchId,
                          terminalId: input.terminalId || 'K01',
                          cashier: input.cashier || 'Admin',
                          createdAt: nowMs + idx,
                          previousStock: prevQty,
                          newStock: importStock,
                          note: ledgerEntry.note,
                          data: projectedProd,
                        };
                        pendingStore.put(pendingOp);
                        pendingOps.push(pendingOp);
                      }

                      const nextProcessed = appendUniqueOpIds(syncVal.processedOpIds, [input.opId]);
                      syncStore.put({
                        key: 'sync_state',
                        value: {
                          ...syncVal,
                          processedOpIds: nextProcessed,
                        },
                      });

                      done({
                        ok: true,
                        duplicate: false,
                        importedProducts,
                        createdInventory,
                        skippedExistingBranchInventory,
                        ledgerEntries,
                        pendingOps,
                        processedOpIds: nextProcessed,
                      });
                    },
                    fail
                  );
                },
                fail
              );
            };
          };
        }
      )
    );
  }

  async commitProductDeleteAtomic(
    input: AtomicProductDeleteInput
  ): Promise<AtomicProductDeleteResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicProductDeleteResult>(
        ['stores', 'products', 'branch_inventory', 'stock_ledger', 'pending_uploads', 'sync_state'],
        'readwrite',
        'commitProductDeleteAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const productsStore = tx.objectStore('products');
          const invStore = tx.objectStore('branch_inventory');
          const ledgerStore = tx.objectStore('stock_ledger');
          const pendingStore = tx.objectStore('pending_uploads');
          const syncStore = tx.objectStore('sync_state');

          const nowMs = input.nowMs ?? Date.now();
          const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];

            const syncReq = syncStore.get('sync_state');
            syncReq.onerror = () => fail(syncReq.error);
            syncReq.onsuccess = () => {
              const syncVal = extractSyncStateValue(syncReq.result as SyncStateRecord | undefined);
              if (syncVal.processedOpIds.includes(input.opId)) {
                abortWithResult({
                  ok: true,
                  duplicate: true,
                  removedInventoryCount: 0,
                  ledgerEntries: [],
                  processedOpIds: syncVal.processedOpIds,
                });
                return;
              }

              const prodReq = productsStore.get(input.productId);
              prodReq.onerror = () => fail(prodReq.error);
              prodReq.onsuccess = () => {
                const prod = prodReq.result as StoredProduct | undefined;
                const invIdxReq = invStore.index('by_product_id').getAll(String(input.productId));
                invIdxReq.onerror = () => fail(invIdxReq.error);
                invIdxReq.onsuccess = () => {
                  const invRows = (invIdxReq.result as BranchInventoryRecord[]) || [];
                  if (!prod && invRows.length === 0) {
                    abortWithResult({
                      ok: false,
                      duplicate: false,
                      notFound: true,
                      errorCode: 'NOT_FOUND',
                      errorMessage: `Produk ${input.productId} tidak ditemukan.`,
                      removedInventoryCount: 0,
                      ledgerEntries: [],
                      processedOpIds: syncVal.processedOpIds,
                    });
                    return;
                  }

                  const branchCheck = resolveStrictBranchId(
                    input.branchId,
                    [prod?.storeId, invRows[0]?.branch_id],
                    registeredStores
                  );
                  if (!branchCheck.ok) {
                    abortWithResult({
                      ok: false,
                      duplicate: false,
                      errorCode: branchCheck.code,
                      errorMessage: branchCheck.message,
                      removedInventoryCount: 0,
                      ledgerEntries: [],
                      processedOpIds: syncVal.processedOpIds,
                    });
                    return;
                  }
                  const resolvedBranchId = branchCheck.branchId;

                  // Delete master product & its branch_inventory rows; NEVER touch transactions store!
                  if (prod) {
                    productsStore.delete(input.productId);
                  }

                  const ledgerEntries: StockLedgerEntry[] = [];
                  for (const inv of invRows) {
                    invStore.delete(inv.id);
                    const prevQty = normalizeStockValue(inv.quantity);
                    const entry: StockLedgerEntry = {
                      id: `LED-${input.opId}-${inv.branch_id}-${input.productId}`,
                      opId: input.opId,
                      productId: String(input.productId),
                      productName: prod?.name || String(input.productId),
                      barcode: prod?.barcode || '',
                      delta: prevQty === null ? 0 : -prevQty,
                      mode: 'delete',
                      previousStock: prevQty,
                      newStock: null,
                      note: input.note || `Hapus produk ${prod?.name || input.productId}`,
                      cashier: input.cashier || 'Admin',
                      terminalId: input.terminalId || 'K01',
                      branch: input.branchName,
                      storeId: inv.branch_id,
                      branch_id: inv.branch_id,
                      createdAt: nowIso,
                      synced: false,
                    };
                    ledgerStore.put(entry);
                    ledgerEntries.push(entry);
                  }

                  // If product had no branch_inventory rows yet, record delete without guessing global prod.stock
                  if (invRows.length === 0 && prod) {
                    const entry: StockLedgerEntry = {
                      id: `LED-${input.opId}-${resolvedBranchId}-${input.productId}`,
                      opId: input.opId,
                      productId: String(input.productId),
                      productName: prod.name,
                      barcode: prod.barcode || '',
                      delta: 0,
                      mode: 'delete',
                      previousStock: null,
                      newStock: null,
                      note: input.note || `Hapus produk ${prod.name}`,
                      cashier: input.cashier || 'Admin',
                      terminalId: input.terminalId || 'K01',
                      branch: input.branchName,
                      storeId: resolvedBranchId,
                      branch_id: resolvedBranchId,
                      createdAt: nowIso,
                      synced: false,
                    };
                    ledgerStore.put(entry);
                    ledgerEntries.push(entry);
                  }

                  const pendingOp: PendingUploadRecord = {
                    id: input.opId,
                    opId: input.opId,
                    idempotencyKey: input.opId,
                    type: 'product',
                    action: 'delete',
                    branch: input.branchName,
                    branch_id: resolvedBranchId,
                    storeId: resolvedBranchId,
                    terminalId: input.terminalId || 'K01',
                    cashier: input.cashier || 'Admin',
                    createdAt: nowMs,
                    data: { id: input.productId },
                  };
                  pendingStore.put(pendingOp);

                  const nextProcessed = appendUniqueOpIds(syncVal.processedOpIds, [input.opId]);
                  syncStore.put({
                    key: 'sync_state',
                    value: {
                      ...syncVal,
                      processedOpIds: nextProcessed,
                    },
                  });

                  done({
                    ok: true,
                    duplicate: false,
                    deletedProductId: String(input.productId),
                    removedInventoryCount: invRows.length,
                    ledgerEntries,
                    pendingOp,
                    processedOpIds: nextProcessed,
                  });
                };
              };
            };
          };
        }
      )
    );
  }

  async commitCustomerSaveAtomic(input: AtomicCustomerSaveInput): Promise<AtomicCustomerSaveResult> {
    return this.enqueueWrite(() =>
      this.runMultiStoreTx<AtomicCustomerSaveResult>(
        ['stores', 'customers', 'pending_uploads'],
        'readwrite',
        'commitCustomerSaveAtomic',
        (tx, done, abortWithResult, fail) => {
          const storesStore = tx.objectStore('stores');
          const customersStore = tx.objectStore('customers');
          const pendingStore = tx.objectStore('pending_uploads');

          const nowMs = input.nowMs ?? Date.now();
          const hasExistingId =
            input.existingId !== undefined && input.existingId !== null && input.existingId !== '';
          const isUpdate = input.action === 'update' && hasExistingId;
          const preservedId: string | number = isUpdate
            ? (input.existingId as string | number)
            : input.customer.id !== undefined &&
              input.customer.id !== null &&
              input.customer.id !== ''
            ? input.customer.id
            : nowMs;

          const storesReq = storesStore.getAll();
          storesReq.onerror = () => fail(storesReq.error);
          storesReq.onsuccess = () => {
            const registeredStores = (storesReq.result as StoreBranch[]) || [];

            const finalize = (existing?: StoredCustomer) => {
              const branchCheck = resolveStrictBranchId(
                input.branchId,
                [existing?.branch_id, existing?.storeId],
                registeredStores
              );
              if (!branchCheck.ok) {
                abortWithResult({
                  ok: false,
                  action: isUpdate ? 'update' : 'create',
                  errorCode: branchCheck.code,
                  errorMessage: branchCheck.message,
                });
                return;
              }
              const branchId = branchCheck.branchId;

              const customerToSave: StoredCustomer = {
                ...(existing || {}),
                id: preservedId,
                name: input.customer.name.trim(),
                phone: input.customer.phone.trim(),
                email: input.customer.email.trim(),
                address: input.customer.address.trim(),
                branch: existing?.branch || input.branchKey,
                branch_id: existing?.branch_id || branchId,
                storeId: existing?.storeId || branchId,
                updatedAt: nowMs,
              };

              customersStore.put(customerToSave);

              const opId = input.opId || `OP-CUST-${String(preservedId)}-${nowMs}`;
              const pendingOp: PendingUploadRecord = {
                id: opId,
                opId,
                idempotencyKey: opId,
                type: 'customer',
                action: isUpdate ? 'update' : 'create',
                branch: input.branchName || input.branchKey,
                branch_id: customerToSave.branch_id,
                storeId: customerToSave.storeId,
                terminalId: input.terminalId || 'K01',
                cashier: input.cashier || 'Kasir',
                createdAt: nowMs,
                data: customerToSave,
              };
              pendingStore.put(pendingOp);

              done({
                ok: true,
                action: isUpdate ? 'update' : 'create',
                branchId: customerToSave.branch_id,
                customer: customerToSave,
                pendingOp,
              });
            };

            if (isUpdate) {
              const req = customersStore.get(preservedId);
              req.onerror = () => fail(req.error);
              req.onsuccess = () => finalize(req.result as StoredCustomer | undefined);
            } else {
              finalize(undefined);
            }
          };
        }
      )
    );
  }

  // ============================================================================
  // NON-DESTRUCTIVE IDEMPOTENT LEGACY DATA MIGRATION (PHASE 2.7)
  // ============================================================================

  async runBranchInventoryMigration(
    options: BranchMigrationOptions = {}
  ): Promise<BranchMigrationReport> {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const policy: GlobalProductMigrationPolicy =
      options.globalProductPolicy ?? 'manual_if_multi_branch';

    return this.enqueueWrite(() =>
      this.runMultiStoreTx<BranchMigrationReport>(
        [
          'stores',
          'products',
          'branch_inventory',
          'transactions',
          'stock_ledger',
          'pending_uploads',
          'customers',
          'vouchers',
          'bills',
          'shift',
          'settings',
        ],
        'readwrite',
        'runBranchInventoryMigration',
        (tx, done, _abortWithResult, fail) => {
          const allStores: StoreName[] = [
            'stores',
            'products',
            'branch_inventory',
            'transactions',
            'stock_ledger',
            'pending_uploads',
            'customers',
            'vouchers',
            'bills',
            'shift',
            'settings',
          ];

          readAllStoresInsideTx(
            tx,
            allStores,
            (raw) => {
              const stores = (raw.stores as StoreBranch[]) || [];
              const products = (raw.products as StoredProduct[]) || [];
              const branchInventory = (raw.branch_inventory as BranchInventoryRecord[]) || [];
              const transactions = (raw.transactions as StoredTransaction[]) || [];
              const ledger = (raw.stock_ledger as StockLedgerEntry[]) || [];
              const pending = (raw.pending_uploads as PendingUploadRecord[]) || [];
              const customers = (raw.customers as StoredCustomer[]) || [];
              const vouchers = (raw.vouchers as StoredVoucher[]) || [];
              const bills = (raw.bills as StoredBill[]) || [];
              const shifts = (raw.shift as StoredShift[]) || [];
              const settings = (raw.settings as SettingRecord[]) || [];

              const before = buildMigrationSnapshot({
                stores,
                products,
                branchInventory,
                transactions,
                ledger,
                pending,
              });

              const migrated = {
                storesNormalized: 0,
                branchInventoryCreated: 0,
                transactionsMapped: 0,
                ledgerMapped: 0,
                pendingMapped: 0,
                customersMapped: 0,
                vouchersMapped: 0,
                billsMapped: 0,
                shiftsMapped: 0,
              };
              const unmappedRecords: UnmappedMigrationRecord[] = [];
              const globalProductItems: GlobalProductMigrationItem[] = [];
              const globalAffectedBranches = new Set<string>();
              let globalInventoryCreatedCount = 0;

              const storesObj = tx.objectStore('stores');
              const invObj = tx.objectStore('branch_inventory');
              const txObj = tx.objectStore('transactions');
              const ledgerObj = tx.objectStore('stock_ledger');
              const pendingObj = tx.objectStore('pending_uploads');
              const customersObj = tx.objectStore('customers');
              const vouchersObj = tx.objectStore('vouchers');
              const billsObj = tx.objectStore('bills');
              const shiftObj = tx.objectStore('shift');
              const settingsObj = tx.objectStore('settings');

              // Step A: Normalize all stores with permanent immutable branch_id
              const normalizedStores: StoreBranch[] = [];
              const validBranchIds = new Set<string>();
              for (let i = 0; i < stores.length; i++) {
                const orig = stores[i];
                const normalized = ensureStorePermanentBranchId(orig, nowMs + i);
                normalizedStores.push(normalized);
                validBranchIds.add(normalized.branch_id);

                if (orig.branch_id !== normalized.branch_id || orig.id !== normalized.id) {
                  storesObj.put(normalized);
                  migrated.storesNormalized += 1;
                }
              }

              // Step B: Seed branch_inventory non-destructively from legacy products
              // Phase 2.7.1 Hardening:
              // - NEVER overwrites existing branch_inventory rows and NEVER creates duplicates.
              // - NEVER blindly duplicates finite legacy global (`storeId = 'all'`) stock
              //   across multiple branches under the default safe policy!
              const existingInvKeys = new Set(branchInventory.map((r) => String(r.id)));
              const afterInventory: BranchInventoryRecord[] = [...branchInventory];
              const allNormalizedBranchIds = normalizedStores.map((s) => s.branch_id as string);

              const createInvRowIfMissing = (
                bId: string,
                pid: string,
                qty: number | null,
                updatedAt: number
              ): string | null => {
                const invKey = buildBranchInventoryKey(bId, pid);
                if (existingInvKeys.has(invKey)) {
                  return null;
                }
                const newRow: BranchInventoryRecord = {
                  id: invKey,
                  branch_id: bId,
                  product_id: pid,
                  quantity: qty,
                  updated_at: updatedAt,
                  version: 1,
                };
                invObj.put(newRow);
                existingInvKeys.add(invKey);
                afterInventory.push(newRow);
                migrated.branchInventoryCreated += 1;
                return invKey;
              };

              for (const prod of products) {
                if (!prod || !prod.id) continue;
                const pid = String(prod.id);
                const rawStoreId = String(prod.storeId || '').trim();
                const isGlobal =
                  rawStoreId === '' ||
                  rawStoreId.toLowerCase() === 'all' ||
                  rawStoreId.toLowerCase() === 'semua';
                const qty = normalizeStockValue(prod.stock);
                const prodUpdatedAt = Number(prod.updatedAt) || nowMs;

                if (isGlobal) {
                  for (const bId of allNormalizedBranchIds) {
                    globalAffectedBranches.add(bId);
                  }

                  // Case 0: No registered stores at all -> unmigratable
                  if (allNormalizedBranchIds.length === 0) {
                    const item: GlobalProductMigrationItem = {
                      productId: pid,
                      productName: prod.name || pid,
                      legacyStock: qty,
                      affectedBranchIds: [],
                      status: 'unmigratable',
                      createdInventoryIds: [],
                      reason: 'Tidak ada cabang terdaftar di database lokal.',
                    };
                    globalProductItems.push(item);
                    unmappedRecords.push({
                      storeName: 'products',
                      recordId: pid,
                      rawBranch: prod.branch,
                      rawStoreId: rawStoreId || 'all',
                      reason: item.reason,
                    });
                    continue;
                  }

                  // Case 1: Unlimited stock (null) OR single-branch DB -> unambiguous, safe to migrate
                  if (qty === null || allNormalizedBranchIds.length === 1) {
                    const createdIds: string[] = [];
                    for (const bId of allNormalizedBranchIds) {
                      const createdKey = createInvRowIfMissing(bId, pid, qty, prodUpdatedAt);
                      if (createdKey) {
                        createdIds.push(createdKey);
                        globalInventoryCreatedCount += 1;
                      }
                    }
                    globalProductItems.push({
                      productId: pid,
                      productName: prod.name || pid,
                      legacyStock: qty,
                      affectedBranchIds: [...allNormalizedBranchIds],
                      status: 'migrated',
                      createdInventoryIds: createdIds,
                      reason:
                        qty === null
                          ? 'Stok unlimited (null) aman diinisialisasi ke semua cabang tanpa duplikasi stok terbatas.'
                          : 'Database hanya memiliki 1 cabang terdaftar; aman dimigrasikan tanpa duplikasi.',
                    });
                    continue;
                  }

                  // Case 2: Multi-branch DB (>= 2 branches) with FINITE legacy global stock
                  const missingBranches = allNormalizedBranchIds.filter(
                    (bId) => !existingInvKeys.has(buildBranchInventoryKey(bId, pid))
                  );

                  if (missingBranches.length === 0) {
                    // Already explicitly mapped for all branches in a prior step
                    globalProductItems.push({
                      productId: pid,
                      productName: prod.name || pid,
                      legacyStock: qty,
                      affectedBranchIds: [...allNormalizedBranchIds],
                      status: 'migrated',
                      createdInventoryIds: [],
                      reason: 'Seluruh cabang sudah memiliki record branch_inventory (idempotent).',
                    });
                    continue;
                  }

                  if (policy === 'manual_if_multi_branch') {
                    // SAFE DEFAULT: NEVER auto-duplicate finite global stock across 2+ branches!
                    const item: GlobalProductMigrationItem = {
                      productId: pid,
                      productName: prod.name || pid,
                      legacyStock: qty,
                      affectedBranchIds: [...missingBranches],
                      status: 'manual_mapping_required',
                      createdInventoryIds: [],
                      reason: `Produk global (storeId='all') memiliki stok terbatas (${qty}) pada ${allNormalizedBranchIds.length} cabang. Tidak diduplikasi otomatis; memerlukan pemetaan stok per cabang secara eksplisit.`,
                    };
                    globalProductItems.push(item);
                    unmappedRecords.push({
                      storeName: 'products',
                      recordId: pid,
                      rawBranch: prod.branch,
                      rawStoreId: rawStoreId || 'all',
                      reason: item.reason,
                    });
                    continue;
                  }

                  if (policy === 'single_primary_branch') {
                    const primaryId = String(options.primaryBranchId || '').trim();
                    if (!primaryId || !validBranchIds.has(primaryId)) {
                      const item: GlobalProductMigrationItem = {
                        productId: pid,
                        productName: prod.name || pid,
                        legacyStock: qty,
                        affectedBranchIds: [...missingBranches],
                        status: 'unmigratable',
                        createdInventoryIds: [],
                        reason: `Kebijakan single_primary_branch membutuhkan primaryBranchId terdaftar yang valid (diterima: "${primaryId}").`,
                      };
                      globalProductItems.push(item);
                      unmappedRecords.push({
                        storeName: 'products',
                        recordId: pid,
                        rawBranch: prod.branch,
                        rawStoreId: rawStoreId || 'all',
                        reason: item.reason,
                      });
                      continue;
                    }
                    const createdIds: string[] = [];
                    const createdKey = createInvRowIfMissing(primaryId, pid, qty, prodUpdatedAt);
                    if (createdKey) {
                      createdIds.push(createdKey);
                      globalInventoryCreatedCount += 1;
                    }
                    globalProductItems.push({
                      productId: pid,
                      productName: prod.name || pid,
                      legacyStock: qty,
                      affectedBranchIds: [primaryId],
                      status: 'migrated',
                      createdInventoryIds: createdIds,
                      reason: `Stok historis (${qty}) dialokasikan secara eksplisit hanya ke cabang utama (${primaryId}).`,
                    });
                    continue;
                  }

                  if (policy === 'explicit_distribution') {
                    const distForProd = options.explicitDistribution?.[pid];
                    if (!distForProd || typeof distForProd !== 'object') {
                      const item: GlobalProductMigrationItem = {
                        productId: pid,
                        productName: prod.name || pid,
                        legacyStock: qty,
                        affectedBranchIds: [...missingBranches],
                        status: 'manual_mapping_required',
                        createdInventoryIds: [],
                        reason: 'Produk global belum memiliki entri pada explicitDistribution; memerlukan pemetaan manual.',
                      };
                      globalProductItems.push(item);
                      unmappedRecords.push({
                        storeName: 'products',
                        recordId: pid,
                        rawBranch: prod.branch,
                        rawStoreId: rawStoreId || 'all',
                        reason: item.reason,
                      });
                      continue;
                    }
                    const createdIds: string[] = [];
                    const appliedBranches: string[] = [];
                    for (const [bId, explicitQty] of Object.entries(distForProd)) {
                      if (!validBranchIds.has(bId)) continue;
                      appliedBranches.push(bId);
                      const createdKey = createInvRowIfMissing(
                        bId,
                        pid,
                        normalizeStockValue(explicitQty),
                        prodUpdatedAt
                      );
                      if (createdKey) {
                        createdIds.push(createdKey);
                        globalInventoryCreatedCount += 1;
                      }
                    }
                    if (appliedBranches.length === 0) {
                      const item: GlobalProductMigrationItem = {
                        productId: pid,
                        productName: prod.name || pid,
                        legacyStock: qty,
                        affectedBranchIds: [...missingBranches],
                        status: 'unmigratable',
                        createdInventoryIds: [],
                        reason: 'explicitDistribution untuk produk ini tidak mengandung branch_id terdaftar yang valid.',
                      };
                      globalProductItems.push(item);
                      unmappedRecords.push({
                        storeName: 'products',
                        recordId: pid,
                        rawBranch: prod.branch,
                        rawStoreId: rawStoreId || 'all',
                        reason: item.reason,
                      });
                    } else {
                      globalProductItems.push({
                        productId: pid,
                        productName: prod.name || pid,
                        legacyStock: qty,
                        affectedBranchIds: appliedBranches,
                        status: 'migrated',
                        createdInventoryIds: createdIds,
                        reason: 'Stok didistribusikan sesuai explicitDistribution.',
                      });
                    }
                    continue;
                  }

                  // Explicit opt-in policy: 'initial_stock_per_branch'
                  const createdIds: string[] = [];
                  for (const bId of missingBranches) {
                    const createdKey = createInvRowIfMissing(bId, pid, qty, prodUpdatedAt);
                    if (createdKey) {
                      createdIds.push(createdKey);
                      globalInventoryCreatedCount += 1;
                    }
                  }
                  globalProductItems.push({
                    productId: pid,
                    productName: prod.name || pid,
                    legacyStock: qty,
                    affectedBranchIds: [...missingBranches],
                    status: 'migrated',
                    createdInventoryIds: createdIds,
                    reason: 'Kebijakan eksplisit initial_stock_per_branch diaktifkan oleh pemanggil.',
                  });
                  continue;
                }

                // Non-global branch-specific product
                let targetBranchId: string | null = null;
                if (validBranchIds.has(rawStoreId)) {
                  targetBranchId = rawStoreId;
                } else {
                  const lookup = resolvePermanentBranchId(normalizedStores, {
                    storeId: rawStoreId,
                    branch: prod.branch,
                  });
                  if (lookup.branchId) {
                    targetBranchId = lookup.branchId;
                  } else {
                    unmappedRecords.push({
                      storeName: 'products',
                      recordId: pid,
                      rawBranch: prod.branch,
                      rawStoreId,
                      reason:
                        lookup.matchedBy === 'ambiguous'
                          ? 'Nama cabang produk ambigu di lebih dari satu cabang'
                          : 'storeId produk tidak cocok dengan cabang terdaftar',
                    });
                  }
                }

                if (targetBranchId) {
                  createInvRowIfMissing(targetBranchId, pid, qty, prodUpdatedAt);
                }
              }

              // Step C: Map transactions to permanent branch_id (never guess unknown/ambiguous!)
              const afterTransactions: StoredTransaction[] = [];
              for (const trx of transactions) {
                if (
                  isValidPermanentBranchId(trx.branch_id) &&
                  validBranchIds.has(String(trx.branch_id))
                ) {
                  afterTransactions.push(trx);
                  continue;
                }
                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: trx.branch_id,
                  storeId: trx.storeId,
                  branch: trx.branch,
                });
                if (res.branchId) {
                  const updated: StoredTransaction = {
                    ...trx,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  };
                  txObj.put(updated);
                  afterTransactions.push(updated);
                  migrated.transactionsMapped += 1;
                } else {
                  const flagged: StoredTransaction = {
                    ...trx,
                    migration_status: 'unmapped_branch',
                  };
                  txObj.put(flagged);
                  afterTransactions.push(flagged);
                  unmappedRecords.push({
                    storeName: 'transactions',
                    recordId: String(trx.id),
                    rawBranch: trx.branch,
                    rawStoreId: trx.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang transaksi ambigu; butuh pemetaan manual'
                        : 'Cabang transaksi tidak ditemukan; ditandai unmapped_branch',
                  });
                }
              }

              // Step D: Map stock_ledger to permanent branch_id
              const afterLedger: StockLedgerEntry[] = [];
              for (const entry of ledger) {
                if (
                  isValidPermanentBranchId(entry.branch_id) &&
                  validBranchIds.has(String(entry.branch_id))
                ) {
                  afterLedger.push(entry);
                  continue;
                }
                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: entry.branch_id,
                  storeId: entry.storeId,
                  branch: entry.branch,
                });
                if (res.branchId) {
                  const updated: StockLedgerEntry = {
                    ...entry,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  };
                  ledgerObj.put(updated);
                  afterLedger.push(updated);
                  migrated.ledgerMapped += 1;
                } else {
                  const flagged: StockLedgerEntry = {
                    ...entry,
                    migration_status: 'unmapped_branch',
                  };
                  ledgerObj.put(flagged);
                  afterLedger.push(flagged);
                  unmappedRecords.push({
                    storeName: 'stock_ledger',
                    recordId: String(entry.id),
                    rawBranch: entry.branch,
                    rawStoreId: entry.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang ledger ambigu; butuh pemetaan manual'
                        : 'Cabang ledger tidak ditemukan; ditandai unmapped_branch',
                  });
                }
              }

              // Step E: Map pending_uploads to permanent branch_id
              const afterPending: PendingUploadRecord[] = [];
              for (const op of pending) {
                if (
                  isValidPermanentBranchId(op.branch_id) &&
                  validBranchIds.has(String(op.branch_id))
                ) {
                  afterPending.push(op);
                  continue;
                }
                const isGlobalOp =
                  op.type === 'setting' ||
                  op.type === 'settings' ||
                  op.type === 'store' ||
                  String(op.branch || '').toLowerCase() === 'all';

                const dataObj =
                  op.data && typeof op.data === 'object'
                    ? (op.data as { branch_id?: string; storeId?: string; branch?: string })
                    : undefined;

                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: op.branch_id || dataObj?.branch_id,
                  storeId: op.storeId || dataObj?.storeId,
                  branch: op.branch || dataObj?.branch,
                });

                if (res.branchId) {
                  const updated: PendingUploadRecord = {
                    ...op,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  };
                  pendingObj.put(updated);
                  afterPending.push(updated);
                  migrated.pendingMapped += 1;
                } else if (!isGlobalOp) {
                  const flagged: PendingUploadRecord = {
                    ...op,
                    migration_status: 'unmapped_branch',
                  };
                  pendingObj.put(flagged);
                  afterPending.push(flagged);
                  unmappedRecords.push({
                    storeName: 'pending_uploads',
                    recordId: String(op.id ?? op.opId),
                    rawBranch: op.branch,
                    rawStoreId: op.storeId || dataObj?.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang antrean sinkronisasi ambigu'
                        : 'Cabang antrean sinkronisasi tidak ditemukan',
                  });
                } else {
                  afterPending.push(op);
                }
              }

              // Step F: Map customers, vouchers, bills, shift non-destructively
              for (const c of customers) {
                if (isValidPermanentBranchId(c.branch_id) && validBranchIds.has(String(c.branch_id))) {
                  continue;
                }
                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: c.branch_id,
                  storeId: c.storeId,
                  branch: c.branch,
                });
                if (res.branchId) {
                  customersObj.put({
                    ...c,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  });
                  migrated.customersMapped += 1;
                } else if (c.branch && c.branch.toLowerCase() !== 'all') {
                  customersObj.put({ ...c, migration_status: 'unmapped_branch' });
                  unmappedRecords.push({
                    storeName: 'customers',
                    recordId: String(c.id),
                    rawBranch: c.branch,
                    rawStoreId: c.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang pelanggan ambigu'
                        : 'Cabang pelanggan tidak ditemukan',
                  });
                }
              }

              for (const v of vouchers) {
                if (isValidPermanentBranchId(v.branch_id) && validBranchIds.has(String(v.branch_id))) {
                  continue;
                }
                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: v.branch_id,
                  storeId: v.storeId,
                  branch: v.branch,
                });
                if (res.branchId) {
                  vouchersObj.put({
                    ...v,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  });
                  migrated.vouchersMapped += 1;
                } else if (v.branch && v.branch.toLowerCase() !== 'all') {
                  vouchersObj.put({ ...v, migration_status: 'unmapped_branch' });
                  unmappedRecords.push({
                    storeName: 'vouchers',
                    recordId: String(v.id),
                    rawBranch: v.branch,
                    rawStoreId: v.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang voucher ambigu'
                        : 'Cabang voucher tidak ditemukan',
                  });
                }
              }

              for (const b of bills) {
                if (isValidPermanentBranchId(b.branch_id) && validBranchIds.has(String(b.branch_id))) {
                  continue;
                }
                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: b.branch_id,
                  storeId: b.storeId,
                  branch: b.branch,
                });
                if (res.branchId) {
                  billsObj.put({
                    ...b,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  });
                  migrated.billsMapped += 1;
                } else {
                  billsObj.put({ ...b, migration_status: 'unmapped_branch' });
                  unmappedRecords.push({
                    storeName: 'bills',
                    recordId: String(b.id),
                    rawBranch: b.branch,
                    rawStoreId: b.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang tagihan tersimpan ambigu'
                        : 'Cabang tagihan tersimpan tidak ditemukan',
                  });
                }
              }

              for (const s of shifts) {
                if (isValidPermanentBranchId(s.branch_id) && validBranchIds.has(String(s.branch_id))) {
                  continue;
                }
                const res = resolvePermanentBranchId(normalizedStores, {
                  branch_id: s.branch_id,
                  storeId: s.storeId,
                  branch: s.branch,
                });
                if (res.branchId) {
                  shiftObj.put({
                    ...s,
                    branch_id: res.branchId,
                    storeId: res.branchId,
                    migration_status: 'mapped',
                  });
                  migrated.shiftsMapped += 1;
                } else {
                  shiftObj.put({ ...s, migration_status: 'unmapped_branch' });
                  unmappedRecords.push({
                    storeName: 'shift',
                    recordId: String(s.id),
                    rawBranch: s.branch,
                    rawStoreId: s.storeId,
                    reason:
                      res.matchedBy === 'ambiguous'
                        ? 'Nama cabang shift ambigu'
                        : 'Cabang shift tidak ditemukan',
                  });
                }
              }

              const after = buildMigrationSnapshot({
                stores: normalizedStores,
                products,
                branchInventory: afterInventory,
                transactions: afterTransactions,
                ledger: afterLedger,
                pending: afterPending,
              });

              const prevSetting = settings.find((r) => r.key === MIGRATION_REPORT_SETTING_KEY);
              const prevRunCount =
                prevSetting &&
                prevSetting.value &&
                typeof prevSetting.value === 'object' &&
                'runCount' in prevSetting.value
                  ? Number((prevSetting.value as { runCount?: number }).runCount || 0)
                  : 0;

              const manualMappingRequired = globalProductItems.filter(
                (i) => i.status === 'manual_mapping_required'
              );
              const unmigratableProducts = globalProductItems.filter(
                (i) => i.status === 'unmigratable'
              );
              const globalProductsReport: GlobalProductsMigrationSummary = {
                policy,
                globalProductsFound: globalProductItems.length,
                affectedBranchIds: Array.from(globalAffectedBranches),
                inventoryRecordsCreated: globalInventoryCreatedCount,
                manualMappingRequiredCount: manualMappingRequired.length,
                unmigratableCount: unmigratableProducts.length,
                items: globalProductItems,
                manualMappingRequired,
                unmigratableProducts,
              };

              const report: BranchMigrationReport = {
                version: NUSAPOS_IDB_VERSION,
                runCount: prevRunCount + 1,
                lastRunAt: nowIso,
                policy,
                before,
                after,
                migrated,
                globalProductsReport,
                unmappedRecords,
              };

              settingsObj.put({
                key: MIGRATION_REPORT_SETTING_KEY,
                value: report,
              });

              done(report);
            },
            fail
          );
        }
      )
    );
  }

  // ============================================================================
  // STOCK LEDGER QUERIES (BRANCH-AWARE)
  // ============================================================================

  async getStockLedger(filter: StockLedgerFilter = {}): Promise<StockLedgerEntry[]> {
    let rows: StockLedgerEntry[];
    if (filter.branchId) {
      rows = await this.getByIndex<StockLedgerEntry>('stock_ledger', 'by_branch_id', filter.branchId);
      // Fallback include legacy entries whose storeId matches branchId even if branch_id wasn't indexed yet
      if (rows.length === 0) {
        rows = await this.getAll<StockLedgerEntry>('stock_ledger');
      }
    } else if (filter.productId) {
      rows = await this.getByIndex<StockLedgerEntry>('stock_ledger', 'by_productId', filter.productId);
    } else if (filter.opId) {
      rows = await this.getByIndex<StockLedgerEntry>('stock_ledger', 'by_opId', filter.opId);
    } else if (filter.mode) {
      rows = await this.getByIndex<StockLedgerEntry>('stock_ledger', 'by_mode', filter.mode);
    } else {
      rows = await this.getAll<StockLedgerEntry>('stock_ledger');
    }

    const filtered = rows.filter((entry) => {
      if (filter.productId && String(entry.productId) !== String(filter.productId)) return false;
      if (filter.opId && String(entry.opId) !== String(filter.opId)) return false;
      if (filter.mode && entry.mode !== filter.mode) return false;
      if (filter.branch && String(entry.branch) !== String(filter.branch)) return false;
      if (filter.branchId) {
        const entryBranch = String(entry.branch_id || entry.storeId || '');
        if (entryBranch !== String(filter.branchId)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (filter.limit && filter.limit > 0) {
      return filtered.slice(0, filter.limit);
    }
    return filtered;
  }
}
