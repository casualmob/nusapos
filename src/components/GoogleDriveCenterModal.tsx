import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Download,
  HardDrive,
  History,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Share2,
  ShieldCheck,
  Trash2,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { StoreBranch } from '../types/pos';
import {
  GOOGLE_DRIVE_MIN_SCOPE,
  type BackupHistoryEntry,
  type BackupScope,
  type BackupValidationResult,
  type DriveRemoteBackupFile,
  type GoogleDriveLinkState,
  type NusaPosInternalAccount,
  type NusaPosUserRole,
  type RestoreMode,
} from '../types/googleDrive';
import {
  ensureActiveDriveToken,
  getInMemoryGoogleAccessToken,
  getInMemoryGoogleProfile,
  signInWithGoogleDrive,
  signOutGoogleAccount,
} from '../services/googleAuthService';
import {
  createDefaultDriveLinkState,
  disconnectGoogleDriveLink,
  ensureInternalAccountForGoogleUser,
  getGoogleDriveLinkState,
  listLinkedGoogleAccounts,
  saveGoogleDriveLinkConnected,
  updateAutoBackupSchedule,
  updateGoogleDriveLinkStatus,
  updateInternalAccountAccess,
} from '../services/googleAccountLinker';
import {
  deleteDriveBackupFile,
  downloadDriveBackupFile,
  DriveApiError,
  listDriveBackupFiles,
  verifyGoogleDriveAccess,
} from '../services/googleDriveService';
import {
  listBackupHistory,
  performBackupToGoogleDrive,
  performLocalOrShareBackup,
  restoreBackupPackage,
  transferBackupToNewGoogleAccount,
  validateBackupPackage,
} from '../services/backupRestoreService';
import { getStoreBranchId } from '../utils/branchIdentity';
import { getOrCreateDeviceId } from '../utils/authClient';
import {
  saveBackupPackageToDeviceStorage,
  shareBackupPackageToDriveOrDevice,
} from '../services/deviceStorageService';
import {
  syncBranchNowToGoogleDrive,
  type PacedSyncProgress,
} from '../services/driveSyncQueueService';
import { GoogleSignInButton } from './GoogleSignInButton';

export interface ActiveSessionContext {
  role: NusaPosUserRole;
  branchId: string | null;
  branchName: string;
}

export type GoogleDriveModalTab = 'account' | 'backup' | 'restore' | 'accounts_rbac';

interface GoogleDriveCenterModalProps {
  open: boolean;
  onClose: () => void;
  dbAdapter: DatabaseAdapter;
  session: ActiveSessionContext;
  initialTab?: GoogleDriveModalTab;
  pacedSyncProgress?: PacedSyncProgress | null;
  onDatabaseRestored?: () => void;
  onLinkStateChanged?: (state: GoogleDriveLinkState) => void;
}

interface ConfirmDialogState {
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const GoogleDriveCenterModal: React.FC<GoogleDriveCenterModalProps> = ({
  open,
  onClose,
  dbAdapter,
  session,
  initialTab = 'backup',
  pacedSyncProgress = null,
  onDatabaseRestored,
  onLinkStateChanged,
}) => {
  const [activeTab, setActiveTab] = useState<GoogleDriveModalTab>(initialTab);
  const [linkState, setLinkState] = useState<GoogleDriveLinkState>(createDefaultDriveLinkState);
  const [linkedAccounts, setLinkedAccounts] = useState<NusaPosInternalAccount[]>([]);
  const [stores, setStores] = useState<StoreBranch[]>([]);
  const [history, setHistory] = useState<BackupHistoryEntry[]>([]);
  const [driveFiles, setDriveFiles] = useState<DriveRemoteBackupFile[]>([]);
  const [localSyncProgress, setLocalSyncProgress] = useState<PacedSyncProgress | null>(null);
  const [backupScope, setBackupScope] = useState<BackupScope>(
    session.role === 'admin' ? 'full_database' : 'branch'
  );
  const [selectedBranchId, setSelectedBranchId] = useState<string>(session.branchId ?? '');
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [autoIntervalHours, setAutoIntervalHours] = useState(24);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('merge_dedupe');
  const [pendingRestoreRaw, setPendingRestoreRaw] = useState<string | null>(null);
  const [pendingRestoreLabel, setPendingRestoreLabel] = useState<string>('');
  const [validationResult, setValidationResult] = useState<BackupValidationResult | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(
    null
  );
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentAccount =
    linkedAccounts.find(
      (a) =>
        (linkState.googleUid && a.googleUid === linkState.googleUid) ||
        (linkState.googleEmail && a.email.toLowerCase() === linkState.googleEmail.toLowerCase())
    ) ?? null;

  const accessContext = {
    sessionRole: session.role,
    sessionBranchId: session.branchId,
    linkedAccount: currentAccount,
  };

  const refreshLocalState = useCallback(async () => {
    await dbAdapter.open();
    const [ls, accs, stList] = await Promise.all([
      getGoogleDriveLinkState(dbAdapter),
      listLinkedGoogleAccounts(dbAdapter),
      dbAdapter.getAll<StoreBranch>('stores'),
    ]);

    let token = getInMemoryGoogleAccessToken();
    if (!token && ls.googleEmail && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      token = await ensureActiveDriveToken({
        emailHint: ls.googleEmail,
        allowInteractive: false,
      }).catch(() => null);
    }
    const effectiveStatus =
      ls.googleEmail && !token && ls.status === 'connected' ? 'expired' : ls.status;
    const normalizedLink: GoogleDriveLinkState = { ...ls, status: effectiveStatus };

    setLinkState(normalizedLink);
    setLinkedAccounts(accs);
    setStores(stList);
    setAutoEnabled(normalizedLink.autoBackupEnabled);
    setAutoIntervalHours(normalizedLink.autoBackupIntervalHours || 24);
    onLinkStateChanged?.(normalizedLink);

    const resolvedBranch =
      session.branchId || (stList[0] ? getStoreBranchId(stList[0]) : '');
    setSelectedBranchId((prev) => prev || resolvedBranch);

    const matchedAcc =
      accs.find(
        (a) =>
          (normalizedLink.googleUid && a.googleUid === normalizedLink.googleUid) ||
          (normalizedLink.googleEmail &&
            a.email.toLowerCase() === normalizedLink.googleEmail.toLowerCase())
      ) ?? null;

    const hist = await listBackupHistory(dbAdapter, {
      sessionRole: session.role,
      sessionBranchId: session.branchId,
      linkedAccount: matchedAcc,
    });
    setHistory(hist);
  }, [dbAdapter, session.role, session.branchId, onLinkStateChanged]);

  const refreshDriveFiles = useCallback(async () => {
    const token = getInMemoryGoogleAccessToken();
    if (!token) {
      setDriveFiles([]);
      return;
    }
    try {
      const files = await listDriveBackupFiles(token, {
        restrictToBranchId: session.role === 'cashier' ? session.branchId : null,
      });
      setDriveFiles(files);
    } catch (err) {
      if (err instanceof DriveApiError) {
        if (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED') {
          const updated = await updateGoogleDriveLinkStatus(
            dbAdapter,
            err.code === 'AUTH_REVOKED' ? 'revoked' : 'expired',
            err.message
          );
          setLinkState(updated);
          onLinkStateChanged?.(updated);
        }
        setBanner({ type: 'error', text: err.message });
      }
    }
  }, [dbAdapter, session.role, session.branchId, onLinkStateChanged]);

  useEffect(() => {
    if (!open) return;
    setBanner(null);
    setActiveTab(initialTab);
    setBackupScope(session.role === 'admin' ? 'full_database' : 'branch');
    void refreshLocalState().then(() => refreshDriveFiles());
  }, [open, initialTab, session.role, refreshLocalState, refreshDriveFiles]);

  if (!open) return null;

  const activeBranchIdForAction =
    session.role === 'admin' ? selectedBranchId || session.branchId || '' : session.branchId || '';

  const handleConnectGoogle = async (opts: {
    selectAccount?: boolean;
    forceConsent?: boolean;
    transferAfterSwitch?: boolean;
  }) => {
    setBusyAction('connect');
    setBanner(null);
    try {
      const result = await signInWithGoogleDrive({
        selectAccount: opts.selectAccount,
        forceConsent: opts.forceConsent,
      });

      // Verify real Google Drive access immediately
      await verifyGoogleDriveAccess(result.accessToken);

      // Auto-create / link internal NUSAPOS account (never replaces backend auth or permanent branch_id)
      const { created } = await ensureInternalAccountForGoogleUser(dbAdapter, result.profile, {
        verifiedSessionRole: session.role,
        verifiedBranchId: activeBranchIdForAction || null,
      });

      const updatedLink = await saveGoogleDriveLinkConnected(dbAdapter, result.profile, {
        grantedScopes: result.grantedScopes,
      });
      setLinkState(updatedLink);
      onLinkStateChanged?.(updatedLink);

      if (opts.transferAfterSwitch && activeBranchIdForAction) {
        await transferBackupToNewGoogleAccount(dbAdapter, result.accessToken, result.profile, {
          branchId: activeBranchIdForAction,
          scope: session.role === 'admin' ? backupScope : 'branch',
          role: session.role,
        });
        setBanner({
          type: 'success',
          text: `Akun Google diganti ke ${result.profile.email} dan salinan backup terverifikasi telah dipindahkan tanpa menghapus data lokal.`,
        });
      } else {
        setBanner({
          type: 'success',
          text: created
            ? `Akun Google ${result.profile.email} terhubung ke Google Drive dan akun internal NUSAPOS berhasil dibuat otomatis.`
            : `Akun Google ${result.profile.email} terhubung kembali dengan izin Google Drive aktif.`,
        });
      }

      await refreshLocalState();
      await refreshDriveFiles();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal menghubungkan akun Google.';
      if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
        const updated = await updateGoogleDriveLinkStatus(
          dbAdapter,
          err.code === 'AUTH_REVOKED' ? 'revoked' : 'expired',
          msg
        );
        setLinkState(updated);
        onLinkStateChanged?.(updated);
      }
      setBanner({ type: 'error', text: msg });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnectRequest = () => {
    setConfirmDialog({
      title: 'Putuskan Koneksi Google Drive?',
      description: `Akun ${linkState.googleEmail || 'Google'} akan diputuskan dari NUSAPOS dan token akses akan dihapus dari memori. Data transaksi, produk, dan stok lokal di perangkat TIDAK akan terhapus.`,
      confirmLabel: 'Putuskan Koneksi',
      danger: true,
      onConfirm: async () => {
        setBusyAction('disconnect');
        try {
          await signOutGoogleAccount();
          const updated = await disconnectGoogleDriveLink(dbAdapter);
          setLinkState(updated);
          setDriveFiles([]);
          onLinkStateChanged?.(updated);
          setBanner({
            type: 'info',
            text: 'Koneksi Google Drive diputuskan. Seluruh data operasional lokal tetap aman.',
          });
        } finally {
          setBusyAction(null);
        }
      },
    });
  };

  const handleSwitchWithTransferRequest = () => {
    setConfirmDialog({
      title: 'Ganti Akun & Pindahkan Backup?',
      description:
        'Anda akan memilih akun Google baru. Data lokal NUSAPOS tidak akan hilang, lalu sistem akan membuat dan mengunggah paket backup baru terverifikasi SHA-256 ke Google Drive akun tujuan.',
      confirmLabel: 'Pilih Akun Baru & Pindahkan',
      onConfirm: async () => {
        await handleConnectGoogle({
          selectAccount: true,
          forceConsent: true,
          transferAfterSwitch: true,
        });
      },
    });
  };

  const handleManualDriveBackup = async () => {
    const token =
      getInMemoryGoogleAccessToken() ??
      (await ensureActiveDriveToken({
        emailHint: linkState.googleEmail,
        allowInteractive: true,
      }).catch(() => null));
    if (!token) {
      setBanner({
        type: 'error',
        text: 'Token Google Drive belum aktif atau sudah kedaluwarsa. Klik "Hubungkan Kembali" terlebih dahulu.',
      });
      return;
    }
    if (!activeBranchIdForAction) {
      setBanner({
        type: 'error',
        text: 'Identitas cabang permanen (branch_id) belum tersedia.',
      });
      return;
    }

    setBusyAction('backup_drive');
    setBanner(null);
    try {
      const profile = getInMemoryGoogleProfile();
      const res = await performBackupToGoogleDrive(dbAdapter, token, {
        branchId: activeBranchIdForAction,
        scope: session.role === 'admin' ? backupScope : 'branch',
        reason: 'manual',
        createdByRole: session.role,
        createdByGoogleEmail: profile?.email ?? linkState.googleEmail,
      });
      const sheetNotice = res.spreadsheetFile
        ? ` + Spreadsheet Google Sheets (${res.spreadsheetFile.name})`
        : '';
      setBanner({
        type: 'success',
        text: `Backup berhasil diunggah ke Google Drive (${res.driveFile.name})${sheetNotice} dengan checksum ${res.entry.checksumSha256.slice(0, 12)}...`,
      });
      await refreshLocalState();
      await refreshDriveFiles();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Backup ke Google Drive gagal.';
      if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
        const updated = await updateGoogleDriveLinkStatus(
          dbAdapter,
          err.code === 'AUTH_REVOKED' ? 'revoked' : 'expired',
          msg
        );
        setLinkState(updated);
        onLinkStateChanged?.(updated);
      }
      setBanner({ type: 'error', text: msg });
    } finally {
      setBusyAction(null);
    }
  };

  const handleShareOrSaveToDrive = async () => {
    if (!activeBranchIdForAction) {
      setBanner({ type: 'error', text: 'Identitas cabang permanen belum tersedia.' });
      return;
    }
    setBusyAction('backup_share');
    setBanner(null);
    try {
      const res = await performLocalOrShareBackup(dbAdapter, {
        branchId: activeBranchIdForAction,
        scope: session.role === 'admin' ? backupScope : 'branch',
        reason: 'manual',
        createdByRole: session.role,
        createdByGoogleEmail: linkState.googleEmail,
      });
      const shareRes = await shareBackupPackageToDriveOrDevice(res.pkg);
      setBanner({
        type: 'success',
        text: `${shareRes.message} (SHA-256: ${res.pkg.checksumSha256.slice(0, 12)}...).`,
      });
      await refreshLocalState();
    } catch (err) {
      setBanner({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Gagal menyiapkan file backup untuk disimpan ke Google Drive.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadLocalBackup = async () => {
    if (!activeBranchIdForAction) {
      setBanner({ type: 'error', text: 'Identitas cabang permanen belum tersedia.' });
      return;
    }
    setBusyAction('backup_local');
    setBanner(null);
    try {
      const res = await performLocalOrShareBackup(dbAdapter, {
        branchId: activeBranchIdForAction,
        scope: session.role === 'admin' ? backupScope : 'branch',
        reason: 'manual',
        createdByRole: session.role,
        createdByGoogleEmail: linkState.googleEmail,
      });
      const saveRes = await saveBackupPackageToDeviceStorage(res.pkg);
      setBanner({
        type: 'success',
        text: `${saveRes.message} (SHA-256: ${res.pkg.checksumSha256.slice(0, 12)}...).`,
      });
      await refreshLocalState();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal menyimpan file backup ke perangkat.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunPacedSyncNow = async () => {
    if (!activeBranchIdForAction) {
      setBanner({
        type: 'error',
        text: 'Cabang aktif (branch_id) belum tersedia untuk disinkronkan.',
      });
      return;
    }
    setBusyAction('monitor_sync');
    setBanner(null);
    try {
      const res = await syncBranchNowToGoogleDrive(dbAdapter, {
        branchId: activeBranchIdForAction,
        deviceId: getOrCreateDeviceId(),
        role: session.role,
        allowInteractiveAuth: true,
        includeSpreadsheetAndBackup: true,
        chunkSize: 5,
        paceDelayMs: 400,
        settleDelayMs: 200,
        onProgress: (p) => setLocalSyncProgress(p),
      });
      if (!res.ok) {
        setBanner({
          type: 'error',
          text: res.errorMessage ?? `Sinkronisasi dijeda (${res.skippedReason ?? 'UNKNOWN'}).`,
        });
        return;
      }
      if (typeof window !== 'undefined') {
        await (
          window as unknown as {
            app?: { onDriveSyncCompleted?: (r: unknown) => Promise<void> | void };
          }
        ).app?.onDriveSyncCompleted?.(res);
      }
      await refreshLocalState();
      await refreshDriveFiles();
      setBanner({
        type: 'success',
        text: `Sinkronisasi selesai (${res.itemsMarkedSynced} item diproses) — backup Drive & Google Sheets diperbarui.`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Sinkronisasi bertahap Google Drive gagal.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSchedule = async () => {
    setBusyAction('schedule');
    try {
      const updated = await updateAutoBackupSchedule(dbAdapter, autoEnabled, autoIntervalHours);
      setLinkState(updated);
      onLinkStateChanged?.(updated);
      setBanner({
        type: 'success',
        text: autoEnabled
          ? `Backup otomatis diaktifkan setiap ${updated.autoBackupIntervalHours} jam.`
          : 'Backup otomatis dinonaktifkan.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleInspectDriveFileForRestore = async (file: DriveRemoteBackupFile) => {
    const token =
      getInMemoryGoogleAccessToken() ??
      (await ensureActiveDriveToken({
        emailHint: linkState.googleEmail,
        allowInteractive: true,
      }).catch(() => null));
    if (!token) {
      setBanner({
        type: 'error',
        text: 'Hubungkan kembali akun Google untuk mengunduh dan memvalidasi file dari Google Drive.',
      });
      return;
    }
    setBusyAction(`inspect_${file.id}`);
    setBanner(null);
    try {
      const raw = await downloadDriveBackupFile(token, file.id);
      const val = await validateBackupPackage(raw, accessContext);
      setPendingRestoreRaw(raw);
      setPendingRestoreLabel(file.name);
      setValidationResult(val);
      setActiveTab('restore');
      if (!val.valid) {
        setBanner({
          type: 'error',
          text: `Validasi gagal: ${val.errors.join(' ')} Database aktif TIDAK diubah.`,
        });
      }
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal mengunduh file backup dari Drive.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleLocalFileUploadForRestore = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBanner(null);
    const raw = await file.text();
    e.target.value = '';
    const val = await validateBackupPackage(raw, accessContext);
    setPendingRestoreRaw(raw);
    setPendingRestoreLabel(file.name);
    setValidationResult(val);
    if (!val.valid) {
      setBanner({
        type: 'error',
        text: `Validasi gagal: ${val.errors.join(' ')} Database aktif TIDAK diubah.`,
      });
    }
  };

  const handleConfirmRestoreExecution = () => {
    if (!pendingRestoreRaw || !validationResult?.valid || !validationResult.packageMeta) return;
    const meta = validationResult.packageMeta;
    setConfirmDialog({
      title: 'Konfirmasi Restore Database NUSAPOS',
      description: `Akan memulihkan backup "${pendingRestoreLabel}" untuk cabang ${meta.branchName} (${meta.branchId}, skema v${meta.schemaVersion}) dengan mode ${restoreMode === 'merge_dedupe' ? 'Gabung Tanpa Duplikasi' : 'Bersih (Perangkat Baru)'}. Sistem akan otomatis membuat safety backup sebelum proses restore dimulai.`,
      confirmLabel: 'Jalankan Restore Aman',
      danger: restoreMode === 'replace_clean',
      onConfirm: async () => {
        setBusyAction('restore_exec');
        setBanner(null);
        try {
          const res = await restoreBackupPackage(dbAdapter, pendingRestoreRaw, {
            accessContext,
            mode: restoreMode,
            accessTokenForSafetyUpload: getInMemoryGoogleAccessToken(),
            googleEmail: linkState.googleEmail,
          });
          if (!res.ok) {
            setBanner({
              type: 'error',
              text: res.errorMessage ?? 'Restore gagal dan database tetap aman.',
            });
          } else {
            setBanner({
              type: 'success',
              text: `Restore berhasil! Safety backup: ${res.preRestoreBackupId ?? 'N/A'}. Transaksi dipulihkan: ${res.dedupeStats?.transactionsRestored ?? 0} (duplikat dilewati: ${res.dedupeStats?.transactionsSkippedDuplicate ?? 0}), inventori cabang diperbarui: ${res.dedupeStats?.branchInventoryUpserted ?? 0}.`,
            });
            setPendingRestoreRaw(null);
            setValidationResult(null);
            await refreshLocalState();
            onDatabaseRestored?.();
          }
        } finally {
          setBusyAction(null);
        }
      },
    });
  };

  const handleDeleteDriveFileRequest = (file: DriveRemoteBackupFile) => {
    setConfirmDialog({
      title: 'Hapus Backup dari Google Drive?',
      description: `File "${file.name}" (${formatDateTime(file.createdTime)}) akan dihapus permanen dari Google Drive Anda. Data lokal di perangkat tidak terpengaruh.`,
      confirmLabel: 'Hapus Permanen',
      danger: true,
      onConfirm: async () => {
        const token =
          getInMemoryGoogleAccessToken() ??
          (await ensureActiveDriveToken({
            emailHint: linkState.googleEmail,
            allowInteractive: true,
          }).catch(() => null));
        if (!token) {
          setBanner({ type: 'error', text: 'Hubungkan kembali Google Drive terlebih dahulu.' });
          return;
        }
        setBusyAction(`del_${file.id}`);
        try {
          await deleteDriveBackupFile(token, file.id);
          setBanner({ type: 'success', text: `File backup "${file.name}" dihapus dari Drive.` });
          await refreshDriveFiles();
        } catch (err) {
          setBanner({
            type: 'error',
            text: err instanceof Error ? err.message : 'Gagal menghapus file di Drive.',
          });
        } finally {
          setBusyAction(null);
        }
      },
    });
  };

  const handleToggleAccountRole = async (acc: NusaPosInternalAccount, nextRole: NusaPosUserRole) => {
    const res = await updateInternalAccountAccess(dbAdapter, acc.id, { role: nextRole }, session.role);
    if (!res.ok) {
      setBanner({ type: 'error', text: res.error ?? 'Gagal mengubah role.' });
      return;
    }
    setBanner({ type: 'success', text: `Role ${acc.email} diperbarui menjadi ${nextRole}.` });
    await refreshLocalState();
  };

  const statusBadge = (() => {
    switch (linkState.status) {
      case 'connected':
        return {
          bg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
          label: 'Terhubung & Izin Aktif',
        };
      case 'expired':
        return {
          bg: 'bg-amber-50 text-amber-800 border-amber-200',
          label: 'Izin Kedaluwarsa — Perlu Hubungkan Kembali',
        };
      case 'revoked':
        return {
          bg: 'bg-red-50 text-red-700 border-red-200',
          label: 'Izin Dicabut — Hubungkan Kembali',
        };
      default:
        return {
          bg: 'bg-gray-100 text-gray-600 border-gray-200',
          label: 'Belum Terhubung',
        };
    }
  })();

  const dbCaps = dbAdapter.getCapabilities();

  return (
    <div
      className="fixed inset-0 z-[140] bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 md:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gdrive-center-title"
    >
      <div className="bg-white w-full max-w-4xl max-h-[92vh] rounded-2xl shadow-2xl border border-gray-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between gap-3 bg-white">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0">
              <Cloud className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 id="gdrive-center-title" className="text-sm sm:text-base md:text-lg font-bold text-gray-900 leading-snug sm:truncate">
                Backup &amp; Pulihkan Data NUSAPOS
              </h2>
              <p className="text-[11px] sm:text-xs text-gray-500 leading-snug sm:truncate">
                Engine: <span className="font-semibold uppercase">{dbCaps.engine}</span> (v
                {dbCaps.schemaVersion}) • Cabang:{' '}
                <span className="font-mono font-semibold text-gray-700">
                  {session.branchId || 'Belum dipilih'}
                </span>{' '}
                • Peran:{' '}
                <span className="font-semibold uppercase text-blue-700">{session.role}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup Pengaturan Backup"
            className="w-9 h-9 rounded-lg hover:bg-gray-100 text-gray-500 flex items-center justify-center shrink-0 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="px-3 sm:px-5 pt-2.5 sm:pt-3 pb-2 sm:pb-0 border-b border-gray-100 grid grid-cols-2 sm:flex sm:flex-wrap gap-1.5 sm:gap-1 bg-gray-50/70">
          {[
            { id: 'backup', label: 'Backup', icon: Upload },
            { id: 'restore', label: 'Pulihkan', icon: RotateCcw },
            { id: 'account', label: 'Sync Otomatis', icon: Cloud },
            ...(session.role === 'admin'
              ? [{ id: 'accounts_rbac', label: 'Akun & Role', icon: UserCheck }]
              : []),
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id as typeof activeTab)}
                className={`px-2.5 sm:px-3 py-2 text-xs font-semibold rounded-lg sm:rounded-b-none sm:rounded-t-lg border sm:border-0 sm:border-b-2 flex items-center justify-center sm:justify-start gap-1.5 transition cursor-pointer ${
                  active
                    ? 'border-blue-600 text-blue-700 bg-white shadow-xs sm:shadow-none'
                    : 'border-gray-200 sm:border-transparent text-gray-600 hover:text-gray-900 bg-white/60 sm:bg-transparent'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-gray-50/40">
          {banner && (
            <div
              className={`p-3.5 rounded-xl border text-xs md:text-sm flex items-start gap-2.5 ${
                banner.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : banner.type === 'error'
                    ? 'bg-red-50 border-red-200 text-red-800'
                    : 'bg-blue-50 border-blue-200 text-blue-800'
              }`}
            >
              {banner.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span className="flex-1">{banner.text}</span>
            </div>
          )}

          {/* TAB 1: GOOGLE DRIVE ACCOUNT LINKING */}
          {activeTab === 'account' && (
            <div className="space-y-4">
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-gray-900">Status Koneksi Google Drive</h3>
                    <p className="text-xs text-gray-500 mt-0.5">
                      OAuth resmi dengan scope minimum{' '}
                      <code className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 font-mono">
                        drive.file
                      </code>{' '}
                      (hanya file backup NUSAPOS). Password Google &amp; client secret tidak pernah
                      disimpan di perangkat.
                    </p>
                  </div>
                  <span
                    className={`px-3 py-1 rounded-lg border text-xs font-bold ${statusBadge.bg}`}
                  >
                    {statusBadge.label}
                  </span>
                </div>

                {linkState.googleEmail ? (
                  <div className="p-4 rounded-xl bg-gray-50 border border-gray-200 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3 min-w-0">
                      {linkState.photoURL ? (
                        <img
                          src={linkState.photoURL}
                          alt={linkState.displayName || linkState.googleEmail}
                          className="w-11 h-11 rounded-full object-cover border border-gray-200 shrink-0"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        <div className="w-11 h-11 rounded-full bg-blue-100 text-blue-700 font-bold flex items-center justify-center shrink-0">
                          {linkState.googleEmail.slice(0, 1).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="text-sm font-bold text-gray-900 truncate">
                          {linkState.displayName || 'Akun Google Terhubung'}
                        </div>
                        <div className="text-xs text-gray-600 font-mono truncate">
                          {linkState.googleEmail}
                        </div>
                        <div className="text-[11px] text-gray-500 mt-0.5">
                          Izin: {linkState.grantedScopes.join(', ') || GOOGLE_DRIVE_MIN_SCOPE} •
                          Folder: <span className="font-mono">{linkState.driveFolderName}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {(linkState.status === 'expired' || linkState.status === 'revoked') && (
                        <button
                          type="button"
                          onClick={() =>
                            handleConnectGoogle({ selectAccount: true, forceConsent: true })
                          }
                          disabled={busyAction !== null}
                          className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          Hubungkan Kembali
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleConnectGoogle({ selectAccount: true })}
                        disabled={busyAction !== null}
                        className="px-3.5 py-2 rounded-xl bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        Pilih / Ganti Akun
                      </button>
                      <button
                        type="button"
                        onClick={handleSwitchWithTransferRequest}
                        disabled={busyAction !== null}
                        className="px-3.5 py-2 rounded-xl bg-blue-50 border border-blue-200 hover:bg-blue-100 text-blue-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        Pindahkan Backup ke Akun Lain
                      </button>
                      <button
                        type="button"
                        onClick={handleDisconnectRequest}
                        disabled={busyAction !== null}
                        className="px-3.5 py-2 rounded-xl bg-red-50 border border-red-200 hover:bg-red-100 text-red-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <CloudOff className="w-3.5 h-3.5" />
                        Putuskan Koneksi
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="p-6 rounded-xl bg-gray-50 border border-dashed border-gray-300 text-center space-y-3">
                    <p className="text-sm text-gray-700 font-medium">
                      Belum ada akun Google Drive yang terhubung untuk backup otomatis.
                    </p>
                    <div className="flex justify-center">
                      <GoogleSignInButton
                        label="Hubungkan Akun Google Drive"
                        loading={busyAction === 'connect'}
                        onClick={() => handleConnectGoogle({ selectAccount: true })}
                      />
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div className="p-3.5 rounded-xl bg-blue-50/60 border border-blue-100 space-y-1">
                    <div className="font-bold text-blue-900 flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-blue-600" />
                      Isolasi Identitas Cabang Permanen
                    </div>
                    <p className="text-blue-800/90 leading-relaxed">
                      Email akun Google tidak pernah menggantikan{' '}
                      <code className="font-mono">branch_id</code> permanen maupun otorisasi Admin
                      PIN / Kasir NUSAPOS. Mengganti atau memutus akun Google tidak akan menghapus
                      data lokal.
                    </p>
                  </div>
                  <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200 space-y-1">
                    <div className="font-bold text-gray-800 flex items-center gap-1.5">
                      <HardDrive className="w-4 h-4 text-gray-600" />
                      Ringkasan Sesi &amp; Akun Internal
                    </div>
                    <div className="text-gray-600 space-y-0.5">
                      <div>
                        Akun Internal:{' '}
                        <span className="font-mono font-semibold text-gray-800">
                          {currentAccount?.id ?? 'Belum terhubung'}
                        </span>
                      </div>
                      <div>
                        Backup Terakhir:{' '}
                        <span className="font-semibold text-gray-800">
                          {formatDateTime(linkState.lastBackupAt)}
                        </span>
                      </div>
                      <div>
                        Jadwal Berikutnya:{' '}
                        <span className="font-semibold text-gray-800">
                          {linkState.autoBackupEnabled
                            ? formatDateTime(linkState.nextBackupAt)
                            : 'Nonaktif'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Paced Drive Sync Card */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-gray-900">
                      Sinkronisasi Bertahap Google Drive (Anti-Macet)
                    </h3>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Saat perangkat kembali online setelah transaksi offline, antrean dikirim bertahap
                      (maks 5 item per jeda) agar aplikasi tetap ringan dan data cabang siap dipantau
                      di halaman <strong>Admin → Pantau Cabang</strong>.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRunPacedSyncNow()}
                    disabled={busyAction !== null || linkState.status !== 'connected'}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2 cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${busyAction === 'monitor_sync' ? 'animate-spin' : ''}`}
                    />
                    {busyAction === 'monitor_sync'
                      ? 'Menyinkronkan Bertahap...'
                      : 'Sinkronkan Cabang Ini Sekarang'}
                  </button>
                </div>

                {(localSyncProgress || pacedSyncProgress) && (
                  <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-900 space-y-1">
                    <div className="font-bold">
                      Status: {(localSyncProgress || pacedSyncProgress)!.message}
                    </div>
                    <div className="text-[11px] text-blue-700">
                      Batch {(localSyncProgress || pacedSyncProgress)!.currentBatch} /{' '}
                      {(localSyncProgress || pacedSyncProgress)!.totalBatches} • Item:{' '}
                      {(localSyncProgress || pacedSyncProgress)!.processedItems} /{' '}
                      {(localSyncProgress || pacedSyncProgress)!.totalItems}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: BACKUP & SCHEDULE */}
          {activeTab === 'backup' && (
            <div className="space-y-4">
              {/* Manual Backup Card */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
                <h3 className="text-sm font-bold text-gray-900">Backup Manual Database NUSAPOS</h3>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="backup-branch-select"
                      className="block text-xs font-bold text-gray-600 mb-1"
                    >
                      Cabang Target (Permanent branch_id)
                    </label>
                    {session.role === 'admin' ? (
                      <select
                        id="backup-branch-select"
                        value={selectedBranchId}
                        onChange={(e) => setSelectedBranchId(e.target.value)}
                        className="w-full px-3 py-2.5 rounded-xl border border-gray-200 bg-gray-50 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        {stores.map((s) => {
                          const bid = getStoreBranchId(s);
                          return (
                            <option key={bid} value={bid}>
                              {s.name} ({bid})
                            </option>
                          );
                        })}
                      </select>
                    ) : (
                      <div className="px-3 py-2.5 rounded-xl border border-gray-200 bg-gray-100 text-sm font-mono text-gray-700">
                        {session.branchName} ({session.branchId || '—'})
                      </div>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="backup-scope-select"
                      className="block text-xs font-bold text-gray-600 mb-1"
                    >
                      Cakupan Backup
                    </label>
                    <select
                      id="backup-scope-select"
                      value={session.role === 'admin' ? backupScope : 'branch'}
                      disabled={session.role !== 'admin'}
                      onChange={(e) => setBackupScope(e.target.value as BackupScope)}
                      className="w-full px-3 py-2.5 rounded-xl border border-gray-200 bg-gray-50 text-sm font-medium outline-none disabled:bg-gray-100"
                    >
                      <option value="branch">Khusus Cabang Terpilih (Terisolasi)</option>
                      {session.role === 'admin' && (
                        <option value="full_database">Database Penuh Seluruh Cabang (Admin)</option>
                      )}
                    </select>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-blue-50/70 border border-blue-100 text-xs text-blue-900 leading-relaxed">
                  Tekan <strong>Simpan ke Google Drive / Bagikan File</strong> untuk langsung
                  menyimpan cadangan ke akun Google Drive yang aktif di HP Anda atau menyimpannya
                  ke folder <strong>Documents/NUSAPOS_Backups</strong> tanpa perlu login Google Cloud.
                </div>

                <div className="flex flex-wrap gap-3 pt-1">
                  <button
                    type="button"
                    id="btn-backup-share-drive"
                    onClick={handleShareOrSaveToDrive}
                    disabled={busyAction !== null}
                    className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-bold flex items-center gap-2 cursor-pointer"
                  >
                    <Share2 className="w-4 h-4" />
                    {busyAction === 'backup_share'
                      ? 'Menyiapkan File Backup...'
                      : 'Simpan ke Google Drive / Bagikan File'}
                  </button>
                  <button
                    type="button"
                    id="btn-backup-local-download"
                    onClick={handleDownloadLocalBackup}
                    disabled={busyAction !== null}
                    className="px-4 py-2.5 rounded-xl bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 text-sm font-bold flex items-center gap-2 cursor-pointer"
                  >
                    <Download className="w-4 h-4" />
                    {busyAction === 'backup_local'
                      ? 'Menyimpan File...'
                      : 'Simpan ke Perangkat (.json)'}
                  </button>
                  {linkState.status === 'connected' && (
                    <button
                      type="button"
                      onClick={handleManualDriveBackup}
                      disabled={busyAction !== null}
                      className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold flex items-center gap-2 cursor-pointer"
                    >
                      <Upload className="w-4 h-4" />
                      {busyAction === 'backup_drive'
                        ? 'Mengunggah ke Cloud...'
                        : 'Upload via API Drive'}
                    </button>
                  )}
                </div>
              </div>

              {/* Auto-Backup Schedule */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-gray-900">Jadwal Backup Otomatis</h3>
                    <p className="text-xs text-gray-500">
                      Menjalankan backup terverifikasi otomatis ke Google Drive saat aplikasi online
                      dan sesi Drive aktif.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs font-bold text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoEnabled}
                      onChange={(e) => setAutoEnabled(e.target.checked)}
                      className="w-4 h-4 rounded text-blue-600"
                    />
                    Aktifkan
                  </label>
                </div>

                <div className="flex flex-wrap items-end gap-3">
                  <div className="w-56">
                    <label
                      htmlFor="auto-backup-interval"
                      className="block text-xs font-bold text-gray-600 mb-1"
                    >
                      Interval Jadwal
                    </label>
                    <select
                      id="auto-backup-interval"
                      value={autoIntervalHours}
                      onChange={(e) => setAutoIntervalHours(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-xl border border-gray-200 bg-gray-50 text-sm"
                    >
                      <option value={6}>Setiap 6 Jam</option>
                      <option value={12}>Setiap 12 Jam</option>
                      <option value={24}>Harian (Setiap 24 Jam)</option>
                      <option value={168}>Mingguan (Setiap 7 Hari)</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    onClick={handleSaveSchedule}
                    disabled={busyAction !== null}
                    className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-gray-800 text-white text-xs font-bold cursor-pointer"
                  >
                    Simpan Jadwal
                  </button>
                </div>
              </div>

              {/* Local Audit History */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2">
                    <History className="w-4 h-4 text-blue-600" />
                    Riwayat Backup ({history.length})
                  </h3>
                </div>
                {history.length === 0 ? (
                  <p className="text-xs text-gray-500 py-4 text-center">
                    Belum ada riwayat backup untuk cabang ini.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-gray-200 text-gray-500">
                        <tr>
                          <th className="py-2 pr-3">Waktu</th>
                          <th className="py-2 pr-3">Cabang / Cakupan</th>
                          <th className="py-2 pr-3">Alasan</th>
                          <th className="py-2 pr-3">Checksum</th>
                          <th className="py-2">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {history.slice(0, 15).map((item) => (
                          <tr key={item.id}>
                            <td className="py-2.5 pr-3 whitespace-nowrap">
                              {formatDateTime(item.createdAt)}
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="font-semibold text-gray-800">
                                {item.branchName} ({item.branchId})
                              </div>
                              <div className="text-[11px] text-gray-500">
                                {item.scope === 'full_database' ? 'Full DB' : 'Per Cabang'} • v
                                {item.schemaVersion} • {formatBytes(item.sizeBytes)}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 font-mono text-[11px]">{item.reason}</td>
                            <td className="py-2.5 pr-3 font-mono text-[11px] text-gray-600">
                              {item.checksumSha256.slice(0, 12)}…
                            </td>
                            <td className="py-2.5">
                              <span
                                className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                                  item.status === 'success'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : item.status === 'local_only'
                                      ? 'bg-blue-50 text-blue-700'
                                      : 'bg-red-50 text-red-700'
                                }`}
                              >
                                {item.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 3: VALIDATION & RESTORE */}
          {activeTab === 'restore' && (
            <div className="space-y-4">
              {/* Primary Local / Android Drive Picker Restore Card */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-gray-900">
                      Pulihkan dari Google Drive HP atau File Perangkat (.json)
                    </h3>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Pilih file backup dari Google Drive di HP Anda atau folder Documents/Download.
                      Sistem otomatis memvalidasi SHA-256 &amp; branch_id sebelum memulihkan data.
                    </p>
                  </div>
                  <div>
                    <button
                      type="button"
                      id="btn-restore-pick-file"
                      onClick={() => fileInputRef.current?.click()}
                      className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs sm:text-sm font-bold flex items-center gap-2 cursor-pointer"
                    >
                      <RotateCcw className="w-4 h-4" />
                      Pilih File Backup (Drive HP / Perangkat)
                    </button>
                    <input
                      ref={fileInputRef}
                      id="input-restore-file"
                      type="file"
                      accept=".json,application/json"
                      onChange={handleLocalFileUploadForRestore}
                      className="hidden"
                    />
                  </div>
                </div>
              </div>

              {/* Optional Cloud Drive Backup Files */}
              {linkState.status === 'connected' && (
                <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-gray-900">
                        File Backup Sinkronisasi Cloud ({driveFiles.length})
                      </h3>
                      <p className="text-xs text-gray-500">
                        {session.role === 'cashier'
                          ? `Hanya menampilkan backup milik cabang ${session.branchId || 'aktif'}.`
                          : 'Menampilkan seluruh backup NUSAPOS pada akun Google Drive terhubung.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void refreshDriveFiles()}
                      disabled={busyAction !== null}
                      className="px-3 py-1.5 rounded-lg border border-gray-300 text-xs font-semibold text-gray-700 hover:bg-gray-50 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Muat Ulang Drive
                    </button>
                  </div>

                  {driveFiles.length === 0 ? (
                    <p className="text-xs text-gray-500 py-4 text-center">
                      Belum ditemukan file backup sinkronisasi cloud di akun ini.
                    </p>
                  ) : (
                  <div className="divide-y divide-gray-100 border border-gray-100 rounded-xl">
                    {driveFiles.map((file) => (
                      <div
                        key={file.id}
                        className="p-3 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-gray-900 truncate">
                            {file.name}
                          </div>
                          <div className="text-[11px] text-gray-500">
                            {formatDateTime(file.createdTime)} • {formatBytes(file.size)} • Cabang:{' '}
                            <span className="font-mono">
                              {file.appProperties?.branchId ?? '—'}
                            </span>{' '}
                            • Skema v{file.appProperties?.schemaVersion ?? '?'}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleInspectDriveFileForRestore(file)}
                            disabled={busyAction !== null}
                            className="px-3 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold cursor-pointer"
                          >
                            {busyAction === `inspect_${file.id}`
                              ? 'Memvalidasi...'
                              : 'Validasi & Restore'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteDriveFileRequest(file)}
                            disabled={busyAction !== null}
                            aria-label={`Hapus ${file.name}`}
                            className="p-1.5 rounded-lg text-red-600 hover:bg-red-50 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                  )}
                </div>
              )}

              {/* Validation Preview & Restore Execution */}
              {validationResult && (
                <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-sm font-bold text-gray-900">
                      Hasil Validasi Integritas: {pendingRestoreLabel}
                    </h3>
                    <span
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold ${
                        validationResult.valid
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-red-50 text-red-700 border border-red-200'
                      }`}
                    >
                      {validationResult.valid ? 'VALID — SHA-256 COCOK' : 'INVALID — DIBATALKAN'}
                    </span>
                  </div>

                  {!validationResult.valid ? (
                    <ul className="list-disc pl-5 text-xs text-red-700 space-y-1">
                      {validationResult.errors.map((e, i) => (
                        <li key={i}>{e}</li>
                      ))}
                    </ul>
                  ) : (
                    validationResult.packageMeta && (
                      <div className="space-y-4">
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 text-xs">
                          <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                            <div className="text-gray-500">Cabang Permanen</div>
                            <div className="font-mono font-bold text-gray-900">
                              {validationResult.packageMeta.branchId}
                            </div>
                          </div>
                          <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                            <div className="text-gray-500">Versi Skema</div>
                            <div className="font-bold text-gray-900">
                              v{validationResult.packageMeta.schemaVersion} (
                              {validationResult.packageMeta.dbEngine})
                            </div>
                          </div>
                          <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                            <div className="text-gray-500">Transaksi / Stok</div>
                            <div className="font-bold text-gray-900">
                              {validationResult.packageMeta.recordCounts.transactions} tx •{' '}
                              {validationResult.packageMeta.recordCounts.branch_inventory} inv
                            </div>
                          </div>
                          <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                            <div className="text-gray-500">SHA-256</div>
                            <div className="font-mono font-bold text-emerald-700">
                              {validationResult.computedChecksum?.slice(0, 14)}…
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-end justify-between gap-3">
                          <div className="w-72">
                            <label
                              htmlFor="restore-mode-select"
                              className="block text-xs font-bold text-gray-600 mb-1"
                            >
                              Mode Restore
                            </label>
                            <select
                              id="restore-mode-select"
                              value={restoreMode}
                              onChange={(e) => setRestoreMode(e.target.value as RestoreMode)}
                              className="w-full px-3 py-2 rounded-xl border border-gray-200 bg-gray-50 text-xs font-medium"
                            >
                              <option value="merge_dedupe">
                                Gabung Aman Tanpa Duplikasi Transaksi (Disarankan)
                              </option>
                              {session.role === 'admin' &&
                                validationResult.packageMeta.scope === 'full_database' && (
                                  <option value="replace_clean">
                                    Restore Bersih ke Perangkat Baru (Full DB Admin)
                                  </option>
                                )}
                            </select>
                          </div>

                          <button
                            type="button"
                            onClick={handleConfirmRestoreExecution}
                            disabled={busyAction !== null}
                            className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold flex items-center gap-2 cursor-pointer"
                          >
                            <RotateCcw className="w-4 h-4" />
                            {busyAction === 'restore_exec'
                              ? 'Menjalankan Restore...'
                              : 'Restore Database Sekarang'}
                          </button>
                        </div>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 4: ADMIN LINKED ACCOUNTS & RBAC */}
          {activeTab === 'accounts_rbac' && session.role === 'admin' && (
            <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
              <div>
                <h3 className="text-sm font-bold text-gray-900">
                  Akun Google Terkait dengan Akun Internal NUSAPOS
                </h3>
                <p className="text-xs text-gray-500">
                  Admin mengatur peran dan cakupan cabang permanen setiap akun Google. Login Google
                  tetap tunduk pada verifikasi role &amp; cabang backend NUSAPOS.
                </p>
              </div>
              {linkedAccounts.length === 0 ? (
                <p className="text-xs text-gray-500 py-4 text-center">
                  Belum ada akun Google yang dikaitkan.
                </p>
              ) : (
                <div className="divide-y divide-gray-100 border border-gray-100 rounded-xl">
                  {linkedAccounts.map((acc) => (
                    <div
                      key={acc.id}
                      className="p-3.5 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div>
                        <div className="text-xs font-bold text-gray-900">
                          {acc.displayName} ({acc.email})
                        </div>
                        <div className="text-[11px] text-gray-500">
                          ID: <span className="font-mono">{acc.id}</span> • Cabang:{' '}
                          <span className="font-mono">
                            {acc.allowedBranchIds.join(', ') || '—'}
                          </span>{' '}
                          • Login terakhir: {formatDateTime(acc.lastLoginAt)}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <select
                          aria-label={`Role untuk ${acc.email}`}
                          value={acc.role}
                          onChange={(e) =>
                            void handleToggleAccountRole(acc, e.target.value as NusaPosUserRole)
                          }
                          className="px-2.5 py-1.5 rounded-lg border border-gray-200 text-xs font-semibold bg-gray-50"
                        >
                          <option value="cashier">Cashier</option>
                          <option value="admin">Admin</option>
                        </select>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Explicit Confirmation Modal for Destructive / Mutating Operations */}
      {confirmDialog && (
        <div
          className="fixed inset-0 z-[150] bg-black/60 flex items-center justify-center p-4"
          role="alertdialog"
          aria-modal="true"
        >
          <div className="bg-white w-full max-w-md rounded-2xl shadow-2xl border border-gray-200 p-6 space-y-4">
            <h3 className="text-base font-bold text-gray-900">{confirmDialog.title}</h3>
            <p className="text-xs md:text-sm text-gray-600 leading-relaxed">
              {confirmDialog.description}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDialog(null)}
                className="px-4 py-2 rounded-xl border border-gray-300 text-xs font-bold text-gray-700 hover:bg-gray-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = confirmDialog.onConfirm;
                  setConfirmDialog(null);
                  void action();
                }}
                className={`px-4 py-2 rounded-xl text-xs font-bold text-white cursor-pointer ${
                  confirmDialog.danger
                    ? 'bg-red-600 hover:bg-red-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
