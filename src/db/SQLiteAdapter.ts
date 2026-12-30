import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite';
import type {
  BranchInventoryRecord,
  BranchMigrationOptions,
  BranchMigrationReport,
  BranchMigrationSnapshot,
  GlobalProductMigrationItem,
  GlobalProductMigrationPolicy,
  StockConflict,
  StockLedgerEntry,
  StoreBranch,
  UnmappedMigrationRecord,
} from '../types/pos';
import {
  buildBranchInventoryKey,
  ensureStorePermanentBranchId,
  getStoreBranchId,
  isCanonicalPermanentBranchId,
  isValidPermanentBranchId,
  projectProductsForBranch,
  resolvePermanentBranchId,
  validateRegisteredBranchId,
} from '../utils/branchIdentity';
import { sanitizePendingOperation } from '../utils/authClient';
import type { DatabaseAdapter } from './DatabaseAdapter';
import { SQLITE_TARGET_SCHEMA_VERSION } from './migrations';
import { NUSAPOS_SQLITE_DDL_STATEMENTS } from './sqliteSchema';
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
  CartRecord,
  DatabaseCapabilities,
  PendingUploadRecord,
  SettingRecord,
  StockDeltaDescriptor,
  StockLedgerFilter,
  StoreName,
  StoredBill,
  StoredCustomer,
  StoredProduct,
  StoredShift,
  StoredTransaction,
  StoredVoucher,
  SyncStateRecord,
  SyncStateValue,
} from './types';

export type SqlValue = string | number | null;

export interface SQLiteDriver {
  open(dbName: string): Promise<void>;
  close(): Promise<void> | void;
  execute(sql: string): Promise<void>;
  run(sql: string, params?: SqlValue[]): Promise<{ changes: number; lastId?: number }>;
  query<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
  beginTransaction(): Promise<void>;
  commitTransaction(): Promise<void>;
  rollbackTransaction(): Promise<void>;
}

/**
 * Native Capacitor SQLite driver backed by `@capacitor-community/sqlite`.
 * Runs inside the Android APK WebView with WAL journal mode and foreign keys enforced.
 */
export class CapacitorSQLiteDriver implements SQLiteDriver {
  private connection: SQLiteConnection;
  private db: SQLiteDBConnection | null = null;
  private dbName = 'nusapos_sqlite';

  constructor() {
    this.connection = new SQLiteConnection(CapacitorSQLite);
  }

  async open(dbName: string): Promise<void> {
    this.dbName = dbName;
    if (this.db) return;
    const ret = await this.connection.checkConnectionsConsistency();
    const isConn = (await this.connection.isConnection(dbName, false)).result;
    if (ret.result && isConn) {
      this.db = await this.connection.retrieveConnection(dbName, false);
    } else {
      this.db = await this.connection.createConnection(
        dbName,
        false,
        'no-encryption',
        SQLITE_TARGET_SCHEMA_VERSION,
        false
      );
    }
    await this.db.open();
    await this.db.execute('PRAGMA foreign_keys = ON;', false);
  }

  async close(): Promise<void> {
    if (!this.db) return;
    try {
      await this.connection.closeConnection(this.dbName, false);
    } finally {
      this.db = null;
    }
  }

  async execute(sql: string): Promise<void> {
    if (!this.db) throw new Error('SQLite connection is not open');
    await this.db.execute(sql, false);
  }

  async run(sql: string, params: SqlValue[] = []): Promise<{ changes: number; lastId?: number }> {
    if (!this.db) throw new Error('SQLite connection is not open');
    const res = await this.db.run(sql, params, false);
    return {
      changes: Number(res.changes?.changes ?? 0),
      lastId: typeof res.changes?.lastId === 'number' ? res.changes.lastId : undefined,
    };
  }

  async query<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    if (!this.db) throw new Error('SQLite connection is not open');
    const res = await this.db.query(sql, params);
    return (res.values ?? []) as T[];
  }

  async beginTransaction(): Promise<void> {
    await this.execute('BEGIN IMMEDIATE;');
  }

  async commitTransaction(): Promise<void> {
    await this.execute('COMMIT;');
  }

  async rollbackTransaction(): Promise<void> {
    await this.execute('ROLLBACK;');
  }
}

const DEFAULT_SYNC_STATE: SyncStateValue = {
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

const MAX_PROCESSED_OPS = 500;
const BRANCH_MIGRATION_REPORT_KEY = 'branch_migration_report';

function normalizeStock(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function appendProcessedOp(existing: string[], opId: string): string[] {
  const next = existing.includes(opId) ? [...existing] : [...existing, opId];
  return next.length > MAX_PROCESSED_OPS ? next.slice(-MAX_PROCESSED_OPS) : next;
}

function makeLedgerId(opId: string, productId: string, suffix: string): string {
  return `LED-${opId}-${productId}-${suffix}`;
}

const ALLOWED_STORES: ReadonlySet<StoreName> = new Set([
  'products',
  'customers',
  'transactions',
  'vouchers',
  'bills',
  'stores',
  'settings',
  'shift',
  'pending_uploads',
  'sync_state',
  'cart',
  'stock_ledger',
  'branch_inventory',
]);

export interface SQLiteAdapterOptions {
  dbName?: string;
  driver?: SQLiteDriver;
}

/**
 * Production SQLite implementation of `DatabaseAdapter` (Phase 3).
 *
 * Security & Branch Isolation Guarantees (parity with Phase 2.7.1 IndexedDBAdapter):
 * - All SQL queries use strict positional parameter binding (`?`).
 * - `PRAGMA foreign_keys = ON` enforced at connection open.
 * - Zero global `prod.stock` fallback on checkout, cancel approval, relative stock add, or catalog projection.
 * - Strict registered permanent `branch_id` validation against `stores` inside every atomic transaction.
 * - Safe default `'manual_if_multi_branch'` policy for legacy global (`storeId = 'all'`) products.
 */
export class SQLiteAdapter implements DatabaseAdapter {
  private readonly dbName: string;
  private readonly driver: SQLiteDriver;
  private opened = false;
  private txLock: Promise<void> = Promise.resolve();

  constructor(options?: SQLiteAdapterOptions) {
    this.dbName = options?.dbName ?? 'nusapos_sqlite';
    this.driver = options?.driver ?? new CapacitorSQLiteDriver();
  }

  getCapabilities(): DatabaseCapabilities {
    return {
      engine: 'sqlite',
      schemaVersion: SQLITE_TARGET_SCHEMA_VERSION,
      supportsAtomicTransactions: true,
      supportsStockLedger: true,
      supportsBranchInventory: true,
    };
  }

  async open(): Promise<unknown> {
    if (this.opened) return this.driver;
    await this.driver.open(this.dbName);
    for (const stmt of NUSAPOS_SQLITE_DDL_STATEMENTS) {
      await this.driver.execute(stmt);
    }
    try {
      const productCols = await this.driver.query<{ name?: string }>('PRAGMA table_info(products)');
      if (productCols.length > 0) {
        const prodColNames = new Set(productCols.map((c) => String(c.name || '').toLowerCase()));
        if (!prodColNames.has('cost_price')) {
          await this.driver.execute('ALTER TABLE products ADD COLUMN cost_price REAL NOT NULL DEFAULT 0');
        }
        if (!prodColNames.has('description')) {
          await this.driver.execute("ALTER TABLE products ADD COLUMN description TEXT NOT NULL DEFAULT ''");
        }
        if (!prodColNames.has('image_drive_file_id')) {
          await this.driver.execute('ALTER TABLE products ADD COLUMN image_drive_file_id TEXT NULL');
        }
        if (!prodColNames.has('image_drive_url')) {
          await this.driver.execute('ALTER TABLE products ADD COLUMN image_drive_url TEXT NULL');
        }
        if (!prodColNames.has('image_updated_at')) {
          await this.driver.execute('ALTER TABLE products ADD COLUMN image_updated_at INTEGER NULL');
        }
      }
      const storeCols = await this.driver.query<{ name?: string }>('PRAGMA table_info(stores)');
      if (storeCols.length > 0) {
        const colNames = new Set(storeCols.map((c) => String(c.name || '').toLowerCase()));
        if (!colNames.has('workspace_verifier_json')) {
          await this.driver.execute('ALTER TABLE stores ADD COLUMN workspace_verifier_json TEXT NULL');
        }
        if (!colNames.has('primary_blackout_device_id')) {
          await this.driver.execute('ALTER TABLE stores ADD COLUMN primary_blackout_device_id TEXT NULL');
        }
        if (!colNames.has('primary_blackout_device_label')) {
          await this.driver.execute('ALTER TABLE stores ADD COLUMN primary_blackout_device_label TEXT NULL');
        }
      }
    } catch {
      // Ignore if driver does not support PRAGMA table_info or column already exists
    }
    await this.driver.run(
      `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
      [SQLITE_TARGET_SCHEMA_VERSION, 'nusapos_phase3_google_drive_sqlite', new Date().toISOString()]
    );
    this.opened = true;
    return this.driver;
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    void this.driver.close();
  }

  private async ensureOpen(): Promise<void> {
    if (!this.opened) await this.open();
  }

  private async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureOpen();
    let release!: () => void;
    const prev = this.txLock;
    this.txLock = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      await this.driver.beginTransaction();
      try {
        const result = await fn();
        await this.driver.commitTransaction();
        return result;
      } catch (err) {
        try {
          await this.driver.rollbackTransaction();
        } catch {
          // Ignore rollback error if transaction already rolled back
        }
        throw err;
      }
    } finally {
      release();
    }
  }

  private assertValidStore(storeName: StoreName): void {
    if (!ALLOWED_STORES.has(storeName)) {
      throw new Error(`Unsupported store name: ${String(storeName)}`);
    }
  }

  // ==================== ROW MAPPERS ====================

  private rowToStore(r: Record<string, unknown>): StoreBranch {
    return {
      id: String(r.id),
      branch_id: String(r.branch_id),
      name: String(r.name),
      address: String(r.address ?? ''),
      tax: r.tax === null || r.tax === undefined ? null : Number(r.tax),
      service: r.service === null || r.service === undefined ? null : Number(r.service),
      username: r.username == null ? undefined : String(r.username),
      passwordHash: r.password_hash == null ? undefined : String(r.password_hash),
      passwordSalt: r.password_salt == null ? undefined : String(r.password_salt),
      offlineVerifier: parseJsonSafe(r.offline_verifier_json, null),
      workspaceVerifier: parseJsonSafe(r.workspace_verifier_json, null),
      primaryBlackoutDeviceId:
        r.primary_blackout_device_id == null ? undefined : String(r.primary_blackout_device_id),
      primaryBlackoutDeviceLabel:
        r.primary_blackout_device_label == null ? undefined : String(r.primary_blackout_device_label),
      terminalId: String(r.terminal_id ?? 'K01'),
      cashierName: String(r.cashier_name ?? 'Kasir'),
      receiptConfig: parseJsonSafe(r.receipt_config_json, null),
      active: Number(r.active ?? 1) === 1,
      createdAt: r.created_at == null ? undefined : Number(r.created_at),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  private rowToProduct(r: Record<string, unknown>): StoredProduct {
    const rawCost = Number(r.cost_price ?? 0);
    const costPrice = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    return {
      id: String(r.id),
      name: String(r.name),
      description: r.description == null ? '' : String(r.description),
      barcode: String(r.barcode ?? ''),
      category: String(r.category ?? 'Umum'),
      price: Number(r.price ?? 0),
      costPrice,
      imageDriveFileId: r.image_drive_file_id == null ? undefined : String(r.image_drive_file_id),
      imageDriveUrl: r.image_drive_url == null ? undefined : String(r.image_drive_url),
      imageUpdatedAt: r.image_updated_at == null ? undefined : Number(r.image_updated_at),
      stock: normalizeStock(r.stock),
      storeId: String(r.store_id ?? 'all'),
      branch_id: r.branch_id == null ? undefined : String(r.branch_id),
      branch: r.branch == null ? undefined : String(r.branch),
      version: Number(r.version ?? 1),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  private rowToBranchInventory(r: Record<string, unknown>): BranchInventoryRecord {
    return {
      id: String(r.id),
      branch_id: String(r.branch_id),
      product_id: String(r.product_id),
      quantity: normalizeStock(r.quantity),
      version: Number(r.version ?? 1),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  private rowToStockLedger(r: Record<string, unknown>): StockLedgerEntry {
    return {
      id: String(r.id),
      opId: String(r.op_id),
      productId: String(r.product_id),
      productName: String(r.product_name),
      barcode: String(r.barcode ?? ''),
      delta: Number(r.delta ?? 0),
      mode: String(r.mode) as StockLedgerEntry['mode'],
      previousStock: normalizeStock(r.previous_stock),
      newStock: normalizeStock(r.new_stock),
      note: String(r.note ?? ''),
      referenceTxId: r.reference_tx_id == null ? undefined : String(r.reference_tx_id),
      cashier: String(r.cashier ?? 'Kasir'),
      terminalId: String(r.terminal_id ?? 'K01'),
      branch: String(r.branch ?? ''),
      storeId: r.store_id == null ? undefined : String(r.store_id),
      branch_id: String(r.branch_id),
      createdAt: String(r.created_at),
      synced: Number(r.synced ?? 0) === 1,
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  private rowToTransaction(r: Record<string, unknown>): StoredTransaction {
    return {
      id: String(r.id),
      opId: r.op_id == null ? undefined : String(r.op_id),
      idempotencyKey: String(r.idempotency_key),
      terminalId: String(r.terminal_id ?? 'K01'),
      date: String(r.date),
      items: parseJsonSafe(r.items_json, []),
      subtotal: Number(r.subtotal ?? 0),
      tax: Number(r.tax ?? 0),
      service: Number(r.service ?? 0),
      taxRate: Number(r.tax_rate ?? 0),
      serviceRate: Number(r.service_rate ?? 0),
      total: Number(r.total ?? 0),
      payAmount: Number(r.pay_amount ?? 0),
      change: Number(r.change_amount ?? 0),
      method: String(r.method) as StoredTransaction['method'],
      customer: String(r.customer ?? 'Guest'),
      cashier: String(r.cashier ?? 'Kasir'),
      shiftId: r.shift_id == null ? null : String(r.shift_id),
      branch: String(r.branch),
      storeId: String(r.store_id),
      branch_id: String(r.branch_id),
      status: String(r.status) as StoredTransaction['status'],
      cancelOpId: r.cancel_op_id == null ? undefined : String(r.cancel_op_id),
      cancelOpKey: r.cancel_op_key == null ? undefined : String(r.cancel_op_key),
      synced: Number(r.synced ?? 0) === 1,
      conflictNote: r.conflict_note == null ? undefined : String(r.conflict_note),
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  private rowToCustomer(r: Record<string, unknown>): StoredCustomer {
    return {
      id: String(r.id),
      name: String(r.name),
      phone: String(r.phone ?? ''),
      email: String(r.email ?? ''),
      address: String(r.address ?? ''),
      branch: r.branch == null ? undefined : String(r.branch),
      storeId: r.store_id == null ? undefined : String(r.store_id),
      branch_id: r.branch_id == null ? undefined : String(r.branch_id),
      updatedAt: Number(r.updated_at ?? 0),
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  private rowToVoucher(r: Record<string, unknown>): StoredVoucher {
    return {
      id: String(r.id),
      code: String(r.code),
      type: String(r.type) as StoredVoucher['type'],
      amount: Number(r.amount ?? 0),
      description: String(r.description ?? ''),
      branch: r.branch == null ? undefined : String(r.branch),
      storeId: r.store_id == null ? undefined : String(r.store_id),
      branch_id: r.branch_id == null ? undefined : String(r.branch_id),
      updatedAt: Number(r.updated_at ?? 0),
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  private rowToBill(r: Record<string, unknown>): StoredBill {
    return {
      id: String(r.id),
      cart: parseJsonSafe(r.cart_json, []),
      customer: String(r.customer ?? 'Guest'),
      total: Number(r.total ?? 0),
      date: String(r.date),
      branch: String(r.branch),
      storeId: r.store_id == null ? undefined : String(r.store_id),
      branch_id: r.branch_id == null ? undefined : String(r.branch_id),
      cashier: String(r.cashier ?? 'Kasir'),
      terminalId: String(r.terminal_id ?? 'K01'),
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  private rowToShift(r: Record<string, unknown>): StoredShift {
    return {
      id: String(r.id),
      startTime: String(r.start_time),
      endTime: r.end_time == null ? null : String(r.end_time),
      startCash: Number(r.start_cash ?? 0),
      endCash: Number(r.end_cash ?? 0),
      branch: String(r.branch),
      storeId: r.store_id == null ? undefined : String(r.store_id),
      branch_id: r.branch_id == null ? undefined : String(r.branch_id),
      terminalId: String(r.terminal_id ?? 'K01'),
      cashier: String(r.cashier ?? 'Kasir'),
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  private rowToPending(r: Record<string, unknown>): PendingUploadRecord {
    const extra = parseJsonSafe<Record<string, unknown>>(r.payload_json, {});
    return {
      ...extra,
      id: String(r.id),
      opId: String(r.op_id),
      idempotencyKey: String(r.idempotency_key),
      type: r.type == null ? undefined : String(r.type),
      action: String(r.action),
      branch: r.branch == null ? undefined : String(r.branch),
      storeId: r.store_id == null ? undefined : String(r.store_id),
      branch_id: r.branch_id == null ? undefined : String(r.branch_id),
      terminalId: r.terminal_id == null ? undefined : String(r.terminal_id),
      cashier: r.cashier == null ? undefined : String(r.cashier),
      cancelOpKey: r.cancel_op_key == null ? undefined : String(r.cancel_op_key),
      createdAt: Number(r.created_at ?? 0),
      migration_status:
        r.migration_status == null
          ? undefined
          : (String(r.migration_status) as 'mapped' | 'unmapped_branch'),
    };
  }

  // ==================== LOW-LEVEL CRUD ====================

  private async upsertStoreRecord(storeName: StoreName, item: unknown): Promise<IDBValidKey> {
    this.assertValidStore(storeName);
    const now = Date.now();
    switch (storeName) {
      case 'stores': {
        const s = ensureStorePermanentBranchId(item as StoreBranch);
        const branchId = getStoreBranchId(s);
        await this.driver.run(
          `INSERT INTO stores (
            id, branch_id, name, address, tax, service, username, password_hash, password_salt,
            offline_verifier_json, workspace_verifier_json, primary_blackout_device_id, primary_blackout_device_label,
            terminal_id, cashier_name, active, receipt_config_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            branch_id = excluded.branch_id,
            name = excluded.name,
            address = excluded.address,
            tax = excluded.tax,
            service = excluded.service,
            username = excluded.username,
            password_hash = excluded.password_hash,
            password_salt = excluded.password_salt,
            offline_verifier_json = excluded.offline_verifier_json,
            workspace_verifier_json = excluded.workspace_verifier_json,
            primary_blackout_device_id = excluded.primary_blackout_device_id,
            primary_blackout_device_label = excluded.primary_blackout_device_label,
            terminal_id = excluded.terminal_id,
            cashier_name = excluded.cashier_name,
            active = excluded.active,
            receipt_config_json = excluded.receipt_config_json,
            created_at = COALESCE(stores.created_at, excluded.created_at),
            updated_at = excluded.updated_at`,
          [
            s.id,
            branchId,
            s.name,
            s.address ?? '',
            s.tax ?? null,
            s.service ?? null,
            s.username ?? null,
            s.passwordHash ?? null,
            s.passwordSalt ?? null,
            s.offlineVerifier ? JSON.stringify(s.offlineVerifier) : null,
            s.workspaceVerifier ? JSON.stringify(s.workspaceVerifier) : null,
            s.primaryBlackoutDeviceId ?? null,
            s.primaryBlackoutDeviceLabel ?? null,
            s.terminalId ?? 'K01',
            s.cashierName ?? 'Kasir',
            s.active === false ? 0 : 1,
            s.receiptConfig ? JSON.stringify(s.receiptConfig) : null,
            s.createdAt ?? now,
            s.updatedAt ?? now,
          ]
        );
        return s.id;
      }
      case 'products': {
        const p = item as StoredProduct & { costPrice?: number; buyPrice?: number };
        const rawCost = Number(p.costPrice ?? p.buyPrice ?? 0);
        const costPrice = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
        await this.driver.run(
          `INSERT INTO products (
            id, name, description, barcode, category, price, cost_price, image_drive_file_id, image_drive_url, image_updated_at,
            stock, store_id, branch_id, branch, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            barcode = excluded.barcode,
            category = excluded.category,
            price = excluded.price,
            cost_price = excluded.cost_price,
            image_drive_file_id = excluded.image_drive_file_id,
            image_drive_url = excluded.image_drive_url,
            image_updated_at = excluded.image_updated_at,
            stock = excluded.stock,
            store_id = excluded.store_id,
            branch_id = excluded.branch_id,
            branch = excluded.branch,
            version = excluded.version,
            updated_at = excluded.updated_at`,
          [
            String(p.id),
            String(p.name ?? ''),
            String(p.description ?? ''),
            String(p.barcode ?? ''),
            String(p.category ?? 'Umum'),
            Number(p.price ?? 0),
            costPrice,
            p.imageDriveFileId ?? null,
            p.imageDriveUrl ?? null,
            p.imageUpdatedAt ?? null,
            normalizeStock(p.stock),
            String(p.storeId ?? 'all'),
            p.branch_id ?? null,
            p.branch ?? null,
            Number(p.version ?? 1),
            Number(p.updatedAt ?? now),
          ]
        );
        return String(p.id);
      }
      case 'branch_inventory': {
        const inv = item as BranchInventoryRecord;
        const id = inv.id || buildBranchInventoryKey(inv.branch_id, inv.product_id);
        await this.driver.run(
          `INSERT INTO branch_inventory (id, branch_id, product_id, quantity, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(branch_id, product_id) DO UPDATE SET
             id = excluded.id,
             quantity = excluded.quantity,
             version = excluded.version,
             updated_at = excluded.updated_at`,
          [
            id,
            inv.branch_id,
            inv.product_id,
            normalizeStock(inv.quantity),
            Number(inv.version ?? 1),
            Number(inv.updated_at ?? now),
          ]
        );
        return id;
      }
      case 'stock_ledger': {
        const l = item as StockLedgerEntry;
        await this.driver.run(
          `INSERT INTO stock_ledger (
            id, op_id, product_id, product_name, barcode, delta, mode, previous_stock, new_stock,
            note, reference_tx_id, cashier, terminal_id, branch, store_id, branch_id, created_at, synced, migration_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            op_id = excluded.op_id,
            product_id = excluded.product_id,
            product_name = excluded.product_name,
            barcode = excluded.barcode,
            delta = excluded.delta,
            mode = excluded.mode,
            previous_stock = excluded.previous_stock,
            new_stock = excluded.new_stock,
            note = excluded.note,
            reference_tx_id = excluded.reference_tx_id,
            cashier = excluded.cashier,
            terminal_id = excluded.terminal_id,
            branch = excluded.branch,
            store_id = excluded.store_id,
            branch_id = excluded.branch_id,
            created_at = excluded.created_at,
            synced = excluded.synced,
            migration_status = excluded.migration_status`,
          [
            l.id,
            l.opId,
            l.productId,
            l.productName,
            l.barcode ?? '',
            Number(l.delta ?? 0),
            l.mode,
            normalizeStock(l.previousStock),
            normalizeStock(l.newStock),
            l.note ?? '',
            l.referenceTxId ?? null,
            l.cashier ?? 'Kasir',
            l.terminalId ?? 'K01',
            l.branch ?? '',
            l.storeId ?? l.branch_id ?? null,
            l.branch_id ?? l.storeId ?? '',
            l.createdAt ?? new Date(now).toISOString(),
            l.synced ? 1 : 0,
            l.migration_status ?? null,
          ]
        );
        return l.id;
      }
      case 'transactions': {
        const tx = item as StoredTransaction;
        const branchId = tx.branch_id || tx.storeId;
        await this.driver.run(
          `INSERT INTO transactions (
            id, op_id, idempotency_key, terminal_id, date, items_json, subtotal, tax, service,
            tax_rate, service_rate, total, pay_amount, change_amount, method, customer, cashier,
            shift_id, branch, store_id, branch_id, status, cancel_op_id, cancel_op_key, synced,
            conflict_note, migration_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            op_id = excluded.op_id,
            idempotency_key = excluded.idempotency_key,
            terminal_id = excluded.terminal_id,
            date = excluded.date,
            items_json = excluded.items_json,
            subtotal = excluded.subtotal,
            tax = excluded.tax,
            service = excluded.service,
            tax_rate = excluded.tax_rate,
            service_rate = excluded.service_rate,
            total = excluded.total,
            pay_amount = excluded.pay_amount,
            change_amount = excluded.change_amount,
            method = excluded.method,
            customer = excluded.customer,
            cashier = excluded.cashier,
            shift_id = excluded.shift_id,
            branch = excluded.branch,
            store_id = excluded.store_id,
            branch_id = excluded.branch_id,
            status = excluded.status,
            cancel_op_id = excluded.cancel_op_id,
            cancel_op_key = excluded.cancel_op_key,
            synced = excluded.synced,
            conflict_note = excluded.conflict_note,
            migration_status = excluded.migration_status`,
          [
            tx.id,
            tx.opId ?? null,
            tx.idempotencyKey || tx.id,
            tx.terminalId ?? 'K01',
            tx.date,
            JSON.stringify(tx.items ?? []),
            Number(tx.subtotal ?? 0),
            Number(tx.tax ?? 0),
            Number(tx.service ?? 0),
            Number(tx.taxRate ?? 0),
            Number(tx.serviceRate ?? 0),
            Number(tx.total ?? 0),
            Number(tx.payAmount ?? 0),
            Number(tx.change ?? 0),
            tx.method ?? 'cash',
            tx.customer ?? 'Guest',
            tx.cashier ?? 'Kasir',
            tx.shiftId ?? null,
            tx.branch ?? '',
            tx.storeId || branchId,
            branchId,
            tx.status ?? 'completed',
            tx.cancelOpId ?? null,
            tx.cancelOpKey ?? null,
            tx.synced ? 1 : 0,
            tx.conflictNote ?? null,
            tx.migration_status ?? null,
          ]
        );
        return tx.id;
      }
      case 'customers': {
        const c = item as StoredCustomer;
        await this.driver.run(
          `INSERT INTO customers (id, name, phone, email, address, branch, store_id, branch_id, updated_at, migration_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             phone = excluded.phone,
             email = excluded.email,
             address = excluded.address,
             branch = excluded.branch,
             store_id = excluded.store_id,
             branch_id = excluded.branch_id,
             updated_at = excluded.updated_at,
             migration_status = excluded.migration_status`,
          [
            String(c.id),
            c.name,
            c.phone ?? '',
            c.email ?? '',
            c.address ?? '',
            c.branch ?? null,
            c.storeId ?? c.branch_id ?? null,
            c.branch_id ?? null,
            Number(c.updatedAt ?? now),
            c.migration_status ?? null,
          ]
        );
        return String(c.id);
      }
      case 'vouchers': {
        const v = item as StoredVoucher;
        await this.driver.run(
          `INSERT INTO vouchers (id, code, type, amount, description, branch, store_id, branch_id, updated_at, migration_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             code = excluded.code,
             type = excluded.type,
             amount = excluded.amount,
             description = excluded.description,
             branch = excluded.branch,
             store_id = excluded.store_id,
             branch_id = excluded.branch_id,
             updated_at = excluded.updated_at,
             migration_status = excluded.migration_status`,
          [
            String(v.id),
            v.code,
            v.type,
            Number(v.amount ?? 0),
            v.description ?? '',
            v.branch ?? null,
            v.storeId ?? v.branch_id ?? null,
            v.branch_id ?? null,
            Number(v.updatedAt ?? now),
            v.migration_status ?? null,
          ]
        );
        return String(v.id);
      }
      case 'bills': {
        const b = item as StoredBill;
        await this.driver.run(
          `INSERT INTO bills (id, cart_json, customer, total, date, branch, store_id, branch_id, cashier, terminal_id, migration_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             cart_json = excluded.cart_json,
             customer = excluded.customer,
             total = excluded.total,
             date = excluded.date,
             branch = excluded.branch,
             store_id = excluded.store_id,
             branch_id = excluded.branch_id,
             cashier = excluded.cashier,
             terminal_id = excluded.terminal_id,
             migration_status = excluded.migration_status`,
          [
            String(b.id),
            JSON.stringify(b.cart ?? []),
            b.customer ?? 'Guest',
            Number(b.total ?? 0),
            b.date,
            b.branch,
            b.storeId ?? b.branch_id ?? null,
            b.branch_id ?? null,
            b.cashier ?? 'Kasir',
            b.terminalId ?? 'K01',
            b.migration_status ?? null,
          ]
        );
        return String(b.id);
      }
      case 'shift': {
        const sh = item as StoredShift;
        await this.driver.run(
          `INSERT INTO shift (id, start_time, end_time, start_cash, end_cash, branch, store_id, branch_id, terminal_id, cashier, migration_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             start_time = excluded.start_time,
             end_time = excluded.end_time,
             start_cash = excluded.start_cash,
             end_cash = excluded.end_cash,
             branch = excluded.branch,
             store_id = excluded.store_id,
             branch_id = excluded.branch_id,
             terminal_id = excluded.terminal_id,
             cashier = excluded.cashier,
             migration_status = excluded.migration_status`,
          [
            String(sh.id),
            sh.startTime,
            sh.endTime ?? null,
            Number(sh.startCash ?? 0),
            Number(sh.endCash ?? 0),
            sh.branch,
            sh.storeId ?? sh.branch_id ?? null,
            sh.branch_id ?? null,
            sh.terminalId ?? 'K01',
            sh.cashier ?? 'Kasir',
            sh.migration_status ?? null,
          ]
        );
        return String(sh.id);
      }
      case 'cart': {
        const c = item as CartRecord;
        await this.driver.run(
          `INSERT INTO cart (branch, branch_id, items_json) VALUES (?, ?, ?)
           ON CONFLICT(branch) DO UPDATE SET
             branch_id = excluded.branch_id,
             items_json = excluded.items_json`,
          [c.branch, c.branch_id ?? null, JSON.stringify(c.items ?? [])]
        );
        return c.branch;
      }
      case 'settings': {
        const rec = item as SettingRecord;
        await this.driver.run(
          `INSERT INTO settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
          [rec.key, JSON.stringify(rec.value ?? null)]
        );
        return rec.key;
      }
      case 'sync_state': {
        const rec = item as SyncStateRecord;
        await this.driver.run(
          `INSERT INTO sync_state (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
          [rec.key, JSON.stringify(rec.value ?? null)]
        );
        return rec.key;
      }
      case 'pending_uploads': {
        const raw = sanitizePendingOperation(item as Record<string, unknown>) as unknown as PendingUploadRecord;
        const id = raw.id != null ? String(raw.id) : `PEND-${raw.opId}`;
        await this.driver.run(
          `INSERT INTO pending_uploads (
            id, op_id, idempotency_key, type, action, branch, store_id, branch_id,
            terminal_id, cashier, cancel_op_key, created_at, payload_json, migration_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            op_id = excluded.op_id,
            idempotency_key = excluded.idempotency_key,
            type = excluded.type,
            action = excluded.action,
            branch = excluded.branch,
            store_id = excluded.store_id,
            branch_id = excluded.branch_id,
            terminal_id = excluded.terminal_id,
            cashier = excluded.cashier,
            cancel_op_key = excluded.cancel_op_key,
            created_at = excluded.created_at,
            payload_json = excluded.payload_json,
            migration_status = excluded.migration_status`,
          [
            id,
            raw.opId,
            raw.idempotencyKey || raw.opId,
            raw.type ?? null,
            raw.action,
            raw.branch ?? null,
            raw.storeId ?? raw.branch_id ?? null,
            raw.branch_id ?? null,
            raw.terminalId ?? null,
            raw.cashier ?? null,
            raw.cancelOpKey ?? null,
            Number(raw.createdAt ?? now),
            JSON.stringify(raw),
            raw.migration_status ?? null,
          ]
        );
        return id;
      }
    }
  }

  private async getAllInTx<T = unknown>(storeName: StoreName): Promise<T[]> {
    this.assertValidStore(storeName);
    const rows = await this.driver.query<Record<string, unknown>>(`SELECT * FROM ${storeName}`);
    switch (storeName) {
      case 'stores':
        return rows.map((r) => this.rowToStore(r)) as unknown as T[];
      case 'products':
        return rows.map((r) => this.rowToProduct(r)) as unknown as T[];
      case 'branch_inventory':
        return rows.map((r) => this.rowToBranchInventory(r)) as unknown as T[];
      case 'stock_ledger':
        return rows.map((r) => this.rowToStockLedger(r)) as unknown as T[];
      case 'transactions':
        return rows.map((r) => this.rowToTransaction(r)) as unknown as T[];
      case 'customers':
        return rows.map((r) => this.rowToCustomer(r)) as unknown as T[];
      case 'vouchers':
        return rows.map((r) => this.rowToVoucher(r)) as unknown as T[];
      case 'bills':
        return rows.map((r) => this.rowToBill(r)) as unknown as T[];
      case 'shift':
        return rows.map((r) => this.rowToShift(r)) as unknown as T[];
      case 'cart':
        return rows.map((r) => ({
          branch: String(r.branch),
          branch_id: r.branch_id == null ? undefined : String(r.branch_id),
          items: parseJsonSafe(r.items_json, []),
        })) as unknown as T[];
      case 'settings':
        return rows.map((r) => ({
          key: String(r.key),
          value: parseJsonSafe(r.value_json, null),
        })) as unknown as T[];
      case 'sync_state':
        return rows.map((r) => ({
          key: String(r.key),
          value: parseJsonSafe(r.value_json, null),
        })) as unknown as T[];
      case 'pending_uploads':
        return rows.map((r) => this.rowToPending(r)) as unknown as T[];
    }
  }

  private getKeyColumn(storeName: StoreName): string {
    if (storeName === 'settings' || storeName === 'sync_state') return 'key';
    if (storeName === 'cart') return 'branch';
    return 'id';
  }

  private async getInTx<T = unknown>(storeName: StoreName, key: IDBValidKey): Promise<T | undefined> {
    this.assertValidStore(storeName);
    const col = this.getKeyColumn(storeName);
    const rows = await this.driver.query<Record<string, unknown>>(
      `SELECT * FROM ${storeName} WHERE ${col} = ? LIMIT 1`,
      [String(key)]
    );
    if (rows.length === 0) return undefined;
    const mapped = this.mapRow(storeName, rows[0]);
    return mapped as T;
  }

  private mapRow(storeName: StoreName, r: Record<string, unknown>): unknown {
    switch (storeName) {
      case 'stores':
        return this.rowToStore(r);
      case 'products':
        return this.rowToProduct(r);
      case 'branch_inventory':
        return this.rowToBranchInventory(r);
      case 'stock_ledger':
        return this.rowToStockLedger(r);
      case 'transactions':
        return this.rowToTransaction(r);
      case 'customers':
        return this.rowToCustomer(r);
      case 'vouchers':
        return this.rowToVoucher(r);
      case 'bills':
        return this.rowToBill(r);
      case 'shift':
        return this.rowToShift(r);
      case 'cart':
        return {
          branch: String(r.branch),
          branch_id: r.branch_id == null ? undefined : String(r.branch_id),
          items: parseJsonSafe(r.items_json, []),
        };
      case 'settings':
      case 'sync_state':
        return { key: String(r.key), value: parseJsonSafe(r.value_json, null) };
      case 'pending_uploads':
        return this.rowToPending(r);
    }
  }

  async getAll<T = unknown>(storeName: StoreName): Promise<T[]> {
    await this.ensureOpen();
    return this.getAllInTx<T>(storeName);
  }

  async get<T = unknown>(storeName: StoreName, key: IDBValidKey): Promise<T | undefined> {
    await this.ensureOpen();
    return this.getInTx<T>(storeName, key);
  }

  async add<T = unknown>(storeName: StoreName, item: T): Promise<IDBValidKey> {
    return this.put(storeName, item);
  }

  async put<T = unknown>(storeName: StoreName, item: T): Promise<IDBValidKey> {
    await this.ensureOpen();
    return this.upsertStoreRecord(storeName, item);
  }

  async delete(storeName: StoreName, key: IDBValidKey): Promise<void> {
    await this.ensureOpen();
    this.assertValidStore(storeName);
    const col = this.getKeyColumn(storeName);
    await this.driver.run(`DELETE FROM ${storeName} WHERE ${col} = ?`, [String(key)]);
  }

  async clear(storeName: StoreName): Promise<void> {
    await this.ensureOpen();
    this.assertValidStore(storeName);
    await this.driver.run(`DELETE FROM ${storeName}`);
  }

  async getByIndex<T = unknown>(
    storeName: StoreName,
    indexName: string,
    key: IDBValidKey
  ): Promise<T[]> {
    await this.ensureOpen();
    this.assertValidStore(storeName);
    const idxColMap: Record<string, string> = {
      by_branch_id: 'branch_id',
      by_product_id: 'product_id',
      by_productId: 'product_id',
      by_opId: 'op_id',
      by_status: 'status',
      by_storeId: 'store_id',
      by_date: 'date',
      by_branch: 'branch',
      by_barcode: 'barcode',
      by_code: 'code',
      by_mode: 'mode',
    };
    const col = idxColMap[indexName];
    if (!col) {
      throw new Error(`Unsupported index "${indexName}" on "${storeName}"`);
    }
    const rows = await this.driver.query<Record<string, unknown>>(
      `SELECT * FROM ${storeName} WHERE ${col} = ?`,
      [String(key)]
    );
    return rows.map((r) => this.mapRow(storeName, r)) as T[];
  }

  async count(storeName: StoreName): Promise<number> {
    await this.ensureOpen();
    this.assertValidStore(storeName);
    const rows = await this.driver.query<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${storeName}`);
    return Number(rows[0]?.cnt ?? 0);
  }

  // ==================== INTERNAL HELPERS ====================

  private async readSyncStateInTx(): Promise<SyncStateValue> {
    const rec = await this.getInTx<SyncStateRecord>('sync_state', 'meta');
    const val = (rec?.value ?? {}) as Partial<SyncStateValue>;
    return {
      lastSyncTimestamps: {
        ...DEFAULT_SYNC_STATE.lastSyncTimestamps,
        ...(val.lastSyncTimestamps ?? {}),
      },
      isInitialSyncComplete: Boolean(val.isInitialSyncComplete),
      processedOpIds: Array.isArray(val.processedOpIds) ? [...val.processedOpIds] : [],
    };
  }

  private async writeSyncStateInTx(state: SyncStateValue): Promise<void> {
    await this.upsertStoreRecord('sync_state', { key: 'meta', value: state });
  }

  private resolveStrictBranchId(
    explicitBranchId: string | null | undefined,
    fallbackPermanentIds: Array<string | null | undefined>,
    stores: StoreBranch[]
  ): { ok: true; branchId: string } | { ok: false; errorCode: 'INVALID_BRANCH_ID' | 'UNREGISTERED_BRANCH_ID'; errorMessage: string } {
    const candidates = [explicitBranchId, ...fallbackPermanentIds].filter(
      (c) => c !== undefined && c !== null && String(c).trim() !== ''
    );
    if (candidates.length === 0) {
      return {
        ok: false,
        errorCode: 'INVALID_BRANCH_ID',
        errorMessage: 'Identitas cabang permanen (branch_id) wajib diisi.',
      };
    }
    const chosen = String(candidates[0]).trim();
    const check = validateRegisteredBranchId(chosen, stores);
    if (!check.ok) {
      return {
        ok: false,
        errorCode: check.code,
        errorMessage: check.message,
      };
    }
    return { ok: true, branchId: check.branchId };
  }

  // ==================== BRANCH INVENTORY QUERIES ====================

  async getBranchInventory(filter?: BranchInventoryFilter): Promise<BranchInventoryRecord[]> {
    await this.ensureOpen();
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.branchId) {
      clauses.push('branch_id = ?');
      params.push(filter.branchId);
    }
    if (filter?.productId) {
      clauses.push('product_id = ?');
      params.push(filter.productId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.driver.query<Record<string, unknown>>(
      `SELECT * FROM branch_inventory ${where}`,
      params
    );
    return rows.map((r) => this.rowToBranchInventory(r));
  }

  async getBranchStock(
    branchId: string,
    productId: string
  ): Promise<BranchInventoryRecord | undefined> {
    await this.ensureOpen();
    const key = buildBranchInventoryKey(branchId, productId);
    return this.getInTx<BranchInventoryRecord>('branch_inventory', key);
  }

  async setBranchStock(
    branchId: string,
    productId: string,
    quantity: number | null,
    options?: { nowMs?: number }
  ): Promise<BranchInventoryRecord> {
    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const check = validateRegisteredBranchId(branchId, stores);
      if (!check.ok) {
        throw new Error(`${check.code}: ${check.message}`);
      }
      const now = options?.nowMs ?? Date.now();
      const key = buildBranchInventoryKey(check.branchId, productId);
      const existing = await this.getInTx<BranchInventoryRecord>('branch_inventory', key);
      const normalizedQty = normalizeStock(quantity);
      const record: BranchInventoryRecord = {
        id: key,
        branch_id: check.branchId,
        product_id: productId,
        quantity: normalizedQty === null ? null : Math.max(0, normalizedQty),
        updated_at: now,
        version: (existing?.version ?? 0) + 1,
      };
      await this.upsertStoreRecord('branch_inventory', record);
      return record;
    });
  }

  async getProductsForBranch(
    branchId: string,
    options?: { includeUnassignedGlobal?: boolean }
  ): Promise<StoredProduct[]> {
    await this.ensureOpen();
    const [products, inventory, stores] = await Promise.all([
      this.getAllInTx<StoredProduct>('products'),
      this.getBranchInventory({ branchId }),
      this.getAllInTx<StoreBranch>('stores'),
    ]);
    const check = validateRegisteredBranchId(branchId, stores);
    if (!check.ok) return [];
    return projectProductsForBranch(products, inventory, check.branchId, options);
  }

  async getStockLedger(filter?: StockLedgerFilter): Promise<StockLedgerEntry[]> {
    await this.ensureOpen();
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.productId) {
      clauses.push('product_id = ?');
      params.push(filter.productId);
    }
    if (filter?.opId) {
      clauses.push('op_id = ?');
      params.push(filter.opId);
    }
    if (filter?.mode) {
      clauses.push('mode = ?');
      params.push(filter.mode);
    }
    if (filter?.branch) {
      clauses.push('branch = ?');
      params.push(filter.branch);
    }
    if (filter?.branchId) {
      clauses.push('branch_id = ?');
      params.push(filter.branchId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitClause =
      filter?.limit && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';
    const rows = await this.driver.query<Record<string, unknown>>(
      `SELECT * FROM stock_ledger ${where} ORDER BY created_at DESC ${limitClause}`,
      params
    );
    return rows.map((r) => this.rowToStockLedger(r));
  }

  // ==================== ATOMIC DOMAIN TRANSACTIONS ====================

  async commitCheckoutAtomic(input: AtomicCheckoutInput): Promise<AtomicCheckoutResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const syncState = await this.readSyncStateInTx();

      const branchCheck = this.resolveStrictBranchId(
        input.branchId,
        [input.transaction.branch_id, input.transaction.storeId],
        stores
      );
      if (!branchCheck.ok) {
        return {
          ok: false,
          duplicate: false,
          errorCode: branchCheck.errorCode,
          errorMessage: branchCheck.errorMessage,
          updatedProducts: [],
          updatedInventory: [],
          ledgerEntries: [],
          pendingOps: [],
          conflicts: [],
          processedOpIds: syncState.processedOpIds,
        };
      }
      const branchId = branchCheck.branchId;

      if (syncState.processedOpIds.includes(input.opId)) {
        const existingTx = await this.getInTx<StoredTransaction>('transactions', input.transaction.id);
        return {
          ok: true,
          duplicate: true,
          branchId,
          transaction: existingTx,
          updatedProducts: [],
          updatedInventory: [],
          ledgerEntries: [],
          pendingOps: [],
          conflicts: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      const qtyByProduct = new Map<string, { qty: number; name: string }>();
      for (const item of input.itemsPaid) {
        const pid = String(item.productId ?? item.id ?? '');
        const qty = Number(item.qty) || 0;
        if (!pid || qty <= 0) continue;
        const prev = qtyByProduct.get(pid);
        qtyByProduct.set(pid, {
          qty: (prev?.qty ?? 0) + qty,
          name: item.name ?? prev?.name ?? pid,
        });
      }

      const missingIds: string[] = [];
      const conflicts: StockConflict[] = [];
      const prepared: Array<{
        product: StoredProduct;
        inv: BranchInventoryRecord;
        qty: number;
        prevStock: number | null;
        nextStock: number | null;
      }> = [];

      for (const [pid, req] of qtyByProduct.entries()) {
        const prod = await this.getInTx<StoredProduct>('products', pid);
        if (!prod) {
          missingIds.push(pid);
          continue;
        }
        const invKey = buildBranchInventoryKey(branchId, pid);
        const inv = await this.getInTx<BranchInventoryRecord>('branch_inventory', invKey);
        if (!inv) {
          missingIds.push(pid);
          continue;
        }
        const prevStock = normalizeStock(inv.quantity);
        if (prevStock !== null && prevStock < req.qty && !input.allowNegative) {
          conflicts.push({
            productId: pid,
            productName: prod.name || req.name,
            requestedQty: req.qty,
            availableStock: prevStock,
          });
          continue;
        }
        const nextStock = prevStock === null ? null : Math.max(0, prevStock - req.qty);
        prepared.push({ product: prod, inv, qty: req.qty, prevStock, nextStock });
      }

      if (missingIds.length > 0) {
        return {
          ok: false,
          duplicate: false,
          branchId,
          errorCode: 'MISSING_BRANCH_INVENTORY',
          errorMessage: `Stok cabang belum diinisialisasi untuk produk: ${missingIds.join(', ')}`,
          missingInventoryProductIds: missingIds,
          updatedProducts: [],
          updatedInventory: [],
          ledgerEntries: [],
          pendingOps: [],
          conflicts: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      if (conflicts.length > 0) {
        return {
          ok: false,
          duplicate: false,
          branchId,
          errorCode: 'CONFLICT',
          errorMessage: 'Stok cabang tidak mencukupi untuk transaksi.',
          updatedProducts: [],
          updatedInventory: [],
          ledgerEntries: [],
          pendingOps: [],
          conflicts,
          processedOpIds: syncState.processedOpIds,
        };
      }

      const updatedProducts: StoredProduct[] = [];
      const updatedInventory: BranchInventoryRecord[] = [];
      const ledgerEntries: StockLedgerEntry[] = [];
      const stockDeltas: StockDeltaDescriptor[] = [];

      for (const item of prepared) {
        const updatedInv: BranchInventoryRecord = {
          ...item.inv,
          quantity: item.nextStock,
          version: (item.inv.version || 0) + 1,
          updated_at: nowMs,
        };
        await this.upsertStoreRecord('branch_inventory', updatedInv);
        updatedInventory.push(updatedInv);
        updatedProducts.push({
          ...item.product,
          stock: item.nextStock,
          inventoryInitialized: true,
        });

        const delta = item.prevStock === null ? 0 : -item.qty;
        const ledgerEntry: StockLedgerEntry = {
          id: makeLedgerId(input.opId, item.product.id, 'sale'),
          opId: input.opId,
          productId: item.product.id,
          productName: item.product.name,
          barcode: item.product.barcode ?? '',
          delta,
          mode: 'sale',
          previousStock: item.prevStock,
          newStock: item.nextStock,
          note: input.note ?? `Penjualan ${input.transaction.id}`,
          referenceTxId: input.transaction.id,
          cashier: input.cashier,
          terminalId: input.terminalId,
          branch: input.branchName,
          storeId: branchId,
          branch_id: branchId,
          createdAt: nowIso,
          synced: false,
        };
        await this.upsertStoreRecord('stock_ledger', ledgerEntry);
        ledgerEntries.push(ledgerEntry);
        if (item.prevStock !== null) {
          stockDeltas.push({
            productId: item.product.id,
            branch_id: branchId,
            delta,
            mode: 'sale',
          });
        }
      }

      const txRecord: StoredTransaction = {
        ...input.transaction,
        opId: input.opId,
        idempotencyKey: input.transaction.idempotencyKey || input.opId,
        storeId: branchId,
        branch_id: branchId,
        branch: input.branchName,
      };
      await this.upsertStoreRecord('transactions', txRecord);
      await this.upsertStoreRecord('cart', {
        branch: input.branchKey,
        branch_id: branchId,
        items: input.remainingCart,
      });

      const pendingTx: PendingUploadRecord = {
        opId: input.opId,
        idempotencyKey: input.opId,
        type: 'transaction',
        action: 'create',
        branch: input.branchName,
        branch_id: branchId,
        storeId: branchId,
        terminalId: input.terminalId,
        cashier: input.cashier,
        createdAt: nowMs,
        data: txRecord,
        stockDeltas,
      };
      await this.upsertStoreRecord('pending_uploads', pendingTx);

      const nextProcessed = appendProcessedOp(syncState.processedOpIds, input.opId);
      await this.writeSyncStateInTx({ ...syncState, processedOpIds: nextProcessed });

      return {
        ok: true,
        duplicate: false,
        branchId,
        transaction: txRecord,
        updatedProducts,
        updatedInventory,
        ledgerEntries,
        pendingOps: [pendingTx],
        conflicts: [],
        processedOpIds: nextProcessed,
      };
    });
  }

  async commitCancelApprovalAtomic(input: AtomicCancelInput): Promise<AtomicCancelResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const syncState = await this.readSyncStateInTx();
      const freshTx = await this.getInTx<StoredTransaction>('transactions', input.transactionId);

      if (!freshTx) {
        return {
          ok: false,
          duplicate: false,
          notFound: true,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Transaksi tidak ditemukan.',
          restoredProducts: [],
          restoredInventory: [],
          ledgerEntries: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      const branchCheck = this.resolveStrictBranchId(
        freshTx.branch_id || freshTx.storeId,
        [input.branchId],
        stores
      );
      if (!branchCheck.ok) {
        return {
          ok: false,
          duplicate: false,
          errorCode: branchCheck.errorCode,
          errorMessage: branchCheck.errorMessage,
          restoredProducts: [],
          restoredInventory: [],
          ledgerEntries: [],
          processedOpIds: syncState.processedOpIds,
        };
      }
      const targetBranchId = branchCheck.branchId;
      const cancelOpKey =
        input.opId || `CANCEL-${input.transactionId}-${input.approve ? 'APPROVE' : 'REJECT'}`;

      if (
        syncState.processedOpIds.includes(cancelOpKey) ||
        (input.approve && freshTx.status === 'cancelled') ||
        (!input.approve && freshTx.status === 'completed')
      ) {
        return {
          ok: true,
          duplicate: true,
          branchId: targetBranchId,
          transaction: freshTx,
          restoredProducts: [],
          restoredInventory: [],
          ledgerEntries: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      const restoredProducts: StoredProduct[] = [];
      const restoredInventory: BranchInventoryRecord[] = [];
      const ledgerEntries: StockLedgerEntry[] = [];
      const stockDeltas: StockDeltaDescriptor[] = [];

      if (input.approve) {
        const missingIds: string[] = [];
        const toRestore: Array<{
          prod: StoredProduct;
          inv: BranchInventoryRecord;
          qty: number;
          prevStock: number | null;
          nextStock: number | null;
        }> = [];

        for (const item of freshTx.items ?? []) {
          const pid = String(item.productId ?? (item as { id?: string }).id ?? '');
          const qty = Number(item.qty) || 0;
          if (!pid || qty <= 0) continue;
          const prod = await this.getInTx<StoredProduct>('products', pid);
          if (!prod) continue; // Deleted product skipped gracefully
          const invKey = buildBranchInventoryKey(targetBranchId, pid);
          const inv = await this.getInTx<BranchInventoryRecord>('branch_inventory', invKey);
          if (!inv) {
            missingIds.push(pid);
            continue;
          }
          const prevStock = normalizeStock(inv.quantity);
          const nextStock = prevStock === null ? null : prevStock + qty;
          toRestore.push({ prod, inv, qty, prevStock, nextStock });
        }

        if (missingIds.length > 0) {
          return {
            ok: false,
            duplicate: false,
            branchId: targetBranchId,
            errorCode: 'MISSING_BRANCH_INVENTORY',
            errorMessage: `Inventori cabang tidak ditemukan untuk pengembalian stok produk: ${missingIds.join(', ')}`,
            missingInventoryProductIds: missingIds,
            restoredProducts: [],
            restoredInventory: [],
            ledgerEntries: [],
            processedOpIds: syncState.processedOpIds,
          };
        }

        for (const entry of toRestore) {
          const updatedInv: BranchInventoryRecord = {
            ...entry.inv,
            quantity: entry.nextStock,
            version: (entry.inv.version || 0) + 1,
            updated_at: nowMs,
          };
          await this.upsertStoreRecord('branch_inventory', updatedInv);
          restoredInventory.push(updatedInv);
          restoredProducts.push({
            ...entry.prod,
            stock: entry.nextStock,
            inventoryInitialized: true,
          });

          const delta = entry.prevStock === null ? 0 : entry.qty;
          const ledger: StockLedgerEntry = {
            id: makeLedgerId(cancelOpKey, entry.prod.id, 'cancel_restore'),
            opId: cancelOpKey,
            productId: entry.prod.id,
            productName: entry.prod.name,
            barcode: entry.prod.barcode ?? '',
            delta,
            mode: 'cancel_restore',
            previousStock: entry.prevStock,
            newStock: entry.nextStock,
            note: input.note ?? `Batal transaksi ${freshTx.id}`,
            referenceTxId: freshTx.id,
            cashier: input.cashier,
            terminalId: input.terminalId,
            branch: freshTx.branch || input.branchName,
            storeId: targetBranchId,
            branch_id: targetBranchId,
            createdAt: nowIso,
            synced: false,
          };
          await this.upsertStoreRecord('stock_ledger', ledger);
          ledgerEntries.push(ledger);
          if (entry.prevStock !== null) {
            stockDeltas.push({
              productId: entry.prod.id,
              branch_id: targetBranchId,
              delta,
              mode: 'cancel_restore',
            });
          }
        }
      }

      const updatedTx: StoredTransaction = {
        ...freshTx,
        status: input.approve ? 'cancelled' : 'completed',
        branch_id: targetBranchId,
        storeId: targetBranchId,
        cancelOpId: cancelOpKey,
        cancelOpKey,
      };
      await this.upsertStoreRecord('transactions', updatedTx);

      const pendingOp: PendingUploadRecord = {
        opId: cancelOpKey,
        idempotencyKey: cancelOpKey,
        type: 'transaction_status',
        action: 'update',
        branch: freshTx.branch || input.branchName,
        branch_id: targetBranchId,
        storeId: targetBranchId,
        terminalId: input.terminalId,
        cashier: input.cashier,
        cancelOpKey,
        createdAt: nowMs,
        data: { id: freshTx.id, status: updatedTx.status, branch_id: targetBranchId },
        stockDeltas,
      };
      await this.upsertStoreRecord('pending_uploads', pendingOp);

      const nextProcessed = appendProcessedOp(syncState.processedOpIds, cancelOpKey);
      await this.writeSyncStateInTx({ ...syncState, processedOpIds: nextProcessed });

      return {
        ok: true,
        duplicate: false,
        branchId: targetBranchId,
        transaction: updatedTx,
        restoredProducts,
        restoredInventory,
        ledgerEntries,
        pendingOp,
        processedOpIds: nextProcessed,
      };
    });
  }

  async commitStockMutationAtomic(
    input: AtomicStockMutationInput
  ): Promise<AtomicStockMutationResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const syncState = await this.readSyncStateInTx();

      const branchCheck = this.resolveStrictBranchId(input.branchId, [], stores);
      if (!branchCheck.ok) {
        return {
          ok: false,
          duplicate: false,
          errorCode: branchCheck.errorCode,
          errorMessage: branchCheck.errorMessage,
          previousStock: null,
          newStock: null,
          delta: 0,
          processedOpIds: syncState.processedOpIds,
        };
      }
      const branchId = branchCheck.branchId;

      if (syncState.processedOpIds.includes(input.opId)) {
        return {
          ok: true,
          duplicate: true,
          branchId,
          previousStock: null,
          newStock: null,
          delta: 0,
          processedOpIds: syncState.processedOpIds,
        };
      }

      const prod = await this.getInTx<StoredProduct>('products', input.productId);
      if (!prod) {
        return {
          ok: false,
          duplicate: false,
          notFound: true,
          branchId,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Produk tidak ditemukan.',
          previousStock: null,
          newStock: null,
          delta: 0,
          processedOpIds: syncState.processedOpIds,
        };
      }

      const invKey = buildBranchInventoryKey(branchId, input.productId);
      const existingInv = await this.getInTx<BranchInventoryRecord>('branch_inventory', invKey);

      if (input.mode === 'add' && !existingInv) {
        return {
          ok: false,
          duplicate: false,
          branchId,
          errorCode: 'MISSING_BRANCH_INVENTORY',
          errorMessage: `Stok cabang belum diinisialisasi untuk produk ${prod.name}. Gunakan mode set/limited/unlimited terlebih dahulu.`,
          previousStock: null,
          newStock: null,
          delta: 0,
          processedOpIds: syncState.processedOpIds,
        };
      }

      const prevStock = existingInv ? normalizeStock(existingInv.quantity) : null;
      let newStock: number | null;
      let ledgerMode: StockLedgerEntry['mode'];

      if (input.mode === 'unlimited') {
        newStock = null;
        ledgerMode = 'unlimited';
      } else if (input.mode === 'add') {
        const base = prevStock ?? 0;
        newStock = Math.max(0, base + (Number(input.qty) || 0));
        ledgerMode = 'add';
      } else {
        newStock = Math.max(0, Number(input.qty) || 0);
        ledgerMode = 'set';
      }

      const delta =
        newStock === null
          ? 0
          : prevStock === null
            ? newStock
            : newStock - prevStock;

      const updatedInv: BranchInventoryRecord = {
        id: invKey,
        branch_id: branchId,
        product_id: input.productId,
        quantity: newStock,
        version: (existingInv?.version ?? 0) + 1,
        updated_at: nowMs,
      };
      await this.upsertStoreRecord('branch_inventory', updatedInv);

      const ledgerEntry: StockLedgerEntry = {
        id: makeLedgerId(input.opId, input.productId, ledgerMode),
        opId: input.opId,
        productId: input.productId,
        productName: prod.name,
        barcode: prod.barcode ?? '',
        delta,
        mode: ledgerMode,
        previousStock: prevStock,
        newStock,
        note: input.note,
        cashier: input.cashier,
        terminalId: input.terminalId,
        branch: input.branchName,
        storeId: branchId,
        branch_id: branchId,
        createdAt: nowIso,
        synced: false,
      };
      await this.upsertStoreRecord('stock_ledger', ledgerEntry);

      const pendingOp: PendingUploadRecord = {
        opId: input.opId,
        idempotencyKey: input.opId,
        type: 'adjustStock',
        action: ledgerMode,
        branch: input.branchName,
        branch_id: branchId,
        storeId: branchId,
        terminalId: input.terminalId,
        cashier: input.cashier,
        createdAt: nowMs,
        stockDelta: delta,
        stockMode: input.mode,
        previousStock: prevStock,
        newStock,
        note: input.note,
        data: { productId: input.productId, branch_id: branchId, quantity: newStock },
      };
      await this.upsertStoreRecord('pending_uploads', pendingOp);

      const nextProcessed = appendProcessedOp(syncState.processedOpIds, input.opId);
      await this.writeSyncStateInTx({ ...syncState, processedOpIds: nextProcessed });

      return {
        ok: true,
        duplicate: false,
        branchId,
        product: { ...prod, stock: newStock, inventoryInitialized: true },
        inventory: updatedInv,
        previousStock: prevStock,
        newStock,
        delta,
        ledgerEntry,
        pendingOp,
        processedOpIds: nextProcessed,
      };
    });
  }

  async commitProductSaveAtomic(input: AtomicProductSaveInput): Promise<AtomicProductSaveResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString();
    const opId = input.opId ?? `PROD-${input.action}-${input.product.id}-${nowMs}`;

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const syncState = await this.readSyncStateInTx();
      const branchCheck = this.resolveStrictBranchId(
        input.branchId,
        [input.product.branch_id, input.product.storeId],
        stores
      );
      if (!branchCheck.ok) {
        return {
          ok: false,
          errorCode: branchCheck.errorCode,
          errorMessage: branchCheck.errorMessage,
          previousStock: null,
          stockChanged: false,
          processedOpIds: syncState.processedOpIds,
        };
      }
      const branchId = branchCheck.branchId;

      const existingProd = await this.getInTx<StoredProduct>('products', input.product.id);
      const invKey = buildBranchInventoryKey(branchId, input.product.id);
      const existingInv = await this.getInTx<BranchInventoryRecord>('branch_inventory', invKey);

      const prevStock = existingInv ? normalizeStock(existingInv.quantity) : null;
      const incomingStock = normalizeStock(input.product.stock);
      const nextStock = incomingStock === null ? null : Math.max(0, incomingStock);

      const savedMaster: StoredProduct = {
        ...input.product,
        stock: existingProd ? normalizeStock(existingProd.stock) : nextStock,
        version: (existingProd?.version ?? 0) + 1,
        updatedAt: nowMs,
      };
      await this.upsertStoreRecord('products', savedMaster);

      const updatedInv: BranchInventoryRecord = {
        id: invKey,
        branch_id: branchId,
        product_id: input.product.id,
        quantity: nextStock,
        version: (existingInv?.version ?? 0) + 1,
        updated_at: nowMs,
      };
      await this.upsertStoreRecord('branch_inventory', updatedInv);

      const stockChanged = !existingInv || prevStock !== nextStock;
      let ledgerEntry: StockLedgerEntry | undefined;
      if (stockChanged) {
        const delta = nextStock === null ? 0 : prevStock === null ? nextStock : nextStock - prevStock;
        ledgerEntry = {
          id: makeLedgerId(opId, input.product.id, nextStock === null ? 'unlimited' : 'set'),
          opId,
          productId: input.product.id,
          productName: savedMaster.name,
          barcode: savedMaster.barcode ?? '',
          delta,
          mode: nextStock === null ? 'unlimited' : 'set',
          previousStock: prevStock,
          newStock: nextStock,
          note: input.note ?? (input.action === 'create' ? 'Produk baru' : 'Update produk'),
          cashier: input.cashier,
          terminalId: input.terminalId,
          branch: input.branchName,
          storeId: branchId,
          branch_id: branchId,
          createdAt: nowIso,
          synced: false,
        };
        await this.upsertStoreRecord('stock_ledger', ledgerEntry);
      }

      const pendingOp: PendingUploadRecord = {
        opId,
        idempotencyKey: opId,
        type: 'product',
        action: input.action,
        branch: input.branchName,
        branch_id: branchId,
        storeId: branchId,
        terminalId: input.terminalId,
        cashier: input.cashier,
        createdAt: nowMs,
        data: { ...savedMaster, stock: nextStock },
      };
      await this.upsertStoreRecord('pending_uploads', pendingOp);

      const nextProcessed = appendProcessedOp(syncState.processedOpIds, opId);
      await this.writeSyncStateInTx({ ...syncState, processedOpIds: nextProcessed });

      return {
        ok: true,
        branchId,
        product: { ...savedMaster, stock: nextStock, inventoryInitialized: true },
        inventory: updatedInv,
        previousStock: prevStock,
        stockChanged,
        ledgerEntry,
        pendingOp,
        processedOpIds: nextProcessed,
      };
    });
  }

  async commitProductImportAtomic(
    input: AtomicProductImportInput
  ): Promise<AtomicProductImportResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const syncState = await this.readSyncStateInTx();

      if (syncState.processedOpIds.includes(input.opId)) {
        return {
          ok: true,
          duplicate: true,
          importedProducts: [],
          createdInventory: [],
          skippedExistingBranchInventory: 0,
          ledgerEntries: [],
          pendingOps: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      const defaultCheck = validateRegisteredBranchId(input.branchId, stores);
      if (!defaultCheck.ok) {
        return {
          ok: false,
          duplicate: false,
          errorCode: defaultCheck.code,
          errorMessage: defaultCheck.message,
          importedProducts: [],
          createdInventory: [],
          skippedExistingBranchInventory: 0,
          ledgerEntries: [],
          pendingOps: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      for (const item of input.items) {
        const target = item.branchId ?? input.branchId;
        const c = validateRegisteredBranchId(target, stores);
        if (!c.ok) {
          return {
            ok: false,
            duplicate: false,
            errorCode: c.code,
            errorMessage: c.message,
            importedProducts: [],
            createdInventory: [],
            skippedExistingBranchInventory: 0,
            ledgerEntries: [],
            pendingOps: [],
            processedOpIds: syncState.processedOpIds,
          };
        }
      }

      const importedProducts: StoredProduct[] = [];
      const createdInventory: BranchInventoryRecord[] = [];
      const ledgerEntries: StockLedgerEntry[] = [];
      const pendingOps: PendingUploadRecord[] = [];
      let skipped = 0;

      for (let i = 0; i < input.items.length; i++) {
        const item = input.items[i];
        const targetBranchId = (item.branchId ?? defaultCheck.branchId).trim();
        const existingProd = await this.getInTx<StoredProduct>('products', item.product.id);
        const savedMaster: StoredProduct = {
          ...item.product,
          stock: existingProd ? normalizeStock(existingProd.stock) : normalizeStock(item.product.stock),
          version: (existingProd?.version ?? 0) + 1,
          updatedAt: nowMs,
        };
        await this.upsertStoreRecord('products', savedMaster);
        importedProducts.push(savedMaster);

        const invKey = buildBranchInventoryKey(targetBranchId, savedMaster.id);
        const existingInv = await this.getInTx<BranchInventoryRecord>('branch_inventory', invKey);
        if (existingInv && !input.overwriteExistingTargetBranch) {
          skipped++;
          continue;
        }

        const prevStock = existingInv ? normalizeStock(existingInv.quantity) : null;
        const incomingQty = normalizeStock(item.product.stock);
        const nextQty = incomingQty === null ? null : Math.max(0, incomingQty);

        const invRec: BranchInventoryRecord = {
          id: invKey,
          branch_id: targetBranchId,
          product_id: savedMaster.id,
          quantity: nextQty,
          version: (existingInv?.version ?? 0) + 1,
          updated_at: nowMs,
        };
        await this.upsertStoreRecord('branch_inventory', invRec);
        createdInventory.push(invRec);

        const delta = nextQty === null ? 0 : prevStock === null ? nextQty : nextQty - prevStock;
        const ledger: StockLedgerEntry = {
          id: makeLedgerId(input.opId, savedMaster.id, `imp_${i}`),
          opId: input.opId,
          productId: savedMaster.id,
          productName: savedMaster.name,
          barcode: savedMaster.barcode ?? '',
          delta,
          mode: 'import',
          previousStock: prevStock,
          newStock: nextQty,
          note: input.note ?? 'Impor produk',
          cashier: input.cashier,
          terminalId: input.terminalId,
          branch: input.branchName,
          storeId: targetBranchId,
          branch_id: targetBranchId,
          createdAt: nowIso,
          synced: false,
        };
        await this.upsertStoreRecord('stock_ledger', ledger);
        ledgerEntries.push(ledger);

        const pop: PendingUploadRecord = {
          opId: `${input.opId}-${i}`,
          idempotencyKey: `${input.opId}-${i}`,
          type: 'product',
          action: existingProd ? 'update' : 'create',
          branch: input.branchName,
          branch_id: targetBranchId,
          storeId: targetBranchId,
          terminalId: input.terminalId,
          cashier: input.cashier,
          createdAt: nowMs,
          data: { ...savedMaster, stock: nextQty },
        };
        await this.upsertStoreRecord('pending_uploads', pop);
        pendingOps.push(pop);
      }

      const nextProcessed = appendProcessedOp(syncState.processedOpIds, input.opId);
      await this.writeSyncStateInTx({ ...syncState, processedOpIds: nextProcessed });

      return {
        ok: true,
        duplicate: false,
        importedProducts,
        createdInventory,
        skippedExistingBranchInventory: skipped,
        ledgerEntries,
        pendingOps,
        processedOpIds: nextProcessed,
      };
    });
  }

  async commitProductDeleteAtomic(
    input: AtomicProductDeleteInput
  ): Promise<AtomicProductDeleteResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = input.nowIso ?? new Date(nowMs).toISOString();

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const syncState = await this.readSyncStateInTx();

      const branchCheck = this.resolveStrictBranchId(input.branchId, [], stores);
      if (!branchCheck.ok) {
        return {
          ok: false,
          duplicate: false,
          errorCode: branchCheck.errorCode,
          errorMessage: branchCheck.errorMessage,
          removedInventoryCount: 0,
          ledgerEntries: [],
          processedOpIds: syncState.processedOpIds,
        };
      }
      const branchId = branchCheck.branchId;

      if (syncState.processedOpIds.includes(input.opId)) {
        return {
          ok: true,
          duplicate: true,
          removedInventoryCount: 0,
          ledgerEntries: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      const prod = await this.getInTx<StoredProduct>('products', input.productId);
      if (!prod) {
        return {
          ok: false,
          duplicate: false,
          notFound: true,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Produk tidak ditemukan.',
          removedInventoryCount: 0,
          ledgerEntries: [],
          processedOpIds: syncState.processedOpIds,
        };
      }

      const invRows = (
        await this.driver.query<Record<string, unknown>>(
          `SELECT * FROM branch_inventory WHERE product_id = ?`,
          [input.productId]
        )
      ).map((r) => this.rowToBranchInventory(r));

      const ledgerEntries: StockLedgerEntry[] = [];
      if (invRows.length > 0) {
        for (const inv of invRows) {
          const prev = normalizeStock(inv.quantity);
          const ledger: StockLedgerEntry = {
            id: makeLedgerId(input.opId, input.productId, `del_${inv.branch_id}`),
            opId: input.opId,
            productId: input.productId,
            productName: prod.name,
            barcode: prod.barcode ?? '',
            delta: prev === null ? 0 : -prev,
            mode: 'delete',
            previousStock: prev,
            newStock: null,
            note: input.note ?? 'Hapus produk',
            cashier: input.cashier,
            terminalId: input.terminalId,
            branch: input.branchName,
            storeId: inv.branch_id,
            branch_id: inv.branch_id,
            createdAt: nowIso,
            synced: false,
          };
          await this.upsertStoreRecord('stock_ledger', ledger);
          ledgerEntries.push(ledger);
        }
      } else {
        const ledger: StockLedgerEntry = {
          id: makeLedgerId(input.opId, input.productId, 'del_empty'),
          opId: input.opId,
          productId: input.productId,
          productName: prod.name,
          barcode: prod.barcode ?? '',
          delta: 0,
          mode: 'delete',
          previousStock: null,
          newStock: null,
          note: input.note ?? 'Hapus produk',
          cashier: input.cashier,
          terminalId: input.terminalId,
          branch: input.branchName,
          storeId: branchId,
          branch_id: branchId,
          createdAt: nowIso,
          synced: false,
        };
        await this.upsertStoreRecord('stock_ledger', ledger);
        ledgerEntries.push(ledger);
      }

      await this.driver.run(`DELETE FROM branch_inventory WHERE product_id = ?`, [input.productId]);
      await this.driver.run(`DELETE FROM products WHERE id = ?`, [input.productId]);

      const pendingOp: PendingUploadRecord = {
        opId: input.opId,
        idempotencyKey: input.opId,
        type: 'product',
        action: 'delete',
        branch: input.branchName,
        branch_id: branchId,
        storeId: branchId,
        terminalId: input.terminalId,
        cashier: input.cashier,
        createdAt: nowMs,
        data: { id: input.productId },
      };
      await this.upsertStoreRecord('pending_uploads', pendingOp);

      const nextProcessed = appendProcessedOp(syncState.processedOpIds, input.opId);
      await this.writeSyncStateInTx({ ...syncState, processedOpIds: nextProcessed });

      return {
        ok: true,
        duplicate: false,
        deletedProductId: input.productId,
        removedInventoryCount: invRows.length,
        ledgerEntries,
        pendingOp,
        processedOpIds: nextProcessed,
      };
    });
  }

  async commitCustomerSaveAtomic(
    input: AtomicCustomerSaveInput
  ): Promise<AtomicCustomerSaveResult> {
    const nowMs = input.nowMs ?? Date.now();
    const opId = input.opId ?? `CUST-${input.action}-${nowMs}`;

    return this.runInTransaction(async () => {
      const stores = await this.getAllInTx<StoreBranch>('stores');
      const branchCheck = this.resolveStrictBranchId(input.branchId, [], stores);
      if (!branchCheck.ok) {
        return {
          ok: false,
          action: input.action,
          errorCode: branchCheck.errorCode,
          errorMessage: branchCheck.errorMessage,
        };
      }
      const branchId = branchCheck.branchId;
      const customerId = String(input.customer.id ?? input.existingId ?? `CUST-${nowMs}`);
      const customer: StoredCustomer = {
        id: customerId,
        name: input.customer.name,
        phone: input.customer.phone,
        email: input.customer.email,
        address: input.customer.address,
        branch: input.branchName ?? input.branchKey,
        storeId: branchId,
        branch_id: branchId,
        updatedAt: nowMs,
      };
      await this.upsertStoreRecord('customers', customer);

      const pendingOp: PendingUploadRecord = {
        opId,
        idempotencyKey: opId,
        type: 'customer',
        action: input.action,
        branch: input.branchName ?? input.branchKey,
        branch_id: branchId,
        storeId: branchId,
        terminalId: input.terminalId,
        cashier: input.cashier,
        createdAt: nowMs,
        data: customer,
      };
      await this.upsertStoreRecord('pending_uploads', pendingOp);

      return {
        ok: true,
        action: input.action,
        branchId,
        customer,
        pendingOp,
      };
    });
  }

  async runBranchInventoryMigration(
    options?: BranchMigrationOptions
  ): Promise<BranchMigrationReport> {
    const nowMs = options?.nowMs ?? Date.now();
    const policy: GlobalProductMigrationPolicy =
      options?.globalProductPolicy ?? 'manual_if_multi_branch';

    return this.runInTransaction(async () => {
      const storesRaw = await this.getAllInTx<StoreBranch>('stores');
      const products = await this.getAllInTx<StoredProduct>('products');
      const existingInv = await this.getAllInTx<BranchInventoryRecord>('branch_inventory');
      const transactions = await this.getAllInTx<StoredTransaction>('transactions');
      const ledger = await this.getAllInTx<StockLedgerEntry>('stock_ledger');
      const pending = await this.getAllInTx<PendingUploadRecord>('pending_uploads');

      const takeSnapshot = (invCount: number): BranchMigrationSnapshot => ({
        storesCount: storesRaw.length,
        storesWithBranchId: storesRaw.filter((s) => isValidPermanentBranchId(s.branch_id)).length,
        productsCount: products.length,
        branchInventoryCount: invCount,
        transactionsCount: transactions.length,
        transactionsWithBranchId: transactions.filter((t) => isValidPermanentBranchId(t.branch_id))
          .length,
        ledgerCount: ledger.length,
        ledgerWithBranchId: ledger.filter((l) => isValidPermanentBranchId(l.branch_id)).length,
        pendingCount: pending.length,
        pendingWithBranchId: pending.filter((p) => isValidPermanentBranchId(p.branch_id)).length,
      });

      const before = takeSnapshot(existingInv.length);
      const stores = storesRaw.map((s) => ensureStorePermanentBranchId(s));
      const allBranchIds = stores.map((s) => getStoreBranchId(s));
      const existingInvKeys = new Set(existingInv.map((i) => i.id));
      const unmappedRecords: UnmappedMigrationRecord[] = [];
      const globalItems: GlobalProductMigrationItem[] = [];
      let branchInventoryCreated = 0;

      for (const prod of products) {
        const rawStore = String(prod.storeId ?? '').trim();
        const isGlobal = !rawStore || rawStore.toLowerCase() === 'all';
        const legacyStock = normalizeStock(prod.stock);

        if (isGlobal) {
          const createdIds: string[] = [];
          const hasAnyExisting = allBranchIds.some((bid) =>
            existingInvKeys.has(buildBranchInventoryKey(bid, prod.id))
          );

          if (legacyStock === null || allBranchIds.length === 1) {
            for (const bid of allBranchIds) {
              const key = buildBranchInventoryKey(bid, prod.id);
              if (existingInvKeys.has(key)) continue;
              const rec: BranchInventoryRecord = {
                id: key,
                branch_id: bid,
                product_id: prod.id,
                quantity: legacyStock === null ? null : Math.max(0, legacyStock),
                updated_at: nowMs,
                version: 1,
              };
              await this.upsertStoreRecord('branch_inventory', rec);
              existingInvKeys.add(key);
              createdIds.push(key);
              branchInventoryCreated++;
            }
            globalItems.push({
              productId: prod.id,
              productName: prod.name,
              legacyStock,
              affectedBranchIds: [...allBranchIds],
              status: 'migrated',
              createdInventoryIds: createdIds,
              reason:
                legacyStock === null
                  ? 'Unlimited global product migrated safely to all branches'
                  : 'Single-branch database: global finite stock assigned uniquely',
            });
          } else if (policy === 'manual_if_multi_branch') {
            if (!hasAnyExisting) {
              globalItems.push({
                productId: prod.id,
                productName: prod.name,
                legacyStock,
                affectedBranchIds: [...allBranchIds],
                status: 'manual_mapping_required',
                createdInventoryIds: [],
                reason: `Produk global dengan stok terbatas (${legacyStock}) tidak diduplikasi otomatis pada ${allBranchIds.length} cabang.`,
              });
              unmappedRecords.push({
                storeName: 'products',
                recordId: prod.id,
                rawStoreId: rawStore || 'all',
                reason: 'Global product finite stock requires explicit branch allocation',
              });
            }
          } else if (policy === 'single_primary_branch') {
            const primaryCheck = validateRegisteredBranchId(options?.primaryBranchId, stores);
            if (primaryCheck.ok) {
              const key = buildBranchInventoryKey(primaryCheck.branchId, prod.id);
              if (!existingInvKeys.has(key)) {
                await this.upsertStoreRecord('branch_inventory', {
                  id: key,
                  branch_id: primaryCheck.branchId,
                  product_id: prod.id,
                  quantity: Math.max(0, legacyStock),
                  updated_at: nowMs,
                  version: 1,
                });
                existingInvKeys.add(key);
                createdIds.push(key);
                branchInventoryCreated++;
              }
              globalItems.push({
                productId: prod.id,
                productName: prod.name,
                legacyStock,
                affectedBranchIds: [primaryCheck.branchId],
                status: 'migrated',
                createdInventoryIds: createdIds,
                reason: `Assigned to primary branch ${primaryCheck.branchId}`,
              });
            }
          } else if (policy === 'explicit_distribution') {
            const dist = options?.explicitDistribution?.[prod.id];
            if (dist) {
              for (const [bid, qty] of Object.entries(dist)) {
                const c = validateRegisteredBranchId(bid, stores);
                if (!c.ok) continue;
                const key = buildBranchInventoryKey(c.branchId, prod.id);
                if (existingInvKeys.has(key)) continue;
                const norm = normalizeStock(qty);
                await this.upsertStoreRecord('branch_inventory', {
                  id: key,
                  branch_id: c.branchId,
                  product_id: prod.id,
                  quantity: norm === null ? null : Math.max(0, norm),
                  updated_at: nowMs,
                  version: 1,
                });
                existingInvKeys.add(key);
                createdIds.push(key);
                branchInventoryCreated++;
              }
              globalItems.push({
                productId: prod.id,
                productName: prod.name,
                legacyStock,
                affectedBranchIds: Object.keys(dist),
                status: 'migrated',
                createdInventoryIds: createdIds,
                reason: 'Explicit distribution applied',
              });
            }
          } else if (policy === 'initial_stock_per_branch') {
            for (const bid of allBranchIds) {
              const key = buildBranchInventoryKey(bid, prod.id);
              if (existingInvKeys.has(key)) continue;
              await this.upsertStoreRecord('branch_inventory', {
                id: key,
                branch_id: bid,
                product_id: prod.id,
                quantity: Math.max(0, legacyStock),
                updated_at: nowMs,
                version: 1,
              });
              existingInvKeys.add(key);
              createdIds.push(key);
              branchInventoryCreated++;
            }
            globalItems.push({
              productId: prod.id,
              productName: prod.name,
              legacyStock,
              affectedBranchIds: [...allBranchIds],
              status: 'migrated',
              createdInventoryIds: createdIds,
              reason: 'Initial stock per branch applied by explicit opt-in',
            });
          }
          continue;
        }

        const resolved = resolvePermanentBranchId(stores, {
          storeId: prod.storeId,
          branch_id: prod.branch_id,
          branch: prod.branch,
        });
        if (resolved.branchId && isCanonicalPermanentBranchId(resolved.branchId)) {
          const key = buildBranchInventoryKey(resolved.branchId, prod.id);
          if (!existingInvKeys.has(key)) {
            await this.upsertStoreRecord('branch_inventory', {
              id: key,
              branch_id: resolved.branchId,
              product_id: prod.id,
              quantity: legacyStock === null ? null : Math.max(0, legacyStock),
              updated_at: nowMs,
              version: 1,
            });
            existingInvKeys.add(key);
            branchInventoryCreated++;
          }
        } else {
          unmappedRecords.push({
            storeName: 'products',
            recordId: prod.id,
            rawStoreId: prod.storeId,
            rawBranch: prod.branch,
            reason:
              resolved.matchedBy === 'ambiguous'
                ? 'Ambiguous legacy branch name across multiple stores'
                : 'Unmapped product branch',
          });
        }
      }

      const prevReportRec = await this.getInTx<SettingRecord<BranchMigrationReport>>(
        'settings',
        BRANCH_MIGRATION_REPORT_KEY
      );
      const runCount = (prevReportRec?.value?.runCount ?? 0) + 1;
      const manualRequired = globalItems.filter((i) => i.status === 'manual_mapping_required');
      const unmigratable = globalItems.filter((i) => i.status === 'unmigratable');

      const report: BranchMigrationReport = {
        version: 2,
        runCount,
        lastRunAt: new Date(nowMs).toISOString(),
        policy,
        before,
        after: takeSnapshot(existingInvKeys.size),
        migrated: {
          storesNormalized: 0,
          branchInventoryCreated,
          transactionsMapped: 0,
          ledgerMapped: 0,
          pendingMapped: 0,
          customersMapped: 0,
          vouchersMapped: 0,
          billsMapped: 0,
          shiftsMapped: 0,
        },
        globalProductsReport: {
          policy,
          globalProductsFound: globalItems.length,
          affectedBranchIds: allBranchIds,
          inventoryRecordsCreated: branchInventoryCreated,
          manualMappingRequiredCount: manualRequired.length,
          unmigratableCount: unmigratable.length,
          items: globalItems,
          manualMappingRequired: manualRequired,
          unmigratableProducts: unmigratable,
        },
        unmappedRecords,
      };
      await this.upsertStoreRecord('settings', { key: BRANCH_MIGRATION_REPORT_KEY, value: report });
      return report;
    });
  }
}
