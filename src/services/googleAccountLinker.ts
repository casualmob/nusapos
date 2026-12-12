import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import { ALL_STORE_NAMES, type SettingRecord } from '../db/types';
import type { StoreBranch } from '../types/pos';
import {
  GOOGLE_DRIVE_SCOPES,
  type BackupScope,
  type DriveConnectionStatus,
  type DriveRemoteBackupFile,
  type GoogleDriveLinkState,
  type GoogleIdentityProfile,
  type NusaPosInternalAccount,
  type NusaPosUserRole,
} from '../types/googleDrive';
import { getStoreBranchId, validateRegisteredBranchId } from '../utils/branchIdentity';

export const GOOGLE_ACCOUNTS_SETTING_KEY = 'nusapos_google_accounts_v1';
export const GOOGLE_DRIVE_LINK_SETTING_KEY = 'nusapos_google_drive_link_v1';

export function createDefaultDriveLinkState(): GoogleDriveLinkState {
  return {
    googleUid: null,
    googleEmail: null,
    displayName: null,
    photoURL: null,
    driveFolderId: null,
    driveFolderName: 'NUSAPOS_Backups',
    grantedScopes: [],
    status: 'disconnected',
    autoBackupEnabled: false,
    autoBackupIntervalHours: 24,
    lastBackupAt: null,
    nextBackupAt: null,
    updatedAt: new Date().toISOString(),
    lastError: null,
  };
}

export async function listLinkedGoogleAccounts(
  db: DatabaseAdapter
): Promise<NusaPosInternalAccount[]> {
  const rec = await db.get<SettingRecord<NusaPosInternalAccount[]>>(
    'settings',
    GOOGLE_ACCOUNTS_SETTING_KEY
  );
  return Array.isArray(rec?.value) ? rec.value : [];
}

/**
 * Automatically creates an internal NUSAPOS account for a new Google Sign-In user,
 * or updates profile metadata for an existing linked account.
 *
 * Security invariants:
 * - Permanent `branch_id` is NEVER replaced by `googleUid` or `email`.
 * - Role defaults to `'cashier'` (or `'admin'` ONLY if the caller already holds a verified
 *   NUSAPOS Admin session via Admin PIN — Google Sign-In alone NEVER escalates to Admin).
 * - Allowed branches are strictly validated against registered `stores`.
 */
export async function ensureInternalAccountForGoogleUser(
  db: DatabaseAdapter,
  profile: GoogleIdentityProfile,
  options: {
    verifiedSessionRole: NusaPosUserRole;
    verifiedBranchId?: string | null;
    nowIso?: string;
  }
): Promise<{ account: NusaPosInternalAccount; created: boolean }> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const [accounts, stores] = await Promise.all([
    listLinkedGoogleAccounts(db),
    db.getAll<StoreBranch>('stores'),
  ]);

  const registeredBranchIds = stores.map((s) => getStoreBranchId(s));
  const branchCheck = options.verifiedBranchId
    ? validateRegisteredBranchId(options.verifiedBranchId, stores)
    : null;
  const resolvedBranchId = branchCheck?.ok
    ? branchCheck.branchId
    : registeredBranchIds[0] ?? null;

  const idx = accounts.findIndex(
    (a) =>
      a.googleUid === profile.uid ||
      (profile.email && a.email.toLowerCase() === profile.email.toLowerCase())
  );

  if (idx >= 0) {
    const existing = accounts[idx];
    const nextAllowed = new Set<string>(
      existing.allowedBranchIds.filter((bid) => registeredBranchIds.includes(bid))
    );
    if (resolvedBranchId) nextAllowed.add(resolvedBranchId);

    const updated: NusaPosInternalAccount = {
      ...existing,
      googleUid: profile.uid,
      email: profile.email,
      displayName: profile.displayName || existing.displayName,
      photoURL: profile.photoURL ?? existing.photoURL,
      // Only upgrade role if caller holds an already-verified Admin session; never self-escalate
      role: options.verifiedSessionRole === 'admin' ? 'admin' : existing.role,
      allowedBranchIds:
        options.verifiedSessionRole === 'admin' ? [...registeredBranchIds] : Array.from(nextAllowed),
      defaultBranchId: existing.defaultBranchId ?? resolvedBranchId,
      lastLoginAt: nowIso,
    };

    const nextList = [...accounts];
    nextList[idx] = updated;
    await db.put('settings', { key: GOOGLE_ACCOUNTS_SETTING_KEY, value: nextList });
    return { account: updated, created: false };
  }

  const newAccount: NusaPosInternalAccount = {
    id: `NUSA-ACC-${Date.now().toString(36).toUpperCase()}-${profile.uid.slice(0, 6).toUpperCase()}`,
    googleUid: profile.uid,
    email: profile.email,
    displayName: profile.displayName || profile.email.split('@')[0] || 'Pengguna NUSAPOS',
    photoURL: profile.photoURL,
    role: options.verifiedSessionRole === 'admin' ? 'admin' : 'cashier',
    allowedBranchIds:
      options.verifiedSessionRole === 'admin'
        ? [...registeredBranchIds]
        : resolvedBranchId
          ? [resolvedBranchId]
          : [],
    defaultBranchId: resolvedBranchId,
    active: true,
    linkedAt: nowIso,
    lastLoginAt: nowIso,
  };

  await db.put('settings', {
    key: GOOGLE_ACCOUNTS_SETTING_KEY,
    value: [...accounts, newAccount],
  });
  return { account: newAccount, created: true };
}

export type GoogleLoginAccountResolution =
  | {
      kind: 'existing_local_branches';
      account: NusaPosInternalAccount | null;
      selectableBranches: StoreBranch[];
      driveBackups: DriveRemoteBackupFile[];
    }
  | {
      kind: 'drive_backup_available';
      driveBackups: DriveRemoteBackupFile[];
      switchingOwner?: boolean;
    }
  | {
      kind: 'new_account_registration';
      switchingOwner?: boolean;
    };

/**
 * Clears all local workspace tables on this device when switching to a brand-new or
 * different Google business owner account so zero stale branches, terminals, cashier names,
 * products, transactions, or settings from the previous owner can ever leak across accounts.
 */
export async function resetWorkspaceForNewOwnerAccount(db: DatabaseAdapter): Promise<void> {
  await db.open();
  for (const storeName of ALL_STORE_NAMES) {
    await db.clear(storeName);
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('nusapos_kasir_session_v1');
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('nusapos_kasir_session');
    }
  } catch {
    // Ignore storage cleanup error in restricted environments
  }
}

/**
 * Pure decision helper after Google Sign-In:
 * - Strictly isolates workspaces by owner Google email so signing in with a different Google
 *   account on the same device NEVER inherits the previous owner's branches or terminal data.
 * - If the same owner (or an authorized linked account on this workspace) signs in and this
 *   device already has active branches -> enter Admin / existing POS workspace.
 * - Else if the signing-in Google account has existing NUSAPOS backups in their own Drive ->
 *   restore their backup cleanly (`replace_clean`).
 * - Else -> brand-new account: direct to Store, Branch, Password & Admin PIN setup.
 */
export function resolveGoogleLoginAccountState(params: {
  profile: GoogleIdentityProfile;
  linkedAccounts: NusaPosInternalAccount[];
  localStores: StoreBranch[];
  hasLocalWorkspaceSetup: boolean;
  localWorkspaceOwnerEmail?: string | null;
  driveBackups: DriveRemoteBackupFile[];
}): GoogleLoginAccountResolution {
  const incomingEmail = String(params.profile.email || '').trim().toLowerCase();
  const ownerEmail = String(params.localWorkspaceOwnerEmail || '').trim().toLowerCase();

  const matchedAccount =
    params.linkedAccounts.find(
      (a) =>
        a.googleUid === params.profile.uid ||
        (incomingEmail && a.email.toLowerCase() === incomingEmail)
    ) ?? null;

  const hasExplicitDifferentOwner =
    Boolean(ownerEmail) && Boolean(incomingEmail) && ownerEmail !== incomingEmail;
  const hasImplicitDifferentOwner =
    !ownerEmail &&
    params.hasLocalWorkspaceSetup &&
    params.linkedAccounts.length > 0 &&
    !matchedAccount;

  const isDifferentOwner = hasExplicitDifferentOwner || hasImplicitDifferentOwner;
  const activeBranches = params.localStores.filter((s) => s.active !== false);

  if (!isDifferentOwner && params.hasLocalWorkspaceSetup && activeBranches.length > 0) {
    let selectable = activeBranches;
    if (
      matchedAccount &&
      matchedAccount.role !== 'admin' &&
      matchedAccount.allowedBranchIds.length > 0
    ) {
      const restricted = activeBranches.filter((s) =>
        matchedAccount.allowedBranchIds.includes(getStoreBranchId(s))
      );
      if (restricted.length > 0) {
        selectable = restricted;
      }
    }
    return {
      kind: 'existing_local_branches',
      account: matchedAccount,
      selectableBranches: selectable,
      driveBackups: params.driveBackups,
    };
  }

  if (params.driveBackups.length > 0) {
    return {
      kind: 'drive_backup_available',
      driveBackups: params.driveBackups,
      switchingOwner: isDifferentOwner,
    };
  }

  return {
    kind: 'new_account_registration',
    switchingOwner: isDifferentOwner,
  };
}

/**
 * Updates an internal account's role & branch access. Strictly requires an Admin actor.
 */
export async function updateInternalAccountAccess(
  db: DatabaseAdapter,
  accountId: string,
  patch: {
    role?: NusaPosUserRole;
    allowedBranchIds?: string[];
    defaultBranchId?: string | null;
    active?: boolean;
  },
  actorRole: NusaPosUserRole
): Promise<{ ok: boolean; error?: string; account?: NusaPosInternalAccount }> {
  if (actorRole !== 'admin') {
    return {
      ok: false,
      error: 'Hanya Admin yang dapat mengubah role atau hak akses cabang akun Google.',
    };
  }
  const [accounts, stores] = await Promise.all([
    listLinkedGoogleAccounts(db),
    db.getAll<StoreBranch>('stores'),
  ]);
  const idx = accounts.findIndex((a) => a.id === accountId);
  if (idx < 0) return { ok: false, error: 'Akun internal tidak ditemukan.' };

  const validAllowed = patch.allowedBranchIds
    ? patch.allowedBranchIds.filter((bid) => validateRegisteredBranchId(bid, stores).ok)
    : accounts[idx].allowedBranchIds;

  const updated: NusaPosInternalAccount = {
    ...accounts[idx],
    role: patch.role ?? accounts[idx].role,
    allowedBranchIds: validAllowed,
    defaultBranchId:
      patch.defaultBranchId !== undefined ? patch.defaultBranchId : accounts[idx].defaultBranchId,
    active: patch.active !== undefined ? patch.active : accounts[idx].active,
  };

  const next = [...accounts];
  next[idx] = updated;
  await db.put('settings', { key: GOOGLE_ACCOUNTS_SETTING_KEY, value: next });
  return { ok: true, account: updated };
}

/**
 * Strict RBAC check for backup access (list, download, restore, delete).
 * Ensures a Cashier can NEVER access another branch's backup or full multi-branch admin backups.
 */
export function authorizeBackupBranchAccess(params: {
  sessionRole: NusaPosUserRole;
  sessionBranchId: string | null;
  backupBranchId: string;
  backupScope: BackupScope;
  linkedAccount?: NusaPosInternalAccount | null;
}): { allowed: boolean; reason?: string } {
  if (params.sessionRole === 'admin') {
    return { allowed: true };
  }

  // Cashier restrictions:
  if (params.backupScope === 'full_database') {
    return {
      allowed: false,
      reason: 'Akun Kasir tidak diizinkan mengakses backup database penuh seluruh cabang.',
    };
  }

  if (!params.sessionBranchId) {
    return {
      allowed: false,
      reason: 'Sesi kasir tidak memiliki identitas cabang permanen yang aktif.',
    };
  }

  if (params.backupBranchId !== params.sessionBranchId) {
    return {
      allowed: false,
      reason: `Akses ditolak: Kasir cabang ${params.sessionBranchId} tidak dapat mengakses backup cabang ${params.backupBranchId}.`,
    };
  }

  if (
    params.linkedAccount &&
    params.linkedAccount.allowedBranchIds.length > 0 &&
    !params.linkedAccount.allowedBranchIds.includes(params.backupBranchId)
  ) {
    return {
      allowed: false,
      reason: `Akun Google ${params.linkedAccount.email} tidak memiliki izin akses untuk cabang ${params.backupBranchId}.`,
    };
  }

  return { allowed: true };
}

// ==================== GOOGLE DRIVE LINK STATE ====================

export async function getGoogleDriveLinkState(db: DatabaseAdapter): Promise<GoogleDriveLinkState> {
  const rec = await db.get<SettingRecord<Partial<GoogleDriveLinkState>>>(
    'settings',
    GOOGLE_DRIVE_LINK_SETTING_KEY
  );
  return {
    ...createDefaultDriveLinkState(),
    ...(rec?.value ?? {}),
  };
}

export async function saveGoogleDriveLinkConnected(
  db: DatabaseAdapter,
  profile: GoogleIdentityProfile,
  options?: {
    driveFolderId?: string | null;
    grantedScopes?: string[];
    nowIso?: string;
  }
): Promise<GoogleDriveLinkState> {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const prev = await getGoogleDriveLinkState(db);
  const switchedAccount = Boolean(prev.googleUid && prev.googleUid !== profile.uid);

  const next: GoogleDriveLinkState = {
    ...prev,
    googleUid: profile.uid,
    googleEmail: profile.email,
    displayName: profile.displayName,
    photoURL: profile.photoURL,
    // Reset folder ID when switching to a different Google account so it resolves in the new Drive
    driveFolderId: switchedAccount
      ? options?.driveFolderId ?? null
      : options?.driveFolderId ?? prev.driveFolderId,
    grantedScopes: options?.grantedScopes ?? [...GOOGLE_DRIVE_SCOPES],
    status: 'connected',
    updatedAt: nowIso,
    lastError: null,
  };

  await db.put('settings', { key: GOOGLE_DRIVE_LINK_SETTING_KEY, value: next });
  return next;
}

export async function updateGoogleDriveLinkStatus(
  db: DatabaseAdapter,
  status: DriveConnectionStatus,
  lastError: string | null = null
): Promise<GoogleDriveLinkState> {
  const prev = await getGoogleDriveLinkState(db);
  const next: GoogleDriveLinkState = {
    ...prev,
    status,
    lastError,
    updatedAt: new Date().toISOString(),
  };
  await db.put('settings', { key: GOOGLE_DRIVE_LINK_SETTING_KEY, value: next });
  return next;
}

/**
 * Disconnects Google Drive link cleanly WITHOUT touching or deleting any local POS data.
 */
export async function disconnectGoogleDriveLink(
  db: DatabaseAdapter
): Promise<GoogleDriveLinkState> {
  const prev = await getGoogleDriveLinkState(db);
  const next: GoogleDriveLinkState = {
    ...prev,
    googleUid: null,
    googleEmail: null,
    displayName: null,
    photoURL: null,
    driveFolderId: null,
    grantedScopes: [],
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
    lastError: null,
  };
  await db.put('settings', { key: GOOGLE_DRIVE_LINK_SETTING_KEY, value: next });
  return next;
}

export async function updateAutoBackupSchedule(
  db: DatabaseAdapter,
  enabled: boolean,
  intervalHours: number
): Promise<GoogleDriveLinkState> {
  const safeHours = Math.max(1, Math.min(168, Math.floor(Number(intervalHours) || 24)));
  const prev = await getGoogleDriveLinkState(db);
  const nowMs = Date.now();
  const nextBackupAt = enabled
    ? new Date(nowMs + safeHours * 3600 * 1000).toISOString()
    : null;

  const next: GoogleDriveLinkState = {
    ...prev,
    autoBackupEnabled: enabled,
    autoBackupIntervalHours: safeHours,
    nextBackupAt,
    updatedAt: new Date(nowMs).toISOString(),
  };
  await db.put('settings', { key: GOOGLE_DRIVE_LINK_SETTING_KEY, value: next });
  return next;
}

export function isScheduledBackupDue(linkState: GoogleDriveLinkState, nowMs = Date.now()): boolean {
  if (!linkState.autoBackupEnabled) return false;
  if (linkState.status !== 'connected') return false;
  if (!linkState.nextBackupAt) return true;
  const dueMs = Date.parse(linkState.nextBackupAt);
  if (!Number.isFinite(dueMs)) return true;
  return nowMs >= dueMs;
}
