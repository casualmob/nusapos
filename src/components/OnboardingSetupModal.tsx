import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Cloud,
  HardDrive,
  Lock,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { StoreBranch } from '../types/pos';
import type {
  DriveRemoteBackupFile,
  GoogleDriveLinkState,
  GoogleIdentityProfile,
} from '../types/googleDrive';
import {
  buildAdminOfflineDomain,
  buildCashierOfflineDomain,
  buildWorkspaceAdminDomain,
  buildWorkspaceCashierDomain,
  deriveOfflineVerifier,
  getOrCreateDeviceId,
  WEAK_CREDENTIAL_SET,
} from '../utils/authClient';
import { getStoreBranchId } from '../utils/branchIdentity';
import { requestDeviceStoragePermission } from '../services/deviceStorageService';
import {
  getInMemoryGoogleAccessToken,
  signInWithGoogleDrive,
} from '../services/googleAuthService';
import {
  downloadDriveBackupFile,
  ensureNusaPosRootFolder,
  listDriveBackupFiles,
  verifyGoogleDriveAccess,
} from '../services/googleDriveService';
import {
  ensureInternalAccountForGoogleUser,
  getGoogleDriveLinkState,
  listLinkedGoogleAccounts,
  resetWorkspaceForNewOwnerAccount,
  resolveGoogleLoginAccountState,
  saveGoogleDriveLinkConnected,
  updateAutoBackupSchedule,
} from '../services/googleAccountLinker';
import {
  performBackupToGoogleDrive,
  pullAndMergeLatestFromDrive,
  restoreBackupPackage,
  selectAuthoritativeDriveBackup,
  validateBackupPackage,
} from '../services/backupRestoreService';
import { GoogleSignInButton } from './GoogleSignInButton';

export const WORKSPACE_ONBOARDING_KEY = 'nusapos_workspace_onboarding_v1';

export type OnboardingStep = 'google_gate' | 'register' | 'permissions';

export interface WorkspaceOnboardingRecord {
  completed: boolean;
  storeName: string;
  ownerName: string;
  primaryBranchId: string;
  primaryBranchName: string;
  storageGranted: boolean;
  driveGranted: boolean;
  googleEmail: string | null;
  registeredAt: string;
}

export interface PreverifiedGoogleAuthPayload {
  profile: GoogleIdentityProfile;
  accessToken: string;
  grantedScopes: string[];
  driveFolderId: string | null;
}

interface OnboardingSetupModalProps {
  open: boolean;
  dbAdapter: DatabaseAdapter;
  initialStep?: OnboardingStep;
  preverifiedAuth?: PreverifiedGoogleAuthPayload | null;
  allowDismiss?: boolean;
  onDismiss?: () => void;
  onCompleted: (summary: {
    store: StoreBranch;
    storeName: string;
    ownerName: string;
    driveLinkState?: GoogleDriveLinkState;
  }) => Promise<void> | void;
  onEnterExistingBranch: (
    branch: StoreBranch,
    driveLinkState?: GoogleDriveLinkState
  ) => Promise<void> | void;
}

const STANDALONE_VERIFIER_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export const OnboardingSetupModal: React.FC<OnboardingSetupModalProps> = ({
  open,
  dbAdapter,
  initialStep = 'google_gate',
  preverifiedAuth = null,
  allowDismiss = false,
  onDismiss,
  onCompleted,
  onEnterExistingBranch,
}) => {
  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [storeName, setStoreName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [branchName, setBranchName] = useState('Pusat');
  const [cashierUsername, setCashierUsername] = useState('pusat');
  const [cashierPassword, setCashierPassword] = useState('');
  const [adminPin, setAdminPin] = useState('');

  const [storageChecked, setStorageChecked] = useState(false);
  const [storageStatusMsg, setStorageStatusMsg] = useState<string | null>(null);
  const [driveChecked, setDriveChecked] = useState(false);
  const [driveEmail, setDriveEmail] = useState<string | null>(null);
  const [googleProfile, setGoogleProfile] = useState<GoogleIdentityProfile | null>(null);
  const [pendingDriveFolderId, setPendingDriveFolderId] = useState<string | null>(null);
  const [pendingGrantedScopes, setPendingGrantedScopes] = useState<string[]>([]);
  const [switchingOwnerNotice, setSwitchingOwnerNotice] = useState(false);

  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const onEnterExistingBranchRef = useRef(onEnterExistingBranch);
  useEffect(() => {
    onEnterExistingBranchRef.current = onEnterExistingBranch;
  }, [onEnterExistingBranch]);

  const lastProcessedAuthRef = useRef<PreverifiedGoogleAuthPayload | null>(null);

  const autoRestoreNewestDriveBackup = useCallback(
    async (
      backups: DriveRemoteBackupFile[],
      token: string,
      profile: GoogleIdentityProfile,
      driveFolderId: string | null,
      grantedScopes: string[],
      switchingOwner: boolean,
      hasLocalWorkspaceSetup = false
    ): Promise<boolean> => {
      const newest = selectAuthoritativeDriveBackup(backups);
      if (!newest) return false;

      setStatusMessage('Akun ditemukan di Google Drive — memulihkan data toko Anda...');
      await requestDeviceStoragePermission(dbAdapter);
      const raw = await downloadDriveBackupFile(token, newest.id);

      if (switchingOwner) {
        const preCheck = await validateBackupPackage(raw, {
          sessionRole: 'admin',
          sessionBranchId: null,
        });
        if (!preCheck.valid) {
          setErrorMsg(
            preCheck.errors.join(' ') || 'Data backup di Google Drive tidak valid atau gagal dipulihkan.'
          );
          return false;
        }
        // Wipe previous Google owner's entire local workspace (including settings) so zero data
        // leaks across owners and previous owner's DB is never uploaded into the new owner's Drive.
        await resetWorkspaceForNewOwnerAccount(dbAdapter);
      }

      const skipSafety = switchingOwner || !hasLocalWorkspaceSetup;
      const restoreRes = await restoreBackupPackage(dbAdapter, raw, {
        accessContext: { sessionRole: 'admin', sessionBranchId: null },
        mode: 'replace_clean',
        skipPreRestoreBackup: skipSafety,
        accessTokenForSafetyUpload: skipSafety ? null : token,
        googleEmail: profile.email,
      });
      if (!restoreRes.ok) {
        setErrorMsg(
          restoreRes.errorMessage ?? 'Data backup di Google Drive tidak valid atau gagal dipulihkan.'
        );
        return false;
      }

      const restoredStores = await dbAdapter.getAll<StoreBranch>('stores');
      const firstBranch = restoredStores.find((s) => s.active !== false) ?? restoredStores[0];
      const primaryBranchId = firstBranch ? getStoreBranchId(firstBranch) : 'store_pusat';

      await dbAdapter.put('settings', {
        key: 'api_config',
        value: { configured: false, url: '' },
      });
      try {
        localStorage.setItem('nusapos_api_url', '');
        sessionStorage.removeItem('nusapos_kasir_session');
      } catch {
        // Ignore storage errors
      }
      await ensureInternalAccountForGoogleUser(dbAdapter, profile, {
        verifiedSessionRole: 'admin',
        verifiedBranchId: primaryBranchId,
      });
      const updatedLink = await saveGoogleDriveLinkConnected(dbAdapter, profile, {
        driveFolderId,
        grantedScopes,
      });
      await dbAdapter.put('settings', {
        key: WORKSPACE_ONBOARDING_KEY,
        value: {
          completed: true,
          storeName: firstBranch?.name || 'NUSAPOS',
          ownerName: profile.displayName || firstBranch?.cashierName || 'Pemilik',
          primaryBranchId,
          primaryBranchName: firstBranch?.name || 'Pusat',
          storageGranted: true,
          driveGranted: true,
          googleEmail: profile.email,
          registeredAt: new Date().toISOString(),
        } satisfies WorkspaceOnboardingRecord,
      });

      if (firstBranch) {
        await onEnterExistingBranchRef.current(firstBranch, updatedLink);
        return true;
      }
      return false;
    },
    [dbAdapter]
  );

  const evaluateGoogleAccountAndRoute = useCallback(
    async (
      profile: GoogleIdentityProfile,
      accessToken: string,
      driveFolderId: string | null,
      grantedScopes: string[]
    ) => {
      setStatusMessage('Memeriksa data toko di perangkat & Google Drive...');
      await dbAdapter.open();
      const [accounts, stores, onbRow, adminVerRow, existingDriveLink] = await Promise.all([
        listLinkedGoogleAccounts(dbAdapter),
        dbAdapter.getAll<StoreBranch>('stores'),
        dbAdapter.get<{ key: string; value?: WorkspaceOnboardingRecord }>(
          'settings',
          WORKSPACE_ONBOARDING_KEY
        ),
        dbAdapter.get<{ key: string; value?: unknown }>('settings', 'admin_pin_verifier'),
        getGoogleDriveLinkState(dbAdapter),
      ]);

      const hasLocalWorkspaceSetup =
        Boolean(onbRow?.value?.completed) ||
        Boolean(adminVerRow?.value) ||
        stores.some((s) => Boolean(s.offlineVerifier));

      // Authoritative owner priority: onboarding owner > first linked account > persisted drive link
      const localWorkspaceOwnerEmail =
        onbRow?.value?.googleEmail ||
        accounts.find((a) => a.role === 'admin')?.email ||
        accounts[0]?.email ||
        existingDriveLink.googleEmail ||
        null;

      let driveBackups: DriveRemoteBackupFile[] = [];
      try {
        driveBackups = await listDriveBackupFiles(accessToken);
      } catch {
        driveBackups = [];
      }

      const resolution = resolveGoogleLoginAccountState({
        profile,
        linkedAccounts: accounts,
        localStores: stores,
        hasLocalWorkspaceSetup,
        localWorkspaceOwnerEmail,
        driveBackups,
      });

      setGoogleProfile(profile);
      setDriveEmail(profile.email);
      setDriveChecked(true);
      setPendingDriveFolderId(driveFolderId);
      setPendingGrantedScopes(grantedScopes);
      setSwitchingOwnerNotice(false);

      if (resolution.kind === 'existing_local_branches' && resolution.selectableBranches.length > 0) {
        let firstBranch = resolution.selectableBranches[0];
        if (resolution.driveBackups.length > 0) {
          setStatusMessage('Menyinkronkan data terbaru dari Google Drive...');
          try {
            await pullAndMergeLatestFromDrive(dbAdapter, accessToken, {
              role: 'admin',
              branchId: getStoreBranchId(firstBranch),
              preserveCurrentBranch: true,
            });
            const refreshedStores = await dbAdapter.getAll<StoreBranch>('stores');
            const refreshedActive = refreshedStores.filter((s) => s.active !== false);
            if (refreshedActive.length > 0) {
              firstBranch =
                refreshedActive.find((s) => getStoreBranchId(s) === getStoreBranchId(firstBranch)) ??
                refreshedActive[0];
            }
          } catch {
            // Non-fatal: still allow entering local workspace if Drive download fails temporarily
          }
        }
        setStatusMessage('Akun terdaftar ditemukan — membuka Dashboard Admin...');
        await ensureInternalAccountForGoogleUser(dbAdapter, profile, {
          verifiedSessionRole: 'admin',
          verifiedBranchId: getStoreBranchId(firstBranch),
        });
        const updatedLink = await saveGoogleDriveLinkConnected(dbAdapter, profile, {
          driveFolderId,
          grantedScopes,
        });
        await requestDeviceStoragePermission(dbAdapter);
        await onEnterExistingBranchRef.current(firstBranch, updatedLink);
        return;
      }

      if (resolution.kind === 'drive_backup_available' && resolution.driveBackups.length > 0) {
        const restored = await autoRestoreNewestDriveBackup(
          resolution.driveBackups,
          accessToken,
          profile,
          driveFolderId,
          grantedScopes,
          Boolean(resolution.switchingOwner),
          hasLocalWorkspaceSetup
        );
        if (restored) return;
      }

      // Unregistered Google account (or different Google owner on same device) ->
      // reset form cleanly and route directly to Store, Branch, Password & Admin PIN setup.
      setStoreName('');
      setOwnerName(profile.displayName || '');
      setBranchName('Pusat');
      setCashierUsername('pusat');
      setCashierPassword('');
      setAdminPin('');
      setStorageChecked(false);
      setStorageStatusMsg(null);
      setSwitchingOwnerNotice('switchingOwner' in resolution && Boolean(resolution.switchingOwner));
      setStatusMessage(null);
      setStep('register');
    },
    [autoRestoreNewestDriveBackup, dbAdapter]
  );

  useEffect(() => {
    if (!open) {
      lastProcessedAuthRef.current = null;
      return;
    }
    if (preverifiedAuth) {
      if (lastProcessedAuthRef.current === preverifiedAuth) return;
      lastProcessedAuthRef.current = preverifiedAuth;
      setErrorMsg(null);
      setStatusMessage(null);
      void (async () => {
        setBusy(true);
        try {
          await evaluateGoogleAccountAndRoute(
            preverifiedAuth.profile,
            preverifiedAuth.accessToken,
            preverifiedAuth.driveFolderId,
            preverifiedAuth.grantedScopes
          );
        } catch (err) {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Gagal memeriksa atau memulihkan data backup dari Google Drive.'
          );
          setStep(initialStep);
        } finally {
          setBusy(false);
          setStatusMessage(null);
        }
      })();
      return;
    }
    setErrorMsg(null);
    setStatusMessage(null);
    setStep(initialStep);
  }, [open, initialStep, preverifiedAuth, evaluateGoogleAccountAndRoute]);

  if (!open) return null;

  const handleGoogleGateSignIn = async () => {
    setErrorMsg(null);
    setStatusMessage('Menghubungkan akun Google...');
    setBusy(true);
    try {
      const res = await signInWithGoogleDrive({ selectAccount: true });
      await verifyGoogleDriveAccess(res.accessToken);
      const driveFolderId = await ensureNusaPosRootFolder(res.accessToken);

      await evaluateGoogleAccountAndRoute(
        res.profile,
        res.accessToken,
        driveFolderId,
        res.grantedScopes
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Gagal masuk dengan Google. Pastikan koneksi internet aktif dan pop-up diizinkan.'
      );
    } finally {
      setBusy(false);
      setStatusMessage(null);
    }
  };

  const validateRegistrationStep = (): string | null => {
    if (!storeName.trim()) return 'Nama usaha / toko wajib diisi.';
    if (!ownerName.trim()) return 'Nama pemilik / admin wajib diisi.';
    if (!branchName.trim()) return 'Nama cabang utama wajib diisi.';
    const uname = cashierUsername.trim().toLowerCase();
    if (!uname || uname.length < 3 || !/^[a-z0-9_.-]+$/.test(uname)) {
      return 'Username POS minimal 3 karakter (huruf kecil, angka, titik, atau underscore).';
    }
    if (
      !cashierPassword ||
      cashierPassword.length < 6 ||
      WEAK_CREDENTIAL_SET.has(cashierPassword.toLowerCase())
    ) {
      return 'Password POS minimal 6 karakter dan tidak boleh password lemah seperti 123456.';
    }
    const cleanPin = adminPin.trim();
    if (!/^\d{4,8}$/.test(cleanPin) || WEAK_CREDENTIAL_SET.has(cleanPin)) {
      return 'PIN Admin harus 4–8 digit angka dan tidak boleh PIN lemah seperti 1234 atau 0000.';
    }
    return null;
  };

  const handleNextToPermissions = (e: React.FormEvent) => {
    e.preventDefault();
    const err = validateRegistrationStep();
    if (err) {
      setErrorMsg(err);
      return;
    }
    setErrorMsg(null);
    setStep('permissions');
  };

  const handleToggleStoragePermission = async (checked: boolean) => {
    setErrorMsg(null);
    if (!checked) {
      setStorageChecked(false);
      setStorageStatusMsg(null);
      return;
    }
    setStorageChecked(true);
    setBusy(true);
    try {
      const res = await requestDeviceStoragePermission(dbAdapter);
      setStorageChecked(res.granted);
      setStorageStatusMsg(`${res.locationLabel} — ${res.message}`);
    } catch (err) {
      setStorageChecked(false);
      setErrorMsg(
        err instanceof Error ? err.message : 'Gagal memverifikasi izin penyimpanan perangkat.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleConnectDriveOnPermissions = async () => {
    setErrorMsg(null);
    setBusy(true);
    try {
      const res = await signInWithGoogleDrive({ selectAccount: true });
      await verifyGoogleDriveAccess(res.accessToken);
      const driveFolderId = await ensureNusaPosRootFolder(res.accessToken);
      setGoogleProfile(res.profile);
      setDriveEmail(res.profile.email);
      setDriveChecked(true);
      setPendingDriveFolderId(driveFolderId);
      setPendingGrantedScopes(res.grantedScopes);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Gagal menghubungkan akun Google Drive. Anda tetap bisa lanjut offline dulu.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleFinishOnboarding = async () => {
    const regErr = validateRegistrationStep();
    if (regErr) {
      setErrorMsg(regErr);
      setStep('register');
      return;
    }
    if (!storageChecked) {
      setErrorMsg('Centang dan aktifkan izin penyimpanan perangkat terlebih dahulu.');
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    try {
      // Wipe any stale local data belonging to a previous Google account on this device
      // before creating this owner's clean workspace so zero branches/terminals/products leak.
      await resetWorkspaceForNewOwnerAccount(dbAdapter);
      try {
        sessionStorage.removeItem('nusapos_kasir_session');
        localStorage.removeItem('nusapos_app_settings');
        localStorage.removeItem('nusapos_admin_data');
        localStorage.setItem('nusapos_api_url', '');
      } catch {
        // Ignore storage errors
      }

      const deviceId = getOrCreateDeviceId();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const primaryBranchId = 'store_pusat';
      const cleanUname = cashierUsername.trim().toLowerCase();

      const ownerEmailForDomain = driveEmail ?? googleProfile?.email ?? null;
      const [cashierVerifier, workspaceCashierVerifier, adminVerifier, workspaceAdminVerifier] = await Promise.all([
        deriveOfflineVerifier(
          cashierPassword,
          buildCashierOfflineDomain(primaryBranchId, deviceId),
          STANDALONE_VERIFIER_TTL_MS,
          nowMs
        ),
        deriveOfflineVerifier(
          cashierPassword,
          buildWorkspaceCashierDomain(primaryBranchId, ownerEmailForDomain),
          STANDALONE_VERIFIER_TTL_MS,
          nowMs
        ),
        deriveOfflineVerifier(
          adminPin.trim(),
          buildAdminOfflineDomain(deviceId),
          STANDALONE_VERIFIER_TTL_MS,
          nowMs
        ),
        deriveOfflineVerifier(
          adminPin.trim(),
          buildWorkspaceAdminDomain(ownerEmailForDomain),
          STANDALONE_VERIFIER_TTL_MS,
          nowMs
        ),
      ]);

      cashierVerifier.storeId = primaryBranchId;
      cashierVerifier.username = cleanUname;
      workspaceCashierVerifier.storeId = primaryBranchId;
      workspaceCashierVerifier.username = cleanUname;

      const store: StoreBranch = {
        id: primaryBranchId,
        branch_id: primaryBranchId,
        name: branchName.trim() || 'Pusat',
        address: '',
        tax: 0,
        service: 0,
        username: cleanUname,
        terminalId: 'K01',
        cashierName: ownerName.trim() || 'Admin',
        active: true,
        receiptConfig: null,
        offlineVerifier: cashierVerifier,
        workspaceVerifier: workspaceCashierVerifier,
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      await dbAdapter.put('stores', store);
      await dbAdapter.put('settings', {
        key: 'admin_pin_verifier',
        value: { ...adminVerifier, updatedAt: nowMs },
      });
      await dbAdapter.put('settings', {
        key: 'workspace_admin_pin_verifier',
        value: { ...workspaceAdminVerifier, updatedAt: nowMs },
      });
      await dbAdapter.put('settings', {
        key: 'storeName',
        value: storeName.trim(),
      });
      await dbAdapter.put('settings', {
        key: 'app_settings',
        value: {
          storeName: storeName.trim(),
          currentBranch: store.name,
          bankAccount: '',
          qrisImage: null,
          appLogo: null,
          storeAddress: '',
          defaultTax: 0,
          defaultService: 0,
          customCategories: [],
          receiptConfig: { header: 'Selamat Datang', footer: 'Terima Kasih, Datang Kembali' },
        },
      });
      await dbAdapter.put('settings', {
        key: 'api_config',
        value: { configured: false, url: '' },
      });

      let finalDriveLinkState: GoogleDriveLinkState | undefined;
      if (googleProfile) {
        await ensureInternalAccountForGoogleUser(dbAdapter, googleProfile, {
          verifiedSessionRole: 'admin',
          verifiedBranchId: primaryBranchId,
        });
        finalDriveLinkState = await saveGoogleDriveLinkConnected(dbAdapter, googleProfile, {
          driveFolderId: pendingDriveFolderId,
          grantedScopes: pendingGrantedScopes,
        });
      }

      const onboardingRecord: WorkspaceOnboardingRecord = {
        completed: true,
        storeName: storeName.trim(),
        ownerName: ownerName.trim(),
        primaryBranchId,
        primaryBranchName: store.name,
        storageGranted: true,
        driveGranted: driveChecked,
        googleEmail: driveEmail ?? googleProfile?.email ?? null,
        registeredAt: nowIso,
      };
      await dbAdapter.put('settings', {
        key: WORKSPACE_ONBOARDING_KEY,
        value: onboardingRecord,
      });

      const activeToken = getInMemoryGoogleAccessToken();
      if (activeToken && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        try {
          await updateAutoBackupSchedule(dbAdapter, true, 24);
          await performBackupToGoogleDrive(dbAdapter, activeToken, {
            branchId: primaryBranchId,
            scope: 'full_database',
            reason: 'auto_sync',
            createdByRole: 'admin',
            createdByGoogleEmail: driveEmail ?? googleProfile?.email ?? null,
            upsertLive: true,
          });
          finalDriveLinkState = await getGoogleDriveLinkState(dbAdapter);
        } catch {
          // Never block entering Admin if network drops during initial Drive snapshot
        }
      }

      await onCompleted({
        store,
        storeName: storeName.trim(),
        ownerName: ownerName.trim(),
        driveLinkState: finalDriveLinkState,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Gagal menyelesaikan pendaftaran awal.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-gray-50 flex justify-center items-start sm:items-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
    >
      <div className="bg-white w-full max-w-lg rounded-2xl shadow-xl border border-gray-200 p-6 md:p-7 my-auto relative">
        {(busy || statusMessage) && (
          <div
            role="status"
            aria-label={statusMessage || 'Memproses...'}
            title={statusMessage || 'Memproses...'}
            className={`absolute top-5 ${allowDismiss && onDismiss ? 'right-14' : 'right-5'} w-5 h-5 rounded-full border-2 border-blue-100 border-t-blue-600 animate-spin pointer-events-none`}
          />
        )}

        {allowDismiss && onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Tutup"
            className="absolute top-4 right-4 w-8 h-8 rounded-lg hover:bg-gray-100 text-gray-500 flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        <div className="flex items-center gap-3 mb-5 pr-16">
          <div className="w-12 h-12 rounded-2xl bg-blue-600 text-white flex items-center justify-center font-bold text-xl shadow-md shadow-blue-200 shrink-0">
            N
          </div>
          <div>
            <h1 id="onboarding-title" className="text-lg md:text-xl font-bold text-gray-900">
              {step === 'google_gate' && 'Daftar dengan Akun Google'}
              {step === 'register' && 'Selamat datang di Nusapos,'}
              {step === 'permissions' && 'Izin Penyimpanan Perangkat'}
            </h1>
            <p className="text-xs text-gray-500">
              {step === 'google_gate' &&
                'Otomatis mengenali data usaha di Google Drive Anda atau membuat toko baru'}
              {step === 'register' && 'lengkapi akun anda untuk mulai menggunakan'}
              {step === 'permissions' &&
                'Aktifkan penyimpanan perangkat agar NUSAPOS tetap bekerja penuh saat offline'}
            </p>
          </div>
        </div>

        {driveEmail && (
          <div className="mb-3 px-3.5 py-2.5 rounded-xl bg-blue-600 text-xs font-semibold text-white flex items-center gap-2.5">
            <span className="w-5 h-5 rounded-full bg-white flex items-center justify-center shrink-0">
              <svg viewBox="0 0 48 48" className="w-3.5 h-3.5" aria-hidden="true">
                <path
                  fill="#EA4335"
                  d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                />
                <path
                  fill="#4285F4"
                  d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                />
                <path
                  fill="#FBBC05"
                  d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                />
                <path
                  fill="#34A853"
                  d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                />
              </svg>
            </span>
            <span className="truncate">{driveEmail}</span>
          </div>
        )}

        {switchingOwnerNotice && step === 'register' && (
          <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-gray-100 border border-gray-200 text-xs font-medium text-gray-700">
            Lengkapi data toko baru untuk akun ini.
          </div>
        )}

        {errorMsg && (
          <div className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-700 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* STEP 0: GOOGLE ACCOUNT SIGN-IN / REGISTER GATE */}
        {step === 'google_gate' && (
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-blue-50/70 border border-blue-100 text-xs text-blue-900 space-y-1.5 leading-relaxed">
              <div className="font-bold flex items-center gap-1.5">
                <Cloud className="w-4 h-4 text-blue-600 shrink-0" />
                Deteksi Otomatis Berbasis Akun Google
              </div>
              <p>
                • Jika akun Google <strong>sudah terdaftar</strong>, data toko dari Google Drive
                langsung dipulihkan dan Anda masuk ke <strong>Dashboard Admin</strong>.
              </p>
              <p>
                • Jika akun Google <strong>belum terdaftar</strong>, Anda langsung diarahkan membuat
                nama toko, password kasir, dan PIN Admin.
              </p>
            </div>

            <GoogleSignInButton
              label={busy ? 'Memeriksa Akun Google...' : 'Daftar / Masuk dengan Google'}
              loading={busy}
              className="w-full py-3 font-semibold"
              onClick={() => void handleGoogleGateSignIn()}
            />
          </div>
        )}

        {/* STEP 1: NEW ACCOUNT REGISTRATION (STORE + PASSWORD + ADMIN PIN) */}
        {step === 'register' && (
          <form onSubmit={handleNextToPermissions} className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-gray-600 mb-1" htmlFor="onb-store-name">
                  Nama Usaha / Toko
                </label>
                <input
                  id="onb-store-name"
                  type="text"
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  placeholder="Contoh: Toko Sejahtera"
                  className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-600 mb-1" htmlFor="onb-owner-name">
                  Nama Pemilik / Admin
                </label>
                <input
                  id="onb-owner-name"
                  type="text"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder="Nama lengkap pemilik"
                  className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-gray-600 mb-1" htmlFor="onb-branch-name">
                  Nama Cabang Pertama
                </label>
                <input
                  id="onb-branch-name"
                  type="text"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="Pusat"
                  className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-600 mb-1" htmlFor="onb-cashier-user">
                  Username POS Kasir
                </label>
                <input
                  id="onb-cashier-user"
                  type="text"
                  value={cashierUsername}
                  onChange={(e) => setCashierUsername(e.target.value)}
                  placeholder="pusat"
                  className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-gray-600 mb-1" htmlFor="onb-cashier-pass">
                  Password POS (Min 6 karakter)
                </label>
                <input
                  id="onb-cashier-pass"
                  type="password"
                  value={cashierPassword}
                  onChange={(e) => setCashierPassword(e.target.value)}
                  placeholder="Buat password aman"
                  className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-600 mb-1" htmlFor="onb-admin-pin">
                  PIN Admin (4–8 digit)
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-gray-400 absolute left-3 top-3" />
                  <input
                    id="onb-admin-pin"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={adminPin}
                    onChange={(e) => setAdminPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="Bukan 1234"
                    className="w-full pl-9 pr-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setErrorMsg(null);
                  if (initialStep === 'register' && allowDismiss && onDismiss) {
                    onDismiss();
                  } else {
                    setStep('google_gate');
                  }
                }}
                className="px-4 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl font-semibold text-sm transition cursor-pointer"
              >
                Kembali
              </button>
              <button
                type="submit"
                className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-sm shadow-md shadow-blue-200 transition cursor-pointer"
              >
                Lanjut ke Persetujuan Izin
              </button>
            </div>
          </form>
        )}

        {/* STEP 2: PERMISSIONS CHECKLIST */}
        {step === 'permissions' && (
          <div className="space-y-4">
            <label
              htmlFor="perm-device-storage"
              className={`block p-4 rounded-xl border transition cursor-pointer ${
                storageChecked
                  ? 'bg-emerald-50/70 border-emerald-300'
                  : 'bg-gray-50 border-gray-200 hover:border-blue-300'
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  id="perm-device-storage"
                  type="checkbox"
                  checked={storageChecked}
                  disabled={busy}
                  onChange={(e) => void handleToggleStoragePermission(e.target.checked)}
                  className="mt-1 w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 font-bold text-sm text-gray-900">
                    <HardDrive className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>Izin Penyimpanan Perangkat (Wajib)</span>
                  </div>
                  <p className="text-xs text-gray-600 mt-1 leading-relaxed">
                    Menyimpan database transaksi, stok cabang, dan data produk langsung di perangkat
                    agar tetap bekerja penuh saat offline.
                  </p>
                  {storageStatusMsg && (
                    <p className="text-[11px] font-semibold text-emerald-700 mt-2">
                      ✓ {storageStatusMsg}
                    </p>
                  )}
                </div>
              </div>
            </label>

            {driveChecked && driveEmail ? (
              <div className="p-4 rounded-xl border border-emerald-200 bg-emerald-50/70 space-y-1.5">
                <div className="flex items-center gap-2 font-bold text-sm text-emerald-900">
                  <Cloud className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>Database Google Drive Pribadi Siap ({driveEmail})</span>
                </div>
                <p className="text-xs text-emerald-900/80 leading-relaxed">
                  Folder <strong>NUSAPOS_Backups</strong> otomatis disiapkan di Google Drive
                  pemilik usaha. Data dicadangkan saat online dan aman tersimpan di perangkat saat
                  offline.
                </p>
              </div>
            ) : (
              <div className="p-4 rounded-xl border border-blue-100 bg-blue-50/60 space-y-2.5">
                <div className="flex items-center gap-2 font-bold text-sm text-blue-900">
                  <ShieldCheck className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>Hubungkan Google Drive Pemilik Usaha</span>
                </div>
                <p className="text-xs text-blue-900/80 leading-relaxed">
                  Hubungkan akun Google pemilik usaha agar database toko tersimpan otomatis ke
                  Google Drive pribadi Anda.
                </p>
                <GoogleSignInButton
                  label={busy ? 'Menghubungkan Google Drive...' : 'Hubungkan Akun Google Drive'}
                  loading={busy}
                  className="w-full py-2 text-xs font-semibold"
                  onClick={() => void handleConnectDriveOnPermissions()}
                />
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                disabled={busy}
                onClick={() => setStep('register')}
                className="px-4 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl font-semibold text-sm transition cursor-pointer"
              >
                Kembali
              </button>
              <button
                type="button"
                id="btn-finish-onboarding"
                disabled={busy || !storageChecked}
                onClick={() => void handleFinishOnboarding()}
                className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 disabled:text-gray-500 text-white rounded-xl font-bold text-sm shadow-md transition cursor-pointer"
              >
                {busy ? 'Menyiapkan Database...' : 'Simpan & Buka Dashboard Admin'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
