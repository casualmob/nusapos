export type OrderType = 'dine-in' | 'take-away';
export type PaymentMethod = 'cash' | 'qris' | 'transfer' | 'edc' | 'gofood' | 'grab';
export type TransactionStatus = 'completed' | 'pending_cancel' | 'cancelled';
export type DeviceProfile = 'low' | 'mid' | 'high';
export type AppMode = 'kasir' | 'admin';
export type KasirView = 'pos' | 'history' | 'shift' | 'settings';
export type AdminTab =
  | 'dashboard'
  | 'products'
  | 'vouchers'
  | 'approval'
  | 'customers'
  | 'reports'
  | 'settings_store'
  | 'settings_receipt'
  | 'storage';

export interface Product {
  id: string;
  name: string;
  description?: string;
  barcode: string;
  category: string;
  price: number;
  costPrice?: number;
  buyPrice?: number;
  imageDriveFileId?: string;
  imageDriveUrl?: string;
  imageUpdatedAt?: number;
  stock: number | null; // null = unlimited
  storeId: string; // 'all' or branch store id
  version: number; // optimistic concurrency / sync revision
  updatedAt: number;
  /** Phase 2.7.1: Indicates whether an explicit branch_inventory record exists for the projected branch. */
  inventoryInitialized?: boolean;
}

export interface CartItem {
  productId: string;
  name: string;
  price: number;
  costPrice?: number;
  buyPrice?: number;
  category: string;
  barcode: string;
  qty: number;
  orderType: OrderType;
  notes: string;
  voucherIds: string[];
  voucher: number;
  splitSelected: boolean;
  splitCount: number;
}

export interface Transaction {
  id: string;
  idempotencyKey: string;
  date: string;
  items: CartItem[];
  subtotal: number;
  tax: number;
  service: number;
  taxRate: number;
  serviceRate: number;
  total: number;
  payAmount: number;
  change: number;
  method: PaymentMethod;
  customer: string;
  cashier: string;
  terminalId: string;
  shiftId: string | null;
  branch: string;
  storeId: string;
  /** Permanent canonical branch identifier (Phase 2.7). Mirrors storeId for legacy compatibility. */
  branch_id?: string;
  status: TransactionStatus;
  synced: boolean;
  conflictNote?: string;
  migration_status?: 'mapped' | 'unmapped_branch';
}

export interface StockLedgerEntry {
  id: string;
  opId: string;
  productId: string;
  productName: string;
  barcode: string;
  delta: number;
  mode: 'add' | 'set' | 'sale' | 'cancel_restore' | 'unlimited' | 'import' | 'delete';
  previousStock: number | null;
  newStock: number | null;
  note: string;
  referenceTxId?: string;
  cashier: string;
  terminalId: string;
  branch: string;
  storeId?: string;
  /** Permanent canonical branch identifier (Phase 2.7). */
  branch_id?: string;
  createdAt: string;
  synced: boolean;
  migration_status?: 'mapped' | 'unmapped_branch';
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  email: string;
  address: string;
  updatedAt?: number;
}

export interface Voucher {
  id: string;
  code: string;
  type: 'nominal' | 'percent';
  amount: number;
  description: string;
  updatedAt?: number;
}

export interface SavedBill {
  id: string;
  cart: CartItem[];
  customer: string;
  total: number;
  date: string;
  branch: string;
  cashier: string;
  terminalId: string;
}

export interface OfflineVerifierRecord {
  version: 'v3';
  domain: string;
  hash: string;
  salt: string;
  issuedAt: number;
  expiresAt: number;
  storeId?: string;
  username?: string;
  scope?: string;
}

export interface StoreBranch {
  id: string;
  /** Permanent immutable branch identifier (Phase 2.7). Never changes when `name` is renamed. */
  branch_id?: string;
  name: string;
  address: string;
  tax?: number | null;
  service?: number | null;
  username?: string;
  passwordHash?: string;
  passwordSalt?: string;
  offlineVerifier?: OfflineVerifierRecord | null;
  workspaceVerifier?: OfflineVerifierRecord | null;
  primaryBlackoutDeviceId?: string;
  primaryBlackoutDeviceLabel?: string;
  terminalId?: string;
  cashierName?: string;
  receiptConfig?: Partial<ReceiptConfig> | null;
  active?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export interface BranchInventoryRecord {
  /** Composite primary key: `${branch_id}::${product_id}` */
  id: string;
  branch_id: string;
  product_id: string;
  /** null = unlimited stock; integer >= 0 = finite branch stock */
  quantity: number | null;
  updated_at: number;
  version: number;
}

export interface UnmappedMigrationRecord {
  storeName: string;
  recordId: string;
  rawBranch?: string;
  rawStoreId?: string;
  reason: string;
}

export interface BranchMigrationSnapshot {
  storesCount: number;
  storesWithBranchId: number;
  productsCount: number;
  branchInventoryCount: number;
  transactionsCount: number;
  transactionsWithBranchId: number;
  ledgerCount: number;
  ledgerWithBranchId: number;
  pendingCount: number;
  pendingWithBranchId: number;
}

export type GlobalProductMigrationPolicy =
  | 'manual_if_multi_branch'
  | 'single_primary_branch'
  | 'explicit_distribution'
  | 'initial_stock_per_branch';

export interface GlobalProductMigrationItem {
  productId: string;
  productName: string;
  legacyStock: number | null;
  affectedBranchIds: string[];
  status: 'migrated' | 'manual_mapping_required' | 'unmigratable';
  createdInventoryIds: string[];
  reason: string;
}

export interface GlobalProductsMigrationSummary {
  policy: GlobalProductMigrationPolicy;
  globalProductsFound: number;
  affectedBranchIds: string[];
  inventoryRecordsCreated: number;
  manualMappingRequiredCount: number;
  unmigratableCount: number;
  items: GlobalProductMigrationItem[];
  manualMappingRequired: GlobalProductMigrationItem[];
  unmigratableProducts: GlobalProductMigrationItem[];
}

export interface BranchMigrationOptions {
  nowMs?: number;
  /**
   * Policy for legacy products with `storeId = 'all'` (global):
   * - 'manual_if_multi_branch' (SAFE DEFAULT): unlimited stock (`null`) and single-branch DBs
   *   are migrated safely; multi-branch finite stock is NEVER auto-duplicated and is flagged
   *   for explicit manual mapping.
   * - 'single_primary_branch': assigns legacy finite stock ONLY to `primaryBranchId`.
   * - 'explicit_distribution': uses caller-supplied `explicitDistribution[productId][branchId]`.
   * - 'initial_stock_per_branch': explicit opt-in when caller confirms legacy stock is initial
   *   stock per branch.
   */
  globalProductPolicy?: GlobalProductMigrationPolicy;
  primaryBranchId?: string;
  explicitDistribution?: Record<string, Record<string, number | null>>;
}

export interface BranchMigrationReport {
  version: number;
  runCount: number;
  lastRunAt: string;
  policy: GlobalProductMigrationPolicy;
  before: BranchMigrationSnapshot;
  after: BranchMigrationSnapshot;
  migrated: {
    storesNormalized: number;
    branchInventoryCreated: number;
    transactionsMapped: number;
    ledgerMapped: number;
    pendingMapped: number;
    customersMapped: number;
    vouchersMapped: number;
    billsMapped: number;
    shiftsMapped: number;
  };
  globalProductsReport: GlobalProductsMigrationSummary;
  unmappedRecords: UnmappedMigrationRecord[];
}

export interface CashierSession {
  storeId: string;
  branch: string;
  username: string;
  terminalId: string;
  cashierName: string;
  loggedInAt: string;
}

export interface ShiftRecord {
  id: string;
  startTime: string;
  endTime: string | null;
  startCash: number;
  endCash: number;
  branch: string;
  cashier: string;
  terminalId: string;
}

export interface ReceiptConfig {
  header: string;
  footer: string;
  logo: string | null;
}

export interface TerminalIdentity {
  terminalId: string;
  cashierName: string;
  cashierList: string[];
}

export interface AppSettings {
  currentBranch: string;
  storeName: string;
  storeAddress: string;
  bankAccount: string;
  qrisImage: string | null;
  appLogo: string | null;
  defaultTax: number;
  defaultService: number;
  receiptConfig: ReceiptConfig;
  adminPin: string;
  apiUrl: string;
  deviceProfile: DeviceProfile;
  terminal: TerminalIdentity;
}

export interface PendingOperation {
  opId: string;
  type: 'checkout' | 'adjustStock' | 'product' | 'customer' | 'voucher' | 'store' | 'settings' | 'transaction_status';
  action: 'create' | 'update' | 'delete' | 'add' | 'set' | 'sale';
  branch: string;
  terminalId: string;
  cashier: string;
  createdAt: number;
  payload: unknown;
  retries: number;
  lastError?: string;
}

export interface StockConflict {
  productId: string;
  productName: string;
  requestedQty: number;
  availableStock: number;
}

export interface ToastMessage {
  id: string;
  message: string;
  type: 'success' | 'error' | 'warning' | 'info';
}

export interface SyncTimestamps {
  products: number;
  customers: number;
  vouchers: number;
  stores: number;
  settings: number;
  transactions: number;
}
