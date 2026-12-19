import type { Product } from '../types/pos';
import {
  downloadDriveMenuImageAsDataUrl,
  ensureMenuImagesFolder,
  ensureNusaPosRootFolder,
  uploadMenuImageWebpToDrive,
  type DriveClientOptions,
} from './googleDriveService';

export const MENU_IMAGE_CACHE_PREFIX = 'menu_image_cache_v1::';

export interface MenuImageCacheEntry {
  dataUrl: string;
  updatedAt: number;
  pendingUpload?: boolean;
  driveFileId?: string;
}

export interface MenuImageDbLike {
  getAll(storeName: string): Promise<any[]>;
  get?(storeName: string, key: string): Promise<any>;
  put(storeName: string, value: any): Promise<any>;
  delete?(storeName: string, key: string): Promise<void>;
}

export interface SyncMenuImagesResult {
  uploaded: number;
  downloaded: number;
  failed: number;
}

function buildSettingKey(productId: string): string {
  return `${MENU_IMAGE_CACHE_PREFIX}${String(productId || '').trim()}`;
}

export async function loadMenuImageCacheMap(
  db: MenuImageDbLike
): Promise<Record<string, MenuImageCacheEntry>> {
  const rows = (await db.getAll('settings')) || [];
  const map: Record<string, MenuImageCacheEntry> = {};
  for (const row of rows) {
    if (!row || typeof row.key !== 'string' || !row.key.startsWith(MENU_IMAGE_CACHE_PREFIX)) {
      continue;
    }
    const productId = row.key.slice(MENU_IMAGE_CACHE_PREFIX.length);
    const val = row.value;
    if (productId && val && typeof val === 'object' && typeof val.dataUrl === 'string' && val.dataUrl) {
      map[productId] = {
        dataUrl: val.dataUrl,
        updatedAt: Number(val.updatedAt || 0),
        pendingUpload: Boolean(val.pendingUpload),
        driveFileId: typeof val.driveFileId === 'string' ? val.driveFileId : undefined,
      };
    }
  }
  return map;
}

export async function saveMenuImageToLocalCache(
  db: MenuImageDbLike,
  productId: string,
  payload: MenuImageCacheEntry
): Promise<void> {
  const cleanId = String(productId || '').trim();
  if (!cleanId) return;
  await db.put('settings', {
    key: buildSettingKey(cleanId),
    value: {
      dataUrl: payload.dataUrl,
      updatedAt: Number(payload.updatedAt || Date.now()),
      pendingUpload: Boolean(payload.pendingUpload),
      ...(payload.driveFileId ? { driveFileId: payload.driveFileId } : {}),
    },
  });
}

export async function deleteMenuImageFromLocalCache(
  db: MenuImageDbLike,
  productId: string
): Promise<void> {
  const cleanId = String(productId || '').trim();
  if (!cleanId) return;
  const key = buildSettingKey(cleanId);
  if (typeof db.delete === 'function') {
    await db.delete('settings', key);
  } else {
    await db.put('settings', { key, value: null });
  }
}

/**
 * Synchronizes WebP menu images with Google Drive:
 * 1. Uploads any locally modified images (`pendingUpload: true`) to `NUSAPOS_Backups/menu_images/`
 *    and updates the product's lightweight Drive metadata (`imageDriveFileId`, `imageDriveUrl`, `imageUpdatedAt`).
 * 2. Downloads missing or newer remote `.webp` images into the local `settings` cache for 100% offline display.
 */
export async function syncMenuImagesWithGoogleDrive(
  db: MenuImageDbLike,
  accessToken: string,
  driveOptions?: DriveClientOptions
): Promise<SyncMenuImagesResult> {
  const token = String(accessToken || '').trim();
  if (!token) return { uploaded: 0, downloaded: 0, failed: 0 };

  const products = ((await db.getAll('products')) || []) as Product[];
  const productMap = new Map<string, Product>();
  for (const p of products) {
    if (p && p.id) productMap.set(String(p.id), p);
  }

  const cacheMap = await loadMenuImageCacheMap(db);
  let uploaded = 0;
  let downloaded = 0;
  let failed = 0;
  let menuImagesFolderId: string | null = null;

  const getMenuFolderId = async () => {
    if (menuImagesFolderId) return menuImagesFolderId;
    const rootId = await ensureNusaPosRootFolder(token, 'NUSAPOS_Backups', driveOptions);
    menuImagesFolderId = await ensureMenuImagesFolder(token, rootId, driveOptions);
    return menuImagesFolderId;
  };

  // 1. Upload pending local WebP images
  for (const [productId, entry] of Object.entries(cacheMap)) {
    if (!entry.pendingUpload || !entry.dataUrl) continue;
    const product = productMap.get(productId);
    if (!product) continue;

    try {
      const folderId = await getMenuFolderId();
      const uploadedFile = await uploadMenuImageWebpToDrive(
        token,
        folderId,
        {
          productId,
          dataUrl: entry.dataUrl,
          existingFileId: product.imageDriveFileId || entry.driveFileId,
        },
        driveOptions
      );

      const updatedAt = Math.max(Number(entry.updatedAt || 0), Date.now());
      const updatedProduct: Product = {
        ...product,
        imageDriveFileId: uploadedFile.fileId,
        imageDriveUrl: uploadedFile.webViewLink,
        imageUpdatedAt: updatedAt,
      };
      await db.put('products', updatedProduct);
      productMap.set(productId, updatedProduct);

      await saveMenuImageToLocalCache(db, productId, {
        dataUrl: entry.dataUrl,
        updatedAt,
        pendingUpload: false,
        driveFileId: uploadedFile.fileId,
      });
      uploaded += 1;
    } catch (err) {
      failed += 1;
      console.warn('[MenuImageSync] Upload failed for product', productId, err);
    }
  }

  // 2. Download missing or newer remote WebP images
  for (const product of productMap.values()) {
    const fileId = String(product.imageDriveFileId || '').trim();
    if (!fileId) continue;

    const productId = String(product.id);
    const local = cacheMap[productId];
    if (local?.pendingUpload) continue;

    const remoteUpdatedAt = Number(product.imageUpdatedAt || 0);
    const needsDownload =
      !local ||
      !local.dataUrl ||
      (local.driveFileId && local.driveFileId !== fileId) ||
      (remoteUpdatedAt > 0 && Number(local.updatedAt || 0) < remoteUpdatedAt);

    if (!needsDownload) continue;

    try {
      const dataUrl = await downloadDriveMenuImageAsDataUrl(token, fileId, driveOptions);
      if (dataUrl) {
        await saveMenuImageToLocalCache(db, productId, {
          dataUrl,
          updatedAt: remoteUpdatedAt || Date.now(),
          pendingUpload: false,
          driveFileId: fileId,
        });
        downloaded += 1;
      }
    } catch (err) {
      failed += 1;
      console.warn('[MenuImageSync] Download failed for product', productId, err);
    }
  }

  return { uploaded, downloaded, failed };
}
