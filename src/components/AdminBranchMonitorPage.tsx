import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Cloud,
  FileSpreadsheet,
  FileText,
  RefreshCw,
  Search,
  Store,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { jsPDF } from 'jspdf';
import { applyPlugin } from 'jspdf-autotable';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { StoredTransaction } from '../db/types';
import type { GoogleDriveLinkState } from '../types/googleDrive';
import {
  getInMemoryGoogleAccessToken,
  signInWithGoogleDrive,
} from '../services/googleAuthService';
import {
  ensureNusaPosRootFolder,
  verifyGoogleDriveAccess,
} from '../services/googleDriveService';
import {
  getGoogleDriveLinkState,
  saveGoogleDriveLinkConnected,
} from '../services/googleAccountLinker';
import {
  fetchAllBranchMonitorSnapshotsFromDrive,
  type BranchMonitorEntry,
} from '../services/driveSyncQueueService';
import {
  aggregateBranchMonitorReport,
  buildBranchMonitorCsv,
  formatTransactionItemsSummary,
} from '../utils/branchMonitorReport';

applyPlugin(jsPDF);

interface AdminBranchMonitorPageProps {
  dbAdapter: DatabaseAdapter;
  onLinkStateChanged?: (state: GoogleDriveLinkState) => void;
  onSelectTransaction?: (tx: StoredTransaction) => void;
}

function formatRupiah(amount: number): string {
  return `Rp ${Math.round(Number(amount || 0)).toLocaleString('id-ID')}`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const AdminBranchMonitorPage: React.FC<AdminBranchMonitorPageProps> = ({
  dbAdapter,
  onLinkStateChanged,
  onSelectTransaction,
}) => {
  const [entries, setEntries] = useState<BranchMonitorEntry[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [linkState, setLinkState] = useState<GoogleDriveLinkState | null>(null);

  const hasActiveToken = Boolean(getInMemoryGoogleAccessToken());

  const loadFromDrive = useCallback(async () => {
    const token = getInMemoryGoogleAccessToken();
    if (!token) {
      setErrorMsg(
        'Sesi Google Drive belum aktif. Klik "Hubungkan Google Drive" terlebih dahulu untuk memuat laporan semua cabang.'
      );
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await fetchAllBranchMonitorSnapshotsFromDrive(token, 'admin', {
        paceDelayMs: 120,
      });
      setEntries(list);
      setLastFetchedAt(new Date().toISOString());
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Gagal memuat laporan cabang dari Google Drive.'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        await dbAdapter.open();
        const ls = await getGoogleDriveLinkState(dbAdapter);
        setLinkState(ls);
      } catch {
        // ignore startup read error
      }
      if (getInMemoryGoogleAccessToken()) {
        await loadFromDrive();
      }
    })();
  }, [dbAdapter, loadFromDrive]);

  const handleConnectGoogle = async () => {
    setConnecting(true);
    setErrorMsg(null);
    try {
      const res = await signInWithGoogleDrive({ selectAccount: true });
      await verifyGoogleDriveAccess(res.accessToken);
      const driveFolderId = await ensureNusaPosRootFolder(res.accessToken);
      await dbAdapter.open();
      const updated = await saveGoogleDriveLinkConnected(dbAdapter, res.profile, {
        driveFolderId,
        grantedScopes: res.grantedScopes,
      });
      setLinkState(updated);
      onLinkStateChanged?.(updated);
      await loadFromDrive();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal menghubungkan akun Google Drive.');
    } finally {
      setConnecting(false);
    }
  };

  const report = useMemo(
    () =>
      aggregateBranchMonitorReport(entries, {
        selectedBranchId,
        searchQuery,
      }),
    [entries, selectedBranchId, searchQuery]
  );

  const handleDownloadCsv = () => {
    if (report.filteredBranches.length === 0) return;
    const csv = buildBranchMonitorCsv(entries, { selectedBranchId, searchQuery });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const tag = selectedBranchId === 'all' ? 'Semua_Cabang' : selectedBranchId;
    a.download = `Laporan_Pantau_Cabang_${tag}_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadPdf = () => {
    if (report.filteredBranches.length === 0) return;
    const doc = new jsPDF({ orientation: 'landscape' });
    const selectedLabel =
      selectedBranchId === 'all'
        ? 'Semua Cabang'
        : report.filteredBranches[0]?.branchName ?? selectedBranchId;

    doc.setFontSize(14);
    doc.text(`Laporan Pantau Cabang (Google Drive) — ${selectedLabel}`, 14, 15);
    doc.setFontSize(9);
    doc.text(
      `Dicetak: ${new Date().toLocaleString('id-ID')}  |  Omzet Hari Ini: ${formatRupiah(report.todayRevenue)}  |  Total Akumulasi: ${formatRupiah(report.totalRevenue)} (${report.totalTransactions} trx)`,
      14,
      22
    );

    const branchRows = report.filteredBranches.map((b) => [
      b.branchName,
      b.cashierName,
      b.activeShift ? `Aktif (${b.activeShift.cashier})` : 'Tutup',
      formatRupiah(b.metrics.todayRevenue),
      String(b.metrics.todayTransactions),
      formatRupiah(b.metrics.totalRevenue),
      String(b.metrics.totalTransactions),
      `${b.metrics.lowStockCount}/${b.metrics.outOfStockCount}`,
      formatDateTime(b.syncedAt),
    ]);

    const autoTable = (doc as unknown as { autoTable: (cfg: unknown) => void }).autoTable;
    autoTable.call(doc, {
      head: [
        [
          'Cabang',
          'Kasir',
          'Shift',
          'Omzet Hari Ini',
          'Trx Hari Ini',
          'Total Omzet',
          'Total Trx',
          'Stok Tipis/Habis',
          'Sinkron Terakhir',
        ],
      ],
      body: branchRows,
      startY: 27,
      theme: 'grid',
      styles: { fontSize: 8 },
      headStyles: { fillColor: [37, 99, 235] },
    });

    if (report.transactions.length > 0) {
      const nextY =
        ((doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY ?? 60) +
        10;
      doc.setFontSize(11);
      doc.text(`Rincian Transaksi Terbaru (${report.transactions.length} data)`, 14, nextY);
      const txRows = report.transactions.map(({ branchName, transaction: t }) => [
        formatDateTime(t.date),
        t.id,
        branchName,
        t.customer || 'Guest',
        formatTransactionItemsSummary(t).slice(0, 60),
        String(t.method || 'cash').toUpperCase(),
        formatRupiah(t.total || 0),
        String(t.status || 'completed').toUpperCase(),
      ]);
      autoTable.call(doc, {
        head: [['Tanggal', 'ID', 'Cabang', 'Pelanggan', 'Pesanan', 'Metode', 'Total', 'Status']],
        body: txRows,
        startY: nextY + 4,
        theme: 'grid',
        styles: { fontSize: 7.5 },
        headStyles: { fillColor: [15, 23, 42] },
      });
    }

    const tag = selectedBranchId === 'all' ? 'Semua_Cabang' : selectedBranchId;
    doc.save(`Laporan_Pantau_Cabang_${tag}_${new Date().toISOString().slice(0, 10)}.pdf`);
  };

  return (
    <div className="space-y-6 mt-8 md:mt-0 pb-10">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <h3 className="text-xl md:text-2xl font-bold text-gray-800 flex items-center gap-2.5">
            <Cloud className="w-6 h-6 text-blue-600 shrink-0" />
            <span>Pantau Cabang via Google Drive</span>
          </h3>
          <p className="text-xs text-gray-500 mt-1">
            Laporan omzet, status shift, stok tipis, dan riwayat transaksi semua cabang dari folder{' '}
            <code className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 font-mono">
              NUSAPOS_Backups/branch_sync
            </code>
            {lastFetchedAt ? ` • Terakhir dimuat: ${formatDateTime(lastFetchedAt)}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 shrink-0">
          {!hasActiveToken ? (
            <button
              type="button"
              id="btn-branch-monitor-connect-google"
              disabled={connecting}
              onClick={() => void handleConnectGoogle()}
              className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm inline-flex items-center gap-2 cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              <Cloud className="w-4 h-4 shrink-0" />
              <span>{connecting ? 'Menghubungkan...' : 'Hubungkan Google Drive'}</span>
            </button>
          ) : (
            <button
              type="button"
              id="btn-branch-monitor-refresh"
              disabled={loading}
              onClick={() => void loadFromDrive()}
              className="px-4 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold shadow-sm inline-flex items-center gap-2 cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`w-4 h-4 shrink-0 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? 'Memuat Drive...' : 'Muat Data Cabang'}</span>
            </button>
          )}

          <button
            type="button"
            id="btn-branch-monitor-csv"
            disabled={report.filteredBranches.length === 0}
            onClick={handleDownloadCsv}
            className="px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-200 disabled:text-gray-400 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <FileSpreadsheet className="w-4 h-4 shrink-0" />
            <span>Download Excel</span>
          </button>

          <button
            type="button"
            id="btn-branch-monitor-pdf"
            disabled={report.filteredBranches.length === 0}
            onClick={handleDownloadPdf}
            className="px-3.5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-gray-200 disabled:text-gray-400 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <FileText className="w-4 h-4 shrink-0" />
            <span>Download PDF</span>
          </button>
        </div>
      </div>

      {/* Status / Error Banner */}
      {linkState?.googleEmail && (
        <div className="px-4 py-2.5 rounded-xl bg-blue-50 border border-blue-100 text-xs text-blue-900 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold">
            <CheckCircle2 className="w-4 h-4 text-blue-600 shrink-0" />
            <span>Akun Google Pemilik: {linkState.googleEmail}</span>
          </div>
          <span className="text-[11px] text-blue-700">
            {hasActiveToken ? 'Sesi Drive aktif' : 'Klik "Hubungkan Google Drive" untuk menyegarkan sesi'}
          </span>
        </div>
      )}

      {errorMsg && (
        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
          <div className="flex items-center justify-between text-xs font-bold text-gray-400 uppercase">
            <span>Omzet Hari Ini</span>
            <TrendingUp className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="text-2xl font-extrabold text-gray-900 mt-2">
            {formatRupiah(report.todayRevenue)}
          </div>
          <div className="text-xs text-gray-500 mt-1">{report.todayTransactions} transaksi hari ini</div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
          <div className="flex items-center justify-between text-xs font-bold text-gray-400 uppercase">
            <span>Total Akumulasi Omzet</span>
            <Wallet className="w-4 h-4 text-blue-500" />
          </div>
          <div className="text-2xl font-extrabold text-gray-900 mt-2">
            {formatRupiah(report.totalRevenue)}
          </div>
          <div className="text-xs text-gray-500 mt-1">{report.totalTransactions} total transaksi</div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
          <div className="flex items-center justify-between text-xs font-bold text-gray-400 uppercase">
            <span>Cabang Terpantau</span>
            <Store className="w-4 h-4 text-indigo-500" />
          </div>
          <div className="text-2xl font-extrabold text-gray-900 mt-2">
            {report.totalBranches} Cabang
          </div>
          <div className="text-xs text-gray-500 mt-1">
            {report.activeShiftsCount} cabang sedang buka shift
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
          <div className="flex items-center justify-between text-xs font-bold text-gray-400 uppercase">
            <span>Stok Tipis / Habis</span>
            <AlertTriangle className="w-4 h-4 text-amber-500" />
          </div>
          <div className="text-2xl font-extrabold text-gray-900 mt-2">
            {report.lowStockTotal} / {report.outOfStockTotal}
          </div>
          <div className="text-xs text-gray-500 mt-1">Item perlu restok di cabang</div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-xs flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Filter Cabang Drive"
            value={selectedBranchId}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            className="px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-700 outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="all">Semua Cabang ({entries.length})</option>
            {entries.map((b) => (
              <option key={b.branchId} value={b.branchId}>
                {b.branchName}
              </option>
            ))}
          </select>
        </div>

        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 text-gray-400 absolute left-3 top-2.5" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Cari ID transaksi, kasir, pelanggan, atau produk..."
            className="w-full pl-9 pr-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white"
          />
        </div>
      </div>

      {/* Branch Status Cards */}
      {report.filteredBranches.length === 0 ? (
        <div className="bg-white rounded-2xl border border-dashed border-gray-300 p-10 text-center">
          <Cloud className="w-10 h-10 text-gray-300 mx-auto mb-3" />
          <h4 className="font-bold text-gray-700 text-sm">Belum Ada Data Cabang dari Google Drive</h4>
          <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto leading-relaxed">
            Pastikan akun Google pemilik usaha sudah terhubung dan perangkat cabang sudah menyinkronkan data saat online, lalu klik tombol <strong>Muat Data Cabang</strong>.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {report.filteredBranches.map((entry) => {
            const isSelected = selectedBranchId === entry.branchId;
            return (
              <button
                key={entry.branchId}
                type="button"
                onClick={() =>
                  setSelectedBranchId((prev) => (prev === entry.branchId ? 'all' : entry.branchId))
                }
                className={`text-left bg-white p-5 rounded-2xl border transition cursor-pointer ${
                  isSelected
                    ? 'border-blue-500 ring-2 ring-blue-100 shadow-sm'
                    : 'border-gray-200 hover:border-blue-300 shadow-xs'
                }`}
              >
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div className="min-w-0">
                    <div className="font-bold text-gray-900 text-base truncate">
                      {entry.branchName}
                    </div>
                    <div className="text-[11px] text-gray-500 font-mono truncate">
                      ID: {entry.branchId} • {entry.cashierName}
                    </div>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0 border ${
                      entry.checksumValid
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-red-50 text-red-700 border-red-200'
                    }`}
                  >
                    {entry.checksumValid ? 'SHA-256 Valid' : 'Checksum Error'}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 mb-3">
                  <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                    <div className="text-[10px] font-semibold text-gray-500">Omzet Hari Ini</div>
                    <div className="text-sm font-extrabold text-gray-900 mt-0.5">
                      {formatRupiah(entry.metrics.todayRevenue)}
                    </div>
                    <div className="text-[10px] text-gray-400">
                      {entry.metrics.todayTransactions} trx
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                    <div className="text-[10px] font-semibold text-gray-500">Total Akumulasi</div>
                    <div className="text-sm font-extrabold text-gray-900 mt-0.5">
                      {formatRupiah(entry.metrics.totalRevenue)}
                    </div>
                    <div className="text-[10px] text-gray-400">
                      {entry.metrics.totalTransactions} total trx
                    </div>
                  </div>
                </div>

                <div className="text-xs space-y-1 text-gray-600">
                  <div>
                    Shift:{' '}
                    {entry.activeShift ? (
                      <span className="font-bold text-emerald-700">
                        Aktif ({entry.activeShift.cashier})
                      </span>
                    ) : (
                      <span className="text-gray-400 font-semibold">Tutup</span>
                    )}
                  </div>
                  <div>
                    Stok Tipis/Habis:{' '}
                    <span className="font-bold text-gray-800">
                      {entry.metrics.lowStockCount}/{entry.metrics.outOfStockCount}
                    </span>
                  </div>
                  <div className="text-[11px] text-gray-400 pt-1">
                    Sinkron terakhir: {formatDateTime(entry.syncedAt)}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Detailed Transactions Table across Drive Branches */}
      <div className="bg-white rounded-2xl border border-gray-200 shadow-xs overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-100 bg-gray-50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h4 className="font-bold text-gray-800 text-sm">
              Laporan Transaksi Cabang ({report.transactions.length} transaksi terbaru)
            </h4>
            <p className="text-[11px] text-gray-500">
              Klik baris transaksi untuk melihat rincian item pesanan, jumlah, harga &amp; metode pembayaran
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-gray-600 min-w-[760px]">
            <thead className="bg-gray-50 border-b border-gray-100 uppercase text-[11px] text-gray-500">
              <tr>
                <th className="px-4 py-3">Tanggal</th>
                <th className="px-4 py-3">ID Transaksi</th>
                <th className="px-4 py-3">Cabang</th>
                <th className="px-4 py-3">Ringkasan Pesanan</th>
                <th className="px-4 py-3">Metode</th>
                <th className="px-4 py-3 text-right">Total</th>
                <th className="px-4 py-3 text-center">Status</th>
                <th className="px-3 py-3 w-8"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {report.transactions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="p-8 text-center text-gray-400">
                    Belum ada transaksi cabang yang termuat dari Google Drive.
                  </td>
                </tr>
              ) : (
                report.transactions.map(({ branchName, transaction: tx }) => {
                  const statusStr = String(tx.status || 'completed');
                  const statusClass =
                    statusStr === 'cancelled'
                      ? 'bg-red-50 text-red-600'
                      : statusStr === 'pending_cancel'
                        ? 'bg-orange-50 text-orange-600'
                        : 'bg-emerald-50 text-emerald-700';
                  return (
                    <tr
                      key={`${branchName}_${tx.id}`}
                      onClick={() => onSelectTransaction?.({ ...tx, branch: tx.branch || branchName })}
                      className="hover:bg-blue-50/50 cursor-pointer transition-colors"
                    >
                      <td className="px-4 py-3 whitespace-nowrap">{formatDateTime(tx.date)}</td>
                      <td className="px-4 py-3 font-mono font-semibold text-blue-700">{tx.id}</td>
                      <td className="px-4 py-3 font-semibold text-gray-800">{branchName}</td>
                      <td className="px-4 py-3 max-w-xs truncate text-gray-600">
                        {formatTransactionItemsSummary(tx)}
                      </td>
                      <td className="px-4 py-3 uppercase font-bold text-gray-700">
                        {tx.method || 'cash'}
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-gray-900 whitespace-nowrap">
                        {formatRupiah(tx.total || 0)}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${statusClass}`}>
                          {statusStr.toUpperCase()}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-center text-gray-300">
                        <ChevronRight className="w-4 h-4" />
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
