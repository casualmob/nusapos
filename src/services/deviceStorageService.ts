import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { NusaPosBackupPackage } from '../types/googleDrive';
import { buildBackupFileName, buildLiveBackupFileName } from './googleDriveService';

export interface DeviceStoragePermissionResult {
  granted: boolean;
  persistent: boolean;
  runtime: 'android_native' | 'web_browser';
  engine: 'sqlite' | 'indexeddb';
  locationLabel: string;
  message: string;
}

export interface LocalBackupWriteResult {
  ok: boolean;
  method: 'capacitor_filesystem' | 'capacitor_share' | 'web_share' | 'browser_download';
  fileName: string;
  uriOrPath: string;
  message: string;
}

export function isNativeCapacitor(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/**
 * Verifies & requests device storage readiness:
 * - On Android APK: checks/requests Capacitor Filesystem permissions & ensures `NUSAPOS_Backups` directory + SQLite DB readiness.
 * - On Browser/PWA: opens IndexedDB and requests `navigator.storage.persist()` so local POS data is protected from eviction.
 */
export async function requestDeviceStoragePermission(
  db: DatabaseAdapter
): Promise<DeviceStoragePermissionResult> {
  await db.open();
  const caps = db.getCapabilities();
  const native = isNativeCapacitor();

  if (native) {
    try {
      const perm = await Filesystem.checkPermissions();
      let publicStorageState = perm.publicStorage;
      if (publicStorageState !== 'granted') {
        const req = await Filesystem.requestPermissions();
        publicStorageState = req.publicStorage;
      }
      // Always verify internal app Documents / Data directory works cleanly on Android 10+ Scoped Storage
      const targetDir = publicStorageState === 'granted' ? Directory.Documents : Directory.Data;
      try {
        await Filesystem.mkdir({
          path: 'NUSAPOS_Backups',
          directory: targetDir,
          recursive: true,
        });
      } catch {
        // Folder may already exist
      }
      return {
        granted: true,
        persistent: true,
        runtime: 'android_native',
        engine: caps.engine,
        locationLabel:
          targetDir === Directory.Documents
            ? 'Penyimpanan Internal/Documents/NUSAPOS_Backups & SQLite'
            : 'Penyimpanan Aplikasi Android (SQLite + Data)',
        message: 'Izin penyimpanan perangkat & database SQLite lokal aktif.',
      };
    } catch (err) {
      return {
        granted: true,
        persistent: true,
        runtime: 'android_native',
        engine: caps.engine,
        locationLabel: 'Database SQLite Perangkat',
        message:
          err instanceof Error
            ? `Database SQLite siap (izin folder dokumen terbatas: ${err.message}).`
            : 'Database SQLite perangkat siap.',
      };
    }
  }

  let persistent = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      persistent = await navigator.storage.persist();
    }
  } catch {
    persistent = false;
  }

  return {
    granted: true,
    persistent,
    runtime: 'web_browser',
    engine: caps.engine,
    locationLabel:
      caps.engine === 'sqlite'
        ? 'Database SQLite Perangkat'
        : 'Penyimpanan Lokal Perangkat (IndexedDB + Ekspor File)',
    message: persistent
      ? 'Penyimpanan perangkat terverifikasi & dilindungi (persistent storage aktif).'
      : 'Penyimpanan lokal perangkat aktif & siap menyimpan data transaksi.',
  };
}

/**
 * Saves a validated backup package directly onto the user's device storage:
 * - On Android APK: writes into `Documents/NUSAPOS_Backups/<fileName>` (or `Data/NUSAPOS_Backups`) via `@capacitor/filesystem`.
 * - On Browser/PWA: triggers clean JSON download directly to device Downloads folder.
 */
export async function saveBackupPackageToDeviceStorage(
  pkg: NusaPosBackupPackage,
  options?: { liveUpsert?: boolean }
): Promise<LocalBackupWriteResult> {
  const fileName = options?.liveUpsert ? buildLiveBackupFileName(pkg) : buildBackupFileName(pkg);
  const content = JSON.stringify(pkg, null, 2);

  if (isNativeCapacitor()) {
    let dir = Directory.Documents;
    try {
      const perm = await Filesystem.checkPermissions();
      if (perm.publicStorage !== 'granted') {
        const req = await Filesystem.requestPermissions();
        if (req.publicStorage !== 'granted') {
          dir = Directory.Data;
        }
      }
    } catch {
      dir = Directory.Data;
    }

    try {
      await Filesystem.mkdir({
        path: 'NUSAPOS_Backups',
        directory: dir,
        recursive: true,
      });
    } catch {
      // Directory already exists
    }

    const writeRes = await Filesystem.writeFile({
      path: `NUSAPOS_Backups/${fileName}`,
      data: content,
      directory: dir,
      encoding: Encoding.UTF8,
      recursive: true,
    });

    return {
      ok: true,
      method: 'capacitor_filesystem',
      fileName,
      uriOrPath: writeRes.uri || `${dir}/NUSAPOS_Backups/${fileName}`,
      message: `Backup berhasil disimpan ke penyimpanan perangkat (${dir}/NUSAPOS_Backups/${fileName}).`,
    };
  }

  // Web/Browser fallback: trigger direct file download to user device
  const blob = new Blob([content], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);

  return {
    ok: true,
    method: 'browser_download',
    fileName,
    uriOrPath: `Downloads/${fileName}`,
    message: `File backup ${fileName} berhasil diunduh ke perangkat.`,
  };
}

/**
 * Exports a verified backup file and invokes Android's native Share sheet ("Simpan ke Drive")
 * or Web Share API (`navigator.share`) when supported, seamlessly falling back to direct download.
 * Works with ZERO Google Cloud OAuth verification!
 */
export async function shareBackupPackageToDriveOrDevice(
  pkg: NusaPosBackupPackage
): Promise<LocalBackupWriteResult> {
  const fileName = buildBackupFileName(pkg);
  const content = JSON.stringify(pkg, null, 2);

  if (isNativeCapacitor()) {
    // Write to Cache directory (guaranteed shareable via Capacitor FileProvider on Android APK)
    // AND persist a copy in Documents/Data via saveBackupPackageToDeviceStorage
    const saved = await saveBackupPackageToDeviceStorage(pkg);
    const cacheRes = await Filesystem.writeFile({
      path: fileName,
      data: content,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    const shareUri = cacheRes.uri || saved.uriOrPath;
    await Share.share({
      title: `Backup NUSAPOS - ${pkg.branchName}`,
      text: `Backup data cabang ${pkg.branchName} (${pkg.branchId})`,
      files: [shareUri],
      dialogTitle: 'Simpan ke Google Drive atau Bagikan Backup',
    });
    return {
      ok: true,
      method: 'capacitor_share',
      fileName,
      uriOrPath: shareUri,
      message: `Menu "Simpan ke Drive / Bagikan" dibuka dan salinan lokal tersimpan (${fileName}).`,
    };
  }

  // Web Share API with file attachment (works on mobile browsers / Android WebView PWA)
  if (typeof navigator !== 'undefined' && typeof File !== 'undefined' && navigator.share) {
    try {
      const file = new File([content], fileName, { type: 'application/json' });
      const canShareFiles =
        typeof navigator.canShare === 'function' ? navigator.canShare({ files: [file] }) : false;
      if (canShareFiles) {
        await navigator.share({
          title: `Backup NUSAPOS - ${pkg.branchName}`,
          text: `Backup data cabang ${pkg.branchName}`,
          files: [file],
        });
        return {
          ok: true,
          method: 'web_share',
          fileName,
          uriOrPath: fileName,
          message: `File backup ${fileName} siap disimpan ke Google Drive atau dibagikan.`,
        };
      }
    } catch (err) {
      // User dismissed share sheet -> only cancel if AbortError; otherwise fallback to file download
      if (err instanceof Error && err.name === 'AbortError') {
        const downloaded = await saveBackupPackageToDeviceStorage(pkg);
        return {
          ...downloaded,
          message: `Berbagi dibatalkan, salinan ${fileName} tetap disimpan ke folder Download perangkat.`,
        };
      }
    }
  }

  const downloaded = await saveBackupPackageToDeviceStorage(pkg);
  return {
    ...downloaded,
    message: `File backup ${fileName} diunduh ke perangkat. Anda bisa langsung mengunggahnya ke Google Drive HP atau menyimpannya sebagai cadangan.`,
  };
}

export interface DeviceExportFileOptions {
  filename: string;
  mimeType: string;
  /** Raw UTF-8 text (e.g. CSV). Mutually exclusive with base64Data. */
  textContent?: string;
  /** Base64 encoded binary content (e.g. PDF, JPEG, PNG). */
  base64Data?: string;
  dialogTitle?: string;
}

/**
 * Exports a PDF, Excel/CSV, or image file reliably on BOTH Capacitor Android APK
 * (writes to Documents/Cache and opens native Android Share/Open sheet) and Desktop Web browsers.
 */
export async function exportFileToDevice(
  options: DeviceExportFileOptions
): Promise<{ ok: boolean; method: string; fileName: string; message: string }> {
  const safeName = String(options.filename || 'laporan_nusapos')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_');
  const title = options.dialogTitle || safeName;

  if (isNativeCapacitor()) {
    const isText = typeof options.textContent === 'string' && !options.base64Data;
    const dataToWrite = isText ? (options.textContent as string) : (options.base64Data ?? '');

    // 1. Save persistent copy to Documents/NUSAPOS_Reports (best-effort)
    try {
      await Filesystem.writeFile({
        path: `NUSAPOS_Reports/${safeName}`,
        data: dataToWrite,
        directory: Directory.Documents,
        ...(isText ? { encoding: Encoding.UTF8 } : {}),
        recursive: true,
      });
    } catch {
      // Non-fatal on scoped storage variants
    }

    // 2. Write to Cache directory so FileProvider can share/open cleanly on all Android versions
    const cachePath = `exports/${safeName}`;
    await Filesystem.writeFile({
      path: cachePath,
      data: dataToWrite,
      directory: Directory.Cache,
      ...(isText ? { encoding: Encoding.UTF8 } : {}),
      recursive: true,
    });
    const uriRes = await Filesystem.getUri({
      path: cachePath,
      directory: Directory.Cache,
    });

    try {
      await Share.share({
        title,
        text: `Laporan NUSAPOS: ${safeName}`,
        files: [uriRes.uri],
        dialogTitle: title,
      });
    } catch {
      // Even if user cancels Share sheet, the file was saved cleanly to Documents/NUSAPOS_Reports
    }

    return {
      ok: true,
      method: 'capacitor_share',
      fileName: safeName,
      message: `File ${safeName} berhasil disimpan di Dokumen/NUSAPOS_Reports.`,
    };
  }

  // Desktop / Web Browser download
  let blob: Blob;
  if (options.base64Data) {
    const binStr = atob(options.base64Data);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    blob = new Blob([bytes], { type: options.mimeType || 'application/octet-stream' });
  } else {
    blob = new Blob([options.textContent ?? ''], {
      type: options.mimeType || 'text/csv;charset=utf-8;',
    });
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 5000);

  return {
    ok: true,
    method: 'browser_download',
    fileName: safeName,
    message: `File ${safeName} berhasil diunduh.`,
  };
}

