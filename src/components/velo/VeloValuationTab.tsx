import { FileDown, FileSpreadsheet, Search, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  VeloIngredient,
  VeloRecipeProduct,
  VeloShrinkageRecord,
} from '../../types/veloFlow';
import {
  computeShrinkageTotal,
  formatNumber,
  formatRupiah,
} from '../../utils/veloFlowEngine';
import {
  exportAssetAndProfitExcel,
  exportValuationPdf,
} from '../../utils/veloSpreadsheet';

interface VeloValuationTabProps {
  ingredients: VeloIngredient[];
  recipes: VeloRecipeProduct[];
  shrinkageRecords: VeloShrinkageRecord[];
  onDeleteShrinkageRecord: (id: string) => Promise<void> | void;
  onNotify: (message: string, tone?: 'success' | 'warning' | 'error') => void;
}

const PAGE_SIZE = 15;

export function VeloValuationTab({
  ingredients,
  recipes,
  shrinkageRecords,
  onDeleteShrinkageRecord,
  onNotify,
}: VeloValuationTabProps) {
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [page, setPage] = useState(1);

  const categoryOptions = useMemo(
    () => Array.from(new Set(ingredients.map((i) => i.kategori).filter(Boolean))).sort(),
    [ingredients]
  );

  const valuationRows = useMemo(
    () =>
      ingredients
        .map((ing) => {
          const unitCost = ing.konversi > 0 ? ing.harga_beli / ing.konversi : ing.harga_beli;
          const assetValue = Math.round(Math.max(0, ing.stok) * unitCost);
          return { ing, unitCost, assetValue };
        })
        .sort((a, b) => b.assetValue - a.assetValue),
    [ingredients]
  );

  const totalAssetValue = useMemo(
    () => valuationRows.reduce((sum, r) => sum + r.assetValue, 0),
    [valuationRows]
  );

  const shrinkageValue = useMemo(
    () => computeShrinkageTotal(shrinkageRecords),
    [shrinkageRecords]
  );

  const categoryBreakdown = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of valuationRows) {
      map.set(r.ing.kategori, (map.get(r.ing.kategori) || 0) + r.assetValue);
    }
    return Array.from(map.entries())
      .map(([kategori, value]) => ({
        kategori,
        value,
        pct: totalAssetValue > 0 ? (value / totalAssetValue) * 100 : 0,
      }))
      .sort((a, b) => b.value - a.value);
  }, [valuationRows, totalAssetValue]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return valuationRows.filter(({ ing }) => {
      if (categoryFilter !== 'ALL' && ing.kategori !== categoryFilter) return false;
      if (!q) return true;
      return (
        ing.nama.toLowerCase().includes(q) ||
        ing.kode.toLowerCase().includes(q) ||
        ing.kategori.toLowerCase().includes(q)
      );
    });
  }, [valuationRows, query, categoryFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedRows = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage]
  );

  return (
    <div className="space-y-4">
      {/* Hero Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-white border border-blue-200 bg-blue-50/40 rounded-2xl p-4 sm:col-span-2 flex flex-col justify-between">
          <div>
            <p className="text-xs font-bold text-[#105BFF]">
              Total Valuasi Persediaan Bahan Baku Aktif
            </p>
            <p className="text-2xl sm:text-3xl font-bold text-slate-900 tabular-nums mt-1">
              {formatRupiah(totalAssetValue)}
            </p>
          </div>
          <p className="text-[11px] text-slate-500 mt-2 tabular-nums">
            Dihitung dari {ingredients.length} SKU bahan baku aktif (Stok Fisik &times; Modal Satuan
            Pakai).
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-col justify-between">
          <div>
            <p className="text-xs font-bold text-slate-500">Beban Susut &amp; Potong Stok</p>
            <p className="text-xl sm:text-2xl font-bold text-amber-600 tabular-nums mt-1">
              {formatRupiah(shrinkageValue)}
            </p>
          </div>
          <p className="text-[11px] text-slate-500 mt-2">
            {shrinkageRecords.length} catatan susut bahan tercatat.
          </p>
        </div>
      </div>

      {/* Category Breakdown */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-slate-900">Komposisi Nilai Aset per Kategori</h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={async () => {
                await exportAssetAndProfitExcel(ingredients, recipes);
                onNotify('Laporan valuasi aset & profitabilitas (.xlsx) disimpan.', 'success');
              }}
              className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
              <span>Excel (.xlsx)</span>
            </button>
            <button
              type="button"
              onClick={async () => {
                await exportValuationPdf(ingredients, shrinkageValue);
                onNotify('Laporan valuasi aset (.pdf) disimpan.', 'success');
              }}
              className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FileDown className="w-4 h-4 text-[#105BFF]" />
              <span>PDF</span>
            </button>
          </div>
        </div>

        {categoryBreakdown.length === 0 ? (
          <p className="text-xs text-slate-500 py-3">
            Tambahkan bahan baku beserta stok di tab Database Bahan untuk melihat komposisi nilai
            aset.
          </p>
        ) : (
          <div className="space-y-2.5">
            {categoryBreakdown.map((cat) => (
              <div key={cat.kategori} className="space-y-1">
                <div className="flex items-center justify-between text-xs tabular-nums">
                  <span className="font-semibold text-slate-800">{cat.kategori}</span>
                  <span className="text-slate-600">
                    <strong className="text-slate-900">{formatRupiah(cat.value)}</strong> (
                    {cat.pct.toFixed(1)}%)
                  </span>
                </div>
                <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#105BFF]"
                    style={{ width: `${Math.min(100, Math.max(2, cat.pct))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Asset Ledger */}
      <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Cari bahan baku atau SKU di buku besar aset..."
              className="w-full h-10 pl-10 pr-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#105BFF]"
            />
          </div>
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
        </div>

        <div className="divide-y divide-slate-100">
          {filtered.length === 0 ? (
            <p className="p-8 text-center text-xs text-slate-500">
              Tidak ada data aset bahan baku sesuai pencarian.
            </p>
          ) : (
            paginatedRows.map(({ ing, unitCost, assetValue }) => (
              <div
                key={ing.id}
                className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-slate-50/70"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-xs sm:text-sm font-bold text-slate-900 truncate">{ing.nama}</p>
                  <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                    {ing.kode} &bull; {ing.kategori} &bull; Modal {formatRupiah(unitCost)} /{' '}
                    {ing.satuan_pakai}
                  </p>
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <p className="text-xs sm:text-sm font-bold text-[#105BFF]">
                    {formatRupiah(assetValue)}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    {formatNumber(ing.stok, 0)} {ing.satuan_pakai}
                  </p>
                </div>
              </div>
            ))
          )}
        </div>

        {filtered.length > PAGE_SIZE && (
          <div className="px-4 py-3 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between text-xs">
            <span className="text-slate-500">
              Hal {safePage} / {totalPages}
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

      {/* Shrinkage Log */}
      {shrinkageRecords.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 bg-amber-50/50">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wide">
              Riwayat Beban Susut / Potong Stok Bahan
            </h3>
          </div>
          <div className="divide-y divide-slate-100">
            {shrinkageRecords.slice(0, 15).map((rec) => (
              <div
                key={rec.id}
                className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-bold text-slate-800 truncate">
                    {rec.nama} ({formatNumber(rec.qty, 2)} {rec.unit})
                  </p>
                  <p className="text-[11px] text-slate-500">
                    {rec.createdAt} &bull; {rec.reason}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-bold text-amber-700 tabular-nums">
                    {formatRupiah(rec.costValue)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void onDeleteShrinkageRecord(rec.id)}
                    title="Hapus catatan susut"
                    className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
