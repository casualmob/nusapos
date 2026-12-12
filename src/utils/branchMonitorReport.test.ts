import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BranchMonitorEntry } from '../services/driveSyncQueueService';
import {
  aggregateBranchMonitorReport,
  buildBranchMonitorCsv,
  formatTransactionItemsSummary,
} from './branchMonitorReport';

const sampleEntries: BranchMonitorEntry[] = [
  {
    branchId: 'store_pusat',
    branchName: 'Pusat',
    syncedAt: '2026-12-11T10:00:00.000Z',
    lastTxDate: '2026-12-11T09:30:00.000Z',
    cashierName: 'Kasir Pusat',
    activeShift: { id: 'SH-1', cashier: 'Rina', startTime: '2026-12-11T08:00:00.000Z' },
    metrics: {
      totalTransactions: 10,
      todayTransactions: 2,
      totalRevenue: 250000,
      todayRevenue: 55000,
      pendingQueueCount: 0,
      productCount: 15,
      lowStockCount: 2,
      outOfStockCount: 1,
    },
    checksumValid: true,
    driveFileId: 'drv_1',
    staleMinutes: 5,
    recentTransactions: [
      {
        id: 'TRX-001',
        date: '2026-12-11T09:30:00.000Z',
        items: [
          {
            productId: 'P1',
            name: 'Produk A',
            price: 20000,
            category: 'Umum',
            barcode: '',
            qty: 2,
            orderType: 'dine-in',
            notes: '',
            voucherIds: [],
            voucher: 0,
            splitSelected: false,
            splitCount: 0,
          },
        ],
        subtotal: 40000,
        tax: 0,
        service: 0,
        taxRate: 0,
        serviceRate: 0,
        total: 40000,
        payAmount: 50000,
        change: 10000,
        method: 'cash',
        customer: 'Ani',
        cashier: 'Rina',
        terminalId: 'K01',
        shiftId: 'SH-1',
        branch: 'Pusat',
        storeId: 'store_pusat',
        branch_id: 'store_pusat',
        status: 'completed',
        synced: true,
        idempotencyKey: 'idem_trx_001',
      },
    ],
  },
  {
    branchId: 'store_barat',
    branchName: 'Cabang Barat',
    syncedAt: '2026-12-11T10:05:00.000Z',
    lastTxDate: '2026-12-11T09:50:00.000Z',
    cashierName: 'Kasir Barat',
    activeShift: null,
    metrics: {
      totalTransactions: 5,
      todayTransactions: 1,
      totalRevenue: 120000,
      todayRevenue: 30000,
      pendingQueueCount: 0,
      productCount: 12,
      lowStockCount: 1,
      outOfStockCount: 0,
    },
    checksumValid: true,
    driveFileId: 'drv_2',
    staleMinutes: 1,
    recentTransactions: [
      {
        id: 'TRX-002',
        date: '2026-12-11T09:50:00.000Z',
        items: [
          {
            productId: 'P2',
            name: 'Produk B',
            price: 30000,
            category: 'Umum',
            barcode: '',
            qty: 1,
            orderType: 'take-away',
            notes: '',
            voucherIds: [],
            voucher: 0,
            splitSelected: false,
            splitCount: 0,
          },
        ],
        subtotal: 30000,
        tax: 0,
        service: 0,
        taxRate: 0,
        serviceRate: 0,
        total: 30000,
        payAmount: 30000,
        change: 0,
        method: 'qris',
        customer: 'Budi',
        cashier: 'Dito',
        terminalId: 'K02',
        shiftId: null,
        branch: 'Cabang Barat',
        storeId: 'store_barat',
        branch_id: 'store_barat',
        status: 'completed',
        synced: true,
        idempotencyKey: 'idem_trx_002',
      },
    ],
  },
];

test('aggregateBranchMonitorReport combines KPIs across branches and sorts transactions newest-first', () => {
  const all = aggregateBranchMonitorReport(sampleEntries);
  assert.equal(all.totalBranches, 2);
  assert.equal(all.activeShiftsCount, 1);
  assert.equal(all.todayRevenue, 85000);
  assert.equal(all.totalRevenue, 370000);
  assert.equal(all.totalTransactions, 15);
  assert.equal(all.lowStockTotal, 3);
  assert.equal(all.outOfStockTotal, 1);
  assert.equal(all.transactions.length, 2);
  assert.equal(all.transactions[0].transaction.id, 'TRX-002');
  assert.equal(formatTransactionItemsSummary(all.transactions[1].transaction), '2x Produk A');

  const onlyPusat = aggregateBranchMonitorReport(sampleEntries, { selectedBranchId: 'store_pusat' });
  assert.equal(onlyPusat.totalBranches, 1);
  assert.equal(onlyPusat.transactions.length, 1);
  assert.equal(onlyPusat.transactions[0].transaction.id, 'TRX-001');

  const searchQris = aggregateBranchMonitorReport(sampleEntries, { searchQuery: 'qris' });
  assert.equal(searchQris.transactions.length, 1);
  assert.equal(searchQris.transactions[0].transaction.id, 'TRX-002');
});

test('buildBranchMonitorCsv exports branch summary and detailed transactions with UTF-8 BOM', () => {
  const csv = buildBranchMonitorCsv(sampleEntries);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /RINGKASAN OMZET PER CABANG/);
  assert.match(csv, /Cabang Barat/);
  assert.match(csv, /TRX-001/);
  assert.match(csv, /2x Produk A/);
  assert.match(csv, /QRIS/);
});

test('Cashier settings omits Backup & Google Drive while Admin has dedicated Pantau Cabang & Penyimpanan & Backup', () => {
  const markup = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosMarkup.html'),
    'utf8'
  );
  assert.doesNotMatch(markup, /id="btn-open-kasir-gdrive"/);
  assert.doesNotMatch(markup, /id="kasir-gdrive-email"/);
  assert.doesNotMatch(markup, /Storage &amp; API|Storage & API/);
  assert.match(markup, /id="tab-btn-branch_monitor"/);
  assert.match(markup, /Penyimpanan &amp; Backup/);
});

test('Onboarding modal is Google-first without username/restore buttons, owner enters Admin Mode first, and modal has no duplicate branch monitor', () => {
  const onboardingSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/OnboardingSetupModal.tsx'),
    'utf8'
  );
  assert.doesNotMatch(onboardingSrc, /Masuk dengan Username/);
  assert.doesNotMatch(onboardingSrc, /Pulihkan Akun/);
  assert.doesNotMatch(onboardingSrc, /onOpenRestoreFromDrive/);
  assert.match(onboardingSrc, /Daftar \/ Masuk dengan Google/);
  assert.match(onboardingSrc, /Selamat datang di Nusapos,/);
  assert.match(onboardingSrc, /lengkapi akun anda untuk mulai menggunakan/);
  assert.match(onboardingSrc, /Lengkapi data toko baru untuk akun ini\./);
  assert.match(onboardingSrc, /bg-blue-600 text-xs font-semibold text-white/);
  assert.match(onboardingSrc, /bg-gray-100 border border-gray-200 text-xs font-medium text-gray-700/);
  assert.match(onboardingSrc, /lastProcessedAuthRef/);
  assert.doesNotMatch(onboardingSrc, /Akun Google: \{driveEmail\}/);

  const engineSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/legacy/nusaPosEngine.js'),
    'utf8'
  );
  const completeMatch = engineSrc.match(/async completeOnboardingSession[\s\S]*?async enterPosBranchFromGoogle/);
  assert.ok(completeMatch && completeMatch[0].includes('this.showAdminMode()'));
  const enterMatch = engineSrc.match(/async enterPosBranchFromGoogle[\s\S]*?openRegisterFromLogin/);
  assert.ok(enterMatch && enterMatch[0].includes('this.showAdminMode()'));

  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/GoogleDriveCenterModal.tsx'),
    'utf8'
  );
  assert.doesNotMatch(modalSrc, /Pantau Semua Cabang via Google Drive/);
});
