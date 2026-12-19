import type {
  DriveRemoteBackupFile,
  NusaPosBackupPackage,
} from '../types/googleDrive';
import { markGoogleTokenInvalid } from './googleAuthService';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const BACKUP_MIME = 'application/json';

export type DriveErrorCode = 'AUTH_EXPIRED' | 'AUTH_REVOKED' | 'NETWORK' | 'API_ERROR';

export class DriveApiError extends Error {
  readonly code: DriveErrorCode;
  readonly status: number;

  constructor(code: DriveErrorCode, status: number, message: string) {
    super(message);
    this.name = 'DriveApiError';
    this.code = code;
    this.status = status;
  }
}

export interface DriveClientOptions {
  fetchImpl?: typeof fetch;
  /** When true, upserts the canonical live backup file in Drive instead of piling up duplicates. */
  upsertLive?: boolean;
  /** Optional `YYYY-MM` partition for monthly Google Sheets sharding. */
  monthKey?: string;
}

function escapeDriveQueryValue(val: string): string {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function driveFetch(
  url: string,
  accessToken: string,
  init: RequestInit = {},
  options?: DriveClientOptions
): Promise<Response> {
  if (!accessToken || !accessToken.trim()) {
    markGoogleTokenInvalid('expired');
    throw new DriveApiError(
      'AUTH_EXPIRED',
      401,
      'Sesi Google Drive belum aktif atau sudah kedaluwarsa. Silakan hubungkan kembali akun Google.'
    );
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init.headers ?? {}),
      },
    });
  } catch (err) {
    throw new DriveApiError(
      'NETWORK',
      0,
      `Gagal terhubung ke Google Drive: ${err instanceof Error ? err.message : 'kesalahan jaringan'}`
    );
  }

  if (res.status === 401) {
    markGoogleTokenInvalid('expired');
    throw new DriveApiError(
      'AUTH_EXPIRED',
      401,
      'Token akses Google Drive sudah kedaluwarsa. Klik "Hubungkan Kembali" untuk memperbarui sesi.'
    );
  }

  if (res.status === 403) {
    markGoogleTokenInvalid('revoked');
    throw new DriveApiError(
      'AUTH_REVOKED',
      403,
      'Izin akses Google Drive dicabut atau tidak mencukupi (memerlukan izin drive.file). Silakan hubungkan kembali.'
    );
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const text = await res.text();
      if (text) detail = `${detail}: ${text.slice(0, 240)}`;
    } catch {
      // ignore body read error
    }
    throw new DriveApiError('API_ERROR', res.status, `Permintaan Google Drive gagal (${detail}).`);
  }

  return res;
}

/**
 * Verifies the active OAuth access token directly against Google Drive API v3 `/about`.
 */
export async function verifyGoogleDriveAccess(
  accessToken: string,
  options?: DriveClientOptions
): Promise<{ emailAddress: string; displayName: string; photoLink: string | null }> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/about?fields=user(emailAddress,displayName,photoLink)`,
    accessToken,
    { method: 'GET' },
    options
  );
  const data = (await res.json()) as {
    user?: { emailAddress?: string; displayName?: string; photoLink?: string };
  };
  return {
    emailAddress: data.user?.emailAddress ?? '',
    displayName: data.user?.displayName ?? '',
    photoLink: data.user?.photoLink ?? null,
  };
}

const cachedFolderIds = new Map<string, string>();
const cachedLiveFileIds = new Map<string, string>();

/**
 * Ensures the app-owned `NUSAPOS_Backups` folder exists in the user's Google Drive (scope `drive.file`).
 */
export async function ensureNusaPosRootFolder(
  accessToken: string,
  folderName = 'NUSAPOS_Backups',
  options?: DriveClientOptions
): Promise<string> {
  const useCache = !options?.fetchImpl;
  const cacheKey = `root:${accessToken.slice(-12)}:${folderName}`;
  if (useCache && cachedFolderIds.has(cacheKey)) {
    return cachedFolderIds.get(cacheKey)!;
  }
  const safeName = escapeDriveQueryValue(folderName);
  const q = `mimeType='${FOLDER_MIME}' and name='${safeName}' and trashed=false and appProperties has { key='nusaposRoot' and value='true' }`;
  const searchRes = await driveFetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`,
    accessToken,
    { method: 'GET' },
    options
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    if (useCache) cachedFolderIds.set(cacheKey, searchData.files[0].id);
    return searchData.files[0].id;
  }

  const createRes = await driveFetch(
    `${DRIVE_API_BASE}/files?fields=id,name`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
        appProperties: {
          nusaposRoot: 'true',
          app: 'NUSAPOS',
        },
      }),
    },
    options
  );
  const created = (await createRes.json()) as { id: string };
  if (useCache) cachedFolderIds.set(cacheKey, created.id);
  return created.id;
}

/**
 * Ensures a branch-specific subfolder exists inside `NUSAPOS_Backups`.
 */
export async function ensureBranchBackupFolder(
  accessToken: string,
  rootFolderId: string,
  branchId: string,
  options?: DriveClientOptions
): Promise<string> {
  const useCache = !options?.fetchImpl;
  const cacheKey = `branch:${rootFolderId}:${branchId}`;
  if (useCache && cachedFolderIds.has(cacheKey)) {
    return cachedFolderIds.get(cacheKey)!;
  }
  const folderName = `branch_${branchId}`;
  const safeName = escapeDriveQueryValue(folderName);
  const safeParent = escapeDriveQueryValue(rootFolderId);
  const q = `mimeType='${FOLDER_MIME}' and name='${safeName}' and '${safeParent}' in parents and trashed=false`;
  const searchRes = await driveFetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`,
    accessToken,
    { method: 'GET' },
    options
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    if (useCache) cachedFolderIds.set(cacheKey, searchData.files[0].id);
    return searchData.files[0].id;
  }

  const createRes = await driveFetch(
    `${DRIVE_API_BASE}/files?fields=id,name`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
        parents: [rootFolderId],
        appProperties: {
          nusaposBranchFolder: 'true',
          branchId,
        },
      }),
    },
    options
  );
  const created = (await createRes.json()) as { id: string };
  if (useCache) cachedFolderIds.set(cacheKey, created.id);
  return created.id;
}

export function buildBackupFileName(pkg: NusaPosBackupPackage): string {
  const safeTs = pkg.createdAt.replace(/[:.]/g, '-');
  const safeBranch = pkg.branchId.replace(/[^A-Za-z0-9_-]/g, '_');
  const scopeTag = pkg.scope === 'full_database' ? 'FULL' : safeBranch;
  return `nusapos_${scopeTag}_v${pkg.schemaVersion}_${safeTs}.nusapos-backup.json`;
}

export function buildLiveBackupFileName(pkg: NusaPosBackupPackage): string {
  const safeBranch = pkg.branchId.replace(/[^A-Za-z0-9_-]/g, '_');
  const scopeTag = pkg.scope === 'full_database' ? 'FULL' : safeBranch;
  const rawDev = String(pkg.deviceId || '').trim();
  if (pkg.scope === 'branch' && rawDev && rawDev !== 'unknown') {
    const safeDev = rawDev.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24);
    return `nusapos_${scopeTag}_${safeDev}_LIVE_v${pkg.schemaVersion}.nusapos-backup.json`;
  }
  return `nusapos_${scopeTag}_LIVE_v${pkg.schemaVersion}.nusapos-backup.json`;
}

/**
 * Uploads (or updates in-place when `options.upsertLive` is true) a validated,
 * checksummed NUSAPOS backup JSON file to Google Drive via multipart upload.
 */
export async function uploadBackupPackageToDrive(
  accessToken: string,
  parentFolderId: string,
  pkg: NusaPosBackupPackage,
  options?: DriveClientOptions
): Promise<DriveRemoteBackupFile> {
  const isLiveUpsert = Boolean(options?.upsertLive);
  const fileName = isLiveUpsert ? buildLiveBackupFileName(pkg) : buildBackupFileName(pkg);
  const jsonBody = JSON.stringify(pkg);
  const boundary = `nusapos_boundary_${Date.now().toString(36)}`;
  const normalizedDeviceId = String(pkg.deviceId || '').trim();

  const useLiveCache = !options?.fetchImpl;
  const liveCacheKey = `${parentFolderId}:${pkg.scope}:${pkg.branchId}:${normalizedDeviceId || 'default'}`;
  let existingLiveId: string | null = null;
  if (isLiveUpsert) {
    if (useLiveCache && cachedLiveFileIds.has(liveCacheKey)) {
      existingLiveId = cachedLiveFileIds.get(liveCacheKey)!;
    } else {
      const safeBid = escapeDriveQueryValue(pkg.branchId);
      const safeScope = escapeDriveQueryValue(pkg.scope);
      const qParts = [
        'trashed=false',
        `appProperties has { key='nusaposBackup' and value='true' }`,
        `appProperties has { key='nusaposLiveBackup' and value='true' }`,
        `appProperties has { key='branchId' and value='${safeBid}' }`,
        `appProperties has { key='scope' and value='${safeScope}' }`,
      ];
      if (pkg.scope === 'branch' && normalizedDeviceId && normalizedDeviceId !== 'unknown') {
        qParts.push(`appProperties has { key='deviceId' and value='${escapeDriveQueryValue(normalizedDeviceId)}' }`);
      }
      const q = qParts.join(' and ');
      const searchRes = await driveFetch(
        `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&orderBy=modifiedTime%20desc&fields=files(id,name)&pageSize=5`,
        accessToken,
        { method: 'GET' },
        options
      );
      const found = ((await searchRes.json()) as { files?: Array<{ id: string }> }).files ?? [];
      existingLiveId = found[0]?.id ?? null;
      if (useLiveCache && existingLiveId) {
        cachedLiveFileIds.set(liveCacheKey, existingLiveId);
      }
    }
  }

  const metadata: Record<string, unknown> = {
    name: fileName,
    mimeType: BACKUP_MIME,
    appProperties: {
      nusaposBackup: 'true',
      nusaposLiveBackup: isLiveUpsert ? 'true' : 'false',
      branchId: pkg.branchId,
      branchName: pkg.branchName.slice(0, 60),
      ...(normalizedDeviceId ? { deviceId: normalizedDeviceId.slice(0, 64) } : {}),
      scope: pkg.scope,
      schemaVersion: String(pkg.schemaVersion),
      checksumSha256: pkg.checksumSha256,
      reason: pkg.reason,
      createdByRole: pkg.createdByRole,
      productCount: String(pkg.recordCounts.products),
      txCount: String(pkg.recordCounts.transactions),
    },
  };
  if (!existingLiveId) {
    metadata.parents = [parentFolderId];
  }

  const multipartBody = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${BACKUP_MIME}; charset=UTF-8`,
    '',
    jsonBody,
    `--${boundary}--`,
  ].join('\r\n');

  const endpoint = existingLiveId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingLiveId)}?uploadType=multipart&fields=id,name,createdTime,modifiedTime,size,appProperties`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,createdTime,modifiedTime,size,appProperties`;

  const res = await driveFetch(
    endpoint,
    accessToken,
    {
      method: existingLiveId ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody,
    },
    options
  );

  const file = (await res.json()) as Record<string, unknown>;
  const resolvedFileId = String(file.id);
  if (isLiveUpsert && useLiveCache && resolvedFileId) {
    cachedLiveFileIds.set(liveCacheKey, resolvedFileId);
  }
  return {
    id: resolvedFileId,
    name: String(file.name ?? fileName),
    createdTime: String(file.createdTime ?? pkg.createdAt),
    modifiedTime: String(file.modifiedTime ?? pkg.createdAt),
    size: Number(file.size ?? new TextEncoder().encode(jsonBody).byteLength),
    appProperties: (file.appProperties ?? metadata.appProperties) as DriveRemoteBackupFile['appProperties'],
  };
}

const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Uploads or updates the human-readable `.xlsx` report workbook (Ringkasan, Transaksi,
 * Detail_Item, Produk_Stok, Pelanggan_Shift) as a Google Sheets spreadsheet under the user's
 * `NUSAPOS_Backups` folder (uses existing `drive.file` scope — zero extra scopes).
 * Upserts in-place by `(branchId, scope)` so opening the Google Sheet always shows the latest data.
 */
export async function uploadBackupSpreadsheetToDrive(
  accessToken: string,
  parentFolderId: string,
  pkg: NusaPosBackupPackage,
  options?: DriveClientOptions
): Promise<{ id: string; name: string; webViewLink: string | null }> {
  const { buildBackupXlsxBytes, buildSpreadsheetFileName } = await import(
    '../utils/backupSpreadsheet'
  );
  const resolvedMonthKey =
    options?.monthKey && /^\d{4}-\d{2}$/.test(options.monthKey)
      ? options.monthKey
      : String(pkg.createdAt || '').slice(0, 7) || new Date().toISOString().slice(0, 7);
  const sheetName = buildSpreadsheetFileName(pkg, { monthKey: resolvedMonthKey });
  const xlsxBytes = buildBackupXlsxBytes(pkg, { monthKey: resolvedMonthKey });
  const enc = new TextEncoder();

  // Locate any existing NUSAPOS report spreadsheet for this (branchId, scope, monthKey)
  const safeBid = escapeDriveQueryValue(pkg.branchId);
  const safeScope = escapeDriveQueryValue(pkg.scope);
  const safeMonth = escapeDriveQueryValue(resolvedMonthKey);
  const searchQ = [
    `mimeType='${GOOGLE_SHEET_MIME}'`,
    'trashed=false',
    `appProperties has { key='nusaposSpreadsheet' and value='true' }`,
    `appProperties has { key='branchId' and value='${safeBid}' }`,
    `appProperties has { key='scope' and value='${safeScope}' }`,
    `appProperties has { key='monthKey' and value='${safeMonth}' }`,
  ].join(' and ');

  let existingSheetId: string | null = null;
  try {
    const searchRes = await driveFetch(
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(searchQ)}&orderBy=modifiedTime%20desc&fields=files(id,name)&pageSize=5`,
      accessToken,
      { method: 'GET' },
      options
    );
    const found = ((await searchRes.json()) as { files?: Array<{ id: string }> }).files ?? [];
    existingSheetId = found[0]?.id ?? null;
  } catch (err) {
    if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
      throw err;
    }
    existingSheetId = null;
  }

  const baseAppProps = {
    nusaposSpreadsheet: 'true',
    branchId: pkg.branchId,
    branchName: pkg.branchName.slice(0, 60),
    scope: pkg.scope,
    monthKey: resolvedMonthKey,
    reason: pkg.reason,
    productCount: String(pkg.recordCounts.products),
    txCount: String(pkg.recordCounts.transactions),
  };

  const buildMultipartBody = (includeParents: boolean, boundary: string): Uint8Array => {
    const meta: Record<string, unknown> = {
      name: sheetName,
      mimeType: GOOGLE_SHEET_MIME,
      appProperties: baseAppProps,
    };
    if (includeParents) {
      meta.parents = [parentFolderId];
    }
    const head = enc.encode(
      `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        `${JSON.stringify(meta)}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: ${XLSX_MIME}\r\n\r\n`
    );
    const tail = enc.encode(`\r\n--${boundary}--`);
    return concatBytes([head, xlsxBytes, tail]);
  };

  if (existingSheetId) {
    try {
      const boundary = `nusapos_sheet_patch_${Date.now().toString(36)}`;
      const patchRes = await driveFetch(
        `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingSheetId)}?uploadType=multipart&fields=id,name,webViewLink`,
        accessToken,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body: buildMultipartBody(false, boundary) as unknown as BodyInit,
        },
        options
      );
      const patched = (await patchRes.json()) as Record<string, unknown>;
      return {
        id: String(patched.id ?? existingSheetId),
        name: String(patched.name ?? sheetName),
        webViewLink: typeof patched.webViewLink === 'string' ? patched.webViewLink : null,
      };
    } catch (err) {
      // Auth/network errors propagate immediately; format/conversion 4xx on PATCH falls back to POST + replacing old sheet
      if (
        err instanceof DriveApiError &&
        (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED' || err.code === 'NETWORK')
      ) {
        throw err;
      }
    }
  }

  const boundary = `nusapos_sheet_${Date.now().toString(36)}`;
  const res = await driveFetch(
    `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,webViewLink`,
    accessToken,
    {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: buildMultipartBody(true, boundary) as unknown as BodyInit,
    },
    options
  );

  const file = (await res.json()) as Record<string, unknown>;
  const newId = String(file.id ?? '');
  if (existingSheetId && newId && existingSheetId !== newId) {
    try {
      await deleteDriveBackupFile(accessToken, existingSheetId, options);
    } catch {
      // Best-effort cleanup of replaced empty sheet
    }
  }
  return {
    id: newId,
    name: String(file.name ?? sheetName),
    webViewLink: typeof file.webViewLink === 'string' ? file.webViewLink : null,
  };
}

function isBackupJsonDriveEntry(f: Record<string, unknown>): boolean {
  const mimeType = String(f.mimeType ?? '').toLowerCase();
  if (
    mimeType === FOLDER_MIME ||
    mimeType === GOOGLE_SHEET_MIME ||
    mimeType.startsWith('application/vnd.google-apps.')
  ) {
    return false;
  }
  const appProps = (f.appProperties ?? {}) as Record<string, string | undefined>;
  if (
    appProps.nusaposRoot === 'true' ||
    appProps.nusaposBranchFolder === 'true' ||
    appProps.nusaposBranchSync === 'true' ||
    appProps.nusaposSpreadsheet === 'true'
  ) {
    return false;
  }
  if (appProps.nusaposBackup === 'true') {
    return true;
  }
  const name = String(f.name ?? '').toLowerCase();
  return name.endsWith('.nusapos-backup.json') || (name.startsWith('nusapos_') && name.endsWith('.json'));
}

function mapDriveBackupEntries(rawFiles?: Array<Record<string, unknown>>): DriveRemoteBackupFile[] {
  return (rawFiles ?? [])
    .filter(isBackupJsonDriveEntry)
    .map((f) => ({
      id: String(f.id),
      name: String(f.name ?? ''),
      createdTime: String(f.createdTime ?? ''),
      modifiedTime: String(f.modifiedTime ?? ''),
      size: Number(f.size ?? 0),
      appProperties: f.appProperties as DriveRemoteBackupFile['appProperties'],
    }));
}

/**
 * Lists app-created NUSAPOS backup files from Google Drive (under `drive.file` scope).
 * When `restrictToBranchId` is set (Cashier), queries ONLY that branch's backups.
 */
export async function listDriveBackupFiles(
  accessToken: string,
  params?: {
    restrictToBranchId?: string | null;
    pageSize?: number;
  },
  options?: DriveClientOptions
): Promise<DriveRemoteBackupFile[]> {
  const parts = [
    'trashed=false',
    `mimeType!='${FOLDER_MIME}'`,
    `mimeType!='${GOOGLE_SHEET_MIME}'`,
    `(appProperties has { key='nusaposBackup' and value='true' } or name contains '.nusapos-backup.json' or name contains 'nusapos_')`,
  ];
  if (params?.restrictToBranchId) {
    const safeBid = escapeDriveQueryValue(params.restrictToBranchId);
    parts.push(`((appProperties has { key='branchId' and value='${safeBid}' } and appProperties has { key='scope' and value='branch' }) or (appProperties has { key='scope' and value='full_database' } or name contains '_FULL_'))`);
  }

  const pageSize = Math.max(1, Math.min(100, params?.pageSize ?? 50));
  const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(parts.join(' and '))}&orderBy=modifiedTime%20desc&pageSize=${pageSize}&fields=files(id,name,mimeType,createdTime,modifiedTime,size,appProperties)`;

  let files: DriveRemoteBackupFile[] = [];
  try {
    const res = await driveFetch(url, accessToken, { method: 'GET' }, options);
    const data = (await res.json()) as { files?: Array<Record<string, unknown>> };
    files = mapDriveBackupEntries(data.files);
  } catch (err) {
    if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
      throw err;
    }
    files = [];
  }

  // Fallback: if query returned 0 files, inspect NUSAPOS_Backups root folder directly
  if (files.length === 0) {
    try {
      const rootId = await ensureNusaPosRootFolder(accessToken, 'NUSAPOS_Backups', options);
      const folderQ = `'${escapeDriveQueryValue(rootId)}' in parents and trashed=false and mimeType!='${FOLDER_MIME}' and mimeType!='${GOOGLE_SHEET_MIME}'`;
      const folderRes = await driveFetch(
        `${DRIVE_API_BASE}/files?q=${encodeURIComponent(folderQ)}&orderBy=modifiedTime%20desc&pageSize=50&fields=files(id,name,mimeType,createdTime,modifiedTime,size,appProperties)`,
        accessToken,
        { method: 'GET' },
        options
      );
      const folderData = (await folderRes.json()) as { files?: Array<Record<string, unknown>> };
      files = mapDriveBackupEntries(folderData.files);
    } catch (err) {
      if (err instanceof DriveApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'AUTH_REVOKED')) {
        throw err;
      }
      // ignore other fallback errors
    }
  }

  return files;
}

/**
 * Downloads raw backup JSON content from Google Drive for integrity validation & restore.
 */
export async function downloadDriveBackupFile(
  accessToken: string,
  fileId: string,
  options?: DriveClientOptions
): Promise<string> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
    accessToken,
    { method: 'GET' },
    options
  );
  return res.text();
}

/**
 * Permanently deletes a NUSAPOS backup file from Google Drive.
 * CALLER MUST obtain explicit user confirmation dialog BEFORE invoking this method.
 */
export async function deleteDriveBackupFile(
  accessToken: string,
  fileId: string,
  options?: DriveClientOptions
): Promise<void> {
  await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`,
    accessToken,
    { method: 'DELETE' },
    options
  );
}

const MENU_IMAGES_FOLDER_NAME = 'menu_images';
const WEBP_MIME = 'image/webp';

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Ensures the `menu_images` subfolder exists inside `NUSAPOS_Backups`.
 */
export async function ensureMenuImagesFolder(
  accessToken: string,
  rootFolderId: string,
  options?: DriveClientOptions
): Promise<string> {
  const useCache = !options?.fetchImpl;
  const cacheKey = `menu_images:${rootFolderId}`;
  if (useCache && cachedFolderIds.has(cacheKey)) {
    return cachedFolderIds.get(cacheKey)!;
  }
  const safeName = escapeDriveQueryValue(MENU_IMAGES_FOLDER_NAME);
  const safeParent = escapeDriveQueryValue(rootFolderId);
  const q = `mimeType='${FOLDER_MIME}' and name='${safeName}' and '${safeParent}' in parents and trashed=false`;
  const searchRes = await driveFetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`,
    accessToken,
    { method: 'GET' },
    options
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    if (useCache) cachedFolderIds.set(cacheKey, searchData.files[0].id);
    return searchData.files[0].id;
  }

  const createRes = await driveFetch(
    `${DRIVE_API_BASE}/files?fields=id,name`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: MENU_IMAGES_FOLDER_NAME,
        mimeType: FOLDER_MIME,
        parents: [rootFolderId],
        appProperties: { nusaposMenuImagesFolder: 'true' },
      }),
    },
    options
  );
  const created = (await createRes.json()) as { id: string };
  if (useCache) cachedFolderIds.set(cacheKey, created.id);
  return created.id;
}

/**
 * Uploads (or updates in-place) a lightweight WebP menu image to Google Drive.
 */
export async function uploadMenuImageWebpToDrive(
  accessToken: string,
  menuImagesFolderId: string,
  params: { productId: string; dataUrl: string; existingFileId?: string },
  options?: DriveClientOptions
): Promise<{ fileId: string; webViewLink: string }> {
  const safeProductId = String(params.productId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safeProductId) throw new Error('Invalid productId for menu image upload');

  const dataUrl = String(params.dataUrl || '').trim();
  const commaIdx = dataUrl.indexOf(',');
  const base64Payload = (commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl).replace(/\s+/g, '');
  if (!base64Payload) throw new Error('Empty WebP image payload');

  const fileName = `menu_${safeProductId}.webp`;
  const boundary = `nusapos_webp_${Date.now().toString(36)}`;
  const existingId = String(params.existingFileId || '').trim();

  const buildBody = (includeParent: boolean) => {
    const metadata: Record<string, unknown> = {
      name: fileName,
      mimeType: WEBP_MIME,
      appProperties: {
        nusaposMenuImage: 'true',
        productId: safeProductId.slice(0, 64),
      },
    };
    if (includeParent) {
      metadata.parents = [menuImagesFolderId];
    }
    return [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      `Content-Type: ${WEBP_MIME}`,
      'Content-Transfer-Encoding: base64',
      '',
      base64Payload,
      `--${boundary}--`,
    ].join('\r\n');
  };

  let res: Response;
  if (existingId) {
    try {
      res = await driveFetch(
        `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name,webViewLink`,
        accessToken,
        {
          method: 'PATCH',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body: buildBody(false),
        },
        options
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('404')) throw err;
      res = await driveFetch(
        `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,webViewLink`,
        accessToken,
        {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body: buildBody(true),
        },
        options
      );
    }
  } else {
    res = await driveFetch(
      `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,webViewLink`,
      accessToken,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: buildBody(true),
      },
      options
    );
  }

  const file = (await res.json()) as { id?: string; webViewLink?: string };
  const fileId = String(file.id || existingId || '').trim();
  if (!fileId) throw new Error('Drive did not return fileId for uploaded menu image');
  const webViewLink =
    String(file.webViewLink || '').trim() || `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
  return { fileId, webViewLink };
}

/**
 * Downloads a WebP menu image from Google Drive and returns a base64 `data:image/webp;base64,...` URL
 * so POS & Admin can cache and render it completely offline.
 */
export async function downloadDriveMenuImageAsDataUrl(
  accessToken: string,
  fileId: string,
  options?: DriveClientOptions
): Promise<string> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
    accessToken,
    { method: 'GET' },
    options
  );
  const buffer = await res.arrayBuffer();
  const b64 = uint8ArrayToBase64(new Uint8Array(buffer));
  return `data:${WEBP_MIME};base64,${b64}`;
}
