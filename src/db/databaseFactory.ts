import { Capacitor } from '@capacitor/core';
import type { DatabaseAdapter } from './DatabaseAdapter';
import { IndexedDBAdapter } from './IndexedDBAdapter';
import { SQLiteAdapter, type SQLiteDriver } from './SQLiteAdapter';
import { ALL_STORE_NAMES, type StoreName } from './types';

export interface DatabaseMigrationSummary {
  migrated: boolean;
  alreadyMigrated: boolean;
  counts: Record<StoreName, number>;
  migratedAt: string;
}

const IDB_TO_SQLITE_MARKER_KEY = 'idb_to_sqlite_migration_v1';

export function isNativeAndroidRuntime(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

/**
 * Selects the runtime database engine:
 * - Native Capacitor Android APK -> `SQLiteAdapter` (CapacitorSQLite)
 * - Browser / PWA -> `IndexedDBAdapter`
 */
export function createRuntimeDatabaseAdapter(options?: {
  forceEngine?: 'sqlite' | 'indexeddb';
  sqliteDriver?: SQLiteDriver;
  dbName?: string;
}): DatabaseAdapter {
  const useSqlite =
    options?.forceEngine === 'sqlite' ||
    (options?.forceEngine !== 'indexeddb' && isNativeAndroidRuntime());

  if (useSqlite) {
    return new SQLiteAdapter({
      dbName: options?.dbName ?? 'nusapos_sqlite',
      driver: options?.sqliteDriver,
    });
  }
  return new IndexedDBAdapter(options?.dbName ? { dbName: options.dbName } : undefined);
}

/**
 * Non-destructive one-time migration from IndexedDB v3 into SQLite v3.
 * Preserves store ordering (`stores` -> `products` -> `branch_inventory` -> `transactions` -> others)
 * so SQLite foreign keys (`ON DELETE RESTRICT` / `CASCADE`) are satisfied cleanly without data loss.
 */
export async function migrateDatabaseAdapterData(
  source: DatabaseAdapter,
  target: DatabaseAdapter,
  options?: {
    onBeforeMigrate?: () => Promise<void>;
    force?: boolean;
  }
): Promise<DatabaseMigrationSummary> {
  await source.open();
  await target.open();

  const existingMarker = await target.get<{ key: string; value?: { completed?: boolean } }>(
    'settings',
    IDB_TO_SQLITE_MARKER_KEY
  );
  if (existingMarker?.value?.completed && !options?.force) {
    const emptyCounts = Object.fromEntries(ALL_STORE_NAMES.map((s) => [s, 0])) as Record<
      StoreName,
      number
    >;
    return {
      migrated: false,
      alreadyMigrated: true,
      counts: emptyCounts,
      migratedAt: new Date().toISOString(),
    };
  }

  if (options?.onBeforeMigrate) {
    await options.onBeforeMigrate();
  }

  // Foreign-key safe insertion order: stores & products first, then dependent tables
  const orderedStores: StoreName[] = [
    'stores',
    'products',
    'branch_inventory',
    'customers',
    'vouchers',
    'shift',
    'bills',
    'transactions',
    'stock_ledger',
    'pending_uploads',
    'cart',
    'sync_state',
    'settings',
  ];

  const counts = {} as Record<StoreName, number>;
  for (const storeName of orderedStores) {
    const rows = await source.getAll<unknown>(storeName);
    let inserted = 0;
    for (const row of rows) {
      await target.put(storeName, row);
      inserted++;
    }
    counts[storeName] = inserted;
  }

  const migratedAt = new Date().toISOString();
  await target.put('settings', {
    key: IDB_TO_SQLITE_MARKER_KEY,
    value: {
      completed: true,
      sourceEngine: source.getCapabilities().engine,
      targetEngine: target.getCapabilities().engine,
      counts,
      migratedAt,
    },
  });

  return {
    migrated: true,
    alreadyMigrated: false,
    counts,
    migratedAt,
  };
}
