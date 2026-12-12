import type {
  BranchInventoryRecord,
  BranchMigrationOptions,
  BranchMigrationReport,
  StockLedgerEntry,
} from '../types/pos';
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
  StockLedgerFilter,
  StoredProduct,
  StoreName,
} from './types';

/**
 * Storage-agnostic Repository / Database Adapter contract.
 *
 * - Phase 2.7.1 implementation: IndexedDBAdapter (non-destructive v1 -> v2 -> v3 with
 *   strict registered permanent branch_id, isolated branch_inventory, zero global stock fallback).
 * - Phase 3 implementation: SQLiteAdapter (@capacitor-community/sqlite).
 *
 * Preserves legacy low-level CRUD methods so nusaPosEngine.js works without UI/UX rewrites,
 * while exposing atomic multi-entity domain transactions for checkout, cancellation,
 * branch-scoped stock mutations, product save/import/delete, customer edits, and migrations.
 */
export interface DatabaseAdapter {
  open(): Promise<unknown>;
  close(): void;
  getCapabilities(): DatabaseCapabilities;

  // Legacy-compatible low-level store primitives
  getAll<T = unknown>(storeName: StoreName): Promise<T[]>;
  get<T = unknown>(storeName: StoreName, key: IDBValidKey): Promise<T | undefined>;
  add<T = unknown>(storeName: StoreName, item: T): Promise<IDBValidKey>;
  put<T = unknown>(storeName: StoreName, item: T): Promise<IDBValidKey>;
  delete(storeName: StoreName, key: IDBValidKey): Promise<void>;
  clear(storeName: StoreName): Promise<void>;
  getByIndex<T = unknown>(storeName: StoreName, indexName: string, key: IDBValidKey): Promise<T[]>;
  count(storeName: StoreName): Promise<number>;

  // High-level atomic multi-store domain operations (branch_id & branch_inventory aware)
  commitCheckoutAtomic(input: AtomicCheckoutInput): Promise<AtomicCheckoutResult>;
  commitCancelApprovalAtomic(input: AtomicCancelInput): Promise<AtomicCancelResult>;
  commitStockMutationAtomic(input: AtomicStockMutationInput): Promise<AtomicStockMutationResult>;
  commitProductSaveAtomic(input: AtomicProductSaveInput): Promise<AtomicProductSaveResult>;
  commitProductImportAtomic(input: AtomicProductImportInput): Promise<AtomicProductImportResult>;
  commitProductDeleteAtomic(input: AtomicProductDeleteInput): Promise<AtomicProductDeleteResult>;
  commitCustomerSaveAtomic(input: AtomicCustomerSaveInput): Promise<AtomicCustomerSaveResult>;

  // Branch-specific inventory queries & mutations (Phase 2.7 / 2.7.1)
  getBranchInventory(filter?: BranchInventoryFilter): Promise<BranchInventoryRecord[]>;
  getBranchStock(branchId: string, productId: string): Promise<BranchInventoryRecord | undefined>;
  setBranchStock(
    branchId: string,
    productId: string,
    quantity: number | null,
    options?: { nowMs?: number }
  ): Promise<BranchInventoryRecord>;
  getProductsForBranch(
    branchId: string,
    options?: { includeUnassignedGlobal?: boolean }
  ): Promise<StoredProduct[]>;

  // Non-destructive legacy data migration with explicit global product policy (Phase 2.7.1)
  runBranchInventoryMigration(options?: BranchMigrationOptions): Promise<BranchMigrationReport>;

  // Stock ledger queries
  getStockLedger(filter?: StockLedgerFilter): Promise<StockLedgerEntry[]>;
}
