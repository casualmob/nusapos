import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { SettingRecord, StoredProduct, StoredTransaction } from '../db/types';
import type { BranchInventoryRecord, StoreBranch } from '../types/pos';
import {
  VELO_FLOW_SETTING_KEY,
  type VeloFlowDataset,
  type VeloIngredient,
  type VeloRecipeProduct,
} from '../types/veloFlow';
import { buildBranchInventoryKey, getStoreBranchId } from '../utils/branchIdentity';
import {
  createEmptyVeloFlowDataset,
  getProductFinancials,
  normalizeVeloFlowDataset,
} from '../utils/veloFlowEngine';
import { DRIVE_FULL_BACKUP_PENDING_KEY } from './driveSyncQueueService';
import { ensureActiveDriveToken } from './googleAuthService';
import { getGoogleDriveLinkState } from './googleAccountLinker';
import { downloadDriveBackupFile, listDriveBackupFiles } from './googleDriveService';

export async function loadVeloFlowDataset(db: DatabaseAdapter): Promise<VeloFlowDataset> {
  await db.open();
  const row = await db.get<SettingRecord>('settings', VELO_FLOW_SETTING_KEY);
  if (!row || !row.value) {
    return createEmptyVeloFlowDataset(0);
  }
  return normalizeVeloFlowDataset(row.value);
}

export async function loadPosWorkspaceSnapshot(db: DatabaseAdapter): Promise<{
  stores: StoreBranch[];
  products: StoredProduct[];
  transactions: StoredTransaction[];
}> {
  await db.open();
  const [stores, products, transactions] = await Promise.all([
    db.getAll<StoreBranch>('stores').catch(() => [] as StoreBranch[]),
    db.getAll<StoredProduct>('products').catch(() => [] as StoredProduct[]),
    db.getAll<StoredTransaction>('transactions').catch(() => [] as StoredTransaction[]),
  ]);
  return { stores, products, transactions };
}

export interface SaveVeloFlowOptions {
  scheduleDriveSync?: () => void;
  broadcastLan?: (dataset: VeloFlowDataset, updatedProducts?: StoredProduct[]) => void;
  updatedProducts?: StoredProduct[];
}

export async function saveVeloFlowDataset(
  db: DatabaseAdapter,
  nextDataset: VeloFlowDataset,
  options?: SaveVeloFlowOptions
): Promise<VeloFlowDataset> {
  await db.open();
  const stamped: VeloFlowDataset = {
    ...normalizeVeloFlowDataset(nextDataset),
    version: 1,
    updatedAt: Date.now(),
  };

  await db.put('settings', {
    key: VELO_FLOW_SETTING_KEY,
    value: stamped,
  });

  // Mark full Drive backup pending so Drive JSON + Live Spreadsheet + Device Documents JSON update immediately
  await db.put('sync_state', {
    key: DRIVE_FULL_BACKUP_PENDING_KEY,
    value: {
      pending: true,
      updatedAt: stamped.updatedAt,
      reason: 'velo_flow_update',
    },
  });

  options?.broadcastLan?.(stamped, options.updatedProducts);
  options?.scheduleDriveSync?.();

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nusapos:velo-flow-updated'));
  }

  return stamped;
}

function resolveTargetStoreIdForTenant(tenant: string, stores: StoreBranch[]): string {
  const norm = (tenant || '').trim().toUpperCase();
  if (!norm || norm === 'GENERAL' || norm === 'SEMUA CABANG' || norm === 'ALL') {
    return 'all';
  }
  const matched = stores.find(
    (s) =>
      (s.name || '').trim().toUpperCase() === norm ||
      (s.branch_id || '').trim().toUpperCase() === norm ||
      (s.id || '').trim().toUpperCase() === norm
  );
  return matched ? getStoreBranchId(matched) : 'all';
}

/**
 * Synchronizes recipe HPP (`costPrice`) and optional selling price (`price`) directly into
 * NusaPOS `products` table (creating a new POS product + branch_inventory if `createIfMissing` is true).
 */
export async function syncRecipesToPosProducts(
  db: DatabaseAdapter,
  params: {
    recipes: VeloRecipeProduct[];
    ingredients: VeloIngredient[];
    stores: StoreBranch[];
    syncSellPrice?: boolean;
    createIfMissing?: boolean;
  }
): Promise<{
  updatedRecipes: VeloRecipeProduct[];
  touchedProducts: StoredProduct[];
}> {
  await db.open();
  const existingProducts = await db.getAll<StoredProduct>('products');
  const existingInv = await db.getAll<BranchInventoryRecord>('branch_inventory').catch(() => []);
  const prodById = new Map(existingProducts.map((p) => [String(p.id), p]));
  const invKeys = new Set(
    existingInv.map((inv) => inv.id || buildBranchInventoryKey(inv.branch_id, inv.product_id))
  );

  const nowMs = Date.now();
  const touchedProducts: StoredProduct[] = [];
  const updatedRecipes: VeloRecipeProduct[] = [];

  for (const rec of params.recipes) {
    const fin = getProductFinancials(rec, params.ingredients);
    const computedHpp = Math.max(0, Math.round(fin.totalHPP));
    const computedSell = Math.max(0, Math.round(fin.hargaJual));
    const targetStoreId = resolveTargetStoreIdForTenant(rec.tenant, params.stores);

    let matchedProd: StoredProduct | undefined = rec.linkedPosProductId
      ? prodById.get(String(rec.linkedPosProductId))
      : undefined;

    if (!matchedProd) {
      const nameLow = rec.nama.trim().toLowerCase();
      matchedProd =
        existingProducts.find(
          (p) =>
            p.name.trim().toLowerCase() === nameLow &&
            (targetStoreId === 'all' ||
              !p.storeId ||
              p.storeId === 'all' ||
              p.storeId === targetStoreId ||
              p.branch_id === targetStoreId)
        ) || existingProducts.find((p) => p.name.trim().toLowerCase() === nameLow);
    }

    if (matchedProd) {
      const nextPrice =
        params.syncSellPrice && computedSell > 0 ? computedSell : Number(matchedProd.price || 0);
      const prevCost = Number(
        (matchedProd as StoredProduct & { costPrice?: number }).costPrice ?? 0
      );

      if (prevCost !== computedHpp || Number(matchedProd.price || 0) !== nextPrice) {
        const updatedProd: StoredProduct = {
          ...matchedProd,
          price: nextPrice,
          costPrice: computedHpp,
          version: Number(matchedProd.version || 1) + 1,
          updatedAt: nowMs,
        };
        await db.put('products', updatedProd);
        prodById.set(String(updatedProd.id), updatedProd);
        touchedProducts.push(updatedProd);
      }

      updatedRecipes.push({
        ...rec,
        linkedPosProductId: String(matchedProd.id),
        cachedHpp: computedHpp,
      });
      continue;
    }

    if (params.createIfMissing) {
      const newProdId = `PRD-VF-${nowMs}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const newProd: StoredProduct = {
        id: newProdId,
        name: rec.nama.trim(),
        barcode: '',
        category: 'Menu Resep',
        price: computedSell,
        costPrice: computedHpp,
        stock: null,
        storeId: targetStoreId,
        branch_id: targetStoreId === 'all' ? undefined : targetStoreId,
        version: 1,
        updatedAt: nowMs,
      };
      await db.put('products', newProd);
      prodById.set(newProdId, newProd);
      existingProducts.push(newProd);
      touchedProducts.push(newProd);

      // Provision unlimited stock (`quantity: null`) on target branch(es) so cashier can sell immediately
      const targetBranches =
        targetStoreId === 'all'
          ? params.stores.map((s) => getStoreBranchId(s))
          : [targetStoreId];

      for (const bid of targetBranches) {
        if (!bid) continue;
        const invId = buildBranchInventoryKey(bid, newProdId);
        if (!invKeys.has(invId)) {
          await db.put('branch_inventory', {
            id: invId,
            branch_id: bid,
            product_id: newProdId,
            quantity: null,
            version: 1,
            updated_at: nowMs,
          });
          invKeys.add(invId);
        }
      }

      updatedRecipes.push({
        ...rec,
        linkedPosProductId: newProdId,
        cachedHpp: computedHpp,
      });
    } else {
      updatedRecipes.push({
        ...rec,
        cachedHpp: computedHpp,
      });
    }
  }

  return { updatedRecipes, touchedProducts };
}

export interface PulledBranchVeloPreview {
  sourceOrigin: 'drive' | 'local';
  sourceLabel: string;
  ingredients: VeloIngredient[];
  recipes: VeloRecipeProduct[];
  backupFileName?: string;
}

function normalizeBranchLabel(val: string | undefined | null): string {
  return String(val || 'GENERAL').trim().toUpperCase();
}

function extractVeloDatasetFromBackupJson(rawJson: string): VeloFlowDataset | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      payload?: { settings?: Array<{ key?: string; value?: unknown }> };
      settings?: Array<{ key?: string; value?: unknown }>;
      data?: { settings?: Array<{ key?: string; value?: unknown }> };
    };
    const settingsList =
      parsed?.payload?.settings ||
      parsed?.settings ||
      parsed?.data?.settings ||
      [];
    if (!Array.isArray(settingsList)) return null;
    const veloEntry = settingsList.find((s) => s && s.key === VELO_FLOW_SETTING_KEY);
    if (!veloEntry || !veloEntry.value) return null;
    return normalizeVeloFlowDataset(veloEntry.value);
  } catch {
    return null;
  }
}

/**
 * Pulls Velo Flow ingredients and recipes belonging to `sourceBranchLabel`
 * from Google Drive backups (when online & authenticated) with local DB fallback.
 */
export async function pullBranchVeloDataFromDriveOrLocal(
  db: DatabaseAdapter,
  params: {
    sourceBranchLabel: string;
    stores: StoreBranch[];
  }
): Promise<PulledBranchVeloPreview> {
  await db.open();
  const sourceNorm = normalizeBranchLabel(params.sourceBranchLabel);
  const localDataset = await loadVeloFlowDataset(db);

  let mergedDataset: VeloFlowDataset = localDataset;
  let sourceOrigin: 'drive' | 'local' = 'local';
  let backupFileName: string | undefined;

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (isOnline) {
    try {
      const linkState = await getGoogleDriveLinkState(db);
      const token = await ensureActiveDriveToken({
        emailHint: linkState.googleEmail,
        allowInteractive: false,
      }).catch(() => null);

      if (token) {
        const matchedStore = params.stores.find(
          (s) =>
            normalizeBranchLabel(s.name) === sourceNorm ||
            normalizeBranchLabel(s.branch_id) === sourceNorm ||
            normalizeBranchLabel(s.id) === sourceNorm
        );
        const targetBid = matchedStore ? getStoreBranchId(matchedStore) : null;
        const files = await listDriveBackupFiles(token, {
          restrictToBranchId: targetBid,
          pageSize: 15,
        });

        // Prefer newest backup that actually contains Velo Flow data
        for (const f of files) {
          const raw = await downloadDriveBackupFile(token, f.id).catch(() => '');
          if (!raw) continue;
          const remoteVelo = extractVeloDatasetFromBackupJson(raw);
          if (
            remoteVelo &&
            (remoteVelo.ingredients.length > 0 || remoteVelo.recipes.length > 0)
          ) {
            mergedDataset = remoteVelo;
            sourceOrigin = 'drive';
            backupFileName = f.name;
            break;
          }
        }
      }
    } catch {
      // Fall back silently to local dataset when Drive is unavailable
    }
  }

  const matchesSource = (tenant?: string) => {
    const t = normalizeBranchLabel(tenant);
    return t === sourceNorm;
  };

  const ingredients = mergedDataset.ingredients.filter((i) => matchesSource(i.tenant));
  const recipes = mergedDataset.recipes.filter((r) => matchesSource(r.tenant));

  return {
    sourceOrigin,
    sourceLabel: params.sourceBranchLabel,
    ingredients,
    recipes,
    backupFileName,
  };
}

/**
 * Clones pulled ingredients & recipes into `targetBranchLabel` without mutating
 * the source branch's records, remapping recipe ingredient IDs to the target branch.
 */
export function buildClonedVeloDataForTargetBranch(params: {
  existingDataset: VeloFlowDataset;
  pulledIngredients: VeloIngredient[];
  pulledRecipes: VeloRecipeProduct[];
  targetBranchLabel: string;
  copyStock?: boolean;
}): {
  nextDataset: VeloFlowDataset;
  addedIngredients: number;
  addedRecipes: number;
} {
  const nowMs = Date.now();
  const targetNorm = normalizeBranchLabel(params.targetBranchLabel);
  const existingIngs = [...params.existingDataset.ingredients];
  const existingRecs = [...params.existingDataset.recipes];

  const ingIdMap = new Map<string, string>();
  let addedIngredients = 0;

  for (const srcIng of params.pulledIngredients) {
    const dup = existingIngs.find(
      (i) =>
        normalizeBranchLabel(i.tenant) === targetNorm &&
        (i.nama.trim().toLowerCase() === srcIng.nama.trim().toLowerCase() ||
          (srcIng.kode && i.kode && i.kode.trim() === srcIng.kode.trim()))
    );
    if (dup) {
      ingIdMap.set(srcIng.id, dup.id);
      continue;
    }
    const newId = `ing-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
    ingIdMap.set(srcIng.id, newId);
    existingIngs.unshift({
      ...srcIng,
      id: newId,
      tenant: targetNorm,
      stok: params.copyStock ? Number(srcIng.stok || 0) : 0,
      updatedAt: nowMs,
    });
    addedIngredients++;
  }

  let addedRecipes = 0;
  for (const srcRec of params.pulledRecipes) {
    const dupRec = existingRecs.find(
      (r) =>
        normalizeBranchLabel(r.tenant) === targetNorm &&
        r.nama.trim().toLowerCase() === srcRec.nama.trim().toLowerCase()
    );
    if (dupRec) continue;

    const newRecId = `rec-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
    existingRecs.unshift({
      ...srcRec,
      id: newRecId,
      tenant: targetNorm,
      linkedPosProductId: undefined,
      recipe: (srcRec.recipe || []).map((line) => ({
        ...line,
        id: ingIdMap.get(line.id) || line.id,
      })),
      updatedAt: nowMs,
    });
    addedRecipes++;
  }

  return {
    nextDataset: {
      ...params.existingDataset,
      ingredients: existingIngs,
      recipes: existingRecs,
      updatedAt: nowMs,
    },
    addedIngredients,
    addedRecipes,
  };
}
