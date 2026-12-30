-- ============================================================================
-- NUSAPOS NEXT GENERATION — TARGET SQLITE SCHEMA (v2 / Phase 2.7.1 Blueprint)
-- Offline-first operational branch database (Capacitor SQLite ready for Phase 3)
--
-- Note: In Phase 2.7.1 this file serves as the authoritative relational blueprint
-- aligned 1:1 with IndexedDB v3 (`src/db/migrations.ts`), `src/types/pos.ts`,
-- `src/db/types.ts`, `src/db/DatabaseAdapter.ts`, and `src/db/IndexedDBAdapter.ts`.
-- Active runtime database remains IndexedDB until Phase 3.
-- ============================================================================

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- 1. Schema version tracking
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

-- 2. Branches / Stores (immutable permanent branch_id; supports 1 primary cashier device per branch)
CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  tax REAL NULL,
  service REAL NULL,
  username TEXT NULL,
  password_hash TEXT NULL,
  password_salt TEXT NULL,
  offline_verifier_json TEXT NULL,
  workspace_verifier_json TEXT NULL,
  primary_blackout_device_id TEXT NULL,
  primary_blackout_device_label TEXT NULL,
  terminal_id TEXT NOT NULL DEFAULT 'K01',
  device_id TEXT NULL,
  cashier_name TEXT NOT NULL DEFAULT 'Kasir',
  active INTEGER NOT NULL DEFAULT 1,
  receipt_config_json TEXT NULL,
  created_at INTEGER NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stores_branch_id ON stores(branch_id);

-- 3. Products master catalog
-- NOTE (Phase 2.7.1): Operational branch stock is NEVER read from `products.stock`.
-- `products.stock` is preserved strictly as legacy/historical catalog metadata;
-- all live stock reads and mutations use `branch_inventory.quantity`.
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  barcode TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Umum',
  price REAL NOT NULL DEFAULT 0,
  cost_price REAL NOT NULL DEFAULT 0,
  image_drive_file_id TEXT NULL,
  image_drive_url TEXT NULL,
  image_updated_at INTEGER NULL,
  stock INTEGER NULL,
  store_id TEXT NOT NULL DEFAULT 'all',
  branch_id TEXT NULL,
  branch TEXT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode);
CREATE INDEX IF NOT EXISTS idx_products_store_id ON products(store_id);
CREATE INDEX IF NOT EXISTS idx_products_branch_id ON products(branch_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);

-- 4. Per-branch operational inventory (Single Source of Truth for branch stock)
-- `id` mirrors IndexedDB composite keyPath: `${branch_id}::${product_id}`
-- `quantity = NULL` means unlimited stock; integer >= 0 means finite stock.
CREATE TABLE IF NOT EXISTS branch_inventory (
  id TEXT NOT NULL UNIQUE,
  branch_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NULL CHECK (quantity IS NULL OR quantity >= 0),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, product_id),
  FOREIGN KEY (branch_id) REFERENCES stores(branch_id) ON DELETE RESTRICT,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_branch_inventory_branch_id ON branch_inventory(branch_id);
CREATE INDEX IF NOT EXISTS idx_branch_inventory_product_id ON branch_inventory(product_id);

-- 5. Immutable local stock movement ledger (strictly tagged with permanent branch_id)
CREATE TABLE IF NOT EXISTS stock_ledger (
  id TEXT PRIMARY KEY,
  op_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  barcode TEXT NOT NULL DEFAULT '',
  delta INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL CHECK (mode IN ('add', 'set', 'sale', 'cancel_restore', 'unlimited', 'import', 'delete')),
  previous_stock INTEGER NULL,
  new_stock INTEGER NULL,
  note TEXT NOT NULL DEFAULT '',
  reference_tx_id TEXT NULL,
  cashier TEXT NOT NULL DEFAULT 'Kasir',
  terminal_id TEXT NOT NULL DEFAULT 'K01',
  branch TEXT NOT NULL DEFAULT '',
  store_id TEXT NULL,
  branch_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch'))
);

CREATE INDEX IF NOT EXISTS idx_stock_ledger_product_id ON stock_ledger(product_id);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_op_id ON stock_ledger(op_id);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_branch_id ON stock_ledger(branch_id);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_created_at ON stock_ledger(created_at);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_mode ON stock_ledger(mode);

-- 6. Transactions header (NO unsafe default branch_id / store_id; must reference registered branch)
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  op_id TEXT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  terminal_id TEXT NOT NULL DEFAULT 'K01',
  date TEXT NOT NULL,
  items_json TEXT NOT NULL,
  subtotal REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL DEFAULT 0,
  service REAL NOT NULL DEFAULT 0,
  tax_rate REAL NOT NULL DEFAULT 0,
  service_rate REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  pay_amount REAL NOT NULL DEFAULT 0,
  change_amount REAL NOT NULL DEFAULT 0,
  method TEXT NOT NULL,
  customer TEXT NOT NULL DEFAULT 'Guest',
  cashier TEXT NOT NULL DEFAULT 'Kasir',
  shift_id TEXT NULL,
  branch TEXT NOT NULL,
  store_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'pending_cancel', 'cancelled')),
  status_version INTEGER NOT NULL DEFAULT 1,
  cancel_op_id TEXT NULL,
  cancel_op_key TEXT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  conflict_note TEXT NULL,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch')),
  FOREIGN KEY (branch_id) REFERENCES stores(branch_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_transactions_branch_id ON transactions(branch_id);
CREATE INDEX IF NOT EXISTS idx_transactions_store_id ON transactions(store_id);
CREATE INDEX IF NOT EXISTS idx_transactions_branch ON transactions(branch);

-- 7. Normalized transaction items (fast reporting & HQ consolidation in Phase 3/7)
CREATE TABLE IF NOT EXISTS transaction_items (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Umum',
  barcode TEXT NOT NULL DEFAULT '',
  unit_price REAL NOT NULL DEFAULT 0,
  qty INTEGER NOT NULL DEFAULT 1,
  voucher_discount REAL NOT NULL DEFAULT 0,
  voucher_ids_json TEXT NOT NULL DEFAULT '[]',
  order_type TEXT NOT NULL DEFAULT 'dine-in',
  notes TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tx_items_tx_id ON transaction_items(transaction_id);
CREATE INDEX IF NOT EXISTS idx_tx_items_product_id ON transaction_items(product_id);

-- 8. Customers
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  branch TEXT NULL,
  store_id TEXT NULL,
  branch_id TEXT NULL,
  updated_at INTEGER NOT NULL,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch'))
);

CREATE INDEX IF NOT EXISTS idx_customers_branch ON customers(branch);
CREATE INDEX IF NOT EXISTS idx_customers_branch_id ON customers(branch_id);

-- 9. Vouchers (preserves exact v1.2 voucher rules)
CREATE TABLE IF NOT EXISTS vouchers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('nominal', 'percent')),
  amount REAL NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  branch TEXT NULL,
  store_id TEXT NULL,
  branch_id TEXT NULL,
  updated_at INTEGER NOT NULL,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch'))
);

CREATE INDEX IF NOT EXISTS idx_vouchers_code ON vouchers(code);
CREATE INDEX IF NOT EXISTS idx_vouchers_branch ON vouchers(branch);
CREATE INDEX IF NOT EXISTS idx_vouchers_branch_id ON vouchers(branch_id);

-- 10. Saved / Held Bills (local operational store)
CREATE TABLE IF NOT EXISTS bills (
  id TEXT PRIMARY KEY,
  cart_json TEXT NOT NULL,
  customer TEXT NOT NULL DEFAULT 'Guest',
  total REAL NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  branch TEXT NOT NULL,
  store_id TEXT NULL,
  branch_id TEXT NULL,
  cashier TEXT NULL,
  terminal_id TEXT NULL,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch'))
);

CREATE INDEX IF NOT EXISTS idx_bills_branch ON bills(branch);
CREATE INDEX IF NOT EXISTS idx_bills_branch_id ON bills(branch_id);

-- 11. Shifts
CREATE TABLE IF NOT EXISTS shift (
  id TEXT PRIMARY KEY,
  start_time TEXT NOT NULL,
  end_time TEXT NULL,
  start_cash REAL NOT NULL DEFAULT 0,
  end_cash REAL NOT NULL DEFAULT 0,
  branch TEXT NOT NULL,
  store_id TEXT NULL,
  branch_id TEXT NULL,
  terminal_id TEXT NOT NULL DEFAULT 'K01',
  cashier TEXT NOT NULL DEFAULT 'Kasir',
  synced INTEGER NOT NULL DEFAULT 0,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch'))
);

CREATE INDEX IF NOT EXISTS idx_shift_branch ON shift(branch);
CREATE INDEX IF NOT EXISTS idx_shift_branch_id ON shift(branch_id);

-- 12. Active Cart per branch
CREATE TABLE IF NOT EXISTS cart (
  branch TEXT PRIMARY KEY,
  branch_id TEXT NULL,
  items_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cart_branch_id ON cart(branch_id);

-- 13. Settings key-value store (includes `branch_migration_report`)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

-- 14. Sync state & idempotency registry
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

-- 15. Pending uploads queue (transitional compatibility with legacy GAS sync)
CREATE TABLE IF NOT EXISTS pending_uploads (
  id TEXT PRIMARY KEY,
  op_id TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL,
  type TEXT NULL,
  action TEXT NOT NULL,
  branch TEXT NULL,
  store_id TEXT NULL,
  branch_id TEXT NULL,
  terminal_id TEXT NULL,
  cashier TEXT NULL,
  cancel_op_key TEXT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  migration_status TEXT NULL CHECK (migration_status IS NULL OR migration_status IN ('mapped', 'unmapped_branch'))
);

CREATE INDEX IF NOT EXISTS idx_pending_uploads_created_at ON pending_uploads(created_at);
CREATE INDEX IF NOT EXISTS idx_pending_uploads_op_id ON pending_uploads(op_id);
CREATE INDEX IF NOT EXISTS idx_pending_uploads_branch_id ON pending_uploads(branch_id);

-- 16. Branch data package outbox & HQ deduplication registry (Phase 6+)
CREATE TABLE IF NOT EXISTS outbox_packages (
  package_id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  created_at TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'uploaded', 'acknowledged')),
  drive_file_id TEXT NULL,
  uploaded_at TEXT NULL,
  FOREIGN KEY (branch_id) REFERENCES stores(branch_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS imported_packages (
  package_id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  record_counts_json TEXT NOT NULL DEFAULT '{}'
);

-- 17. Linked Google Accounts (maps Google identity to internal NUSAPOS account & role)
-- IMPORTANT: Google identity NEVER replaces permanent `branch_id` or backend RBAC authorization.
CREATE TABLE IF NOT EXISTS google_accounts (
  id TEXT PRIMARY KEY,
  google_uid TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  photo_url TEXT NULL,
  role TEXT NOT NULL DEFAULT 'cashier' CHECK (role IN ('admin', 'cashier')),
  allowed_branch_ids_json TEXT NOT NULL DEFAULT '[]',
  default_branch_id TEXT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  linked_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_google_accounts_email ON google_accounts(email);

-- 18. Google Drive Account Link & Auto-Backup Schedule State (no OAuth tokens/secrets stored here)
CREATE TABLE IF NOT EXISTS drive_links (
  id TEXT PRIMARY KEY,
  google_uid TEXT NULL,
  google_email TEXT NULL,
  display_name TEXT NULL,
  photo_url TEXT NULL,
  drive_folder_id TEXT NULL,
  drive_folder_name TEXT NOT NULL DEFAULT 'NUSAPOS_Backups',
  granted_scopes_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('connected', 'expired', 'revoked', 'disconnected')),
  auto_backup_enabled INTEGER NOT NULL DEFAULT 0,
  auto_backup_interval_hours INTEGER NOT NULL DEFAULT 24,
  last_backup_at TEXT NULL,
  next_backup_at TEXT NULL,
  updated_at TEXT NOT NULL
);

-- 19. Backup & Restore Audit History (bound to permanent branch_id, schema version, and SHA-256 checksum)
CREATE TABLE IF NOT EXISTS backup_history (
  id TEXT PRIMARY KEY,
  drive_file_id TEXT NULL,
  file_name TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  branch_name TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL CHECK (scope IN ('branch', 'full_database')),
  db_engine TEXT NOT NULL CHECK (db_engine IN ('sqlite', 'indexeddb')),
  schema_version INTEGER NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  record_counts_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT NOT NULL CHECK (reason IN ('manual', 'scheduled', 'pre_migration', 'pre_restore', 'account_transfer')),
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'local_only')),
  google_email TEXT NULL,
  created_by_role TEXT NOT NULL DEFAULT 'cashier' CHECK (created_by_role IN ('admin', 'cashier')),
  created_at TEXT NOT NULL,
  error_message TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_history_branch_id ON backup_history(branch_id);
CREATE INDEX IF NOT EXISTS idx_backup_history_created_at ON backup_history(created_at);

