import {
  AlertTriangle,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Download,
  FileDown,
  FileSpreadsheet,
  History,
  Lock,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  VeloForecastSnapshot,
  VeloIngredient,
  VeloMenuPlanItem,
  VeloRecipeProduct,
  VeloRoutineRule,
  VeloSaleRecord,
  VeloShoppingLineItem,
} from '../../types/veloFlow';
import {
  calculateShoppingForecast,
  cleanNumber,
  forecastMenuPlanFromSales,
  formatNumber,
  formatRupiah,
  normalizeIsoDate,
  toIsoDate,
} from '../../utils/veloFlowEngine';
import {
  downloadPlanTemplate,
  exportForecastOrderExcel,
  exportForecastPdf,
  parseSpreadsheetFile,
} from '../../utils/veloSpreadsheet';

interface VeloForecastTabProps {
  ingredients: VeloIngredient[];
  recipes: VeloRecipeProduct[];
  salesData: VeloSaleRecord[];
  routineRules: VeloRoutineRule[];
  snapshots: VeloForecastSnapshot[];
  onAddRoutineRule: (rule: VeloRoutineRule) => Promise<void> | void;
  onDeleteRoutineRule: (ruleId: string) => Promise<void> | void;
  onLockSnapshot: (params: {
    horizonDays: number;
    bufferPct: number;
    leadTimeDays: number;
    excludedAnomalyDates: string[];
    deductStock: boolean;
    menuPlan: VeloMenuPlanItem[];
    shoppingList: VeloShoppingLineItem[];
    totalOrderCost: number;
    shortageItemCount: number;
  }) => Promise<void> | void;
  onDeleteSnapshot: (snapshotId: string) => Promise<void> | void;
  onNotify: (message: string, tone?: 'success' | 'warning' | 'error') => void;
}

const SHOP_PAGE_SIZE = 15;

export function VeloForecastTab({
  ingredients,
  recipes,
  salesData,
  routineRules,
  snapshots,
  onAddRoutineRule,
  onDeleteRoutineRule,
  onLockSnapshot,
  onDeleteSnapshot,
  onNotify,
}: VeloForecastTabProps) {
  const normalizedSales = useMemo(
    () =>
      salesData
        .map((s) => ({ ...s, date: normalizeIsoDate(s.date) }))
        .filter((s) => Boolean(s.date)),
    [salesData]
  );

  const availableDates = useMemo(
    () => Array.from(new Set(normalizedSales.map((s) => s.date))).sort(),
    [normalizedSales]
  );

  const [startDate, setStartDate] = useState<string>(() => availableDates[0] || toIsoDate());
  const [endDate, setEndDate] = useState<string>(
    () => availableDates[availableDates.length - 1] || toIsoDate()
  );
  const [roundUpAvg, setRoundUpAvg] = useState(true);

  const [forecastDays, setForecastDays] = useState<number>(7);
  const [bufferPct, setBufferPct] = useState<number>(10);
  const [leadTimeDays, setLeadTimeDays] = useState<number>(0);
  const [orderDate, setOrderDate] = useState<string>(() => toIsoDate());

  const [excludedDates, setExcludedDates] = useState<string[]>([]);
  const [anomalyModalOpen, setAnomalyModalOpen] = useState(false);

  const [menuPlans, setMenuPlans] = useState<VeloMenuPlanItem[]>(() => {
    const first = availableDates[0] || '';
    const last = availableDates[availableDates.length - 1] || '';
    if (!first || !last || recipes.length === 0) return [];
    return forecastMenuPlanFromSales({
      salesData: normalizedSales,
      products: recipes,
      startDate: first,
      endDate: last,
      roundUp: true,
    }).plans;
  });

  const [addMenuId, setAddMenuId] = useState('');
  const [addMenuQty, setAddMenuQty] = useState('15');
  const planFileRef = useRef<HTMLInputElement | null>(null);

  const [routineOpen, setRoutineOpen] = useState(false);
  const [routineIngId, setRoutineIngId] = useState('');
  const [routineQty, setRoutineQty] = useState('1');
  const [routineInterval, setRoutineInterval] = useState('7');

  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [shopFilter, setShopFilter] = useState<'kurang' | 'semua'>('kurang');
  const [shopQuery, setShopQuery] = useState('');
  const [shopPage, setShopPage] = useState(1);

  const [lockModalOpen, setLockModalOpen] = useState(false);
  const [deductStockOnLock, setDeductStockOnLock] = useState(false);

  useEffect(() => {
    if (availableDates.length === 0) return;
    const hasMatchInRange = normalizedSales.some((s) => s.date >= startDate && s.date <= endDate);
    if (!hasMatchInRange) {
      const nextStart = availableDates[0];
      const nextEnd = availableDates[availableDates.length - 1];
      setStartDate(nextStart);
      setEndDate(nextEnd);
      if (menuPlans.length === 0 && recipes.length > 0) {
        const { plans } = forecastMenuPlanFromSales({
          salesData: normalizedSales,
          products: recipes,
          startDate: nextStart,
          endDate: nextEnd,
          roundUp: roundUpAvg,
        });
        if (plans.length > 0) setMenuPlans(plans);
      }
    }
  }, [availableDates, normalizedSales, recipes, startDate, endDate, menuPlans.length, roundUpAvg]);

  const salesDatesSummary = useMemo(() => {
    const map = new Map<string, { qty: number; revenue: number }>();
    for (const s of normalizedSales) {
      const cur = map.get(s.date) || { qty: 0, revenue: 0 };
      cur.qty += s.qty;
      cur.revenue += s.qty * s.price;
      map.set(s.date, cur);
    }
    return Array.from(map.entries())
      .map(([date, info]) => ({ date, ...info }))
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [normalizedSales]);

  const cleanSalesForForecast = useMemo(() => {
    if (excludedDates.length === 0) return normalizedSales;
    const excludedSet = new Set(excludedDates);
    return normalizedSales.filter((s) => !excludedSet.has(s.date));
  }, [normalizedSales, excludedDates]);

  const effectiveDays = Math.max(1, forecastDays) + Math.max(0, leadTimeDays);

  const forecastResult = useMemo(
    () =>
      calculateShoppingForecast({
        menuPlans,
        products: recipes,
        ingredients,
        routineRules,
        days: effectiveDays,
        bufferPct,
      }),
    [menuPlans, recipes, ingredients, routineRules, effectiveDays, bufferPct]
  );

  const hasUnitWarning = useMemo(
    () => forecastResult.items.some((i) => i.is_unit_warning),
    [forecastResult.items]
  );

  const buyItems = useMemo(
    () => forecastResult.items.filter((i) => i.qty_beli > 0),
    [forecastResult.items]
  );

  const visibleShoppingItems = useMemo(() => {
    const q = shopQuery.trim().toLowerCase();
    return forecastResult.items.filter((item) => {
      if (shopFilter === 'kurang' && item.qty_beli <= 0) return false;
      if (!q) return true;
      return (
        item.nama_bahan.toLowerCase().includes(q) ||
        item.kode.toLowerCase().includes(q) ||
        item.kategori.toLowerCase().includes(q)
      );
    });
  }, [forecastResult.items, shopFilter, shopQuery]);

  const shopTotalPages = Math.max(1, Math.ceil(visibleShoppingItems.length / SHOP_PAGE_SIZE));
  const safeShopPage = Math.min(shopPage, shopTotalPages);
  const paginatedShoppingItems = useMemo(
    () =>
      visibleShoppingItems.slice(
        (safeShopPage - 1) * SHOP_PAGE_SIZE,
        safeShopPage * SHOP_PAGE_SIZE
      ),
    [visibleShoppingItems, safeShopPage]
  );

  const handlePullAverageSales = () => {
    if (cleanSalesForForecast.length === 0) {
      onNotify(
        'Belum ada transaksi penjualan kasir atau data import. Transaksi kasir NusaPOS yang selesai akan otomatis terbaca di sini.',
        'warning'
      );
      return;
    }

    let rangeStart = startDate;
    let rangeEnd = endDate;
    let result = forecastMenuPlanFromSales({
      salesData: cleanSalesForForecast,
      products: recipes,
      startDate: rangeStart,
      endDate: rangeEnd,
      roundUp: roundUpAvg,
    });

    if (result.plans.length === 0) {
      const cleanDates = Array.from(new Set(cleanSalesForForecast.map((s) => s.date))).sort();
      if (cleanDates.length > 0) {
        rangeStart = cleanDates[0];
        rangeEnd = cleanDates[cleanDates.length - 1];
        setStartDate(rangeStart);
        setEndDate(rangeEnd);
        result = forecastMenuPlanFromSales({
          salesData: cleanSalesForForecast,
          products: recipes,
          startDate: rangeStart,
          endDate: rangeEnd,
          roundUp: roundUpAvg,
        });
      }
    }

    if (result.plans.length === 0) {
      onNotify(
        'Transaksi kasir ditemukan, namun menu belum dihubungkan di tab Resep & HPP. Susun resep menu terlebih dahulu.',
        'warning'
      );
      return;
    }

    setMenuPlans(result.plans);
    onNotify(
      `Rata-rata ${result.plans.length} menu ditarik dari ${result.rangeDays} hari penjualan kasir (${rangeStart} s/d ${rangeEnd}).`,
      'success'
    );
  };

  const handleAddManualMenu = () => {
    const prod = recipes.find((p) => p.id === addMenuId);
    const qty = Math.max(1, Number(addMenuQty) || 1);
    if (!prod) return;
    setMenuPlans((prev) => {
      const exists = prev.some((m) => m.productId === prod.id);
      if (exists) {
        return prev.map((m) => (m.productId === prod.id ? { ...m, qty: m.qty + qty } : m));
      }
      return [
        ...prev,
        {
          id: `plan-${prod.id}`,
          productId: prod.id,
          productName: prod.nama,
          tenant: prod.tenant,
          qty,
        },
      ];
    });
    setAddMenuId('');
    setAddMenuQty('15');
  };

  const handleImportPlanExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const rows = await parseSpreadsheetFile(file);
      const prodMap = new Map(recipes.map((p) => [p.nama.trim().toLowerCase(), p]));
      const nextPlans: VeloMenuPlanItem[] = [];
      for (const row of rows) {
        const rawMenu = String(row['Nama_Menu'] || row['Nama Menu'] || row['Menu'] || '').trim();
        const qty = cleanNumber(row['Porsi_Rencana'] || row['Porsi'] || row['Qty'] || 0);
        if (!rawMenu || qty <= 0) continue;
        const matched = prodMap.get(rawMenu.toLowerCase());
        if (matched) {
          nextPlans.push({
            id: `plan-${matched.id}`,
            productId: matched.id,
            productName: matched.nama,
            tenant: matched.tenant,
            qty,
          });
        }
      }
      if (nextPlans.length === 0) {
        onNotify('Tidak ada nama menu pada berkas yang cocok dengan katalog Resep & HPP.', 'warning');
      } else {
        setMenuPlans(nextPlans);
        onNotify(`Berhasil memuat ${nextPlans.length} rencana porsi dari berkas.`, 'success');
      }
    } catch {
      onNotify('Gagal membaca berkas rencana menu.', 'error');
    } finally {
      e.target.value = '';
    }
  };

  const handleCreateRoutine = async () => {
    const ing = ingredients.find((i) => i.id === routineIngId);
    const qty = Math.max(1, Number(routineQty) || 1);
    const interval = Math.max(1, Number(routineInterval) || 7);
    if (!ing) return;
    await onAddRoutineRule({
      id: `rut-${Date.now()}`,
      ingId: ing.id,
      ingName: ing.nama,
      qty,
      interval,
      updatedAt: Date.now(),
    });
    setRoutineIngId('');
    setRoutineQty('1');
    setRoutineInterval('7');
  };

  const handleConfirmLockSnapshot = async () => {
    await onLockSnapshot({
      horizonDays: forecastDays,
      bufferPct,
      leadTimeDays,
      excludedAnomalyDates: excludedDates,
      deductStock: deductStockOnLock,
      menuPlan: menuPlans,
      shoppingList: forecastResult.items,
      totalOrderCost: forecastResult.totalOrderCost,
      shortageItemCount: buyItems.length,
    });
    setLockModalOpen(false);
    setDeductStockOnLock(false);
  };

  return (
    <div className="space-y-4">
      {/* TOP CONTROL DECK */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-3">
            <label className="block text-xs font-bold text-slate-600 mb-1">
              Dari Tanggal Penjualan Kasir
            </label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
            />
          </div>
          <div className="md:col-span-3">
            <label className="block text-xs font-bold text-slate-600 mb-1">Sampai Tanggal</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
            />
          </div>
          <div className="md:col-span-3">
            <button
              type="button"
              onClick={() => setAnomalyModalOpen(true)}
              className="w-full h-10 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <CalendarDays className="w-4 h-4 text-[#105BFF] shrink-0" />
              <span>
                Kecualikan Anomali{excludedDates.length > 0 ? ` (${excludedDates.length})` : ''}
              </span>
            </button>
          </div>
          <div className="md:col-span-3">
            <button
              type="button"
              onClick={handlePullAverageSales}
              className="w-full h-10 px-3.5 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span>Tarik Rata-Rata Kasir</span>
            </button>
          </div>
        </div>

        <div className="pt-3 border-t border-slate-100 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-2">
            <label className="block text-xs font-bold text-slate-600 mb-1">Proyeksi (Hari)</label>
            <input
              type="number"
              min={1}
              max={365}
              value={forecastDays}
              onChange={(e) => setForecastDays(Math.max(1, Number(e.target.value) || 1))}
              className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-[#105BFF] tabular-nums focus:outline-none focus:border-[#105BFF]"
            />
          </div>
          <div className="lg:col-span-2">
            <label className="block text-xs font-bold text-slate-600 mb-1">
              Buffer Cadangan (%)
            </label>
            <input
              type="number"
              min={0}
              max={200}
              value={bufferPct}
              onChange={(e) => setBufferPct(Math.max(0, Number(e.target.value) || 0))}
              className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
            />
          </div>
          <div className="lg:col-span-2">
            <label className="block text-xs font-bold text-slate-600 mb-1">Lead Time (Hari)</label>
            <input
              type="number"
              min={0}
              max={60}
              value={leadTimeDays}
              onChange={(e) => setLeadTimeDays(Math.max(0, Number(e.target.value) || 0))}
              className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
            />
          </div>
          <div className="lg:col-span-3">
            <label className="block text-xs font-bold text-slate-600 mb-1">Tanggal Order</label>
            <input
              type="date"
              value={orderDate}
              onChange={(e) => setOrderDate(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-900 tabular-nums focus:outline-none focus:border-[#105BFF]"
            />
          </div>
          <div className="col-span-2 sm:col-span-4 lg:col-span-3 flex items-center lg:justify-end h-10">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={roundUpAvg}
                onChange={(e) => setRoundUpAvg(e.target.checked)}
                className="w-4 h-4 accent-[#105BFF] rounded"
              />
              <span>Bulatkan porsi ke atas</span>
            </label>
          </div>
        </div>
      </section>

      {/* MAIN 12-COL WORKSPACE */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* LEFT COLUMN (4 cols) */}
        <div className="xl:col-span-4 space-y-4">
          {/* Rencana Porsi Harian */}
          <section className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Rencana Porsi Harian</h2>
                <p className="text-[11px] text-slate-500 tabular-nums">
                  {menuPlans.length} menu &bull; Cakupan {effectiveDays} hari
                </p>
              </div>
              <div className="flex items-center gap-1">
                <input
                  ref={planFileRef}
                  type="file"
                  accept=".xlsx"
                  onChange={handleImportPlanExcel}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => void downloadPlanTemplate()}
                  title="Unduh Template Rencana"
                  className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 flex items-center justify-center cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => planFileRef.current?.click()}
                  title="Import Rencana dari Excel"
                  className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 flex items-center justify-center cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                </button>
                {menuPlans.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setMenuPlans([])}
                    title="Kosongkan Rencana"
                    className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-red-50 text-slate-500 hover:text-red-600 flex items-center justify-center cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-12 gap-2">
              <select
                value={addMenuId}
                onChange={(e) => setAddMenuId(e.target.value)}
                className="col-span-7 h-10 px-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-[#105BFF]"
              >
                <option value="">Tambah menu manual...</option>
                {recipes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.nama} ({r.recipe.length} bahan)
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                value={addMenuQty}
                onChange={(e) => setAddMenuQty(e.target.value)}
                className="col-span-3 h-10 px-2 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold text-slate-900 text-center tabular-nums focus:outline-none focus:border-[#105BFF]"
              />
              <button
                type="button"
                disabled={!addMenuId}
                onClick={handleAddManualMenu}
                className="col-span-2 h-10 rounded-xl bg-blue-50 hover:bg-blue-100 disabled:opacity-40 text-[#105BFF] flex items-center justify-center cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            <div className="border border-slate-100 rounded-xl divide-y divide-slate-100 max-h-[360px] overflow-y-auto">
              {menuPlans.length === 0 ? (
                <div className="p-6 text-center space-y-1">
                  <p className="text-xs font-bold text-slate-700">Rencana porsi masih kosong</p>
                  <p className="text-[11px] text-slate-500">
                    Klik <strong>Tarik Rata-Rata Kasir</strong> atau pilih menu resep di atas.
                  </p>
                </div>
              ) : (
                menuPlans.map((plan) => (
                  <div
                    key={plan.productId}
                    className="px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-slate-50"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-slate-900 truncate">
                        {plan.productName}
                      </p>
                      <p className="text-[11px] text-slate-400 tabular-nums">
                        {plan.tenant} &bull; Total {formatNumber(plan.qty * effectiveDays, 0)} porsi
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <input
                        type="number"
                        min={0}
                        value={plan.qty}
                        onChange={(e) => {
                          const nextVal = Math.max(0, Number(e.target.value) || 0);
                          setMenuPlans((prev) =>
                            prev.map((m) =>
                              m.productId === plan.productId ? { ...m, qty: nextVal } : m
                            )
                          );
                        }}
                        className="w-16 h-8 px-2 rounded-lg bg-slate-50 border border-slate-200 text-xs font-bold text-slate-900 text-center tabular-nums focus:outline-none focus:border-[#105BFF]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setMenuPlans((prev) => prev.filter((m) => m.productId !== plan.productId))
                        }
                        className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>

          {/* Collapsible Belanja Rutin */}
          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <button
              type="button"
              onClick={() => setRoutineOpen((o) => !o)}
              className="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-slate-50 cursor-pointer"
            >
              <div>
                <h3 className="text-sm font-bold text-slate-900">Belanja Rutin &amp; Buffer Tetap</h3>
                <p className="text-[11px] text-slate-500 tabular-nums">
                  {routineRules.length} aturan rutin aktif
                </p>
              </div>
              {routineOpen ? (
                <ChevronUp className="w-4 h-4 text-slate-500" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500" />
              )}
            </button>

            {routineOpen && (
              <div className="p-4 border-t border-slate-100 space-y-3">
                <select
                  value={routineIngId}
                  onChange={(e) => setRoutineIngId(e.target.value)}
                  className="w-full h-9 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800"
                >
                  <option value="">Pilih bahan buffer rutin...</option>
                  {ingredients.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.nama} ({i.satuan_beli})
                    </option>
                  ))}
                </select>
                <div className="grid grid-cols-12 gap-2">
                  <div className="col-span-5">
                    <label className="block text-[10px] font-bold text-slate-500 mb-0.5">
                      Qty Beli
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={routineQty}
                      onChange={(e) => setRoutineQty(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold tabular-nums"
                    />
                  </div>
                  <div className="col-span-5">
                    <label className="block text-[10px] font-bold text-slate-500 mb-0.5">
                      Per (Hari)
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={routineInterval}
                      onChange={(e) => setRoutineInterval(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold tabular-nums"
                    />
                  </div>
                  <div className="col-span-2 flex items-end">
                    <button
                      type="button"
                      disabled={!routineIngId}
                      onClick={() => void handleCreateRoutine()}
                      className="w-full h-9 rounded-xl bg-[#105BFF] hover:bg-blue-700 disabled:opacity-40 text-white flex items-center justify-center cursor-pointer"
                    >
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {routineRules.length > 0 && (
                  <div className="divide-y divide-slate-100 border border-slate-100 rounded-xl">
                    {routineRules.map((rule) => {
                      const matchedIng = ingredients.find((i) => i.id === rule.ingId);
                      return (
                        <div
                          key={rule.id}
                          className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-slate-800 truncate">{rule.ingName}</p>
                            <p className="text-[11px] text-slate-500 tabular-nums">
                              +{rule.qty} {matchedIng?.satuan_beli || 'Pack'} / {rule.interval} hari
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void onDeleteRoutineRule(rule.id)}
                            className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Collapsible Riwayat Snapshot */}
          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <button
              type="button"
              onClick={() => setSnapshotsOpen((o) => !o)}
              className="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-slate-50 cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-[#105BFF]" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Riwayat Snapshot</h3>
                  <p className="text-[11px] text-slate-500 tabular-nums">
                    {snapshots.length} proyeksi terkunci
                  </p>
                </div>
              </div>
              {snapshotsOpen ? (
                <ChevronUp className="w-4 h-4 text-slate-500" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500" />
              )}
            </button>

            {snapshotsOpen && (
              <div className="p-3 border-t border-slate-100 space-y-2 max-h-[260px] overflow-y-auto">
                {snapshots.length === 0 ? (
                  <p className="text-xs text-slate-500 text-center py-4">
                    Belum ada snapshot proyeksi yang dikunci.
                  </p>
                ) : (
                  snapshots.map((snap) => (
                    <div
                      key={snap.id}
                      className="p-3 rounded-xl border border-slate-200 bg-slate-50 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#105BFF] tabular-nums">
                          {snap.code} &bull; {snap.horizonDays} Hari
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setForecastDays(snap.horizonDays);
                              setBufferPct(snap.bufferPct);
                              setLeadTimeDays(snap.leadTimeDays);
                              setExcludedDates(snap.excludedAnomalyDates || []);
                              setMenuPlans(snap.menuPlan || []);
                              onNotify(`Snapshot ${snap.code} dimuat kembali.`, 'success');
                            }}
                            className="px-2 py-1 rounded-lg bg-white border border-slate-200 hover:border-blue-300 text-[11px] font-bold text-slate-700 cursor-pointer"
                          >
                            Muat
                          </button>
                          <button
                            type="button"
                            onClick={() => void onDeleteSnapshot(snap.id)}
                            className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-500 tabular-nums">
                        {snap.createdAt} &bull; {snap.shortageItemCount} bahan beli &bull;{' '}
                        <strong className="text-slate-800">
                          {formatRupiah(snap.totalOrderCost)}
                        </strong>
                      </p>
                    </div>
                  ))
                )}
              </div>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN (8 cols) */}
        <div className="xl:col-span-8 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <p className="text-xs font-semibold text-slate-500">Menu Direncanakan</p>
              <p className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
                {menuPlans.length}
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                Cakupan {effectiveDays} hari &bull; Buffer +{bufferPct}%
              </p>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <p className="text-xs font-semibold text-slate-500">Bahan Perlu Dibeli</p>
              <p className="text-2xl font-bold text-amber-600 tabular-nums mt-1">
                {buyItems.length}
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                Dari {forecastResult.items.length} bahan terhitung
              </p>
            </div>
            <div className="bg-white border border-blue-200 bg-blue-50/40 rounded-2xl p-4">
              <p className="text-xs font-semibold text-[#105BFF]">Estimasi Total Belanja</p>
              <p className="text-xl sm:text-2xl font-bold text-slate-900 tabular-nums mt-1 truncate">
                {formatRupiah(forecastResult.totalOrderCost)}
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                Order tanggal {orderDate}
              </p>
            </div>
          </div>

          {hasUnitWarning && (
            <div className="px-4 py-3 rounded-2xl bg-amber-50 border border-amber-200 flex items-center gap-2.5 text-xs text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>
                Sebagian bahan memiliki rasio konversi satuan kecil. Periksa tab Database Bahan agar
                estimasi kemasan beli tetap presisi.
              </span>
            </div>
          )}

          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-100 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setShopFilter('kurang');
                      setShopPage(1);
                    }}
                    className={`h-9 px-3 rounded-xl text-xs font-bold border cursor-pointer ${
                      shopFilter === 'kurang'
                        ? 'bg-blue-50 border-[#105BFF] text-[#105BFF]'
                        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    Perlu Beli ({buyItems.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShopFilter('semua');
                      setShopPage(1);
                    }}
                    className={`h-9 px-3 rounded-xl text-xs font-bold border cursor-pointer ${
                      shopFilter === 'semua'
                        ? 'bg-blue-50 border-[#105BFF] text-[#105BFF]'
                        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    Semua Bahan ({forecastResult.items.length})
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      if (buyItems.length === 0) {
                        onNotify('Tidak ada bahan defisit untuk diekspor ke Excel.', 'warning');
                        return;
                      }
                      await exportForecastOrderExcel({
                        items: forecastResult.items,
                        menuPlans,
                        orderDate,
                        days: effectiveDays,
                      });
                      onNotify('Workbook Excel order belanja (.xlsx) berhasil disimpan.', 'success');
                    }}
                    className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Excel (.xlsx)</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (buyItems.length === 0) {
                        onNotify('Tidak ada bahan defisit untuk diekspor ke PDF.', 'warning');
                        return;
                      }
                      await exportForecastPdf({
                        items: buyItems,
                        orderDate,
                        forecastDays,
                        leadTimeDays,
                        bufferPct,
                        totalOrderCost: forecastResult.totalOrderCost,
                      });
                      onNotify('Laporan order belanja (.pdf) berhasil disimpan.', 'success');
                    }}
                    className="h-9 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileDown className="w-3.5 h-3.5 text-[#105BFF]" />
                    <span>PDF</span>
                  </button>
                  <button
                    type="button"
                    disabled={forecastResult.items.length === 0}
                    onClick={() => setLockModalOpen(true)}
                    className="h-9 px-3.5 rounded-xl bg-[#105BFF] hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Kunci Snapshot</span>
                  </button>
                </div>
              </div>

              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={shopQuery}
                  onChange={(e) => {
                    setShopQuery(e.target.value);
                    setShopPage(1);
                  }}
                  placeholder="Cari nama bahan, kode SKU, atau kategori..."
                  className="w-full h-10 pl-10 pr-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#105BFF]"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase text-slate-500">
                    <th className="py-3 px-4">Bahan &amp; Konversi</th>
                    <th className="py-3 px-3 text-right">Stok</th>
                    <th className="py-3 px-3 text-right">Kebutuhan</th>
                    <th className="py-3 px-3 text-right">Kurang Net</th>
                    <th className="py-3 px-3 text-right">Qty Beli</th>
                    <th className="py-3 px-4 text-right">Estimasi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {visibleShoppingItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 px-4 text-center text-slate-500">
                        {menuPlans.length === 0
                          ? 'Belum ada rencana menu. Tarik rata-rata penjualan kasir atau tambahkan menu di panel kiri.'
                          : 'Stok bahan baku saat ini mencukupi seluruh kebutuhan proyeksi.'}
                      </td>
                    </tr>
                  ) : (
                    paginatedShoppingItems.map((item) => (
                      <tr key={item.ingredientId} className="hover:bg-slate-50/80">
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-slate-900">{item.nama_bahan}</span>
                            {item.routine_packs > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-blue-50 text-[#105BFF] text-[10px] font-bold">
                                Rutin
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                            {item.kode} &bull; 1 {item.satuan_beli} ={' '}
                            {formatNumber(item.konversi, 0)} {item.stok_gudang_sat}
                          </p>
                        </td>
                        <td className="py-3 px-3 text-right tabular-nums text-slate-600 whitespace-nowrap">
                          {formatNumber(item.stok_gudang_val, 0)} {item.stok_gudang_sat}
                        </td>
                        <td className="py-3 px-3 text-right tabular-nums text-slate-700 whitespace-nowrap">
                          {formatNumber(item.total_pakai_val, 0)} {item.total_pakai_sat}
                        </td>
                        <td className="py-3 px-3 text-right tabular-nums font-bold text-amber-600 whitespace-nowrap">
                          {item.kurang_net_val > 0
                            ? `${formatNumber(item.kurang_net_val, 0)} ${item.kurang_net_sat}`
                            : 'Aman'}
                        </td>
                        <td className="py-3 px-3 text-right tabular-nums whitespace-nowrap">
                          {item.qty_beli > 0 ? (
                            <span className="px-2 py-1 rounded-lg bg-blue-50 text-[#105BFF] font-bold">
                              {item.qty_beli} {item.satuan_beli}
                            </span>
                          ) : (
                            <span className="text-slate-400">0</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right tabular-nums font-bold text-slate-900 whitespace-nowrap">
                          {item.biaya > 0 ? formatRupiah(item.biaya) : '-'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {visibleShoppingItems.length > SHOP_PAGE_SIZE && (
              <div className="px-4 py-3 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between text-xs">
                <span className="text-slate-500">
                  Hal {safeShopPage} / {shopTotalPages}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={safeShopPage <= 1}
                    onClick={() => setShopPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white font-semibold text-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    Sebelumnya
                  </button>
                  <button
                    type="button"
                    disabled={safeShopPage >= shopTotalPages}
                    onClick={() => setShopPage((p) => Math.min(shopTotalPages, p + 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white font-semibold text-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    Berikutnya
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Anomaly Modal */}
      {anomalyModalOpen && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setAnomalyModalOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl max-h-[82vh] flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900">Kecualikan Hari Anomali</h3>
                <p className="text-xs text-slate-500">
                  Centang tanggal promo/event agar tidak mendistorsi rata-rata harian.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAnomalyModalOpen(false)}
                className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto divide-y divide-slate-100 flex-1">
              {salesDatesSummary.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6">
                  Belum ada riwayat tanggal penjualan.
                </p>
              ) : (
                salesDatesSummary.map((d) => {
                  const checked = excludedDates.includes(d.date);
                  return (
                    <label
                      key={d.date}
                      className="py-2.5 flex items-center justify-between gap-3 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setExcludedDates((prev) =>
                              prev.includes(d.date)
                                ? prev.filter((x) => x !== d.date)
                                : [...prev, d.date]
                            )
                          }
                          className="w-4 h-4 accent-[#105BFF]"
                        />
                        <span className="text-xs font-bold text-slate-900 tabular-nums">
                          {d.date}
                        </span>
                      </div>
                      <span className="text-xs text-slate-500 tabular-nums">
                        {d.qty} porsi &bull; {formatRupiah(d.revenue)}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
            <div className="p-4 border-t border-slate-100 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setExcludedDates([])}
                className="h-9 px-3 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-600 cursor-pointer"
              >
                Reset
              </button>
              <button
                type="button"
                onClick={() => {
                  setAnomalyModalOpen(false);
                  handlePullAverageSales();
                }}
                className="h-9 px-4 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-xs font-bold cursor-pointer"
              >
                Terapkan &amp; Hitung Ulang
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lock Snapshot Modal */}
      {lockModalOpen && (
        <div
          className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setLockModalOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900">Kunci Snapshot Proyeksi</h3>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  Proyeksi {forecastDays} hari (+{leadTimeDays}H lead time) &bull; {buyItems.length}{' '}
                  bahan perlu dibeli
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLockModalOpen(false)}
                className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-between text-xs tabular-nums">
              <span className="font-bold text-[#105BFF]">Estimasi Belanja</span>
              <span className="text-base font-bold text-slate-900">
                {formatRupiah(forecastResult.totalOrderCost)}
              </span>
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer">
              <input
                type="checkbox"
                checked={deductStockOnLock}
                onChange={(e) => setDeductStockOnLock(e.target.checked)}
                className="w-4 h-4 mt-0.5 accent-[#105BFF]"
              />
              <span className="text-xs text-slate-700 leading-relaxed">
                Potong stok database bahan secara otomatis sesuai pemakaian proyeksi saat snapshot
                dikunci.
              </span>
            </label>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setLockModalOpen(false)}
                className="h-10 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-bold cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmLockSnapshot()}
                className="h-10 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-xs font-bold cursor-pointer"
              >
                Simpan &amp; Kunci
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
