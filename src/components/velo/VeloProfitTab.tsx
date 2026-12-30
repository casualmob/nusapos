import {
  Download,
  Eye,
  FileDown,
  FileSpreadsheet,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { StoredProduct } from '../../db/types';
import type { StoreBranch } from '../../types/pos';
import type {
  VeloIngredient,
  VeloRecipeProduct,
  VeloSaleRecord,
  VeloShrinkageRecord,
} from '../../types/veloFlow';
import {
  cleanNumber,
  computeSalesProfitMetrics,
  formatNumber,
  formatRupiah,
  getMarginBadgeClass,
  getMarginTextClass,
  getProductFinancials,
  normalizeIsoDate,
  toIsoDate,
} from '../../utils/veloFlowEngine';
import {
  downloadSalesTemplate,
  exportAssetAndProfitExcel,
  exportProfitPdf,
  parseSpreadsheetFile,
} from '../../utils/veloSpreadsheet';

interface VeloProfitTabProps {
  recipes: VeloRecipeProduct[];
  ingredients: VeloIngredient[];
  salesData: VeloSaleRecord[];
  shrinkageRecords: VeloShrinkageRecord[];
  posProducts: StoredProduct[];
  stores: StoreBranch[];
  onImportSales: (records: VeloSaleRecord[]) => Promise<void> | void;
  onNotify: (message: string, tone?: 'success' | 'warning' | 'error') => void;
}

const PAGE_SIZE = 15;

export function VeloProfitTab({
  recipes,
  ingredients,
  salesData,
  shrinkageRecords,
  posProducts,
  stores,
  onImportSales,
  onNotify,
}: VeloProfitTabProps) {
  const [subView, setSubView] = useState<'keuntungan' | 'penjualan'>('keuntungan');
  const [query, setQuery] = useState('');
  const [tenantFilter, setTenantFilter] = useState('ALL');
  const [page, setPage] = useState(1);
  const [inspectedProduct, setInspectedProduct] = useState<VeloRecipeProduct | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const branchOptions = useMemo(() => {
    const set = new Set<string>();
    for (const s of stores) {
      const n = (s.name || '').trim().toUpperCase();
      if (n) set.add(n);
    }
    for (const p of recipes) {
      const t = (p.tenant || '').trim().toUpperCase();
      if (t) set.add(t);
    }
    for (const s of salesData) {
      const t = (s.tenant || '').trim().toUpperCase();
      if (t) set.add(t);
    }
    return Array.from(set).sort();
  }, [stores, recipes, salesData]);

  const posProductCostsById = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of posProducts) {
      const cost = Number((p as StoredProduct & { costPrice?: number }).costPrice ?? 0);
      if (cost > 0) map.set(String(p.id), cost);
    }
    return map;
  }, [posProducts]);

  const scopedSales = useMemo(
    () =>
      salesData.filter(
        (s) =>
          tenantFilter === 'ALL' || (s.tenant || '').trim().toUpperCase() === tenantFilter
      ),
    [salesData, tenantFilter]
  );

  const reconciliation = useMemo(
    () =>
      computeSalesProfitMetrics({
        recipes,
        ingredients,
        salesData: scopedSales,
        shrinkageRecords,
        posProductCostsById,
      }),
    [recipes, ingredients, scopedSales, shrinkageRecords, posProductCostsById]
  );

  const rankedProducts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recipes
      .filter((p) => {
        if (
          tenantFilter !== 'ALL' &&
          p.tenant.toUpperCase() !== 'GENERAL' &&
          (p.tenant || '').trim().toUpperCase() !== tenantFilter
        ) {
          return false;
        }
        if (!q) return true;
        return p.nama.toLowerCase().includes(q) || (p.tenant || '').toLowerCase().includes(q);
      })
      .map((p) => ({ product: p, fin: getProductFinancials(p, ingredients) }))
      .sort((a, b) => b.fin.grossMarginPct - a.fin.grossMarginPct);
  }, [recipes, ingredients, query, tenantFilter]);

  const filteredSales = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scopedSales.filter((s) => {
      if (!q) return true;
      return (
        s.menu.toLowerCase().includes(q) ||
        s.date.includes(q) ||
        s.code.toLowerCase().includes(q)
      );
    });
  }, [scopedSales, query]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const rows = await parseSpreadsheetFile(file);
      const nowMs = Date.now();
      const parsed: VeloSaleRecord[] = rows
        .map((row, idx): VeloSaleRecord | null => {
          const menu = String(row['Nama_Item'] || row['Nama Menu'] || row['Menu'] || '').trim();
          const date = normalizeIsoDate(row['Tanggal'] || row['Date'] || toIsoDate());
          const qty = cleanNumber(row['QTY_Terjual'] || row['Qty'] || row['QTY'] || 0);
          const price = cleanNumber(row['Harga'] || row['Price'] || 0);
          const tenant = String(
            row['Nama_Cabang'] ||
              row['Cabang'] ||
              row['Nama_Tenant'] ||
              row['Tenant'] ||
              'PUSAT'
          )
            .trim()
            .toUpperCase();
          const code = String(row['Kode_Item'] || row['Kode'] || `IMP-${idx + 1}`).trim();
          if (!menu || qty <= 0) return null;
          return {
            id: `sale-imp-${nowMs}-${idx}`,
            code,
            menu,
            tenant,
            date,
            price,
            qty,
            source: 'imported',
            updatedAt: nowMs,
          };
        })
        .filter((x): x is VeloSaleRecord => x !== null);

      if (parsed.length === 0) {
        onNotify('Berkas tidak memiliki baris penjualan yang valid.', 'warning');
      } else {
        await onImportSales(parsed);
      }
    } catch {
      onNotify('Gagal membaca berkas spreadsheet penjualan.', 'error');
    } finally {
      e.target.value = '';
    }
  };

  const activeTotalItems =
    subView === 'keuntungan' ? rankedProducts.length : filteredSales.length;
  const totalPages = Math.max(1, Math.ceil(activeTotalItems / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);

  return (
    <div className="space-y-4">
      {/* P&L Reconciliation Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold text-slate-500">Pendapatan Penjualan</p>
          <p className="text-lg font-bold text-slate-900 tabular-nums mt-1">
            {formatRupiah(reconciliation.totalRevenue)}
          </p>
          <p className="text-[11px] text-slate-400 tabular-nums mt-0.5">
            {formatNumber(reconciliation.totalPortions, 0)} porsi terjual
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold text-slate-500">HPP Aktual Resep</p>
          <p className="text-lg font-bold text-slate-800 tabular-nums mt-1">
            {formatRupiah(reconciliation.totalActualHpp)}
          </p>
          <p className="text-[11px] text-slate-400 mt-0.5">Beban modal komposisi bahan</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold text-slate-500">Beban Susut Bahan</p>
          <p className="text-lg font-bold text-amber-600 tabular-nums mt-1">
            {formatRupiah(reconciliation.shrinkageExpense)}
          </p>
          <p className="text-[11px] text-slate-400 mt-0.5">Potong stok rusak / susut</p>
        </div>
        <div className="bg-white border border-blue-200 bg-blue-50/40 rounded-2xl p-4">
          <p className="text-xs font-semibold text-[#105BFF]">Laba &amp; Margin Bersih</p>
          <p className="text-lg font-bold text-slate-900 tabular-nums mt-1">
            {formatRupiah(reconciliation.netMarginRp)}
          </p>
          <p
            className={`text-xs font-bold tabular-nums mt-0.5 ${getMarginTextClass(
              reconciliation.netMarginPct
            )}`}
          >
            {reconciliation.netMarginPct.toFixed(1)}% net margin
          </p>
        </div>
      </div>

      {/* Sub-tab Switcher & Export */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
        <div className="bg-white border border-slate-200 rounded-2xl p-1.5 grid grid-cols-2 gap-1.5 flex-1 max-w-md">
          <button
            type="button"
            onClick={() => {
              setSubView('keuntungan');
              setPage(1);
            }}
            className={`h-9 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              subView === 'keuntungan'
                ? 'bg-[#105BFF] text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-50'
            }`}
          >
            Margin Menu ({rankedProducts.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setSubView('penjualan');
              setPage(1);
            }}
            className={`h-9 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              subView === 'penjualan'
                ? 'bg-[#105BFF] text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-50'
            }`}
          >
            Penjualan Kasir ({scopedSales.length})
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={async () => {
              await exportAssetAndProfitExcel(ingredients, recipes);
              onNotify('Laporan keuntungan & aset (.xlsx) berhasil disimpan.', 'success');
            }}
            className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
            <span>Excel (.xlsx)</span>
          </button>
          <button
            type="button"
            onClick={async () => {
              await exportProfitPdf({
                ingredients,
                recipes,
                salesData: scopedSales,
                shrinkageRecords,
              });
              onNotify('Laporan keuntungan (.pdf) berhasil disimpan.', 'success');
            }}
            className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <FileDown className="w-4 h-4 text-[#105BFF]" />
            <span>PDF</span>
          </button>
        </div>
      </div>

      {/* Search & Filter */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-col sm:flex-row gap-2.5">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder={
              subView === 'keuntungan'
                ? 'Cari menu resep untuk cek margin...'
                : 'Cari menu atau tanggal penjualan...'
            }
            className="w-full h-10 pl-10 pr-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#105BFF]"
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
              {b}
            </option>
          ))}
        </select>

        {subView === 'penjualan' && (
          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx"
              onChange={handleFileUpload}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => void downloadSalesTemplate()}
              className="h-10 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[#105BFF]" />
              <span>Template</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="h-10 px-3.5 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Import Historis</span>
            </button>
          </div>
        )}
      </div>

      {subView === 'keuntungan' ? (
        <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          <div className="divide-y divide-slate-100">
            {rankedProducts.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500">
                Belum ada resep menu pada filter ini.
              </p>
            ) : (
              rankedProducts
                .slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)
                .map(({ product, fin }, idx) => {
                  const globalRank = (safePage - 1) * PAGE_SIZE + idx + 1;
                  return (
                    <div
                      key={product.id}
                      onClick={() => setInspectedProduct(product)}
                      className="w-full px-4 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50/80 cursor-pointer"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-xs sm:text-sm font-bold text-slate-900 truncate">
                          <span className="text-slate-400 font-semibold mr-1.5 tabular-nums">
                            #{globalRank}
                          </span>
                          {product.nama}
                        </p>
                        <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                          HPP {formatRupiah(fin.totalHPP)} &bull; Jual {formatRupiah(fin.hargaJual)}{' '}
                          &bull; Profit{' '}
                          <strong className="text-slate-800">{formatRupiah(fin.profit)}</strong>
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <span
                          className={`px-2.5 py-0.5 rounded-full border text-xs font-bold tabular-nums ${getMarginBadgeClass(
                            fin.grossMarginPct
                          )}`}
                        >
                          {fin.grossMarginPct.toFixed(1)}%
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setInspectedProduct(product);
                          }}
                          className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-blue-50 text-[#105BFF] flex items-center justify-center cursor-pointer"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })
            )}
          </div>
        </section>
      ) : (
        <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          <div className="divide-y divide-slate-100">
            {filteredSales.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500">
                Belum ada catatan penjualan kasir maupun data import pada filter ini.
              </p>
            ) : (
              filteredSales
                .slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)
                .map((s) => (
                  <div
                    key={s.id}
                    className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <p className="font-bold text-slate-900 truncate">{s.menu}</p>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            s.source === 'pos'
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-blue-50 text-[#105BFF]'
                          }`}
                        >
                          {s.source === 'pos' ? 'POS Kasir' : 'Import'}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                        {s.date} &bull; {s.tenant} &bull; {s.qty} porsi &times;{' '}
                        {formatRupiah(s.price)}
                      </p>
                    </div>
                    <span className="font-bold text-slate-900 tabular-nums shrink-0">
                      {formatRupiah(s.qty * s.price)}
                    </span>
                  </div>
                ))
            )}
          </div>
        </section>
      )}

      {activeTotalItems > PAGE_SIZE && (
        <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3 flex items-center justify-between text-xs">
          <span className="text-slate-500">
            Hal {safePage} / {totalPages} ({activeTotalItems} baris)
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

      {/* Bedah Struktur HPP Modal */}
      {inspectedProduct && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setInspectedProduct(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl max-h-[84vh] flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900">{inspectedProduct.nama}</h3>
                <p className="text-xs text-slate-500">Rincian Struktur Biaya HPP Resep</p>
              </div>
              <button
                type="button"
                onClick={() => setInspectedProduct(null)}
                className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-3 flex-1">
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl">
                {inspectedProduct.recipe.map((r, rIdx) => {
                  const ing = ingredients.find((i) => i.id === r.id);
                  const cost = ing ? (ing.harga_beli / (ing.konversi || 1)) * r.qty : 0;
                  return (
                    <div
                      key={`${r.id}-${rIdx}`}
                      className="px-3.5 py-2.5 flex items-center justify-between text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 truncate">{r.nama}</p>
                        <p className="text-[11px] text-slate-500 tabular-nums">
                          {r.qty} {r.unit}
                        </p>
                      </div>
                      <span className="font-bold text-slate-800 tabular-nums shrink-0">
                        {formatRupiah(cost)}
                      </span>
                    </div>
                  );
                })}
                {inspectedProduct.additionalCosts.map((c, idx) => (
                  <div
                    key={`${c.name}-${idx}`}
                    className="px-3.5 py-2.5 flex items-center justify-between text-xs bg-slate-50"
                  >
                    <span className="font-medium text-slate-700">{c.name}</span>
                    <span className="font-bold text-slate-800 tabular-nums">
                      {formatRupiah(c.amount)}
                    </span>
                  </div>
                ))}
              </div>

              {(() => {
                const fin = getProductFinancials(inspectedProduct, ingredients);
                return (
                  <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 grid grid-cols-3 gap-2 text-center tabular-nums">
                    <div>
                      <p className="text-[11px] font-semibold text-[#105BFF]">Total HPP</p>
                      <p className="text-sm font-bold text-slate-900">
                        {formatRupiah(fin.totalHPP)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] font-semibold text-slate-500">Harga Jual</p>
                      <p className="text-sm font-bold text-slate-900">
                        {formatRupiah(fin.hargaJual)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[11px] font-semibold text-slate-500">Margin</p>
                      <p className={`text-sm font-bold ${getMarginTextClass(fin.grossMarginPct)}`}>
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
