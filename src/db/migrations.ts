export const NUSAPOS_IDB_NAME = 'nusapos_db';
export const NUSAPOS_IDB_VERSION = 3;
export const SQLITE_TARGET_SCHEMA_VERSION = 3;

export interface IndexDefinition {
  name: string;
  keyPath: string | string[];
  unique: boolean;
}

export interface StoreMigrationSpec {
  name: string;
  keyPath: string;
  autoIncrement?: boolean;
  indexes?: IndexDefinition[];
}

/**
 * Legacy v1 object stores preserved with exact original keyPaths so existing
 * NUSAPOS 1.2 browser databases upgrade cleanly without deleting or rewriting data.
 */
export const IDB_V1_STORES: readonly StoreMigrationSpec[] = [
  { name: 'products', keyPath: 'id' },
  { name: 'customers', keyPath: 'id' },
  { name: 'transactions', keyPath: 'id' },
  { name: 'vouchers', keyPath: 'id' },
  { name: 'bills', keyPath: 'id' },
  { name: 'stores', keyPath: 'id' },
  { name: 'settings', keyPath: 'key' },
  { name: 'shift', keyPath: 'id' },
  { name: 'pending_uploads', keyPath: 'id', autoIncrement: true },
  { name: 'sync_state', keyPath: 'key' },
  { name: 'cart', keyPath: 'branch' },
] as const;

/**
 * Non-destructive v2 additions:
 * - Adds `stock_ledger` object store for local stock movement audit trail.
 * - Adds strictly non-unique secondary indexes so legacy records with missing
 *   or duplicate optional fields NEVER trigger ConstraintError on upgrade.
 */
export const IDB_V2_INDEXES: Readonly<Record<string, readonly IndexDefinition[]>> = {
  stock_ledger: [
    { name: 'by_productId', keyPath: 'productId', unique: false },
    { name: 'by_opId', keyPath: 'opId', unique: false },
    { name: 'by_createdAt', keyPath: 'createdAt', unique: false },
    { name: 'by_mode', keyPath: 'mode', unique: false },
  ],
  transactions: [
    { name: 'by_status', keyPath: 'status', unique: false },
    { name: 'by_storeId', keyPath: 'storeId', unique: false },
    { name: 'by_date', keyPath: 'date', unique: false },
    { name: 'by_branch', keyPath: 'branch', unique: false },
  ],
  products: [
    { name: 'by_barcode', keyPath: 'barcode', unique: false },
    { name: 'by_storeId', keyPath: 'storeId', unique: false },
  ],
  pending_uploads: [
    { name: 'by_createdAt', keyPath: 'createdAt', unique: false },
    { name: 'by_opId', keyPath: 'opId', unique: false },
  ],
  customers: [{ name: 'by_branch', keyPath: 'branch', unique: false }],
  vouchers: [
    { name: 'by_code', keyPath: 'code', unique: false },
    { name: 'by_branch', keyPath: 'branch', unique: false },
  ],
  shift: [{ name: 'by_branch', keyPath: 'branch', unique: false }],
};

/**
 * Non-destructive v3 additions (Phase 2.7 — Permanent Branch Identity & Branch Inventory):
 * - Adds `branch_inventory` object store with composite key `id = "${branch_id}::${product_id}"`.
 * - Adds non-unique `by_branch_id` secondary indexes across branch-scoped stores.
 * - Strictly additive: never deletes stores or mutates existing records during onupgradeneeded.
 */
export const IDB_V3_INDEXES: Readonly<Record<string, readonly IndexDefinition[]>> = {
  branch_inventory: [
    { name: 'by_branch_id', keyPath: 'branch_id', unique: false },
    { name: 'by_product_id', keyPath: 'product_id', unique: false },
    { name: 'by_branch_product', keyPath: ['branch_id', 'product_id'], unique: false },
  ],
  stores: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  transactions: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  stock_ledger: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  pending_uploads: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  customers: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  vouchers: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  bills: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
  shift: [{ name: 'by_branch_id', keyPath: 'branch_id', unique: false }],
};

export function ensureIndexSafe(store: IDBObjectStore, indexDef: IndexDefinition): void {
  if (!store.indexNames.contains(indexDef.name)) {
    store.createIndex(indexDef.name, indexDef.keyPath, { unique: indexDef.unique });
  }
}

/**
 * Executes idempotent, non-destructive IndexedDB upgrades from v0 -> v1 -> v2 -> v3.
 * Never deletes stores, clears records, or mutates existing user data.
 */
export function runIndexedDBMigrations(
  db: IDBDatabase,
  upgradeTx: IDBTransaction,
  oldVersion: number,
  newVersion: number | null
): void {
  const targetVersion = newVersion ?? NUSAPOS_IDB_VERSION;

  // Step 1: Ensure all v1 legacy stores exist (handles fresh installs and partial DBs)
  for (const spec of IDB_V1_STORES) {
    if (!db.objectStoreNames.contains(spec.name)) {
      db.createObjectStore(spec.name, {
        keyPath: spec.keyPath,
        ...(spec.autoIncrement ? { autoIncrement: true } : {}),
      });
    }
  }

  // Step 2: Non-destructive v1 -> v2 upgrade: add stock_ledger & safe secondary indexes
  if (oldVersion < 2 && targetVersion >= 2) {
    if (!db.objectStoreNames.contains('stock_ledger')) {
      db.createObjectStore('stock_ledger', { keyPath: 'id' });
    }

    for (const [storeName, indexList] of Object.entries(IDB_V2_INDEXES)) {
      if (!db.objectStoreNames.contains(storeName)) continue;
      const store = upgradeTx.objectStore(storeName);
      for (const idxDef of indexList) {
        ensureIndexSafe(store, idxDef);
      }
    }
  }

  // Step 3: Non-destructive v2 -> v3 upgrade: add branch_inventory & permanent branch_id indexes
  if (oldVersion < 3 && targetVersion >= 3) {
    if (!db.objectStoreNames.contains('branch_inventory')) {
      db.createObjectStore('branch_inventory', { keyPath: 'id' });
    }

    for (const [storeName, indexList] of Object.entries(IDB_V3_INDEXES)) {
      if (!db.objectStoreNames.contains(storeName)) continue;
      const store = upgradeTx.objectStore(storeName);
      for (const idxDef of indexList) {
        ensureIndexSafe(store, idxDef);
      }
    }
  }
}

