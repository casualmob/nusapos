import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Chart from 'chart.js/auto';
import JsBarcode from 'jsbarcode';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { jsPDF } from 'jspdf';
import { applyPlugin } from 'jspdf-autotable';
import nusaPosMarkup from './legacy/nusaPosMarkup.html?raw';
import { initOriginalNusaPos } from './legacy/nusaPosEngine.js';
import * as posLogic from './utils/posLogic';
import * as syncEngine from './utils/syncEngine';
import * as authClient from './utils/authClient';
import * as branchIdentity from './utils/branchIdentity';
import * as adminDashboardMetrics from './utils/adminDashboardMetrics';
import * as backNavigation from './utils/backNavigation';
import { createRuntimeDatabaseAdapter } from './db/databaseFactory';
import type { DatabaseAdapter } from './db/DatabaseAdapter';
import type { StoreBranch } from './types/pos';
import {
  GoogleDriveCenterModal,
  type ActiveSessionContext,
  type GoogleDriveModalTab,
} from './components/GoogleDriveCenterModal';
import {
  OnboardingSetupModal,
  type OnboardingStep,
  type PreverifiedGoogleAuthPayload,
} from './components/OnboardingSetupModal';
import { AdminBranchMonitorPage } from './components/AdminBranchMonitorPage';
import { AdminVeloFlowPage } from './components/AdminVeloFlowPage';
import { isVeloAdminTab, type VeloAdminTab } from './types/veloFlow';
import type { StoredTransaction } from './db/types';
import type { GoogleDriveLinkState } from './types/googleDrive';
import {
  ensureActiveDriveToken,
  getInMemoryGoogleAccessToken,
  initGoogleAuthObserver,
  signInWithGoogleDrive,
} from './services/googleAuthService';
import {
  getGoogleDriveLinkState,
  isScheduledBackupDue,
  updateGoogleDriveLinkStatus,
} from './services/googleAccountLinker';
import {
  ensureNusaPosRootFolder,
  verifyGoogleDriveAccess,
} from './services/googleDriveService';
import { performBackupToGoogleDrive } from './services/backupRestoreService';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { exportFileToDevice } from './services/deviceStorageService';
import {
  hasPendingFullDriveBackup,
  pullBranchUpdatesFromGoogleDrive,
  syncBranchNowToGoogleDrive,
  type PacedSyncProgress,
  type PacedSyncResult,
} from './services/driveSyncQueueService';
import {
  applyIncomingLanSyncPacket,
  broadcastLanSyncPacket,
  startLanSyncListener,
  updateLanSyncIdentity,
  type LanSyncPacket,
} from './services/lanSyncService';

const NativeBluetoothPrinter = registerPlugin<{
  listPairedDevices: () => Promise<{ devices: Array<{ name: string; address: string }> }>;
  connect: (opts: { address: string }) => Promise<{ connected: boolean; name: string; address: string }>;
  write: (opts: { dataBase64: string }) => Promise<{ ok: boolean }>;
  disconnect: () => Promise<{ connected: boolean }>;
  isConnected: () => Promise<{ connected: boolean; name?: string; address?: string }>;
}>('NusaPosBluetoothPrinter');

const NativeImagePicker = registerPlugin<{
  pickImage: (opts?: {
    maxWidth?: number;
    quality?: number;
    source?: 'gallery' | 'camera';
    format?: 'jpeg' | 'webp';
  }) => Promise<{
    cancelled: boolean;
    dataUrl?: string;
    mimeType?: string;
    width?: number;
    height?: number;
  }>;
}>('NusaPosImagePicker');

applyPlugin(jsPDF);

declare global {
  interface Window {
    __nusaposHandleAndroidBack?: () => 'handled' | 'exit';
    app?: {
      updateGoogleDriveSummaryUI?: (state: GoogleDriveLinkState) => void;
      reloadLocalDataAfterRestore?: () => Promise<void>;
      getActiveGoogleSessionContext?: (roleOverride?: string) => ActiveSessionContext;
      completeOnboardingSession?: (summary: {
        store: StoreBranch;
        storeName: string;
        ownerName: string;
        driveLinkState?: GoogleDriveLinkState;
      }) => Promise<void>;
      enterPosBranchFromGoogle?: (
        branch: StoreBranch,
        driveLinkState?: GoogleDriveLinkState
      ) => Promise<void>;
      openTransactionDetail?: (
        trxOrId: string | StoredTransaction,
        options?: { fromAdmin?: boolean; readOnly?: boolean }
      ) => void;
      onDriveSyncCompleted?: (result: PacedSyncResult) => Promise<void> | void;
      onLanSyncReceived?: () => Promise<void> | void;
      handleBackNavigation?: () => 'handled' | 'exit';
      [key: string]: unknown;
    };
  }
}

function isEditableSelectionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable="true"], .allow-select')) {
    return true;
  }
  return false;
}

export default function App() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dbAdapterRef = useRef<DatabaseAdapter | null>(null);

  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingInitialStep, setOnboardingInitialStep] =
    useState<OnboardingStep>('google_gate');
  const [onboardingAllowDismiss, setOnboardingAllowDismiss] = useState(false);
  const [preverifiedAuth, setPreverifiedAuth] =
    useState<PreverifiedGoogleAuthPayload | null>(null);

  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [driveInitialTab, setDriveInitialTab] = useState<GoogleDriveModalTab>('backup');
  const [pacedSyncProgress, setPacedSyncProgress] = useState<PacedSyncProgress | null>(null);
  const [branchMonitorMountNode, setBranchMonitorMountNode] = useState<HTMLElement | null>(null);
  const [veloFlowMount, setVeloFlowMount] = useState<{
    tab: VeloAdminTab;
    node: HTMLElement;
  } | null>(null);
  const scheduleDriveSyncRef = useRef<() => void>(() => {});
  const broadcastLanRef = useRef<
    (payload: Omit<LanSyncPacket, 'v' | 'deviceId' | 'sentAt'>) => void
  >(() => {});
  const [driveSession, setDriveSession] = useState<ActiveSessionContext>({
    role: 'cashier',
    branchId: null,
    branchName: 'Pusat',
  });

  const onboardingOpenRef = useRef(onboardingOpen);
  const onboardingAllowDismissRef = useRef(onboardingAllowDismiss);
  const driveModalOpenRef = useRef(driveModalOpen);

  useEffect(() => {
    onboardingOpenRef.current = onboardingOpen;
  }, [onboardingOpen]);

  useEffect(() => {
    onboardingAllowDismissRef.current = onboardingAllowDismiss;
  }, [onboardingAllowDismiss]);

  useEffect(() => {
    driveModalOpenRef.current = driveModalOpen;
  }, [driveModalOpen]);

  const handleLinkStateChanged = useCallback((state: GoogleDriveLinkState) => {
    window.app?.updateGoogleDriveSummaryUI?.(state);
  }, []);

  useEffect(() => {
    const dbAdapter = createRuntimeDatabaseAdapter();
    dbAdapterRef.current = dbAdapter;

    let scheduledSyncTimer: number | null = null;
    let scheduledSheetSyncTimer: number | null = null;

    const triggerPacedDriveSync = async (opts?: {
      silent?: boolean;
      allowInteractiveAuth?: boolean;
      skipSpreadsheet?: boolean;
      fast?: boolean;
    }): Promise<PacedSyncResult> => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return {
          ok: false,
          skippedReason: 'OFFLINE',
          errorMessage: 'Perangkat sedang offline. Data tetap tersimpan aman di lokal.',
          batchesProcessed: 0,
          itemsMarkedSynced: 0,
          syncedTransactionIds: [],
          snapshotUploaded: false,
        };
      }
      const ctx = window.app?.getActiveGoogleSessionContext?.() ?? {
        role: 'cashier' as const,
        branchId: null,
        branchName: 'Pusat',
      };
      if (!ctx.branchId) {
        return {
          ok: false,
          skippedReason: 'INVALID_BRANCH',
          errorMessage: 'Cabang aktif belum tersedia.',
          batchesProcessed: 0,
          itemsMarkedSynced: 0,
          syncedTransactionIds: [],
          snapshotUploaded: false,
        };
      }
      const res = await syncBranchNowToGoogleDrive(dbAdapter, {
        branchId: ctx.branchId,
        deviceId: authClient.getOrCreateDeviceId(),
        role: ctx.role,
        allowInteractiveAuth: Boolean(opts?.allowInteractiveAuth),
        includeSpreadsheetAndBackup: true,
        skipSpreadsheet: Boolean(opts?.skipSpreadsheet),
        fast: Boolean(opts?.fast),
        chunkSize: opts?.fast ? 20 : 5,
        paceDelayMs: opts?.fast ? 0 : (opts?.silent ? 500 : 150),
        settleDelayMs: opts?.fast ? 0 : (opts?.silent ? 400 : 100),
        onProgress: (p) => setPacedSyncProgress(p),
      });
      if (res.ok) {
        await window.app?.onDriveSyncCompleted?.(res);
      }
      const latestLink = await getGoogleDriveLinkState(dbAdapter).catch(() => null);
      if (latestLink) {
        handleLinkStateChanged(latestLink);
      }
      return res;
    };

    const googleDriveBridge = {
      openCenter: (ctx: ActiveSessionContext & { initialTab?: GoogleDriveModalTab }) => {
        setDriveSession({
          role: ctx.role,
          branchId: ctx.branchId,
          branchName: ctx.branchName,
        });
        setDriveInitialTab(ctx.initialTab ?? 'backup');
        setDriveModalOpen(true);
      },
      syncNow: async (opts?: {
        silent?: boolean;
        allowInteractiveAuth?: boolean;
        skipSpreadsheet?: boolean;
        fast?: boolean;
      }) => {
        return triggerPacedDriveSync({
          silent: opts?.silent ?? false,
          allowInteractiveAuth: Boolean(opts?.allowInteractiveAuth),
          skipSpreadsheet: Boolean(opts?.skipSpreadsheet),
          fast: Boolean(opts?.fast),
        });
      },
      pullLatestForBranch: async (opts: {
        branchId: string | null;
        role?: 'admin' | 'cashier';
      }) => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          return {
            ok: false,
            merged: false,
            skippedReason: 'NETWORK',
            backupFileIds: [],
            mergedTransactions: 0,
            mergedInventory: 0,
          };
        }
        const res = await pullBranchUpdatesFromGoogleDrive(dbAdapter, {
          branchId: opts?.branchId ?? null,
          role: opts?.role === 'admin' ? 'admin' : 'cashier',
          isOnline: true,
        });
        const latestLink = await getGoogleDriveLinkState(dbAdapter).catch(() => null);
        if (latestLink) {
          handleLinkStateChanged(latestLink);
        }
        return res;
      },
      scheduleDriveSync: () => {
        // Tier 1 (Fast stock & transaction priority, ~200ms): push live JSON backup immediately without waiting for .xlsx/Sheets
        if (scheduledSyncTimer !== null) {
          window.clearTimeout(scheduledSyncTimer);
        }
        scheduledSyncTimer = window.setTimeout(() => {
          scheduledSyncTimer = null;
          void triggerPacedDriveSync({
            silent: true,
            allowInteractiveAuth: false,
            skipSpreadsheet: true,
            fast: true,
          });
        }, 200);

        // Tier 2 (Deferred spreadsheet & report backup, ~3.5s without resetting forever): keep Google Sheets up-to-date in background
        if (scheduledSheetSyncTimer === null) {
          scheduledSheetSyncTimer = window.setTimeout(() => {
            scheduledSheetSyncTimer = null;
            void triggerPacedDriveSync({
              silent: true,
              allowInteractiveAuth: false,
              skipSpreadsheet: false,
            });
          }, 3500);
        }
      },
      broadcastLanUpdate: (payload: Omit<LanSyncPacket, 'v' | 'deviceId' | 'sentAt'>) => {
        const deviceId = authClient.getOrCreateDeviceId();
        void broadcastLanSyncPacket({
          v: 1,
          deviceId,
          sentAt: Date.now(),
          ...payload,
        });
      },
      syncLanIdentity: (branchId: string) => {
        const deviceId = authClient.getOrCreateDeviceId();
        void updateLanSyncIdentity(branchId, deviceId);
      },
      onAdminTabChanged: (tab: string, mountNode: HTMLElement | null) => {
        setBranchMonitorMountNode(tab === 'branch_monitor' ? mountNode : null);
        if (isVeloAdminTab(tab) && mountNode) {
          setVeloFlowMount({ tab, node: mountNode });
        } else {
          setVeloFlowMount(null);
        }
      },
      openRegister: () => {
        setPreverifiedAuth(null);
        setOnboardingAllowDismiss(true);
        setOnboardingInitialStep('google_gate');
        setOnboardingOpen(true);
      },
      signInFromLogin: async () => {
        try {
          const result = await signInWithGoogleDrive({ selectAccount: true });
          await verifyGoogleDriveAccess(result.accessToken);
          const driveFolderId = await ensureNusaPosRootFolder(result.accessToken);

          // Hand off to OnboardingSetupModal BEFORE mutating local DB so different Google
          // accounts are strictly isolated and never inherit the previous owner's workspace.
          setPreverifiedAuth({
            profile: result.profile,
            accessToken: result.accessToken,
            grantedScopes: result.grantedScopes,
            driveFolderId,
          });
          setOnboardingAllowDismiss(true);
          setOnboardingInitialStep('google_gate');
          setOnboardingOpen(true);
          return { ok: true, email: result.profile.email, handedOffToModal: true };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Gagal masuk dengan Google.',
          };
        }
      },
      isNativePlatform: () => {
        try {
          return Capacitor.isNativePlatform();
        } catch {
          return false;
        }
      },
      exportFileToDevice,
      nativeBluetoothPrinter: NativeBluetoothPrinter,
      nativeImagePicker: NativeImagePicker,
    };

    scheduleDriveSyncRef.current = googleDriveBridge.scheduleDriveSync;
    broadcastLanRef.current = googleDriveBridge.broadcastLanUpdate;

    const localDeviceId = authClient.getOrCreateDeviceId();
    let stopLanListener: (() => Promise<void>) | null = null;
    void startLanSyncListener({
      branchId: '',
      deviceId: localDeviceId,
      onPacket: (payloadJson) => {
        const ctx = window.app?.getActiveGoogleSessionContext?.();
        void applyIncomingLanSyncPacket(dbAdapter, payloadJson, {
          activeBranchId: ctx?.branchId ?? null,
          localDeviceId,
        }).then((res) => {
          if (res.applied) {
            void window.app?.onLanSyncReceived?.();
          }
        });
      },
    }).then((stop) => {
      stopLanListener = stop;
    });

    const cleanup = initOriginalNusaPos({
      Chart,
      JsBarcode,
      Html5Qrcode,
      Html5QrcodeSupportedFormats,
      jsPDF,
      posLogic,
      syncEngine,
      authClient,
      branchIdentity,
      adminDashboardMetrics,
      backNavigation,
      dbAdapter,
      googleDriveBridge,
    });

    // Native app feel: block non-input text selection & long-press copy context menus
    const handleContextMenu = (e: MouseEvent) => {
      if (!isEditableSelectionTarget(e.target)) {
        e.preventDefault();
      }
    };
    const handleSelectStart = (e: Event) => {
      if (!isEditableSelectionTarget(e.target)) {
        e.preventDefault();
      }
    };
    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('selectstart', handleSelectStart);

    // Unified Back button handler (Android hardware/gesture back + Browser popstate)
    const handleUnifiedBack = (): 'handled' | 'exit' => {
      if (driveModalOpenRef.current) {
        setDriveModalOpen(false);
        return 'handled';
      }
      if (onboardingOpenRef.current) {
        if (onboardingAllowDismissRef.current) {
          setOnboardingOpen(false);
          setPreverifiedAuth(null);
        }
        return 'handled';
      }
      return window.app?.handleBackNavigation?.() ?? 'handled';
    };

    window.__nusaposHandleAndroidBack = handleUnifiedBack;

    // Seed browser history sentinel so accidental browser Back stays inside the app
    try {
      if (!window.history.state || !window.history.state.nusaposGuard) {
        window.history.pushState({ nusaposGuard: true }, '', window.location.href);
      }
    } catch {
      // Ignore restricted history API contexts
    }

    const handlePopState = () => {
      const outcome = handleUnifiedBack();
      if (outcome === 'handled') {
        try {
          window.history.pushState({ nusaposGuard: true }, '', window.location.href);
        } catch {
          // Ignore restricted history API contexts
        }
      }
    };
    window.addEventListener('popstate', handlePopState);

    const checkHasPendingDriveWork = async (): Promise<boolean> => {
      const [pendingRows, txRows, backupPending] = await Promise.all([
        dbAdapter.getAll('pending_uploads').catch(() => []),
        dbAdapter.getAll('transactions').catch(() => []),
        hasPendingFullDriveBackup(dbAdapter),
      ]);
      return (
        pendingRows.length > 0 ||
        txRows.some((t) => !(t as { synced?: boolean })?.synced) ||
        backupPending
      );
    };

    const runScheduledBackupIfDue = async () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const ls = await getGoogleDriveLinkState(dbAdapter);
      if (!isScheduledBackupDue(ls)) return;
      const token =
        getInMemoryGoogleAccessToken() ??
        (await ensureActiveDriveToken({
          emailHint: ls.googleEmail,
          allowInteractive: false,
        }).catch(() => null));
      if (!token) return;
      const ctx = window.app?.getActiveGoogleSessionContext?.() ?? {
        role: 'cashier' as const,
        branchId: null,
        branchName: 'Pusat',
      };
      if (!ctx.branchId) return;
      await performBackupToGoogleDrive(dbAdapter, token, {
        branchId: ctx.branchId,
        scope: ctx.role === 'admin' ? 'full_database' : 'branch',
        reason: 'scheduled',
        createdByRole: ctx.role,
        createdByGoogleEmail: ls.googleEmail,
        upsertLive: true,
      });
      const refreshed = await getGoogleDriveLinkState(dbAdapter);
      handleLinkStateChanged(refreshed);
    };

    // Hydrate persisted Drive link summary on startup & attempt zero-UI Android token recovery
    void dbAdapter
      .open()
      .then(() => getGoogleDriveLinkState(dbAdapter))
      .then(async (ls) => {
        handleLinkStateChanged(ls);
        if (ls.googleEmail && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          const recoveredToken = await ensureActiveDriveToken({
            emailHint: ls.googleEmail,
            allowInteractive: false,
          }).catch(() => null);
          if (recoveredToken) {
            if (await checkHasPendingDriveWork()) {
              void triggerPacedDriveSync({ silent: true });
            } else {
              void runScheduledBackupIfDue().catch(() => {});
            }
          }
        }
      })
      .catch(() => {});

    // Direct Google OAuth in-memory session observer (zero Firebase)
    const unsubscribeGoogleAuth = initGoogleAuthObserver(
      () => {
        void getGoogleDriveLinkState(dbAdapter).then(handleLinkStateChanged).catch(() => {});
        void triggerPacedDriveSync({ silent: true });
      },
      (status) => {
        if (status === 'expired' || status === 'revoked') {
          void updateGoogleDriveLinkStatus(dbAdapter, status)
            .then(handleLinkStateChanged)
            .catch(() => {});
        }
      }
    );

    // Paced offline-to-online Google Drive sync when network returns (with settle delay + 1 retry)
    let reconnectSettleTimer: number | null = null;
    let reconnectRetryTimer: number | null = null;
    const handleOnlineReconnect = () => {
      if (reconnectSettleTimer !== null) window.clearTimeout(reconnectSettleTimer);
      if (reconnectRetryTimer !== null) window.clearTimeout(reconnectRetryTimer);
      reconnectSettleTimer = window.setTimeout(() => {
        reconnectSettleTimer = null;
        void triggerPacedDriveSync({ silent: true }).then((res) => {
          if (res.ok) {
            void runScheduledBackupIfDue().catch(() => {});
            // Follow-up pull so if Kasir 1 finished uploading blackout transactions slightly later, Kasir 2 still receives them
            window.setTimeout(() => {
              if (!navigator.onLine) return;
              const ctx = window.app?.getActiveGoogleSessionContext?.();
              if (!ctx?.branchId) return;
              void googleDriveBridge
                .pullLatestForBranch({ branchId: ctx.branchId, role: ctx.role })
                .then((pullRes) => {
                  if (pullRes?.ok && pullRes?.merged) {
                    void window.app?.onDriveSyncCompleted?.({
                      ok: true,
                      batchesProcessed: 0,
                      itemsMarkedSynced: 0,
                      snapshotUploaded: false,
                      mergedRemote: true,
                      pulledTransactions: pullRes.mergedTransactions,
                      pulledInventory: pullRes.mergedInventory,
                    });
                  }
                })
                .catch(() => {});
            }, 6000);
          } else if (res.errorCode === 'NETWORK' && navigator.onLine) {
            reconnectRetryTimer = window.setTimeout(() => {
              reconnectRetryTimer = null;
              if (navigator.onLine) {
                void triggerPacedDriveSync({ silent: true });
              }
            }, 5000);
          }
        });
      }, 1200);
    };
    window.addEventListener('online', handleOnlineReconnect);

    const handleVisibilityResume = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      void (async () => {
        await dbAdapter.open();
        if (await checkHasPendingDriveWork()) {
          await triggerPacedDriveSync({ silent: true });
        } else {
          await runScheduledBackupIfDue();
        }
      })().catch(() => {});
    };
    document.addEventListener('visibilitychange', handleVisibilityResume);

    // Background paced sync (every 2 minutes when online & Drive connected)
    const pacedSyncTimer = window.setInterval(() => {
      void triggerPacedDriveSync({ silent: true });
    }, 2 * 60 * 1000);

    // Background scheduled auto-backup evaluator (runs every 5 minutes when online & token active)
    const autoBackupTimer = window.setInterval(() => {
      void runScheduledBackupIfDue().catch(() => {});
    }, 5 * 60 * 1000);

    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('selectstart', handleSelectStart);
      window.removeEventListener('popstate', handlePopState);
      delete window.__nusaposHandleAndroidBack;
      window.removeEventListener('online', handleOnlineReconnect);
      document.removeEventListener('visibilitychange', handleVisibilityResume);
      if (reconnectSettleTimer !== null) {
        window.clearTimeout(reconnectSettleTimer);
      }
      if (reconnectRetryTimer !== null) {
        window.clearTimeout(reconnectRetryTimer);
      }
      if (scheduledSyncTimer !== null) {
        window.clearTimeout(scheduledSyncTimer);
      }
      if (scheduledSheetSyncTimer !== null) {
        window.clearTimeout(scheduledSheetSyncTimer);
      }
      if (stopLanListener) {
        void stopLanListener();
      }
      window.clearInterval(pacedSyncTimer);
      window.clearInterval(autoBackupTimer);
      unsubscribeGoogleAuth();
      if (typeof cleanup === 'function') cleanup();
      dbAdapter.close();
    };
  }, [handleLinkStateChanged]);

  return (
    <>
      <div
        ref={containerRef}
        className="h-full w-full"
        dangerouslySetInnerHTML={{ __html: nusaPosMarkup }}
      />
      {dbAdapterRef.current && (
        <OnboardingSetupModal
          open={onboardingOpen}
          dbAdapter={dbAdapterRef.current}
          initialStep={onboardingInitialStep}
          preverifiedAuth={preverifiedAuth}
          allowDismiss={onboardingAllowDismiss}
          onDismiss={() => {
            setOnboardingOpen(false);
            setPreverifiedAuth(null);
          }}
          onEnterExistingBranch={async (branch, linkState) => {
            setOnboardingOpen(false);
            setPreverifiedAuth(null);
            if (linkState) {
              handleLinkStateChanged(linkState);
            }
            await window.app?.enterPosBranchFromGoogle?.(branch, linkState);
          }}
          onCompleted={async (summary) => {
            setOnboardingOpen(false);
            setPreverifiedAuth(null);
            if (summary.driveLinkState) {
              handleLinkStateChanged(summary.driveLinkState);
            }
            await window.app?.completeOnboardingSession?.(summary);
          }}
        />
      )}
      {dbAdapterRef.current && (
        <GoogleDriveCenterModal
          open={driveModalOpen}
          onClose={() => setDriveModalOpen(false)}
          dbAdapter={dbAdapterRef.current}
          session={driveSession}
          initialTab={driveInitialTab}
          pacedSyncProgress={pacedSyncProgress}
          onDatabaseRestored={async () => {
            await window.app?.reloadLocalDataAfterRestore?.();
            setOnboardingOpen(false);
          }}
          onLinkStateChanged={handleLinkStateChanged}
        />
      )}
      {dbAdapterRef.current &&
        branchMonitorMountNode &&
        createPortal(
          <AdminBranchMonitorPage
            dbAdapter={dbAdapterRef.current}
            onLinkStateChanged={handleLinkStateChanged}
            onSelectTransaction={(tx) => {
              window.app?.openTransactionDetail?.(tx, { fromAdmin: true, readOnly: true });
            }}
          />,
          branchMonitorMountNode
        )}
      {dbAdapterRef.current &&
        veloFlowMount &&
        createPortal(
          <AdminVeloFlowPage
            dbAdapter={dbAdapterRef.current}
            activeTab={veloFlowMount.tab}
            onScheduleDriveSync={() => scheduleDriveSyncRef.current()}
            onBroadcastLan={(payload) => broadcastLanRef.current(payload)}
          />,
          veloFlowMount.node
        )}
    </>
  );
}
