import { CloudCheck, Layers } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { StoredProduct, StoredTransaction } from '../db/types';
import type { LanSyncPacket } from '../services/lanSyncService';
import {
  buildClonedVeloDataForTargetBranch,
  loadPosWorkspaceSnapshot,
  loadVeloFlowDataset,
  pullBranchVeloDataFromDriveOrLocal,
  saveVeloFlowDataset,
  syncRecipesToPosProducts,
  type PulledBranchVeloPreview,
} from '../services/veloFlowService';
import { VeloBranchPullModal } from './velo/VeloBranchPullModal';
import type { StoreBranch } from '../types/pos';
import type {
  VeloAdminTab,
  VeloFlowDataset,
  VeloForecastSnapshot,
  VeloIngredient,
  VeloMenuPlanItem,
  VeloRecipeProduct,
  VeloRoutineRule,
  VeloSaleRecord,
  VeloShoppingLineItem,
  VeloShrinkageRecord,
} from '../types/veloFlow';
import {
  buildUnifiedSalesRecords,
  createEmptyVeloFlowDataset,
} from '../utils/veloFlowEngine';
import { VeloForecastTab } from './velo/VeloForecastTab';
import { VeloIngredientsTab } from './velo/VeloIngredientsTab';
import { VeloProfitTab } from './velo/VeloProfitTab';
import { VeloRecipesTab } from './velo/VeloRecipesTab';
import { VeloValuationTab } from './velo/VeloValuationTab';

interface AdminVeloFlowPageProps {
  dbAdapter: DatabaseAdapter;
  activeTab: VeloAdminTab;
  onScheduleDriveSync: () => void;
  onBroadcastLan: (payload: Omit<LanSyncPacket, 'v' | 'deviceId' | 'sentAt'>) => void;
}

const TAB_METADATA: Record<
  VeloAdminTab,
  { title: string; subtitle: string; shortLabel: string }
> = {
  velo_ingredients: {
    title: 'Database Bahan Baku',
    subtitle: 'Master bahan baku, harga beli kemasan, rasio konversi satuan pakai, dan stok fisik.',
    shortLabel: 'Database Bahan',
  },
  velo_recipes: {
    title: 'Resep & Bedah HPP',
    subtitle: 'Komposisi bahan menu, kalkulasi HPP otomatis, dan sinkronisasi HPP ke produk kasir.',
    shortLabel: 'Resep & HPP',
  },
  velo_forecast: {
    title: 'Ramal Kebutuhan Belanja',
    subtitle: 'Proyeksi kebutuhan belanja bahan baku otomatis dari riwayat penjualan nyata kasir.',
    shortLabel: 'Ramal',
  },
  velo_valuation: {
    title: 'Valuasi Aset Persediaan',
    subtitle: 'Nilai moneter stok bahan baku aktif per kategori dan pencatatan beban susut.',
    shortLabel: 'Valuasi Aset',
  },
  velo_profit: {
    title: 'Keuntungan & Margin Resep',
    subtitle: 'Rekonsiliasi pendapatan kasir NusaPOS terhadap HPP resep aktual dan beban susut.',
    shortLabel: 'Keuntungan',
  },
};

export function AdminVeloFlowPage({
  dbAdapter,
  activeTab,
  onScheduleDriveSync,
  onBroadcastLan,
}: AdminVeloFlowPageProps) {
  const [dataset, setDataset] = useState<VeloFlowDataset>(() => createEmptyVeloFlowDataset(0));
  const [stores, setStores] = useState<StoreBranch[]>([]);
  const [posProducts, setPosProducts] = useState<StoredProduct[]>([]);
  const [posTransactions, setPosTransactions] = useState<StoredTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [focusIngredientId, setFocusIngredientId] = useState<string | null>(() => {
    return (window as { __veloFocusIngredientId?: string | null }).__veloFocusIngredientId || null;
  });
  const [branchPullMode, setBranchPullMode] = useState<'ingredients' | 'recipes' | null>(null);

  const notify = useCallback(
    (message: string, tone: 'success' | 'warning' | 'error' = 'success') => {
      const appShowToast = (
        window.app as { showToast?: (msg: string, type?: string) => void } | undefined
      )?.showToast;
      if (typeof appShowToast === 'function') {
        appShowToast.call(
          window.app,
          message,
          tone === 'error' ? 'error' : tone === 'warning' ? 'info' : 'success'
        );
      }
    },
    []
  );

  const refreshAll = useCallback(async () => {
    const [veloData, posSnap] = await Promise.all([
      loadVeloFlowDataset(dbAdapter),
      loadPosWorkspaceSnapshot(dbAdapter),
    ]);
    setDataset(veloData);
    setStores(posSnap.stores);
    setPosProducts(posSnap.products);
    setPosTransactions(posSnap.transactions);
    setLoading(false);
  }, [dbAdapter]);

  useEffect(() => {
    void refreshAll();
    const handleExternalUpdate = () => {
      void refreshAll();
    };
    const handleFocusIngredient = (ev: Event) => {
      const customEv = ev as CustomEvent<{ id?: string }>;
      if (customEv.detail?.id) {
        setFocusIngredientId(customEv.detail.id);
      }
    };
    window.addEventListener('nusapos:velo-flow-updated', handleExternalUpdate);
    window.addEventListener('nusapos:focus-velo-ingredient', handleFocusIngredient);
    return () => {
      window.removeEventListener('nusapos:velo-flow-updated', handleExternalUpdate);
      window.removeEventListener('nusapos:focus-velo-ingredient', handleFocusIngredient);
    };
  }, [refreshAll]);

  const persistDataset = useCallback(
    async (next: VeloFlowDataset, touchedPosProducts?: StoredProduct[]) => {
      const activeBranchId =
        window.app?.getActiveGoogleSessionContext?.('admin')?.branchId ||
        stores[0]?.branch_id ||
        stores[0]?.id ||
        'pusat';

      const saved = await saveVeloFlowDataset(dbAdapter, next, {
        updatedProducts: touchedPosProducts,
        scheduleDriveSync: onScheduleDriveSync,
        broadcastLan: (stamped, prods) => {
          onBroadcastLan({
            opId: `velo-${stamped.updatedAt}-${Math.random().toString(36).slice(2, 6)}`,
            branchId: activeBranchId,
            scope: 'all',
            kind: 'velo',
            veloFlow: stamped,
            ...(prods && prods.length > 0 ? { products: prods } : {}),
          });
        },
      });
      setDataset(saved);

      if (touchedPosProducts && touchedPosProducts.length > 0) {
        const refreshedProds = await dbAdapter.getAll<StoredProduct>('products').catch(() => []);
        setPosProducts(refreshedProds);
        await window.app?.onLanSyncReceived?.();
      }
    },
    [dbAdapter, onBroadcastLan, onScheduleDriveSync, stores]
  );

  const unifiedSales = useMemo(
    () =>
      buildUnifiedSalesRecords({
        posTransactions,
        stores,
        importedSales: dataset.importedSales,
      }),
    [posTransactions, stores, dataset.importedSales]
  );

  // Handlers: Ingredients
  const handleSaveIngredient = async (ingredient: VeloIngredient, isNew: boolean) => {
    const nextIngredients = isNew
      ? [ingredient, ...dataset.ingredients]
      : dataset.ingredients.map((i) => (i.id === ingredient.id ? ingredient : i));

    // Automatically recalculate & sync HPP on any linked POS products using this ingredient
    const { updatedRecipes, touchedProducts } = await syncRecipesToPosProducts(dbAdapter, {
      recipes: dataset.recipes,
      ingredients: nextIngredients,
      stores,
      syncSellPrice: false,
      createIfMissing: false,
    });

    await persistDataset(
      {
        ...dataset,
        ingredients: nextIngredients,
        recipes: updatedRecipes,
      },
      touchedProducts
    );
    notify(
      isNew
        ? `Bahan "${ingredient.nama}" ditambahkan & tersimpan ke backup.`
        : `Bahan "${ingredient.nama}" diperbarui & HPP resep disinkronkan.`,
      'success'
    );
  };

  const handleDeleteIngredient = async (ingredientId: string) => {
    const nowMs = Date.now();
    const nextIngredients = dataset.ingredients.filter((i) => i.id !== ingredientId);
    await persistDataset({
      ...dataset,
      ingredients: nextIngredients,
      deletedIngredientIds: {
        ...(dataset.deletedIngredientIds || {}),
        [ingredientId]: nowMs,
      },
    });
    notify('Bahan baku dihapus dari database & backup.', 'success');
  };

  const handleBatchImportIngredients = async (
    nextIngredients: VeloIngredient[],
    summary: { inserted: number; updated: number }
  ) => {
    const { updatedRecipes, touchedProducts } = await syncRecipesToPosProducts(dbAdapter, {
      recipes: dataset.recipes,
      ingredients: nextIngredients,
      stores,
      syncSellPrice: false,
      createIfMissing: false,
    });
    await persistDataset(
      {
        ...dataset,
        ingredients: nextIngredients,
        recipes: updatedRecipes,
      },
      touchedProducts
    );
    notify(
      `Import selesai: ${summary.inserted} bahan baru, ${summary.updated} diperbarui.`,
      'success'
    );
  };

  const handleRecordShrinkage = async (params: {
    ingredient: VeloIngredient;
    qty: number;
    reason: string;
  }) => {
    const nowMs = Date.now();
    const { ingredient, qty, reason } = params;
    const unitCost =
      ingredient.konversi > 0 ? ingredient.harga_beli / ingredient.konversi : ingredient.harga_beli;
    const costValue = Math.round(qty * unitCost);
    const nextIngredients = dataset.ingredients.map((i) =>
      i.id === ingredient.id
        ? { ...i, stok: Math.max(0, Number(i.stok || 0) - qty), updatedAt: nowMs }
        : i
    );
    const record: VeloShrinkageRecord = {
      id: `shr-${nowMs}-${Math.random().toString(36).slice(2, 5)}`,
      ingredientId: ingredient.id,
      kode: ingredient.kode,
      nama: ingredient.nama,
      qty,
      unit: ingredient.satuan_pakai,
      reason,
      costValue,
      createdAt: new Date(nowMs).toLocaleString('id-ID'),
      updatedAt: nowMs,
    };
    await persistDataset({
      ...dataset,
      ingredients: nextIngredients,
      shrinkageRecords: [record, ...dataset.shrinkageRecords],
    });
    notify(`Stok "${ingredient.nama}" dipotong & beban susut tercatat.`, 'success');
  };

  // Handlers: Recipes & HPP
  const handleSaveRecipe = async (
    recipe: VeloRecipeProduct,
    isNew: boolean,
    opts: { syncToPos: boolean; syncSellPrice: boolean; createPosIfMissing: boolean }
  ) => {
    let nextRecipes = isNew
      ? [recipe, ...dataset.recipes]
      : dataset.recipes.map((r) => (r.id === recipe.id ? recipe : r));
    let touchedProducts: StoredProduct[] = [];

    if (opts.syncToPos) {
      const syncRes = await syncRecipesToPosProducts(dbAdapter, {
        recipes: [recipe],
        ingredients: dataset.ingredients,
        stores,
        syncSellPrice: opts.syncSellPrice,
        createIfMissing: opts.createPosIfMissing,
      });
      touchedProducts = syncRes.touchedProducts;
      if (syncRes.updatedRecipes[0]) {
        const syncedOne = syncRes.updatedRecipes[0];
        nextRecipes = nextRecipes.map((r) => (r.id === syncedOne.id ? syncedOne : r));
      }
    }

    await persistDataset(
      {
        ...dataset,
        recipes: nextRecipes,
      },
      touchedProducts
    );
    notify(
      touchedProducts.length > 0
        ? `Resep "${recipe.nama}" disimpan & HPP produk kasir diperbarui.`
        : `Resep "${recipe.nama}" berhasil disimpan.`,
      'success'
    );
  };

  const handleDeleteRecipe = async (recipeId: string) => {
    const nowMs = Date.now();
    await persistDataset({
      ...dataset,
      recipes: dataset.recipes.filter((r) => r.id !== recipeId),
      deletedRecipeIds: {
        ...(dataset.deletedRecipeIds || {}),
        [recipeId]: nowMs,
      },
    });
    notify('Resep menu dihapus.', 'success');
  };

  const handleImportRecipes = async (imported: VeloRecipeProduct[]) => {
    const byKey = new Map(
      dataset.recipes.map((r) => [`${r.tenant.toUpperCase()}::${r.nama.toLowerCase()}`, r])
    );
    for (const inc of imported) {
      const key = `${inc.tenant.toUpperCase()}::${inc.nama.toLowerCase()}`;
      const existing = byKey.get(key);
      byKey.set(key, existing ? { ...inc, id: existing.id } : inc);
    }
    const mergedList = Array.from(byKey.values());
    const { updatedRecipes, touchedProducts } = await syncRecipesToPosProducts(dbAdapter, {
      recipes: mergedList,
      ingredients: dataset.ingredients,
      stores,
      syncSellPrice: false,
      createIfMissing: false,
    });
    await persistDataset({ ...dataset, recipes: updatedRecipes }, touchedProducts);
    notify(`Berhasil mengimpor ${imported.length} resep menu & sinkron HPP.`, 'success');
  };

  const handleSyncAllRecipesToPos = async () => {
    const { updatedRecipes, touchedProducts } = await syncRecipesToPosProducts(dbAdapter, {
      recipes: dataset.recipes,
      ingredients: dataset.ingredients,
      stores,
      syncSellPrice: false,
      createIfMissing: false,
    });
    await persistDataset({ ...dataset, recipes: updatedRecipes }, touchedProducts);
    notify(
      touchedProducts.length > 0
        ? `${touchedProducts.length} produk kasir NusaPOS berhasil disinkronkan HPP-nya.`
        : 'Seluruh HPP produk kasir yang terhubung sudah sesuai dengan resep terbaru.',
      'success'
    );
  };

  // Handlers: Forecast & Snapshots
  const handleAddRoutineRule = async (rule: VeloRoutineRule) => {
    await persistDataset({
      ...dataset,
      routineRules: [rule, ...dataset.routineRules],
    });
    notify(`Aturan rutin "${rule.ingName}" ditambahkan.`, 'success');
  };

  const handleDeleteRoutineRule = async (ruleId: string) => {
    const nowMs = Date.now();
    await persistDataset({
      ...dataset,
      routineRules: dataset.routineRules.filter((r) => r.id !== ruleId),
      deletedRoutineIds: {
        ...(dataset.deletedRoutineIds || {}),
        [ruleId]: nowMs,
      },
    });
  };

  const handleLockSnapshot = async (params: {
    horizonDays: number;
    bufferPct: number;
    leadTimeDays: number;
    excludedAnomalyDates: string[];
    deductStock: boolean;
    menuPlan: VeloMenuPlanItem[];
    shoppingList: VeloShoppingLineItem[];
    totalOrderCost: number;
    shortageItemCount: number;
  }) => {
    const nowMs = Date.now();
    const code = `SNP-${new Date(nowMs).getFullYear()}-${String(
      dataset.snapshots.length + 1
    ).padStart(3, '0')}`;

    let nextIngredients = dataset.ingredients;
    if (params.deductStock) {
      const usageByIng = new Map(
        params.shoppingList.map((s) => [s.ingredientId, s.total_pakai_val])
      );
      nextIngredients = dataset.ingredients.map((ing) => {
        const used = usageByIng.get(ing.id) || 0;
        if (used <= 0) return ing;
        return {
          ...ing,
          stok: Math.max(0, Math.round((ing.stok - used) * 100) / 100),
          updatedAt: nowMs,
        };
      });
    }

    const snap: VeloForecastSnapshot = {
      id: `snp-${nowMs}`,
      code,
      createdAt: new Date(nowMs).toLocaleString('id-ID'),
      createdBy: 'Admin NusaPOS',
      horizonDays: params.horizonDays,
      bufferPct: params.bufferPct,
      leadTimeDays: params.leadTimeDays,
      excludedAnomalyDates: params.excludedAnomalyDates,
      totalOrderCost: params.totalOrderCost,
      shortageItemCount: params.shortageItemCount,
      stockDeducted: params.deductStock,
      menuPlan: params.menuPlan,
      shoppingList: params.shoppingList,
      updatedAt: nowMs,
    };

    await persistDataset({
      ...dataset,
      ingredients: nextIngredients,
      snapshots: [snap, ...dataset.snapshots],
    });
    notify(`Snapshot ${code} berhasil dikunci & disimpan ke backup.`, 'success');
  };

  const handleDeleteSnapshot = async (snapshotId: string) => {
    const nowMs = Date.now();
    await persistDataset({
      ...dataset,
      snapshots: dataset.snapshots.filter((s) => s.id !== snapshotId),
      deletedSnapshotIds: {
        ...(dataset.deletedSnapshotIds || {}),
        [snapshotId]: nowMs,
      },
    });
    notify('Snapshot proyeksi dihapus.', 'success');
  };

  const handleDeleteShrinkage = async (id: string) => {
    await persistDataset({
      ...dataset,
      shrinkageRecords: dataset.shrinkageRecords.filter((s) => s.id !== id),
    });
    notify('Catatan beban susut dihapus.', 'success');
  };

  const handleImportSales = async (records: VeloSaleRecord[]) => {
    await persistDataset({
      ...dataset,
      importedSales: [...records, ...dataset.importedSales],
    });
    notify(`${records.length} baris penjualan historis berhasil diimpor.`, 'success');
  };

  const meta = TAB_METADATA[activeTab];

  const handleOpenBranchPull = (mode: 'ingredients' | 'recipes') => {
    setBranchPullMode(mode);
  };

  const handlePullPreviewFromBranch = async (sourceBranchLabel: string) => {
    return pullBranchVeloDataFromDriveOrLocal(dbAdapter, {
      sourceBranchLabel,
      stores,
    });
  };

  const handleSavePulledBranchData = async (params: {
    preview: PulledBranchVeloPreview;
    targetBranchLabel: string;
    copyStock: boolean;
  }) => {
    const mode = branchPullMode || 'ingredients';
    const cloned = buildClonedVeloDataForTargetBranch({
      existingDataset: dataset,
      pulledIngredients: params.preview.ingredients,
      pulledRecipes: mode === 'recipes' ? params.preview.recipes : [],
      targetBranchLabel: params.targetBranchLabel,
      copyStock: params.copyStock,
    });

    let nextDataset = cloned.nextDataset;
    let touchedProducts: StoredProduct[] = [];

    if (mode === 'recipes' && cloned.addedRecipes > 0) {
      const targetRecipes = nextDataset.recipes.slice(0, cloned.addedRecipes);
      const syncRes = await syncRecipesToPosProducts(dbAdapter, {
        recipes: targetRecipes,
        ingredients: nextDataset.ingredients,
        stores,
        syncSellPrice: true,
        createIfMissing: true,
      });
      touchedProducts = syncRes.touchedProducts;
      if (syncRes.updatedRecipes.length > 0) {
        const syncedMap = new Map(syncRes.updatedRecipes.map((r) => [r.id, r]));
        nextDataset = {
          ...nextDataset,
          recipes: nextDataset.recipes.map((r) => syncedMap.get(r.id) || r),
        };
      }
    }

    await persistDataset(nextDataset, touchedProducts);
    notify(
      mode === 'recipes'
        ? `Tersimpan ${cloned.addedRecipes} resep & ${cloned.addedIngredients} bahan ke ${params.targetBranchLabel}. Backup Drive berjalan di latar belakang.`
        : `Tersimpan ${cloned.addedIngredients} bahan baku ke ${params.targetBranchLabel}. Backup Drive berjalan di latar belakang.`,
      'success'
    );
  };

  const switchSubTab = (tab: VeloAdminTab) => {
    const switchFn = (window.app as { switchAdminTab?: (t: string) => void } | undefined)
      ?.switchAdminTab;
    if (typeof switchFn === 'function') {
      switchFn.call(window.app, tab);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-5 mt-8 md:mt-0 pb-10">
      {/* Header & Sub-Navigation Strip */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <div className="inline-flex items-center gap-1.5 text-xs font-bold text-[#105BFF] mb-1">
            <Layers className="w-3.5 h-3.5" />
            <span>Modul Bahan Baku, Resep &amp; HPP Terpadu</span>
          </div>
          <h3 className="text-xl md:text-2xl font-bold text-slate-900">{meta.title}</h3>
          <p className="text-xs text-slate-500 mt-0.5">{meta.subtitle}</p>
        </div>

        <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold self-start lg:self-auto shrink-0">
          <CloudCheck className="w-4 h-4" />
          <span>Sinkron Kasir, Device &amp; Google Drive</span>
        </div>
      </div>

      {/* Fast In-Page Tab Bar (synced with Sidebar Dropdown) */}
      <div className="bg-white border border-slate-200 rounded-2xl p-1.5 flex items-center gap-1.5 overflow-x-auto">
        {(Object.keys(TAB_METADATA) as VeloAdminTab[]).map((tabKey) => {
          const isCurrent = tabKey === activeTab;
          return (
            <button
              key={tabKey}
              type="button"
              onClick={() => switchSubTab(tabKey)}
              className={`h-9 px-3.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                isCurrent
                  ? 'bg-[#105BFF] text-white shadow-sm'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              {TAB_METADATA[tabKey].shortLabel}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-500">
          Memuat data modul bahan &amp; HPP...
        </div>
      ) : (
        <>
          {activeTab === 'velo_ingredients' && (
            <VeloIngredientsTab
              ingredients={dataset.ingredients}
              stores={stores}
              focusIngredientId={focusIngredientId}
              onClearFocusIngredient={() => {
                setFocusIngredientId(null);
                (window as { __veloFocusIngredientId?: string | null }).__veloFocusIngredientId = null;
              }}
              onSaveIngredient={handleSaveIngredient}
              onDeleteIngredient={handleDeleteIngredient}
              onBatchImportIngredients={handleBatchImportIngredients}
              onRecordShrinkage={handleRecordShrinkage}
              onOpenPullFromBranch={() => handleOpenBranchPull('ingredients')}
              onNotify={notify}
            />
          )}

          {activeTab === 'velo_recipes' && (
            <VeloRecipesTab
              recipes={dataset.recipes}
              ingredients={dataset.ingredients}
              posProducts={posProducts}
              stores={stores}
              onSaveRecipe={handleSaveRecipe}
              onDeleteRecipe={handleDeleteRecipe}
              onImportRecipes={handleImportRecipes}
              onSyncAllToPos={handleSyncAllRecipesToPos}
              onOpenPullFromBranch={() => handleOpenBranchPull('recipes')}
              onNotify={notify}
            />
          )}

          {activeTab === 'velo_forecast' && (
            <VeloForecastTab
              ingredients={dataset.ingredients}
              recipes={dataset.recipes}
              salesData={unifiedSales}
              routineRules={dataset.routineRules}
              snapshots={dataset.snapshots}
              onAddRoutineRule={handleAddRoutineRule}
              onDeleteRoutineRule={handleDeleteRoutineRule}
              onLockSnapshot={handleLockSnapshot}
              onDeleteSnapshot={handleDeleteSnapshot}
              onNotify={notify}
            />
          )}

          {activeTab === 'velo_valuation' && (
            <VeloValuationTab
              ingredients={dataset.ingredients}
              recipes={dataset.recipes}
              shrinkageRecords={dataset.shrinkageRecords}
              onDeleteShrinkageRecord={handleDeleteShrinkage}
              onNotify={notify}
            />
          )}

          {activeTab === 'velo_profit' && (
            <VeloProfitTab
              recipes={dataset.recipes}
              ingredients={dataset.ingredients}
              salesData={unifiedSales}
              shrinkageRecords={dataset.shrinkageRecords}
              posProducts={posProducts}
              stores={stores}
              onImportSales={handleImportSales}
              onNotify={notify}
            />
          )}
        </>
      )}

      <VeloBranchPullModal
        open={branchPullMode !== null}
        mode={branchPullMode || 'ingredients'}
        stores={stores}
        onClose={() => setBranchPullMode(null)}
        onPullPreview={handlePullPreviewFromBranch}
        onSavePulledData={handleSavePulledBranchData}
      />
    </div>
  );
}
