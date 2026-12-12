import type { StoredCustomer, StoredProduct, StoredTransaction } from '../db/types';
import type { StoreBranch } from '../types/pos';
import { computeProductSalesRanking, getLowStockProducts, type ProductSalesRankItem } from './posLogic';

export type LowStockSummary = ReturnType<typeof getLowStockProducts>;

export interface DashboardDayPoint {
  isoDate: string;
  label: string;
  shortLabel: string;
  revenue: number;
  txCount: number;
  itemsSold: number;
}

export interface DashboardPaymentBreakdown {
  key: 'cash' | 'qris' | 'transfer' | 'edc' | 'gofood' | 'grab';
  label: string;
  amount: number;
  txCount: number;
  pct: number;
  colorHex: string;
  barClass: string;
}

export interface DashboardCategoryBreakdown {
  category: string;
  revenue: number;
  qty: number;
  pct: number;
  colorHex: string;
}

export interface DashboardRecentTransaction {
  id: string;
  date: string;
  total: number;
  method: string;
  customer: string;
  cashier: string;
  branch: string;
  itemCount: number;
  status: string;
}

export interface AdminDashboardSnapshot {
  revenue: number;
  prevRevenue: number;
  revenueDeltaPct: number | null;
  txCount: number;
  prevTxCount: number;
  txDeltaPct: number | null;
  avgOrderValue: number;
  itemsSold: number;
  estimatedProfit: number;
  profitMarginPct: number;
  completedRatePct: number;
  pendingCancelCount: number;
  nonCashPct: number;
  stockHealthPct: number;
  totalProducts: number;
  totalCustomers: number;
  lowStock: LowStockSummary;
  daySeries: DashboardDayPoint[];
  rankedProducts: ProductSalesRankItem[];
  paymentBreakdown: DashboardPaymentBreakdown[];
  categoryBreakdown: DashboardCategoryBreakdown[];
  recentTransactions: DashboardRecentTransaction[];
  filteredTransactions: StoredTransaction[];
}

const CATEGORY_COLORS = ['#105BFF', '#6366F1', '#14B8A6', '#F59E0B', '#94A3B8'];

const PAYMENT_META: Array<{
  key: DashboardPaymentBreakdown['key'];
  label: string;
  colorHex: string;
  barClass: string;
}> = [
  { key: 'cash', label: 'Tunai', colorHex: '#105BFF', barClass: 'bg-[#105BFF]' },
  { key: 'qris', label: 'QRIS', colorHex: '#10B981', barClass: 'bg-emerald-500' },
  { key: 'transfer', label: 'Transfer', colorHex: '#6366F1', barClass: 'bg-indigo-500' },
  { key: 'edc', label: 'EDC / Kartu', colorHex: '#8B5CF6', barClass: 'bg-violet-500' },
  { key: 'gofood', label: 'GoFood', colorHex: '#16A34A', barClass: 'bg-green-600' },
  { key: 'grab', label: 'GrabFood', colorHex: '#0D9488', barClass: 'bg-teal-600' },
];

function toLocalIsoDate(dateInput: Date | string): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizePaymentKey(rawMethod: unknown): DashboardPaymentBreakdown['key'] {
  const m = String(rawMethod || 'cash').toLowerCase();
  if (m.includes('grab')) return 'grab';
  if (m.includes('go')) return 'gofood';
  if (m === 'qris' || m.includes('qris')) return 'qris';
  if (m === 'transfer' || m.includes('tf') || m.includes('bank')) return 'transfer';
  if (m === 'edc' || m.includes('card') || m.includes('kartu') || m.includes('debit')) return 'edc';
  return 'cash';
}

function computeDeltaPct(current: number, previous: number): number | null {
  if (previous <= 0) {
    return current > 0 ? 100 : null;
  }
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export function buildAdminDashboardSnapshot(params: {
  transactions: StoredTransaction[];
  products: StoredProduct[];
  stores: StoreBranch[];
  customers?: StoredCustomer[];
  dateStart: string;
  dateEnd: string;
  storeIdFilter?: string;
  selectedIsoDate?: string | null;
}): AdminDashboardSnapshot {
  const storeIdFilter = params.storeIdFilter || 'all';
  const selectedStore = (params.stores || []).find((s) => s.id === storeIdFilter);
  const selectedStoreName = selectedStore ? selectedStore.name : '';

  const d1 = new Date(`${params.dateStart}T00:00:00`);
  const d2 = new Date(`${params.dateEnd}T23:59:59`);
  const validRange = !Number.isNaN(d1.getTime()) && !Number.isNaN(d2.getTime()) && d1 <= d2;
  const startMs = validRange ? d1.getTime() : Date.now() - 86400000;
  const endMs = validRange ? d2.getTime() : Date.now();
  const periodSpanMs = Math.max(86400000, endMs - startMs + 1000);
  const prevEndMs = startMs - 1000;
  const prevStartMs = prevEndMs - periodSpanMs;

  const matchesStore = (t: StoredTransaction): boolean =>
    storeIdFilter === 'all' ||
    t.storeId === storeIdFilter ||
    t.branch_id === storeIdFilter ||
    (!t.storeId && !t.branch_id && Boolean(selectedStoreName) && t.branch === selectedStoreName);

  const periodAllStatusTrx: StoredTransaction[] = [];
  const filteredTrx: StoredTransaction[] = [];
  const prevTrx: StoredTransaction[] = [];

  for (const t of params.transactions || []) {
    if (!matchesStore(t)) continue;
    const ts = new Date(t.date).getTime();
    if (Number.isNaN(ts)) continue;
    if (ts >= startMs && ts <= endMs) {
      periodAllStatusTrx.push(t);
      if (t.status === 'completed') {
        filteredTrx.push(t);
      }
    } else if (ts >= prevStartMs && ts <= prevEndMs && t.status === 'completed') {
      prevTrx.push(t);
    }
  }

  const productCostById = new Map<string, number>();
  const productCostByName = new Map<string, number>();
  const productCatByName = new Map<string, string>();
  for (const p of params.products || []) {
    const ext = p as StoredProduct & { costPrice?: number; buyPrice?: number };
    const cost = Number(ext.costPrice ?? ext.buyPrice ?? 0);
    if (p.id) productCostById.set(String(p.id), cost);
    if (p.name) {
      productCostByName.set(p.name.toLowerCase(), cost);
      productCatByName.set(p.name.toLowerCase(), p.category || 'Lainnya');
    }
  }

  let revenue = 0;
  let netRevenue = 0;
  let itemsSold = 0;
  let estimatedCost = 0;
  let nonCashRevenue = 0;

  const paymentTotals = new Map<DashboardPaymentBreakdown['key'], { amount: number; txCount: number }>();
  for (const pm of PAYMENT_META) paymentTotals.set(pm.key, { amount: 0, txCount: 0 });

  const categoryMap = new Map<string, { revenue: number; qty: number }>();
  const dayBuckets = new Map<string, { revenue: number; txCount: number; itemsSold: number }>();

  for (const t of filteredTrx) {
    const total = Number(t.total || 0);
    const txTax = Math.max(0, Number(t.tax || 0));
    const txService = Math.max(0, Number(t.service || 0));
    const txNetRevenue = Math.max(0, total - txTax - txService);
    revenue += total;
    netRevenue += txNetRevenue;

    const pKey = normalizePaymentKey(t.method);
    const pSlot = paymentTotals.get(pKey)!;
    pSlot.amount += total;
    pSlot.txCount += 1;
    if (pKey !== 'cash') nonCashRevenue += total;

    const iso = toLocalIsoDate(t.date);
    if (iso) {
      const b = dayBuckets.get(iso) || { revenue: 0, txCount: 0, itemsSold: 0 };
      b.revenue += total;
      b.txCount += 1;
      for (const it of t.items || []) {
        const qty = Number(it.qty || 0);
        b.itemsSold += qty;
      }
      dayBuckets.set(iso, b);
    }

    const txGrossItemsRev = (t.items || []).reduce(
      (sum, it) => sum + Number(it.price || 0) * Number(it.qty || 0),
      0
    );

    for (const it of t.items || []) {
      const qty = Number(it.qty || 0);
      const price = Number(it.price || 0);
      const lineRev = price * qty;
      itemsSold += qty;

      const extIt = it as { id?: string; costPrice?: number; buyPrice?: number };
      const snapshotCost = Number(extIt.costPrice ?? extIt.buyPrice ?? 0);
      const itemKey = String(it.productId || extIt.id || '');
      const unitCost =
        snapshotCost > 0
          ? snapshotCost
          : ((itemKey ? productCostById.get(itemKey) : undefined) ??
            productCostByName.get(String(it.name || '').toLowerCase()) ??
            0);

      if (unitCost > 0) {
        estimatedCost += unitCost * qty;
      } else {
        // Fallback 65% cost estimated from net line revenue (after discounts, excluding tax/service)
        const netLineRev =
          txGrossItemsRev > 0 ? (lineRev / txGrossItemsRev) * txNetRevenue : lineRev;
        estimatedCost += Math.round(netLineRev * 0.65);
      }

      const cat =
        it.category ||
        productCatByName.get(String(it.name || '').toLowerCase()) ||
        'Lainnya';
      const cSlot = categoryMap.get(cat) || { revenue: 0, qty: 0 };
      cSlot.revenue += lineRev;
      cSlot.qty += qty;
      categoryMap.set(cat, cSlot);
    }
  }

  const prevRevenue = prevTrx.reduce((sum, t) => sum + Number(t.total || 0), 0);
  const txCount = filteredTrx.length;
  const prevTxCount = prevTrx.length;
  const avgOrderValue = txCount > 0 ? Math.round(revenue / txCount) : 0;
  const estimatedProfit = Math.round(netRevenue - estimatedCost);
  const profitMarginPct = netRevenue > 0 ? Math.round((estimatedProfit / netRevenue) * 100) : 0;

  const pendingCancelCount = (params.transactions || []).filter(
    (t) => matchesStore(t) && t.status === 'pending_cancel'
  ).length;
  const completedRatePct =
    periodAllStatusTrx.length > 0
      ? Math.round((filteredTrx.length / periodAllStatusTrx.length) * 100)
      : 100;
  const nonCashPct = revenue > 0 ? Math.round((nonCashRevenue / revenue) * 100) : 0;

  // Build day series (minimum 7 days visual span when single day selected? No, honor selected range; if 1 day, show 7-day rolling window ending on dateEnd for chart richness? Actually show selected range if >= 2 days, else 7-day trailing ending on dateEnd!)
  const daySeries: DashboardDayPoint[] = [];
  const rangeDays = Math.max(1, Math.round((endMs - startMs + 1000) / 86400000));
  const seriesStart = new Date(d1);
  if (rangeDays === 1) {
    // Show 7-day rolling context in bar/trend chart ending on selected date
    seriesStart.setDate(seriesStart.getDate() - 6);
    // Also populate dayBuckets for trailing 6 days from all store-matched completed transactions
    for (const t of params.transactions || []) {
      if (!matchesStore(t) || t.status !== 'completed') continue;
      const ts = new Date(t.date).getTime();
      if (ts >= seriesStart.getTime() && ts < startMs) {
        const iso = toLocalIsoDate(t.date);
        if (iso) {
          const b = dayBuckets.get(iso) || { revenue: 0, txCount: 0, itemsSold: 0 };
          b.revenue += Number(t.total || 0);
          b.txCount += 1;
          b.itemsSold += (t.items || []).reduce((s, it) => s + Number(it.qty || 0), 0);
          dayBuckets.set(iso, b);
        }
      }
    }
  }

  const cursor = new Date(seriesStart);
  let safety = 0;
  while (cursor <= d2 && safety < 62) {
    safety++;
    const iso = toLocalIsoDate(cursor);
    const b = dayBuckets.get(iso) || { revenue: 0, txCount: 0, itemsSold: 0 };
    daySeries.push({
      isoDate: iso,
      label: cursor.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }),
      shortLabel:
        rangeDays <= 7
          ? cursor.toLocaleDateString('id-ID', { weekday: 'short' })
          : cursor.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }),
      revenue: b.revenue,
      txCount: b.txCount,
      itemsSold: b.itemsSold,
    });
    cursor.setDate(cursor.getDate() + 1);
  }

  const paymentBreakdown: DashboardPaymentBreakdown[] = PAYMENT_META.map((pm) => {
    const slot = paymentTotals.get(pm.key)!;
    return {
      key: pm.key,
      label: pm.label,
      amount: slot.amount,
      txCount: slot.txCount,
      pct: revenue > 0 ? Math.round((slot.amount / revenue) * 100) : 0,
      colorHex: pm.colorHex,
      barClass: pm.barClass,
    };
  });

  const sortedCategories = Array.from(categoryMap.entries()).sort((a, b) => b[1].revenue - a[1].revenue);
  const topFour = sortedCategories.slice(0, 4);
  const others = sortedCategories.slice(4);
  const totalCatRev = sortedCategories.reduce((sum, [, v]) => sum + v.revenue, 0);
  const categoryBreakdown: DashboardCategoryBreakdown[] = topFour.map(([cat, v], idx) => ({
    category: cat,
    revenue: v.revenue,
    qty: v.qty,
    pct: totalCatRev > 0 ? Math.round((v.revenue / totalCatRev) * 100) : 0,
    colorHex: CATEGORY_COLORS[idx % CATEGORY_COLORS.length],
  }));
  if (others.length > 0) {
    const otherRev = others.reduce((s, [, v]) => s + v.revenue, 0);
    const otherQty = others.reduce((s, [, v]) => s + v.qty, 0);
    categoryBreakdown.push({
      category: 'Lainnya',
      revenue: otherRev,
      qty: otherQty,
      pct: totalCatRev > 0 ? Math.round((otherRev / totalCatRev) * 100) : 0,
      colorHex: CATEGORY_COLORS[4],
    });
  }

  const lowStock = getLowStockProducts(
    params.products || [],
    params.stores || [],
    storeIdFilter,
    5,
    'all'
  );
  const scopedProducts = (params.products || []).filter(
    (p) => storeIdFilter === 'all' || !p.storeId || p.storeId === 'all' || p.storeId === storeIdFilter
  );
  const totalProducts = scopedProducts.length;
  const healthyCount = Math.max(0, totalProducts - lowStock.totalLowCount);
  const stockHealthPct = totalProducts > 0 ? Math.round((healthyCount / totalProducts) * 100) : 100;

  const rankedProducts = computeProductSalesRanking(filteredTrx, rangeDays);

  const selectedDateSource = params.selectedIsoDate
    ? (params.transactions || []).filter(
        (t) => matchesStore(t) && toLocalIsoDate(t.date) === params.selectedIsoDate
      )
    : filteredTrx;

  const recentTransactions: DashboardRecentTransaction[] = [...selectedDateSource]
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
    .slice(0, 6)
    .map((t) => ({
      id: t.id,
      date: t.date,
      total: Number(t.total || 0),
      method: String(t.method || 'cash').toUpperCase(),
      customer: t.customer || 'Pelanggan Umum',
      cashier: t.cashier || 'Kasir',
      branch: t.branch || 'Pusat',
      itemCount: (t.items || []).reduce((s, i) => s + Number(i.qty || 0), 0),
      status: t.status || 'completed',
    }));

  return {
    revenue,
    prevRevenue,
    revenueDeltaPct: computeDeltaPct(revenue, prevRevenue),
    txCount,
    prevTxCount,
    txDeltaPct: computeDeltaPct(txCount, prevTxCount),
    avgOrderValue,
    itemsSold,
    estimatedProfit,
    profitMarginPct,
    completedRatePct,
    pendingCancelCount,
    nonCashPct,
    stockHealthPct,
    totalProducts,
    totalCustomers: (params.customers || []).length,
    lowStock,
    daySeries,
    rankedProducts,
    paymentBreakdown,
    categoryBreakdown,
    recentTransactions,
    filteredTransactions: filteredTrx,
  };
}
