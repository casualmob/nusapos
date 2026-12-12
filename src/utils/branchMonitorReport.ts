import type { StoredTransaction } from '../db/types';
import type { BranchMonitorEntry } from '../services/driveSyncQueueService';

export interface MonitoredTransactionRow {
  branchId: string;
  branchName: string;
  transaction: StoredTransaction;
}

export interface BranchMonitorAggregate {
  filteredBranches: BranchMonitorEntry[];
  totalBranches: number;
  activeShiftsCount: number;
  todayRevenue: number;
  totalRevenue: number;
  todayTransactions: number;
  totalTransactions: number;
  lowStockTotal: number;
  outOfStockTotal: number;
  transactions: MonitoredTransactionRow[];
}

export function formatTransactionItemsSummary(tx: StoredTransaction): string {
  const items = Array.isArray(tx.items) ? tx.items : [];
  if (items.length === 0) return '-';
  return items.map((it) => `${Number(it.qty || 1)}x ${it.name || 'Produk'}`).join('; ');
}

export function aggregateBranchMonitorReport(
  entries: readonly BranchMonitorEntry[],
  options: {
    selectedBranchId?: string;
    searchQuery?: string;
  } = {}
): BranchMonitorAggregate {
  const selected = options.selectedBranchId && options.selectedBranchId !== 'all'
    ? options.selectedBranchId
    : 'all';
  const query = (options.searchQuery ?? '').trim().toLowerCase();

  const filteredBranches =
    selected === 'all'
      ? [...entries]
      : entries.filter((e) => e.branchId === selected);

  let activeShiftsCount = 0;
  let todayRevenue = 0;
  let totalRevenue = 0;
  let todayTransactions = 0;
  let totalTransactions = 0;
  let lowStockTotal = 0;
  let outOfStockTotal = 0;

  const transactions: MonitoredTransactionRow[] = [];

  for (const entry of filteredBranches) {
    if (entry.activeShift) activeShiftsCount++;
    todayRevenue += Number(entry.metrics?.todayRevenue || 0);
    totalRevenue += Number(entry.metrics?.totalRevenue || 0);
    todayTransactions += Number(entry.metrics?.todayTransactions || 0);
    totalTransactions += Number(entry.metrics?.totalTransactions || 0);
    lowStockTotal += Number(entry.metrics?.lowStockCount || 0);
    outOfStockTotal += Number(entry.metrics?.outOfStockCount || 0);

    const recent = Array.isArray(entry.recentTransactions) ? entry.recentTransactions : [];
    for (const tx of recent) {
      if (query) {
        const itemsText = formatTransactionItemsSummary(tx).toLowerCase();
        const hay = `${tx.id || ''} ${entry.branchName} ${tx.cashier || ''} ${tx.customer || ''} ${tx.method || ''} ${itemsText}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      transactions.push({
        branchId: entry.branchId,
        branchName: entry.branchName,
        transaction: tx,
      });
    }
  }

  transactions.sort((a, b) =>
    String(b.transaction.date || '').localeCompare(String(a.transaction.date || ''))
  );

  return {
    filteredBranches,
    totalBranches: filteredBranches.length,
    activeShiftsCount,
    todayRevenue,
    totalRevenue,
    todayTransactions,
    totalTransactions,
    lowStockTotal,
    outOfStockTotal,
    transactions,
  };
}

function escapeCsvCell(val: string | number | null | undefined): string {
  const s = String(val ?? '').replace(/"/g, '""');
  return `"${s}"`;
}

export function buildBranchMonitorCsv(
  entries: readonly BranchMonitorEntry[],
  options: {
    selectedBranchId?: string;
    searchQuery?: string;
  } = {}
): string {
  const agg = aggregateBranchMonitorReport(entries, options);
  const lines: string[] = [];

  // Section 1: Ringkasan Per Cabang
  lines.push('RINGKASAN OMZET PER CABANG (GOOGLE DRIVE)');
  lines.push(
    [
      'ID Cabang',
      'Nama Cabang',
      'Kasir',
      'Shift Aktif',
      'Omzet Hari Ini',
      'Transaksi Hari Ini',
      'Total Akumulasi Omzet',
      'Total Transaksi',
      'Stok Tipis',
      'Stok Habis',
      'Sinkron Terakhir',
      'Integritas SHA-256',
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  for (const b of agg.filteredBranches) {
    lines.push(
      [
        b.branchId,
        b.branchName,
        b.cashierName,
        b.activeShift ? `Aktif (${b.activeShift.cashier})` : 'Tutup',
        b.metrics.todayRevenue,
        b.metrics.todayTransactions,
        b.metrics.totalRevenue,
        b.metrics.totalTransactions,
        b.metrics.lowStockCount,
        b.metrics.outOfStockCount,
        b.syncedAt,
        b.checksumValid ? 'VALID' : 'TIDAK VALID',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  lines.push('');
  lines.push('RINCIAN TRANSAKSI TERBARU CABANG');
  lines.push(
    [
      'Tanggal',
      'ID Transaksi',
      'Cabang',
      'Kasir',
      'Pelanggan',
      'Item Pesanan',
      'Metode Pembayaran',
      'Subtotal',
      'Pajak',
      'Service',
      'Total',
      'Status',
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  for (const row of agg.transactions) {
    const t = row.transaction;
    lines.push(
      [
        t.date,
        t.id,
        row.branchName,
        t.cashier || '-',
        t.customer || 'Guest',
        formatTransactionItemsSummary(t),
        String(t.method || 'cash').toUpperCase(),
        t.subtotal ?? t.total ?? 0,
        t.tax ?? 0,
        t.service ?? 0,
        t.total ?? 0,
        String(t.status || 'completed').toUpperCase(),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  return `\uFEFF${lines.join('\r\n')}`;
}
