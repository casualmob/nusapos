import type {
  BranchInventoryRecord,
  BranchMigrationReport,
  CartItem,
  Customer,
  Product,
  SavedBill,
  ShiftRecord,
  StockConflict,
  StockLedgerEntry,
  StoreBranch,
  SyncTimestamps,
  Transaction,
  Voucher,
} from '../types/pos';

export type LegacyStoreName =
  | 'products'
  | 'customers'
  | 'transactions'
  | 'vouchers'
  | 'bills'
  | 'stores'
  | 'settings'
  | 'shift'
  | 'pending_uploads'
  | 'sync_state'
  | 'cart';

export type StoreName = LegacyStoreName | 'stock_ledger' | 'branch_inventory';

export const LEGACY_STORE_NAMES: readonly LegacyStoreName[] = [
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
] as const;

export const ALL_STORE_NAMES: readonly StoreName[] = [
  ...LEGACY_STORE_NAMES,
  'stock_ledger',
  'branch_inventory',
] as const;

export interface SettingRecord<T = unknown> {
  key: string;
  value: T;
}

export interface SyncStateValue {
  lastSyncTimestamps: SyncTimestamps;
  isInitialSyncComplete: boolean;
  processedOpIds: string[];
}

export interface SyncStateRecord {
  key: string;
  value: SyncStateValue | boolean | unknown;
}

export interface CartRecord {
  branch: string;
  branch_id?: string;
  items: CartItem[];
}

export interface StockDeltaDescriptor {
  productId: string;
  branch_id?: string;
  delta: number;
  mode: 'sale' | 'add' | 'set' | 'cancel_restore' | 'unlimited' | 'limited' | 'import' | 'delete';
}

export interface PendingUploadRecord {
  id?: string | number;
  opId: string;
  idempotencyKey: string;
  type?: string;
  action: string;
  branch?: string;
  /** Permanent canonical branch identifier (Phase 2.7). */
  branch_id?: string;
  storeId?: string;
  terminalId?: string;
  cashier?: string;
  createdAt: number;
  data?: unknown;
  stockDeltas?: StockDeltaDescriptor[];
  stockDelta?: number;
  stockMode?: string;
  previousStock?: number | null;
  newStock?: number | null;
  cancelOpKey?: string;
  note?: string;
  key?: string;
  value?: unknown;
  migration_status?: 'mapped' | 'unmapped_branch';
}

export type StoredProduct = Product & { branch?: string; branch_id?: string };
export type StoredCustomer = Omit<Customer, 'id'> & {
  id: string | number;
  branch?: string;
  branch_id?: string;
  storeId?: string;
  migration_status?: 'mapped' | 'unmapped_branch';
};
export type StoredVoucher = Voucher & {
  branch?: string;
  branch_id?: string;
  storeId?: string;
  migration_status?: 'mapped' | 'unmapped_branch';
};
export type StoredBill = SavedBill & {
  branch?: string;
  branch_id?: string;
  storeId?: string;
  migration_status?: 'mapped' | 'unmapped_branch';
};
export type StoredShift = ShiftRecord & {
  branch?: string;
  branch_id?: string;
  storeId?: string;
  migration_status?: 'mapped' | 'unmapped_branch';
};
export type StoredTransaction = Transaction & {
  opId?: string;
  cancelOpId?: string;
  cancelOpKey?: string;
  branch_id?: string;
  migration_status?: 'mapped' | 'unmapped_branch';
};

export type BranchOperationErrorCode =
  | 'INVALID_BRANCH_ID'
  | 'UNREGISTERED_BRANCH_ID'
  | 'MISSING_BRANCH_INVENTORY'
  | 'NOT_FOUND'
  | 'CONFLICT';

export interface AtomicCheckoutInput {
  opId: string;
  transaction: StoredTransaction;
  itemsPaid: Array<{
    id?: string;
    productId?: string;
    name?: string;
    qty: number;
  }>;
  remainingCart: CartItem[];
  /** Permanent registered branch_id (Phase 2.7.1). Never synthesized from branchKey/branchName. */
  branchId?: string;
  branchKey: string;
  branchName: string;
  cashier: string;
  terminalId: string;
  note?: string;
  allowNegative?: boolean;
  nowMs?: number;
  nowIso?: string;
}

export interface AtomicCheckoutResult {
  ok: boolean;
  duplicate: boolean;
  branchId?: string;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  missingInventoryProductIds?: string[];
  transaction?: StoredTransaction;
  updatedProducts: StoredProduct[];
  updatedInventory?: BranchInventoryRecord[];
  ledgerEntries: StockLedgerEntry[];
  pendingOps: PendingUploadRecord[];
  conflicts: StockConflict[];
  processedOpIds: string[];
}

export interface AtomicCancelInput {
  transactionId: string;
  approve: boolean;
  opId?: string;
  branchId?: string;
  branchName: string;
  branchKey: string;
  cashier: string;
  terminalId: string;
  note?: string;
  nowMs?: number;
  nowIso?: string;
}

export interface AtomicCancelResult {
  ok: boolean;
  duplicate: boolean;
  notFound?: boolean;
  branchId?: string;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  missingInventoryProductIds?: string[];
  transaction?: StoredTransaction;
  restoredProducts: StoredProduct[];
  restoredInventory?: BranchInventoryRecord[];
  ledgerEntries: StockLedgerEntry[];
  pendingOp?: PendingUploadRecord;
  processedOpIds: string[];
}

export interface AtomicStockMutationInput {
  opId: string;
  productId: string;
  mode: 'add' | 'set' | 'unlimited' | 'limited';
  qty: number;
  note: string;
  /** Permanent registered branch_id whose inventory is mutated. Never affects other branches. */
  branchId?: string;
  branchName: string;
  branchKey: string;
  cashier: string;
  terminalId: string;
  nowMs?: number;
  nowIso?: string;
}

export interface AtomicStockMutationResult {
  ok: boolean;
  duplicate: boolean;
  notFound?: boolean;
  branchId?: string;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  product?: StoredProduct;
  inventory?: BranchInventoryRecord;
  previousStock: number | null;
  newStock: number | null;
  delta: number;
  ledgerEntry?: StockLedgerEntry;
  pendingOp?: PendingUploadRecord;
  processedOpIds: string[];
}

export interface AtomicProductSaveInput {
  opId?: string;
  action: 'create' | 'update';
  product: StoredProduct;
  /** Target registered branch_id whose branch_inventory receives the stock change. Other branches untouched. */
  branchId?: string;
  branchName: string;
  branchKey: string;
  cashier: string;
  terminalId: string;
  note?: string;
  nowMs?: number;
  nowIso?: string;
}

export interface AtomicProductSaveResult {
  ok: boolean;
  branchId?: string;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  product?: StoredProduct;
  inventory?: BranchInventoryRecord;
  previousStock: number | null;
  stockChanged: boolean;
  ledgerEntry?: StockLedgerEntry;
  pendingOp?: PendingUploadRecord;
  processedOpIds: string[];
}

export interface AtomicProductImportItem {
  product: StoredProduct;
  /** Optional target registered branch_id for this imported row; defaults to input.branchId. */
  branchId?: string;
}

export interface AtomicProductImportInput {
  opId: string;
  items: AtomicProductImportItem[];
  branchId: string;
  branchName: string;
  branchKey: string;
  cashier: string;
  terminalId: string;
  note?: string;
  /** If false (default), existing branch_inventory rows for other branches are NEVER overwritten. */
  overwriteExistingTargetBranch?: boolean;
  nowMs?: number;
  nowIso?: string;
}

export interface AtomicProductImportResult {
  ok: boolean;
  duplicate: boolean;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  importedProducts: StoredProduct[];
  createdInventory: BranchInventoryRecord[];
  skippedExistingBranchInventory: number;
  ledgerEntries: StockLedgerEntry[];
  pendingOps: PendingUploadRecord[];
  processedOpIds: string[];
}

export interface AtomicProductDeleteInput {
  opId: string;
  productId: string;
  branchId?: string;
  branchName: string;
  branchKey: string;
  cashier: string;
  terminalId: string;
  note?: string;
  nowMs?: number;
  nowIso?: string;
}

export interface AtomicProductDeleteResult {
  ok: boolean;
  duplicate: boolean;
  notFound?: boolean;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  deletedProductId?: string;
  removedInventoryCount: number;
  ledgerEntries: StockLedgerEntry[];
  pendingOp?: PendingUploadRecord;
  processedOpIds: string[];
}

export interface AtomicCustomerSaveInput {
  opId?: string;
  action: 'create' | 'update';
  existingId?: string | number | null;
  customer: {
    id?: string | number;
    name: string;
    phone: string;
    email: string;
    address: string;
    updatedAt?: number;
  };
  branchId?: string;
  branchKey: string;
  branchName?: string;
  cashier: string;
  terminalId: string;
  nowMs?: number;
}

export interface AtomicCustomerSaveResult {
  ok: boolean;
  action: 'create' | 'update';
  branchId?: string;
  errorCode?: BranchOperationErrorCode;
  errorMessage?: string;
  customer?: StoredCustomer;
  pendingOp?: PendingUploadRecord;
}

export interface StockLedgerFilter {
  productId?: string;
  opId?: string;
  mode?: StockLedgerEntry['mode'];
  branch?: string;
  branchId?: string;
  limit?: number;
}

export interface BranchInventoryFilter {
  branchId?: string;
  productId?: string;
}

export interface DatabaseCapabilities {
  engine: 'indexeddb' | 'sqlite';
  schemaVersion: number;
  supportsAtomicTransactions: boolean;
  supportsStockLedger: boolean;
  supportsBranchInventory: boolean;
}

export interface LegacyRecordSnapshot {
  products: StoredProduct[];
  customers: StoredCustomer[];
  transactions: StoredTransaction[];
  vouchers: StoredVoucher[];
  bills: StoredBill[];
  stores: StoreBranch[];
  settings: SettingRecord[];
  shift: StoredShift[];
  pending_uploads: PendingUploadRecord[];
  sync_state: SyncStateRecord[];
  cart: CartRecord[];
  stock_ledger: StockLedgerEntry[];
  branch_inventory?: BranchInventoryRecord[];
}

export type { BranchInventoryRecord, BranchMigrationReport };
