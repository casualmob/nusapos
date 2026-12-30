import {
  AlertTriangle,
  CloudDownload,
  Download,
  Edit3,
  MinusCircle,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { StoreBranch } from '../../types/pos';
import type { VeloIngredient } from '../../types/veloFlow';
import {
  applyIngredientUpsert,
  auditIngredientsForOdoo,
  formatNumber,
  formatRupiah,
  prepareIngredientImport,
} from '../../utils/veloFlowEngine';
import { downloadBahanTemplate, parseSpreadsheetFile } from '../../utils/veloSpreadsheet';

interface VeloIngredientsTabProps {
  ingredients: VeloIngredient[];
  stores: StoreBranch[];
  focusIngredientId?: string | null;
  onClearFocusIngredient?: () => void;
  onSaveIngredient: (ingredient: VeloIngredient, isNew: boolean) => Promise<void> | void;
  onDeleteIngredient: (ingredientId: string) => Promise<void> | void;
  onBatchImportIngredients: (
    nextIngredients: VeloIngredient[],
    summary: { inserted: number; updated: number }
  ) => Promise<void> | void;
  onRecordShrinkage: (params: {
    ingredient: VeloIngredient;
    qty: number;
    reason: string;
  }) => Promise<void> | void;
  onOpenPullFromBranch?: () => void;
  onNotify: (message: string, tone?: 'success' | 'warning' | 'error') => void;
}

const KATEGORI_LIST = [
  'Bahan Kering',
  'Protein & Frozen',
  'Sayuran & Buah',
  'Minuman & Susu',
  'Kemasan & Operasional',
  'Bahan Umum',
];

const SATUAN_BELI_LIST = [
  'Pack',
  'Sak',
  'Jerigen',
  'Botol',
  'Kg',
  'Liter',
  'Ikat',
  'Dus',
  'Pcs',
];

const SATUAN_PAKAI_LIST = ['Gram', 'Mililiter', 'Pcs', 'Ikat', 'LBR', 'Porsi'];

const PAGE_SIZE = 15;

export function VeloIngredientsTab({
  ingredients,
  stores,
  focusIngredientId,
  onClearFocusIngredient,
  onSaveIngredient,
  onDeleteIngredient,
  onBatchImportIngredients,
  onRecordShrinkage,
  onOpenPullFromBranch,
  onNotify,
}: VeloIngredientsTabProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'semua' | 'menipis' | 'habis' | 'audit'>(
    'semua'
  );
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [branchFilter, setBranchFilter] = useState('ALL');
  const [page, setPage] = useState(1);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingIsNew, setEditingIsNew] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<VeloIngredient | null>(null);
  const [shrinkTarget, setShrinkTarget] = useState<VeloIngredient | null>(null);
  const [shrinkQty, setShrinkQty] = useState('');
  const [shrinkReason, setShrinkReason] = useState('Bahan rusak / kedaluwarsa');

  const [form, setForm] = useState<VeloIngredient>({
    id: '',
    kode: '',
    tenant: 'GENERAL',
    nama: '',
    kategori: 'Bahan Kering',
    harga_beli: 0,
    satuan_beli: 'Pack',
    konversi: 1000,
    satuan_pakai: 'Gram',
    stok: 0,
  });

  const branchOptions = useMemo(() => {
    const set = new Set<string>(['GENERAL']);
    for (const s of stores) {
      const name = (s.name || '').trim().toUpperCase();
      if (name) set.add(name);
    }
    for (const i of ingredients) {
      const t = (i.tenant || '').trim().toUpperCase();
      if (t) set.add(t);
    }
    return Array.from(set);
  }, [stores, ingredients]);

  const categoryOptions = useMemo(() => {
    const set = new Set<string>(KATEGORI_LIST);
    for (const i of ingredients) {
      if (i.kategori) set.add(i.kategori);
    }
    return Array.from(set).sort();
  }, [ingredients]);

  const auditMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of auditIngredientsForOdoo(ingredients)) {
      map.set(issue.ingredientId, issue.message);
    }
    return map;
  }, [ingredients]);

  const lowStockCount = useMemo(
    () => ingredients.filter((i) => i.stok > 0 && i.stok <= i.konversi).length,
    [ingredients]
  );
  const outOfStockCount = useMemo(
    () => ingredients.filter((i) => i.stok <= 0).length,
    [ingredients]
  );
  const totalAssetValue = useMemo(
    () =>
      ingredients.reduce((sum, ing) => {
        const unitCost = ing.konversi > 0 ? ing.harga_beli / ing.konversi : ing.harga_beli;
        return sum + Math.round(Math.max(0, ing.stok) * unitCost);
      }, 0),
    [ingredients]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ingredients.filter((ing) => {
      if (categoryFilter !== 'ALL' && ing.kategori !== categoryFilter) return false;
      if (
        branchFilter !== 'ALL' &&
        (ing.tenant || 'GENERAL').trim().toUpperCase() !== branchFilter
      ) {
        return false;
      }
      if (statusFilter === 'menipis' && !(ing.stok > 0 && ing.stok <= ing.konversi)) return false;
      if (statusFilter === 'habis' && ing.stok > 0) return false;
      if (statusFilter === 'audit' && !auditMap.has(ing.id)) return false;
      if (!q) return true;
      return (
        ing.nama.toLowerCase().includes(q) ||
        ing.kode.toLowerCase().includes(q) ||
        ing.kategori.toLowerCase().includes(q)
      );
    });
  }, [ingredients, query, categoryFilter, branchFilter, statusFilter, auditMap]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginated = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage]
  );

  useEffect(() => {
    if (!focusIngredientId) return;
    const idx = ingredients.findIndex((i) => i.id === focusIngredientId);
    if (idx === -1) return;
    setQuery('');
    setStatusFilter('semua');
    setCategoryFilter('ALL');
    setBranchFilter('ALL');
    setPage(Math.floor(idx / PAGE_SIZE) + 1);
    setHighlightedId(focusIngredientId);

    const scrollTimer = window.setTimeout(() => {
      const row = document.querySelector(`[data-velo-ing-id="${focusIngredientId}"]`);
      row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 140);
    const clearTimer = window.setTimeout(() => {
      setHighlightedId(null);
      onClearFocusIngredient?.();
    }, 4500);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [focusIngredientId, ingredients, onClearFocusIngredient]);

  const openCreateModal = () => {
    setEditingIsNew(true);
    setForm({
      id: `bhn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kode: `BHN-${Math.floor(1000 + Math.random() * 8999)}`,
      tenant: 'GENERAL',
      nama: '',
      kategori: 'Bahan Kering',
      harga_beli: 0,
      satuan_beli: 'Pack',
      konversi: 1000,
      satuan_pakai: 'Gram',
      stok: 0,
    });
    setEditModalOpen(true);
  };

  const openEditModal = (ing: VeloIngredient) => {
    setEditingIsNew(false);
    setForm({ ...ing });
    setEditModalOpen(true);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.nama.trim()) return;
    await onSaveIngredient(
      {
        ...form,
        nama: form.nama.trim(),
        kode: form.kode.trim() || `SKU-${Date.now().toString().slice(-5)}`,
        tenant: (form.tenant || 'GENERAL').trim().toUpperCase(),
        konversi: Math.max(1, Number(form.konversi) || 1),
        harga_beli: Math.max(0, Number(form.harga_beli) || 0),
        stok: Math.max(0, Number(form.stok) || 0),
        updatedAt: Date.now(),
      },
      editingIsNew
    );
    setEditModalOpen(false);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const rows = await parseSpreadsheetFile(file);
      const preview = prepareIngredientImport(rows, ingredients, true);
      if (preview.toInsert.length === 0 && preview.toUpdate.length === 0) {
        onNotify('Tidak ditemukan baris bahan baku yang valid pada berkas.', 'warning');
      } else {
        const merged = applyIngredientUpsert(ingredients, preview);
        await onBatchImportIngredients(merged, {
          inserted: preview.toInsert.length,
          updated: preview.toUpdate.length,
        });
      }
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : 'Gagal membaca berkas spreadsheet bahan baku.',
        'error'
      );
    } finally {
      e.target.value = '';
    }
  };

  const handleSubmitShrinkage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shrinkTarget) return;
    const qty = Number(shrinkQty) || 0;
    if (qty <= 0) {
      onNotify('Masukkan jumlah susut / potong stok lebih dari 0.', 'warning');
      return;
    }
    await onRecordShrinkage({
      ingredient: shrinkTarget,
      qty,
      reason: shrinkReason.trim() || 'Penyesuaian susut bahan',
    });
    setShrinkTarget(null);
    setShrinkQty('');
  };

  return (
    <div className="space-y-4">
      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold text-slate-500">Total Bahan Baku</p>
          <p className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {ingredients.length}
          </p>
          <p className="text-[11px] text-slate-400 mt-0.5">SKU bahan terdaftar</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold text-slate-500">Stok Menipis</p>
          <p className="text-2xl font-bold text-amber-600 tabular-nums mt-1">{lowStockCount}</p>
          <p className="text-[11px] text-slate-400 mt-0.5">&le; 1 kemasan beli</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold text-slate-500">Stok Habis</p>
          <p className="text-2xl font-bold text-red-600 tabular-nums mt-1">{outOfStockCount}</p>
          <p className="text-[11px] text-slate-400 mt-0.5">Perlu segera dibeli</p>
        </div>
        <div className="bg-white border border-blue-200 bg-blue-50/40 rounded-2xl p-4">
          <p className="text-xs font-semibold text-[#105BFF]">Nilai Persediaan Bahan</p>
          <p className="text-xl font-bold text-slate-900 tabular-nums mt-1 truncate">
            {formatRupiah(totalAssetValue)}
          </p>
          <p className="text-[11px] text-slate-500 mt-0.5">Valuasi modal stok aktif</p>
        </div>
      </div>

      {/* Search, Filter & Actions */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Cari nama bahan baku, kode SKU, atau kategori..."
              className="w-full h-10 pl-10 pr-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#105BFF]"
            />
          </div>

          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
            <select
              value={branchFilter}
              onChange={(e) => {
                setBranchFilter(e.target.value);
                setPage(1);
              }}
              className="h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 focus:outline-none focus:border-[#105BFF] cursor-pointer"
            >
              <option value="ALL">Semua Cabang</option>
              {branchOptions.map((b) => (
                <option key={b} value={b}>
                  {b === 'GENERAL' ? 'GENERAL (Semua Cabang)' : b}
                </option>
              ))}
            </select>

            <select
              value={categoryFilter}
              onChange={(e) => {
                setCategoryFilter(e.target.value);
                setPage(1);
              }}
              className="h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 focus:outline-none focus:border-[#105BFF] cursor-pointer"
            >
              <option value="ALL">Semua Kategori</option>
              {categoryOptions.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>

            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx"
              onChange={handleImportFile}
              className="hidden"
            />
            {onOpenPullFromBranch && (
              <button
                type="button"
                onClick={onOpenPullFromBranch}
                title="Tarik data bahan baku dari cabang lain"
                className="h-10 px-3 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-xs font-bold text-[#105BFF] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <CloudDownload className="w-3.5 h-3.5" />
                <span>Tarik Cabang Lain</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void downloadBahanTemplate()}
              title="Unduh Template Excel Bahan"
              className="h-10 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <Download className="w-3.5 h-3.5 text-[#105BFF]" />
              <span>Template</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Import Excel Bahan (.xlsx)"
              className="h-10 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <Upload className="w-3.5 h-3.5 text-[#105BFF]" />
              <span>Import</span>
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className="h-10 px-4 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0 shadow-sm"
            >
              <Plus className="w-4 h-4" />
              <span>Tambah Bahan</span>
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          {(
            [
              { id: 'semua', label: `Semua (${ingredients.length})` },
              { id: 'menipis', label: `Menipis (${lowStockCount})` },
              { id: 'habis', label: `Habis (${outOfStockCount})` },
              { id: 'audit', label: `Cek Konversi (${auditMap.size})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => {
                setStatusFilter(f.id);
                setPage(1);
              }}
              className={`h-8 px-3 rounded-lg text-xs font-semibold border whitespace-nowrap transition-colors cursor-pointer ${
                statusFilter === f.id
                  ? 'bg-blue-50 border-[#105BFF] text-[#105BFF]'
                  : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </section>

      {/* Ingredients Table */}
      <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-bold text-slate-700">
              {ingredients.length === 0
                ? 'Database bahan baku masih kosong'
                : 'Tidak ada bahan baku sesuai filter pencarian'}
            </p>
            <p className="text-xs text-slate-500">
              Klik <strong>Tambah Bahan</strong> atau gunakan <strong>Template &amp; Import</strong>{' '}
              untuk memuat daftar bahan baku dan konversi satuan pakai.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-500">
                  <th className="py-3 px-4">Bahan Baku &amp; Konversi</th>
                  <th className="py-3 px-3">Cabang</th>
                  <th className="py-3 px-3 text-right">Harga Beli</th>
                  <th className="py-3 px-3 text-right">Modal / Satuan Pakai</th>
                  <th className="py-3 px-3 text-right">Stok Fisik</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {paginated.map((ing) => {
                  const unitCost =
                    ing.konversi > 0 ? ing.harga_beli / ing.konversi : ing.harga_beli;
                  const isLow = ing.stok > 0 && ing.stok <= ing.konversi;
                  const auditMsg = auditMap.get(ing.id);

                  return (
                    <tr
                      key={ing.id}
                      data-velo-ing-id={ing.id}
                      className={`transition-colors ${
                        highlightedId === ing.id
                          ? 'bg-blue-50 ring-2 ring-inset ring-[#105BFF]'
                          : 'hover:bg-slate-50/80'
                      }`}
                    >
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-slate-900 text-sm">{ing.nama}</span>
                          {auditMsg && (
                            <span
                              title={auditMsg}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-semibold"
                            >
                              <AlertTriangle className="w-3 h-3" />
                              Cek Satuan
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                          {ing.kode} &bull; {ing.kategori} &bull; 1 {ing.satuan_beli} ={' '}
                          {formatNumber(ing.konversi, 0)} {ing.satuan_pakai}
                        </p>
                      </td>
                      <td className="py-3 px-3">
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-semibold text-[11px]">
                          {(ing.tenant || 'GENERAL').toUpperCase()}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums font-semibold text-slate-800 whitespace-nowrap">
                        {formatRupiah(ing.harga_beli)} / {ing.satuan_beli}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums text-slate-600 whitespace-nowrap">
                        {formatRupiah(unitCost)} / {ing.satuan_pakai}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                        <span
                          className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${
                            ing.stok <= 0
                              ? 'bg-red-100 text-red-700'
                              : isLow
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          {formatNumber(ing.stok, 0)} {ing.satuan_pakai}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setShrinkTarget(ing);
                              setShrinkQty('');
                            }}
                            title="Catat Susut / Potong Stok"
                            className="w-8 h-8 rounded-lg border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-700 flex items-center justify-center cursor-pointer"
                          >
                            <MinusCircle className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditModal(ing)}
                            title="Edit Bahan"
                            className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-blue-50 hover:border-blue-200 text-slate-600 hover:text-[#105BFF] flex items-center justify-center cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(ing)}
                            title="Hapus Bahan"
                            className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-red-50 hover:border-red-200 text-slate-400 hover:text-red-600 flex items-center justify-center cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {filtered.length > PAGE_SIZE && (
          <div className="px-4 py-3 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between text-xs">
            <span className="text-slate-500">
              Menampilkan {(safePage - 1) * PAGE_SIZE + 1}&ndash;
              {Math.min(safePage * PAGE_SIZE, filtered.length)} dari {filtered.length} bahan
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
              <span className="px-2.5 py-1.5 font-bold text-slate-700">
                {safePage} / {totalPages}
              </span>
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

      {/* Create / Edit Modal */}
      {editModalOpen && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setEditModalOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg bg-white rounded-2xl shadow-2xl overflow-hidden max-h-[90vh] flex flex-col"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">
                {editingIsNew ? 'Tambah Bahan Baku Baru' : 'Ubah Bahan Baku & Konversi'}
              </h3>
              <button
                type="button"
                onClick={() => setEditModalOpen(false)}
                className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveForm} className="p-5 overflow-y-auto space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  Nama Bahan Baku *
                </label>
                <input
                  type="text"
                  required
                  value={form.nama}
                  onChange={(e) => setForm({ ...form, nama: e.target.value })}
                  placeholder="Contoh: Kopi Arabika Blend 1kg / Susu UHT 1ltr"
                  className="w-full h-10 px-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 focus:outline-none focus:border-[#105BFF]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">
                    Kode / Barcode
                  </label>
                  <input
                    type="text"
                    value={form.kode}
                    onChange={(e) => setForm({ ...form, kode: e.target.value })}
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm tabular-nums focus:outline-none focus:border-[#105BFF]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">Cabang</label>
                  <select
                    value={form.tenant}
                    onChange={(e) => setForm({ ...form, tenant: e.target.value })}
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
                  >
                    {branchOptions.map((b) => (
                      <option key={b} value={b}>
                        {b === 'GENERAL' ? 'GENERAL (Semua)' : b}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">Kategori</label>
                  <select
                    value={form.kategori}
                    onChange={(e) => setForm({ ...form, kategori: e.target.value })}
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
                  >
                    {categoryOptions.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">
                    Harga Beli Kemasan (Rp)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.harga_beli}
                    onChange={(e) =>
                      setForm({ ...form, harga_beli: Math.max(0, Number(e.target.value) || 0) })
                    }
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">Satuan Beli</label>
                  <select
                    value={form.satuan_beli}
                    onChange={(e) => setForm({ ...form, satuan_beli: e.target.value })}
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
                  >
                    {SATUAN_BELI_LIST.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">
                    Isi Konversi
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={form.konversi}
                    onChange={(e) =>
                      setForm({ ...form, konversi: Math.max(1, Number(e.target.value) || 1) })
                    }
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">
                    Satuan Pakai
                  </label>
                  <select
                    value={form.satuan_pakai}
                    onChange={(e) => setForm({ ...form, satuan_pakai: e.target.value })}
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
                  >
                    {SATUAN_PAKAI_LIST.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">
                    Stok ({form.satuan_pakai})
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.stok}
                    onChange={(e) =>
                      setForm({ ...form, stok: Math.max(0, Number(e.target.value) || 0) })
                    }
                    className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
                  />
                </div>
              </div>

              <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-100 text-xs text-slate-700 flex justify-between items-center">
                <span>Modal per {form.satuan_pakai}:</span>
                <strong className="text-[#105BFF] tabular-nums">
                  {formatRupiah(
                    form.konversi > 0 ? form.harga_beli / form.konversi : form.harga_beli
                  )}{' '}
                  / {form.satuan_pakai}
                </strong>
              </div>

              <div className="pt-1 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditModalOpen(false)}
                  className="h-10 px-4 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-600 cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="h-10 px-5 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-xs font-bold cursor-pointer shadow-sm"
                >
                  Simpan &amp; Sinkron HPP
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Record Shrinkage / Wastage Modal */}
      {shrinkTarget && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setShrinkTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900">Catat Susut / Potong Stok</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {shrinkTarget.nama} &bull; Stok saat ini: {formatNumber(shrinkTarget.stok, 0)}{' '}
                  {shrinkTarget.satuan_pakai}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShrinkTarget(null)}
                className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitShrinkage} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  Jumlah Susut ({shrinkTarget.satuan_pakai})
                </label>
                <input
                  type="number"
                  min={1}
                  max={Math.max(1, shrinkTarget.stok)}
                  required
                  value={shrinkQty}
                  onChange={(e) => setShrinkQty(e.target.value)}
                  placeholder={`Masukkan jumlah dalam ${shrinkTarget.satuan_pakai}`}
                  className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">
                  Alasan Susut / Wastage
                </label>
                <input
                  type="text"
                  required
                  value={shrinkReason}
                  onChange={(e) => setShrinkReason(e.target.value)}
                  className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 focus:outline-none focus:border-[#105BFF]"
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setShrinkTarget(null)}
                  className="h-10 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-600 cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="h-10 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer"
                >
                  Potong Stok &amp; Catat Beban
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-white rounded-2xl shadow-2xl p-5 space-y-4 text-center"
          >
            <h3 className="text-base font-bold text-slate-900">Hapus Bahan Baku?</h3>
            <p className="text-xs text-slate-500">
              Bahan <strong>{deleteTarget.nama}</strong> ({deleteTarget.kode}) akan dihapus dari
              database bahan dan backup Drive.
            </p>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="h-10 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-600 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={async () => {
                  const id = deleteTarget.id;
                  setDeleteTarget(null);
                  await onDeleteIngredient(id);
                }}
                className="h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
              >
                Ya, Hapus
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
