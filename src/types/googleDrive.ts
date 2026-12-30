import type {
  BranchInventoryRecord,
  StockLedgerEntry,
  StoreBranch,
} from './pos';
import type {
  CartRecord,
  PendingUploadRecord,
  SettingRecord,
  StoredBill,
  StoredCustomer,
  StoredProduct,
  StoredShift,
  StoredTransaction,
  StoredVoucher,
  SyncStateRecord,
} from '../db/types';

export const GOOGLE_DRIVE_MIN_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const GOOGLE_DRIVE_SCOPES: readonly string[] = [GOOGLE_DRIVE_MIN_SCOPE] as const;

export type DriveConnectionStatus = 'connected' | 'expired' | 'revoked' | 'disconnected';
export type NusaPosUserRole = 'admin' | 'cashier';
export type BackupScope = 'branch' | 'full_database';
export type BackupReason =
  | 'manual'
  | 'auto_sync'
  | 'scheduled'
  | 'pre_migration'
  | 'pre_restore'
  | 'account_transfer';
export type BackupStatus = 'success' | 'failed' | 'local_only';
export type RestoreMode = 'merge_dedupe' | 'replace_clean';

export interface GoogleIdentityProfile {
  uid: string;
  email: string;
  displayName: string;
  photoURL: string | null;
  emailVerified: boolean;
}

/**
 * Internal NUSAPOS account linked to a Google Sign-In identity.
 *
 * Security invariants:
 * - Google identity NEVER replaces permanent `branch_id`.
 * - Google Sign-In NEVER replaces NUSAPOS backend authorization / Admin PIN / Cashier branch RBAC.
 */
export interface NusaPosInternalAccount {
  id: string;
  googleUid: string;
  email: string;
  displayName: string;
  photoURL: string | null;
  role: NusaPosUserRole;
  allowedBranchIds: string[];
  defaultBranchId: string | null;
  active: boolean;
  linkedAt: string;
  lastLoginAt: string;
}

/**
 * Persisted Google Drive account link metadata (contains ZERO OAuth access tokens or secrets).
 */
export interface GoogleDriveLinkState {
  googleUid: string | null;
  googleEmail: string | null;
  displayName: string | null;
  photoURL: string | null;
  driveFolderId: string | null;
  driveFolderName: string;
  grantedScopes: string[];
  status: DriveConnectionStatus;
  autoBackupEnabled: boolean;
  autoBackupIntervalHours: number;
  lastBackupAt: string | null;
  nextBackupAt: string | null;
  updatedAt: string;
  lastError: string | null;
}

export interface BackupRecordCounts {
  stores: number;
  products: number;
  branch_inventory: number;
  transactions: number;
  stock_ledger: number;
  customers: number;
  vouchers: number;
  bills: number;
  shift: number;
  pending_uploads: number;
  settings: number;
  sync_state: number;
  cart: number;
}

export interface BackupDatabasePayload {
  stores: StoreBranch[];
  products: StoredProduct[];
  branch_inventory: BranchInventoryRecord[];
  transactions: StoredTransaction[];
  stock_ledger: StockLedgerEntry[];
  customers: StoredCustomer[];
  vouchers: StoredVoucher[];
  bills: StoredBill[];
  shift: StoredShift[];
  pending_uploads: PendingUploadRecord[];
  settings: SettingRecord[];
  sync_state: SyncStateRecord[];
  cart: CartRecord[];
}

export interface NusaPosBackupPackage {
  format: 'nusapos-backup';
  formatVersion: 1;
  appVersion: string;
  dbEngine: 'sqlite' | 'indexeddb';
  schemaVersion: number;
  /** Permanent canonical branch_id for branch-scoped backups, or primary branch_id for full DB. */
  branchId: string;
  branchName: string;
  deviceId?: string;
  scope: BackupScope;
  createdAt: string;
  createdByGoogleEmail: string | null;
  createdByRole: NusaPosUserRole;
  reason: BackupReason;
  recordCounts: BackupRecordCounts;
  checksumSha256: string;
  payload: BackupDatabasePayload;
}

export interface BackupHistoryEntry {
  id: string;
  driveFileId: string | null;
  fileName: string;
  branchId: string;
  branchName: string;
  scope: BackupScope;
  dbEngine: 'sqlite' | 'indexeddb';
  schemaVersion: number;
  checksumSha256: string;
  sizeBytes: number;
  recordCounts: BackupRecordCounts;
  reason: BackupReason;
  status: BackupStatus;
  googleEmail: string | null;
  createdByRole: NusaPosUserRole;
  createdAt: string;
  errorMessage?: string | null;
}

export interface DriveRemoteBackupFile {
  id: string;
  name: string;
  createdTime: string;
  modifiedTime: string;
  size: number;
  appProperties?: {
    nusaposBackup?: string;
    nusaposLiveBackup?: string;
    branchId?: string;
    branchName?: string;
    deviceId?: string;
    scope?: BackupScope;
    schemaVersion?: string;
    checksumSha256?: string;
    reason?: BackupReason;
    createdByRole?: NusaPosUserRole;
    productCount?: string;
    txCount?: string;
  };
}

export type BackupValidationErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_FORMAT'
  | 'UNSUPPORTED_FORMAT_VERSION'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'MISSING_BRANCH_ID'
  | 'INVALID_TIMESTAMP'
  | 'CHECKSUM_MISMATCH'
  | 'BRANCH_ACCESS_DENIED'
  | 'EMPTY_PAYLOAD';

export interface BackupValidationResult {
  valid: boolean;
  errorCodes: BackupValidationErrorCode[];
  errors: string[];
  computedChecksum: string | null;
  expectedChecksum: string | null;
  packageMeta: {
    branchId: string;
    branchName: string;
    scope: BackupScope;
    schemaVersion: number;
    dbEngine: 'sqlite' | 'indexeddb';
    createdAt: string;
    reason: BackupReason;
    recordCounts: BackupRecordCounts;
  } | null;
}

export interface RestoreDedupeStats {
  transactionsSkippedDuplicate: number;
  transactionsRestored: number;
  ledgerSkippedDuplicate: number;
  ledgerRestored: number;
  pendingSkippedDuplicate: number;
  pendingRestored: number;
  branchInventoryUpserted: number;
  productsUpserted: number;
  storesUpserted: number;
}

export interface RestoreExecutionResult {
  ok: boolean;
  errorCode?: BackupValidationErrorCode | 'PRE_RESTORE_BACKUP_FAILED' | 'RESTORE_FAILED';
  errorMessage?: string;
  validation: BackupValidationResult;
  preRestoreBackupId?: string;
  dedupeStats?: RestoreDedupeStats;
}
