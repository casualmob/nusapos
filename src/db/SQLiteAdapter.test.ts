import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteAdapter, type SQLiteDriver, type SqlValue } from './SQLiteAdapter';
import { IndexedDBAdapter } from './IndexedDBAdapter';
import { migrateDatabaseAdapterData } from './databaseFactory';
import type { StoredProduct, StoredTransaction } from './types';

/**
 * Real SQLite in-memory driver backed by Node.js built-in `node:sqlite` (`DatabaseSync`).
 * Executes actual SQLite DDL, foreign keys, CHECK constraints, and parameterized queries!
 */
class NodeSqliteTestDriver implements SQLiteDriver {
  private db: DatabaseSync | null = null;

  async open(): Promise<void> {
    if (!this.db) {
      this.db = new DatabaseSync(':memory:');
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  async execute(sql: string): Promise<void> {
    if (!this.db) throw new Error('DB not open');
    this.db.exec(sql);
  }

  async run(sql: string, params: SqlValue[] = []): Promise<{ changes: number; lastId?: number }> {
    if (!this.db) throw new Error('DB not open');
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes ?? 0),
      lastId: typeof res.lastInsertRowid === 'number' ? res.lastInsertRowid : undefined,
    };
  }

  async query<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    if (!this.db) throw new Error('DB not open');
    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as T[];
  }

  async beginTransaction(): Promise<void> {
    await this.execute('BEGIN IMMEDIATE');
  }

  async commitTransaction(): Promise<void> {
    await this.execute('COMMIT');
  }

  async rollbackTransaction(): Promise<void> {
    await this.execute('ROLLBACK');
  }
}

function makeProduct(overrides: Partial<StoredProduct> = {}): StoredProduct {
  return {
    id: 'PRD-SQL-1',
    name: 'Kopi Susu',
    barcode: '899123',
    category: 'Minuman',
    price: 22000,
    stock: 99,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeTx(branchId: string, branchName: string, id = 'TRX-SQL-1'): StoredTransaction {
  return {
    id,
    idempotencyKey: `IDEMP-${id}`,
    date: '2026-12-10T10:00:00.000Z',
    items: [
      {
        productId: 'PRD-SQL-1',
        name: 'Kopi Susu',
        price: 22000,
        category: 'Minuman',
        barcode: '899123',
        qty: 3,
        orderType: 'dine-in',
        notes: '',
        voucherIds: [],
        voucher: 0,
        splitSelected: false,
        splitCount: 0,
      },
    ],
    subtotal: 66000,
    tax: 0,
    service: 0,
    taxRate: 0,
    serviceRate: 0,
    total: 66000,
    payAmount: 70000,
    change: 4000,
    method: 'cash',
    customer: 'Guest',
    cashier: 'Kasir A',
    terminalId: 'K01',
    shiftId: null,
    branch: branchName,
    storeId: branchId,
    branch_id: branchId,
    status: 'completed',
    synced: false,
  };
}

test('SQLITE-01: Authoritative src/db/schema.sql executes cleanly in real SQLite with foreign keys enabled', () => {
  const schemaPath = path.resolve(process.cwd(), 'src/db/schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(sql);

  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
    .all() as Array<{ name: string }>;
  const names = new Set(tables.map((t) => t.name));

  for (const required of [
    'stores',
    'products',
    'branch_inventory',
    'stock_ledger',
    'transactions',
    'customers',
    'vouchers',
    'bills',
    'shift',
    'cart',
    'settings',
    'sync_state',
    'pending_uploads',
    'google_accounts',
    'drive_links',
    'backup_history',
  ]) {
    assert.ok(names.has(required), `Expected table ${required} in schema.sql`);
  }
  db.close();
});

test('SQLITE-02: SQLiteAdapter enforces strict branch_id isolation, zero global prod.stock fallback, checkout, cancel & idempotency', async () => {
  const adapter = new SQLiteAdapter({ driver: new NodeSqliteTestDriver() });
  await adapter.open();

  assert.equal(adapter.getCapabilities().engine, 'sqlite');
  assert.equal(adapter.getCapabilities().schemaVersion, 3);

  // Seed two registered permanent branches
  await adapter.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    active: true,
  });
  await adapter.put('stores', {
    id: 'store_selatan',
    branch_id: 'store_selatan',
    name: 'Cabang Selatan',
    address: 'Jl. Selatan 2',
    active: true,
  });

  // Insert master product with legacy global stock=99, initialize ONLY store_pusat=20
  await adapter.put('products', makeProduct({ stock: 99 }));
  await adapter.setBranchStock('store_pusat', 'PRD-SQL-1', 20);

  // 1. Unregistered branch rejected cleanly
  const ghostRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-GHOST',
    transaction: makeTx('store_ghost', 'Ghost', 'TRX-GHOST'),
    itemsPaid: [{ productId: 'PRD-SQL-1', qty: 1 }],
    remainingCart: [],
    branchId: 'store_ghost',
    branchKey: 'ghost',
    branchName: 'Ghost',
    cashier: 'Kasir',
    terminalId: 'K01',
  });
  assert.equal(ghostRes.ok, false);
  assert.equal(ghostRes.errorCode, 'UNREGISTERED_BRANCH_ID');

  // 2. Branch Selatan lacks branch_inventory -> MUST reject with MISSING_BRANCH_INVENTORY (never falls back to global 99!)
  const uninitRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-UNINIT-B',
    transaction: makeTx('store_selatan', 'Cabang Selatan', 'TRX-UNINIT-B'),
    itemsPaid: [{ productId: 'PRD-SQL-1', qty: 2 }],
    remainingCart: [],
    branchId: 'store_selatan',
    branchKey: 'selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Kasir B',
    terminalId: 'K02',
  });
  assert.equal(uninitRes.ok, false);
  assert.equal(uninitRes.errorCode, 'MISSING_BRANCH_INVENTORY');
  assert.deepEqual(uninitRes.missingInventoryProductIds, ['PRD-SQL-1']);

  // 3. Initialize Selatan = 50, then checkout 3 in Pusat -> Pusat=17, Selatan stays 50, global prod.stock untouched (99)
  await adapter.setBranchStock('store_selatan', 'PRD-SQL-1', 50);
  const saleA = await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-A1',
    transaction: makeTx('store_pusat', 'Pusat', 'TRX-A1'),
    itemsPaid: [{ productId: 'PRD-SQL-1', qty: 3 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir A',
    terminalId: 'K01',
  });
  assert.equal(saleA.ok, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SQL-1'))?.quantity, 17);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SQL-1'))?.quantity, 50);
  assert.equal((await adapter.get<StoredProduct>('products', 'PRD-SQL-1'))?.stock, 99);

  // 4. Retry same opId is idempotent (no double deduction)
  const retryA = await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-A1',
    transaction: makeTx('store_pusat', 'Pusat', 'TRX-A1'),
    itemsPaid: [{ productId: 'PRD-SQL-1', qty: 3 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir A',
    terminalId: 'K01',
  });
  assert.equal(retryA.duplicate, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SQL-1'))?.quantity, 17);

  // 5. Cancel approval restores ONLY to store_pusat even if Admin context is store_selatan
  const cancelRes = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-A1',
    approve: true,
    branchId: 'store_selatan',
    branchKey: 'selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Admin',
    terminalId: 'K02',
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.branchId, 'store_pusat');
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SQL-1'))?.quantity, 20);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SQL-1'))?.quantity, 50);

  adapter.close();
});

test('SQLITE-03: Non-destructive IndexedDB -> SQLite migration preserves all stores, branch_inventory & transactions with pre-migration hook', async () => {
  const idb = new IndexedDBAdapter({ dbName: `nusapos_mig_src_${Date.now()}` });
  const sqlite = new SQLiteAdapter({ driver: new NodeSqliteTestDriver() });
  await idb.open();
  await sqlite.open();

  await idb.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    active: true,
  });
  await idb.put('products', makeProduct({ id: 'PRD-MIG-1', stock: 10 }));
  await idb.setBranchStock('store_pusat', 'PRD-MIG-1', 25);
  await idb.commitCheckoutAtomic({
    opId: 'OP-MIG-TX',
    transaction: makeTx('store_pusat', 'Pusat', 'TRX-MIG-1'),
    itemsPaid: [{ productId: 'PRD-MIG-1', qty: 5 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
  });

  let preBackupTriggered = false;
  const summary = await migrateDatabaseAdapterData(idb, sqlite, {
    onBeforeMigrate: async () => {
      preBackupTriggered = true;
    },
  });

  assert.equal(preBackupTriggered, true);
  assert.equal(summary.migrated, true);
  assert.equal(summary.counts.stores, 1);
  assert.equal(summary.counts.products, 1);
  assert.equal(summary.counts.branch_inventory, 1);
  assert.equal(summary.counts.transactions, 1);
  assert.equal(summary.counts.stock_ledger, 1);

  // Verify live data in SQLite matches IndexedDB 1:1
  assert.equal((await sqlite.getBranchStock('store_pusat', 'PRD-MIG-1'))?.quantity, 20);
  const migratedTx = await sqlite.get<StoredTransaction>('transactions', 'TRX-MIG-1');
  assert.equal(migratedTx?.branch_id, 'store_pusat');
  assert.equal(migratedTx?.total, 66000);

  // Second migration run is idempotent no-op
  const secondRun = await migrateDatabaseAdapterData(idb, sqlite);
  assert.equal(secondRun.alreadyMigrated, true);
  assert.equal(secondRun.migrated, false);

  idb.close();
  sqlite.close();
});

test('SQLITE-06: Persists product costPrice across save/read and migrates legacy products table without cost_price', async () => {
  const driver = new NodeSqliteTestDriver();
  await driver.open();
  // Simulate legacy v3 products table created before cost_price column existed
  await driver.execute(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      barcode TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Umum',
      price REAL NOT NULL DEFAULT 0,
      stock INTEGER NULL,
      store_id TEXT NOT NULL DEFAULT 'all',
      branch_id TEXT NULL,
      branch TEXT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    )
  `);

  const sqlite = new SQLiteAdapter({ driver });
  await sqlite.open();

  await sqlite.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    active: true,
  });

  const res = await sqlite.commitProductSaveAtomic({
    opId: 'OP-COST-1',
    action: 'create',
    product: makeProduct({ id: 'PRD-COST-1', price: 25000, costPrice: 12500, stock: 10 }),
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(res.ok, true);
  assert.equal(res.product?.costPrice, 12500);

  const loaded = await sqlite.get<StoredProduct>('products', 'PRD-COST-1');
  assert.equal(loaded?.costPrice, 12500);

  const projected = await sqlite.getProductsForBranch('store_pusat');
  assert.equal(projected.find((p) => p.id === 'PRD-COST-1')?.costPrice, 12500);

  sqlite.close();
});

test('SQLITE-07: Persists product imageDriveFileId, imageDriveUrl & imageUpdatedAt across save/read and migrates legacy products table', async () => {
  const driver = new NodeSqliteTestDriver();
  await driver.open();
  // Simulate legacy products table created before image_drive_* columns existed
  await driver.execute(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      barcode TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Umum',
      price REAL NOT NULL DEFAULT 0,
      cost_price REAL NOT NULL DEFAULT 0,
      stock INTEGER NULL,
      store_id TEXT NOT NULL DEFAULT 'all',
      branch_id TEXT NULL,
      branch TEXT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    )
  `);

  const sqlite = new SQLiteAdapter({ driver });
  await sqlite.open();

  await sqlite.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    active: true,
  });

  const product = makeProduct({
    id: 'PRD-IMG-1',
    price: 18000,
    stock: 15,
    imageDriveFileId: 'drive-webp-123',
    imageDriveUrl: 'https://drive.google.com/file/d/drive-webp-123/view',
    imageUpdatedAt: 1735000000000,
  });

  const res = await sqlite.commitProductSaveAtomic({
    opId: 'OP-IMG-1',
    action: 'create',
    product,
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(res.ok, true);
  assert.equal(res.product?.imageDriveFileId, 'drive-webp-123');
  assert.equal(res.product?.imageDriveUrl, 'https://drive.google.com/file/d/drive-webp-123/view');
  assert.equal(res.product?.imageUpdatedAt, 1735000000000);

  const loaded = await sqlite.get<StoredProduct>('products', 'PRD-IMG-1');
  assert.equal(loaded?.imageDriveFileId, 'drive-webp-123');
  assert.equal(loaded?.imageDriveUrl, 'https://drive.google.com/file/d/drive-webp-123/view');
  assert.equal(loaded?.imageUpdatedAt, 1735000000000);

  sqlite.close();
});
