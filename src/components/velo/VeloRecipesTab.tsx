import {
  CloudDownload,
  Download,
  Edit3,
  Eye,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { StoredProduct } from '../../db/types';
import type { StoreBranch } from '../../types/pos';
import type {
  VeloAdditionalCost,
  VeloIngredient,
  VeloRecipeItem,
  VeloRecipeProduct,
} from '../../types/veloFlow';
import {
  cleanNumber,
  formatNumber,
  formatRupiah,
  getMarginBadgeClass,
  getMarginTextClass,
  getProductFinancials,
  normalizeQuantity,
} from '../../utils/veloFlowEngine';
import { downloadMenuTemplate, parseSpreadsheetFile } from '../../utils/veloSpreadsheet';

interface VeloRecipesTabProps {
  recipes: VeloRecipeProduct[];
  ingredients: VeloIngredient[];
  posProducts: StoredProduct[];
  stores: StoreBranch[];
  onSaveRecipe: (
    recipe: VeloRecipeProduct,
    isNew: boolean,
    options: { syncToPos: boolean; syncSellPrice: boolean; createPosIfMissing: boolean }
  ) => Promise<void> | void;
  onDeleteRecipe: (recipeId: string) => Promise<void> | void;
  onImportRecipes: (imported: VeloRecipeProduct[]) => Promise<void> | void;
  onSyncAllToPos: () => Promise<void> | void;
  onOpenPullFromBranch?: () => void;
  onNotify: (message: string, tone?: 'success' | 'warning' | 'error') => void;
}

const PAGE_SIZE = 15;

export function VeloRecipesTab({
  recipes,
  ingredients,
  posProducts,
  stores,
  onSaveRecipe,
  onDeleteRecipe,
  onImportRecipes,
  onSyncAllToPos,
  onOpenPullFromBranch,
  onNotify,
}: VeloRecipesTabProps) {
  const [query, setQuery] = useState('');
  const [tenantFilter, setTenantFilter] = useState('ALL');
  const [page, setPage] = useState(1);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [linkedPosProductId, setLinkedPosProductId] = useState<string>('');
  const [nama, setNama] = useState('');
  const [tenant, setTenant] = useState('GENERAL');
  const [recipeLines, setRecipeLines] = useState<VeloRecipeItem[]>([]);
  const [additionalCosts, setAdditionalCosts] = useState<VeloAdditionalCost[]>([]);
  const [margin, setMargin] = useState('45');
  const [lockPrice, setLockPrice] = useState(false);
  const [manualPrice, setManualPrice] = useState('');

  const [syncToPos, setSyncToPos] = useState(true);
  const [syncSellPrice, setSyncSellPrice] = useState(true);
  const [createPosIfMissing, setCreatePosIfMissing] = useState(true);

  const [selectedIngId, setSelectedIngId] = useState('');
  const [selectedIngQty, setSelectedIngQty] = useState('');
  const [costName, setCostName] = useState('');
  const [costAmount, setCostAmount] = useState('');
  const [inspectedProduct, setInspectedProduct] = useState<VeloRecipeProduct | null>(null);

  const branchNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of stores) {
      const label = (s.name || s.id).trim().toUpperCase();
      if (s.id) map.set(String(s.id), label);
      if (s.branch_id) map.set(String(s.branch_id), label);
    }
    return map;
  }, [stores]);

  const branchOptions = useMemo(() => {
    const set = new Set<string>(['GENERAL']);
    for (const s of stores) {
      const label = (s.name || '').trim().toUpperCase();
      if (label) set.add(label);
    }
    for (const p of recipes) {
      const t = (p.tenant || '').trim().toUpperCase();
      if (t) set.add(t);
    }
    return Array.from(set);
  }, [stores, recipes]);

  const posById = useMemo(
    () => new Map(posProducts.map((p) => [String(p.id), p])),
    [posProducts]
  );

  const selectedIngredient = useMemo(
    () => ingredients.find((i) => i.id === selectedIngId) || null,
    [ingredients, selectedIngId]
  );

  const currentHpp = useMemo(() => {
    const ingMap = new Map(ingredients.map((i) => [i.id, i]));
    const rCost = recipeLines.reduce((sum, r) => {
      const ing = ingMap.get(r.id);
      if (!ing) return sum;
      const konv = ing.konversi > 0 ? ing.konversi : 1;
      return sum + (ing.harga_beli / konv) * r.qty;
    }, 0);
    const aCost = additionalCosts.reduce((sum, c) => sum + c.amount, 0);
    return rCost + aCost;
  }, [recipeLines, additionalCosts, ingredients]);

  const computedSuggestedPrice = useMemo(() => {
    if (lockPrice) return cleanNumber(manualPrice);
    let m = parseFloat(margin) || 0;
    if (m >= 100) m = 99.9;
    if (m < 0) m = 0;
    if (currentHpp <= 0) return 0;
    const raw = currentHpp / (1 - m / 100);
    return Math.ceil(raw / 500) * 500;
  }, [currentHpp, margin, lockPrice, manualPrice]);

  const computedLiveMargin = useMemo(() => {
    const p = lockPrice ? cleanNumber(manualPrice) : computedSuggestedPrice;
    if (p <= 0) return 0;
    return ((p - currentHpp) / p) * 100;
  }, [lockPrice, manualPrice, computedSuggestedPrice, currentHpp]);

  const computedProfit = useMemo(() => {
    const p = lockPrice ? cleanNumber(manualPrice) : computedSuggestedPrice;
    return p - currentHpp;
  }, [lockPrice, manualPrice, computedSuggestedPrice, currentHpp]);

  const filteredProducts = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = recipes.filter((p) => {
      if (tenantFilter !== 'ALL' && (p.tenant || 'GENERAL').trim().toUpperCase() !== tenantFilter) {
        return false;
      }
      if (!q) return true;
      return p.nama.toLowerCase().includes(q) || (p.tenant || '').toLowerCase().includes(q);
    });
    if (!editingId) return list;
    return [...list].sort((a, b) => (a.id === editingId ? -1 : b.id === editingId ? 1 : 0));
  }, [recipes, query, tenantFilter, editingId]);

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedProducts = useMemo(
    () => filteredProducts.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredProducts, safePage]
  );

  const resetForm = () => {
    setEditingId(null);
    setLinkedPosProductId('');
    setNama('');
    setTenant('GENERAL');
    setRecipeLines([]);
    setAdditionalCosts([]);
    setMargin('45');
    setLockPrice(false);
    setManualPrice('');
    setSelectedIngId('');
    setSelectedIngQty('');
    setCostName('');
    setCostAmount('');
  };

  const handlePickPosProduct = (posId: string) => {
    setLinkedPosProductId(posId);
    if (!posId) return;
    const prod = posById.get(posId);
    if (!prod) return;
    setNama(prod.name);
    const branchLabel =
      !prod.storeId || prod.storeId === 'all'
        ? 'GENERAL'
        : branchNameById.get(String(prod.storeId)) || 'GENERAL';
    setTenant(branchLabel);
    if (Number(prod.price) > 0) {
      setLockPrice(true);
      setManualPrice(String(Math.round(Number(prod.price))));
    }
  };

  const handleLoadForEdit = (prod: VeloRecipeProduct) => {
    const fin = getProductFinancials(prod, ingredients);
    setEditingId(prod.id);
    setLinkedPosProductId(prod.linkedPosProductId || '');
    setNama(prod.nama);
    setTenant((prod.tenant || 'GENERAL').trim().toUpperCase());
    setRecipeLines((prod.recipe || []).map((r) => ({ ...r })));
    setAdditionalCosts((prod.additionalCosts || []).map((c) => ({ ...c })));
    setMargin(Number(fin.grossMarginPct.toFixed(1)).toString());
    if (prod.fixedPrice && prod.fixedPrice > 0) {
      setLockPrice(true);
      setManualPrice(String(Math.round(prod.fixedPrice)));
    } else {
      setLockPrice(false);
      setManualPrice(String(Math.round(fin.hargaJual)));
    }
  };

  const handleAddRecipeLine = () => {
    const ing = ingredients.find((i) => i.id === selectedIngId);
    const qty = cleanNumber(selectedIngQty);
    if (!ing || qty <= 0) {
      onNotify('Pilih bahan baku dan isi takaran lebih dari 0.', 'warning');
      return;
    }
    setRecipeLines((prev) => {
      const idx = prev.findIndex((r) => r.id === ing.id);
      if (idx > -1) {
        return prev.map((r, i) =>
          i === idx ? { ...r, qty: Number((r.qty + qty).toFixed(3)) } : r
        );
      }
      return [...prev, { id: ing.id, nama: ing.nama, qty, unit: ing.satuan_pakai }];
    });
    setSelectedIngId('');
    setSelectedIngQty('');
  };

  const handleAddCost = () => {
    const amt = cleanNumber(costAmount);
    if (!costName.trim() || amt <= 0) return;
    setAdditionalCosts((prev) => [...prev, { name: costName.trim(), amount: amt }]);
    setCostName('');
    setCostAmount('');
  };

  const handleSubmitProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nama.trim()) {
      onNotify('Nama menu wajib diisi.', 'warning');
      return;
    }
    if (recipeLines.length === 0) {
      onNotify('Tambahkan minimal 1 bahan baku pada komposisi resep.', 'warning');
      return;
    }

    const fixedVal = lockPrice ? cleanNumber(manualPrice) : 0;
    const finalMargin =
      fixedVal > 0 && currentHpp > 0
        ? ((fixedVal - currentHpp) / fixedVal) * 100
        : parseFloat(margin) || 45;

    const product: VeloRecipeProduct = {
      id: editingId || `rcp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      linkedPosProductId: linkedPosProductId || null,
      tenant: tenant || 'GENERAL',
      nama: nama.trim(),
      fixedPrice: fixedVal,
      margin: Number(finalMargin.toFixed(1)),
      recipe: recipeLines,
      additionalCosts,
      cachedHpp: Math.round(currentHpp),
      updatedAt: Date.now(),
    };

    await onSaveRecipe(product, !editingId, {
      syncToPos,
      syncSellPrice,
      createPosIfMissing,
    });
    resetForm();
  };

  const handleImportExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const rows = await parseSpreadsheetFile(file);
      const grouped = new Map<string, VeloRecipeProduct>();
      const nowMs = Date.now();

      for (const row of rows) {
        const t = String(
          row['Nama_Cabang'] || row['Cabang'] || row['Nama_Tenant'] || row['Tenant'] || 'GENERAL'
        )
          .trim()
          .toUpperCase();
        const menuName = String(row['Nama_Menu'] || row['Nama Menu'] || '').trim();
        if (!menuName) continue;
        const key = `${t}::${menuName.toLowerCase()}`;
        if (!grouped.has(key)) {
          const sellPrice = cleanNumber(row['Harga_Jual'] || row['Harga Jual'] || 0);
          const marginVal = cleanNumber(
            row['Margin_Persen'] || row['Margin Persen'] || row['Margin'] || 45
          );
          const matchedPos = posProducts.find(
            (p) => p.name.trim().toLowerCase() === menuName.toLowerCase()
          );
          grouped.set(key, {
            id: `rcp-imp-${nowMs}-${grouped.size}`,
            linkedPosProductId: matchedPos ? String(matchedPos.id) : null,
            tenant: t,
            nama: menuName,
            fixedPrice: sellPrice > 0 ? sellPrice : 0,
            margin: sellPrice > 0 ? 0 : marginVal || 45,
            recipe: [],
            additionalCosts: [],
            updatedAt: nowMs,
          });
        }
        const entry = grouped.get(key)!;
        const ingName = String(
          row['Nama_Bahan'] || row['Nama Bahan'] || row['Bahan'] || ''
        ).trim();
        const rawQty = cleanNumber(row['Qty_Pakai'] || row['Qty Pakai'] || row['Qty'] || 0);
        const impUnit = String(row['Satuan_Aplikasi_Wajib'] || row['Satuan'] || '').trim();
        if (ingName && rawQty > 0) {
          const matchedIng =
            ingredients.find(
              (i) =>
                i.nama.toLowerCase() === ingName.toLowerCase() && i.tenant.toUpperCase() === t
            ) || ingredients.find((i) => i.nama.toLowerCase() === ingName.toLowerCase());
          if (matchedIng) {
            const normQty = normalizeQuantity(rawQty, impUnit, matchedIng.satuan_pakai);
            entry.recipe.push({
              id: matchedIng.id,
              nama: matchedIng.nama,
              qty: normQty,
              unit: matchedIng.satuan_pakai,
            });
          }
        }
        const extraName = String(row['Nama_Biaya_Lain'] || row['Nama Biaya Lain'] || '').trim();
        const extraAmt = cleanNumber(row['Nominal_Biaya'] || row['Nominal Biaya'] || 0);
        if (extraName && extraAmt > 0) {
          entry.additionalCosts.push({ name: extraName, amount: extraAmt });
        }
      }

      const parsedList = Array.from(grouped.values())
        .filter((p) => p.recipe.length > 0)
        .map((p) => {
          const fin = getProductFinancials(p, ingredients);
          return {
            ...p,
            cachedHpp: Math.round(fin.totalHPP),
            margin:
              p.fixedPrice > 0
                ? Number(fin.grossMarginPct.toFixed(1))
                : Number(p.margin.toFixed(1)),
          };
        });

      if (parsedList.length === 0) {
        onNotify(
          'Tidak ditemukan resep valid (pastikan nama bahan sudah terdaftar di Database Bahan).',
          'warning'
        );
      } else {
        await onImportRecipes(parsedList);
      }
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : 'Gagal membaca berkas spreadsheet resep.',
        'error'
      );
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
      {/* LEFT WORKBENCH (5 cols) */}
      <section className="xl:col-span-5 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-slate-900">
              {editingId ? 'Ubah Resep & Struktur HPP' : 'Susun Resep & HPP Menu'}
            </h2>
            <p className="text-[11px] text-slate-500">
              Terhubung langsung ke HPP Inventori Produk &amp; Estimasi Laba NusaPOS.
            </p>
          </div>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-600 inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Batal</span>
            </button>
          )}
        </div>

        <form onSubmit={handleSubmitProduct} className="space-y-4">
          {/* Direct POS Menu Linker */}
          <div className="p-3 rounded-xl bg-blue-50/50 border border-blue-100 space-y-2">
            <label className="flex items-center gap-1.5 text-xs font-bold text-[#105BFF]">
              <Link2 className="w-3.5 h-3.5" />
              <span>Hubungkan dengan Produk Kasir NusaPOS</span>
            </label>
            <select
              value={linkedPosProductId}
              onChange={(e) => handlePickPosProduct(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-white border border-blue-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
            >
              <option value="">-- Ketik Menu Baru / Pilih dari Katalog Kasir --</option>
              {posProducts.map((p) => (
                <option key={p.id} value={String(p.id)}>
                  {p.name} ({formatRupiah(Number(p.price || 0))})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
            <div className="sm:col-span-7">
              <label className="block text-xs font-bold text-slate-600 mb-1">Nama Menu *</label>
              <input
                type="text"
                required
                value={nama}
                onChange={(e) => setNama(e.target.value)}
                placeholder="Contoh: Kopi Susu Gula Aren"
                className="w-full h-10 px-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 focus:outline-none focus:border-[#105BFF]"
              />
            </div>
            <div className="sm:col-span-5">
              <label className="block text-xs font-bold text-slate-600 mb-1">Cabang</label>
              <select
                value={tenant}
                onChange={(e) => setTenant(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
              >
                {branchOptions.map((b) => (
                  <option key={b} value={b}>
                    {b === 'GENERAL' ? 'GENERAL (Semua)' : b}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Komposisi Bahan Baku */}
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80 space-y-2.5">
            <label className="block text-xs font-bold text-slate-800">
              Komposisi Bahan Baku (Satuan Pakai)
            </label>
            <select
              value={selectedIngId}
              onChange={(e) => setSelectedIngId(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
            >
              <option value="">
                {ingredients.length === 0
                  ? 'Tambahkan bahan di tab Database Bahan terlebih dahulu...'
                  : 'Pilih bahan baku...'}
              </option>
              {ingredients.map((i) => {
                const unitCost = i.konversi > 0 ? i.harga_beli / i.konversi : i.harga_beli;
                return (
                  <option key={i.id} value={i.id}>
                    {i.nama} ({formatRupiah(unitCost)} / {i.satuan_pakai})
                  </option>
                );
              })}
            </select>

            <div className="flex items-center gap-2">
              <input
                type="text"
                inputMode="decimal"
                value={selectedIngQty}
                onChange={(e) => setSelectedIngQty(e.target.value)}
                placeholder="Takaran (Qty)"
                className="flex-1 min-w-0 h-10 px-3 rounded-xl bg-white border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
              />
              <span className="h-10 px-3 rounded-xl bg-slate-200/80 text-slate-700 text-xs font-semibold inline-flex items-center justify-center min-w-[68px] shrink-0">
                {selectedIngredient?.satuan_pakai || '-'}
              </span>
              <button
                type="button"
                disabled={!selectedIngId}
                onClick={handleAddRecipeLine}
                className="h-10 px-3.5 rounded-xl bg-[#105BFF] hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-bold inline-flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Tambah</span>
              </button>
            </div>

            {recipeLines.length > 0 && (
              <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-44 overflow-y-auto">
                {recipeLines.map((line, idx) => {
                  const ing = ingredients.find((i) => i.id === line.id);
                  const cost = ing ? (ing.harga_beli / (ing.konversi || 1)) * line.qty : 0;
                  return (
                    <div
                      key={`${line.id}-${idx}`}
                      className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 truncate">{line.nama}</p>
                        <p className="text-[11px] text-slate-500 tabular-nums">
                          {formatNumber(line.qty, 2)} {line.unit} &bull; {formatRupiah(cost)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setRecipeLines((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="p-1 text-slate-400 hover:text-red-600 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Biaya Tambahan */}
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80 space-y-2">
            <label className="block text-xs font-bold text-slate-800">
              Biaya Tambahan (Gas / Kemasan / Cup / Listrik)
            </label>
            <div className="grid grid-cols-12 gap-2">
              <input
                type="text"
                value={costName}
                onChange={(e) => setCostName(e.target.value)}
                placeholder="Cth: Cup & Sedotan"
                className="col-span-6 h-10 px-3 rounded-xl bg-white border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#105BFF]"
              />
              <input
                type="text"
                inputMode="numeric"
                value={costAmount}
                onChange={(e) => setCostAmount(e.target.value)}
                placeholder="Rp"
                className="col-span-4 h-10 px-3 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
              />
              <button
                type="button"
                disabled={!costName.trim() || !costAmount}
                onClick={handleAddCost}
                className="col-span-2 h-10 rounded-xl bg-slate-800 hover:bg-slate-900 disabled:opacity-40 text-white flex items-center justify-center cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
            {additionalCosts.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {additionalCosts.map((c, idx) => (
                  <span
                    key={`${c.name}-${idx}`}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-[11px] font-medium text-slate-800 tabular-nums"
                  >
                    <span>
                      {c.name} ({formatRupiah(c.amount)})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setAdditionalCosts((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="text-slate-400 hover:text-red-600 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Skema Harga Jual & HPP */}
          <div className="p-4 rounded-2xl bg-blue-50/50 border border-blue-200/80 space-y-3">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-blue-200/60">
              <span className="text-xs font-bold text-slate-700">Total HPP Modal</span>
              <span className="text-base font-bold text-slate-900 tabular-nums">
                {formatRupiah(currentHpp)}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 mb-1">
                  Target Gross Margin (%)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min={0}
                  max={99}
                  disabled={lockPrice}
                  value={lockPrice ? Number(computedLiveMargin.toFixed(1)) : margin}
                  onChange={(e) => setMargin(e.target.value)}
                  className="w-full h-10 px-3 rounded-xl bg-white disabled:bg-slate-100 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-1 mb-1">
                  <label className="text-[11px] font-bold text-slate-600">Harga Jual (Rp)</label>
                  <label className="inline-flex items-center gap-1 text-[11px] font-bold text-[#105BFF] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={lockPrice}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setLockPrice(checked);
                        if (checked) {
                          setManualPrice(String(Math.round(computedSuggestedPrice)));
                        } else {
                          const cleanM = Math.max(
                            5,
                            Math.min(95, Number(computedLiveMargin.toFixed(1)) || 45)
                          );
                          setMargin(String(cleanM));
                        }
                      }}
                      className="w-3.5 h-3.5 accent-[#105BFF] rounded"
                    />
                    <Lock className="w-3 h-3" />
                    <span>Kunci</span>
                  </label>
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  value={lockPrice ? manualPrice : String(Math.round(computedSuggestedPrice))}
                  onChange={(e) => {
                    setLockPrice(true);
                    setManualPrice(e.target.value);
                  }}
                  className="w-full h-10 px-3 rounded-xl bg-white border border-slate-200 text-sm font-bold text-[#105BFF] tabular-nums focus:outline-none focus:border-[#105BFF]"
                />
              </div>
            </div>

            <div className="pt-2 border-t border-blue-200/60 grid grid-cols-3 gap-2 text-center tabular-nums">
              <div>
                <p className="text-[10px] text-slate-500">Profit / Porsi</p>
                <p className="text-xs font-bold text-slate-900">{formatRupiah(computedProfit)}</p>
              </div>
              <div>
                <p className="text-[10px] text-slate-500">Pembulatan</p>
                <p className="text-xs font-semibold text-slate-700">
                  {lockPrice ? 'Harga Manual' : 'Kelipatan Rp 500'}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-slate-500">Margin Aktual</p>
                <p className={`text-xs font-bold ${getMarginTextClass(computedLiveMargin)}`}>
                  {computedLiveMargin.toFixed(1)}%
                </p>
              </div>
            </div>
          </div>

          {/* POS Catalog Sync Options */}
          <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2 text-xs">
            <label className="flex items-center gap-2 cursor-pointer font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={syncToPos}
                onChange={(e) => setSyncToPos(e.target.checked)}
                className="w-4 h-4 accent-[#105BFF] rounded"
              />
              <span>Sinkronkan HPP otomatis ke Inventori Produk Kasir</span>
            </label>
            {syncToPos && (
              <div className="pl-6 space-y-1.5 text-[11px] text-slate-600">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={syncSellPrice}
                    onChange={(e) => setSyncSellPrice(e.target.checked)}
                    className="w-3.5 h-3.5 accent-[#105BFF] rounded"
                  />
                  <span>Ikut perbarui Harga Jual produk di kasir sesuai resep ini</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createPosIfMissing}
                    onChange={(e) => setCreatePosIfMissing(e.target.checked)}
                    className="w-3.5 h-3.5 accent-[#105BFF] rounded"
                  />
                  <span>Buat produk baru di kasir jika menu belum terdaftar</span>
                </label>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={!nama.trim() || recipeLines.length === 0}
            className="w-full h-11 rounded-xl bg-[#105BFF] hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-bold transition-all cursor-pointer shadow-sm"
          >
            {editingId ? 'Simpan Perubahan Resep & Sinkron' : 'Simpan Resep ke Katalog'}
          </button>
        </form>
      </section>

      {/* RIGHT CATALOG TABLE (7 cols) */}
      <section className="xl:col-span-7 bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-slate-100 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm sm:text-base font-bold text-slate-900">
                Katalog Menu &amp; Bedah HPP
              </h2>
              <p className="text-[11px] text-slate-500 tabular-nums">
                {filteredProducts.length} dari {recipes.length} resep aktif
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx"
                onChange={handleImportExcel}
                className="hidden"
              />
              {recipes.length > 0 && (
                <button
                  type="button"
                  onClick={() => void onSyncAllToPos()}
                  title="Sinkronkan seluruh HPP resep ke Inventori Produk Kasir"
                  className="h-9 px-3 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-xs font-bold text-[#105BFF] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Sinkron HPP ke Kasir</span>
                </button>
              )}
              {onOpenPullFromBranch && (
                <button
                  type="button"
                  onClick={onOpenPullFromBranch}
                  title="Tarik menu & resep dari cabang lain"
                  className="h-9 px-3 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-xs font-bold text-[#105BFF] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <CloudDownload className="w-3.5 h-3.5" />
                  <span>Tarik Cabang Lain</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void downloadMenuTemplate()}
                className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#105BFF]" />
                <span>Template</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-[#105BFF]" />
                <span>Import</span>
              </button>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Cari nama menu atau cabang..."
                className="w-full h-10 pl-10 pr-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#105BFF]"
              />
            </div>
            <select
              value={tenantFilter}
              onChange={(e) => {
                setTenantFilter(e.target.value);
                setPage(1);
              }}
              className="h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 focus:outline-none focus:border-[#105BFF] cursor-pointer"
            >
              <option value="ALL">Semua Cabang</option>
              {branchOptions.map((b) => (
                <option key={b} value={b}>
                  {b === 'GENERAL' ? 'GENERAL (Semua)' : b}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase text-slate-500">
                <th className="py-3 px-4">Menu &amp; Resep</th>
                <th className="py-3 px-3 text-right">HPP</th>
                <th className="py-3 px-3 text-right">Harga Jual</th>
                <th className="py-3 px-3 text-right">Margin</th>
                <th className="py-3 px-4 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredProducts.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 px-4 text-center text-slate-500">
                    Belum ada resep menu. Pilih produk kasir di formulir kiri untuk mulai menyusun
                    resep &amp; HPP.
                  </td>
                </tr>
              ) : (
                paginatedProducts.map((prod) => {
                  const fin = getProductFinancials(prod, ingredients);
                  const isLinked =
                    (prod.linkedPosProductId && posById.has(String(prod.linkedPosProductId))) ||
                    posProducts.some(
                      (p) => p.name.trim().toLowerCase() === prod.nama.trim().toLowerCase()
                    );
                  return (
                    <tr
                      key={prod.id}
                      className={`hover:bg-slate-50/80 transition-colors ${
                        editingId === prod.id ? 'bg-blue-50/50' : ''
                      }`}
                    >
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-bold text-slate-900">{prod.nama}</span>
                          {isLinked && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-semibold">
                              Sinkron Kasir
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                          {(prod.tenant || 'GENERAL').toUpperCase()} &bull; {prod.recipe.length}{' '}
                          bahan
                        </p>
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums text-slate-700 whitespace-nowrap">
                        {formatRupiah(fin.totalHPP)}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums font-bold text-slate-900 whitespace-nowrap">
                        {formatRupiah(fin.hargaJual)}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded-full border text-[11px] font-bold ${getMarginBadgeClass(
                            fin.grossMarginPct
                          )}`}
                        >
                          {fin.grossMarginPct.toFixed(1)}%
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setInspectedProduct(prod)}
                            title="Bedah HPP Menu"
                            className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-blue-50 hover:border-blue-200 text-[#105BFF] flex items-center justify-center cursor-pointer"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleLoadForEdit(prod)}
                            title="Ubah Resep"
                            className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 flex items-center justify-center cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void onDeleteRecipe(prod.id)}
                            title="Hapus Resep"
                            className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-red-50 text-slate-400 hover:text-red-600 flex items-center justify-center cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {filteredProducts.length > PAGE_SIZE && (
          <div className="px-4 py-3 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between text-xs">
            <span className="text-slate-500">
              Hal {safePage} / {totalPages} ({filteredProducts.length} resep)
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white font-semibold text-slate-700 disabled:opacity-40 cursor-pointer"
              >
                Sebelumnya
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white font-semibold text-slate-700 disabled:opacity-40 cursor-pointer"
              >
                Berikutnya
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Bedah HPP Modal */}
      {inspectedProduct && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setInspectedProduct(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg bg-white rounded-2xl max-h-[86vh] flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <p className="text-[11px] font-bold text-[#105BFF]">Bedah Struktur HPP</p>
                <h3 className="text-base font-bold text-slate-900">{inspectedProduct.nama}</h3>
              </div>
              <button
                type="button"
                onClick={() => setInspectedProduct(null)}
                className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1">
              <div className="border border-slate-200 rounded-xl divide-y divide-slate-100">
                {inspectedProduct.recipe.map((r, rIdx) => {
                  const ing = ingredients.find((i) => i.id === r.id);
                  const unitCost = ing ? ing.harga_beli / (ing.konversi || 1) : 0;
                  const subtotal = unitCost * r.qty;
                  return (
                    <div
                      key={`${r.id}-${rIdx}`}
                      className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 truncate">{r.nama}</p>
                        <p className="text-[11px] text-slate-500 tabular-nums">
                          {formatNumber(r.qty, 2)} {r.unit} &times; {formatRupiah(unitCost)}
                        </p>
                      </div>
                      <span className="font-bold text-slate-900 tabular-nums shrink-0">
                        {formatRupiah(subtotal)}
                      </span>
                    </div>
                  );
                })}
                {inspectedProduct.additionalCosts.map((c, idx) => (
                  <div
                    key={`${c.name}-${idx}`}
                    className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs bg-slate-50"
                  >
                    <span className="font-medium text-slate-600">Biaya Tambahan: {c.name}</span>
                    <span className="font-bold text-slate-800 tabular-nums shrink-0">
                      {formatRupiah(c.amount)}
                    </span>
                  </div>
                ))}
              </div>

              {(() => {
                const fin = getProductFinancials(inspectedProduct, ingredients);
                return (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center tabular-nums">
                    <div className="p-3 rounded-xl bg-blue-50 border border-blue-200">
                      <p className="text-[10px] font-bold text-[#105BFF]">Total HPP</p>
                      <p className="text-xs sm:text-sm font-bold text-slate-900 mt-0.5">
                        {formatRupiah(fin.totalHPP)}
                      </p>
                      <p className="text-[10px] text-slate-500">{fin.hppPct.toFixed(1)}%</p>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                      <p className="text-[10px] font-bold text-slate-500">Harga Jual</p>
                      <p className="text-xs sm:text-sm font-bold text-slate-900 mt-0.5">
                        {formatRupiah(fin.hargaJual)}
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                      <p className="text-[10px] font-bold text-slate-500">Profit / Porsi</p>
                      <p className="text-xs sm:text-sm font-bold text-slate-900 mt-0.5">
                        {formatRupiah(fin.profit)}
                      </p>
                    </div>
                    <div
                      className={`p-3 rounded-xl border ${getMarginBadgeClass(fin.grossMarginPct)}`}
                    >
                      <p className="text-[10px] font-bold">Gross Margin</p>
                      <p className="text-xs sm:text-sm font-bold mt-0.5">
                        {fin.grossMarginPct.toFixed(1)}%
                      </p>
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
