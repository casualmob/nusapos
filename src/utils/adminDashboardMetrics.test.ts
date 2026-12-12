import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAdminDashboardSnapshot } from './adminDashboardMetrics';
import type { StoredCustomer, StoredProduct, StoredTransaction } from '../db/types';
import type { StoreBranch } from '../types/pos';

const sampleStores: StoreBranch[] = [
  { id: 'store_pusat', branch_id: 'store_pusat', name: 'Pusat', address: 'Jl. Merdeka 1', active: true },
  { id: 'store_selatan', branch_id: 'store_selatan', name: 'Selatan', address: 'Jl. Selatan 2', active: true },
];

const sampleProducts: StoredProduct[] = [
  {
    id: 'P1',
    name: 'Kopi Susu',
    barcode: '8991',
    category: 'Minuman',
    price: 20000,
    stock: 25,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
    ...({ costPrice: 8000 } as Record<string, unknown>),
  },
  {
    id: 'P2',
    name: 'Croissant',
    barcode: '8992',
    category: 'Makanan',
    price: 25000,
    stock: 3, // low stock (<= 5)
    storeId: 'store_pusat',
    version: 1,
    updatedAt: 1000,
    ...({ costPrice: 12000 } as Record<string, unknown>),
  },
  {
    id: 'P3',
    name: 'Tumbler',
    barcode: '8993',
    category: 'Merchandise',
    price: 50000,
    stock: 10,
    storeId: 'store_pusat',
    version: 1,
    updatedAt: 1000,
    ...({ costPrice: 20000 } as Record<string, unknown>),
  },
];

const sampleCustomers: StoredCustomer[] = [
  { id: 'C1', name: 'Budi', phone: '0812', email: '', address: '' },
  { id: 'C2', name: 'Siti', phone: '0813', email: '', address: '' },
];

function makeTx(partial: Partial<StoredTransaction> & { id: string; date: string; total: number }): StoredTransaction {
  return {
    idempotencyKey: `IDEMP-${partial.id}`,
    items: [],
    subtotal: partial.total,
    tax: 0,
    service: 0,
    taxRate: 0,
    serviceRate: 0,
    payAmount: partial.total,
    change: 0,
    method: 'cash',
    customer: 'Guest',
    cashier: 'Kasir 1',
    terminalId: 'K01',
    shiftId: null,
    branch: 'Pusat',
    storeId: 'store_pusat',
    branch_id: 'store_pusat',
    status: 'completed',
    synced: false,
    ...partial,
  };
}

test('DASH-01: Computes revenue, period-over-period delta, profit margin, payment breakdown, category breakdown, and stock health', () => {
  const transactions: StoredTransaction[] = [
    // Previous period (Dec 8)
    makeTx({
      id: 'TRX-PREV-1',
      date: '2026-12-08T10:00:00',
      total: 40000,
      method: 'cash',
      items: [{ productId: 'P1', id: 'P1', name: 'Kopi Susu', category: 'Minuman', price: 20000, qty: 2 } as never],
    }),
    // Current period (Dec 10 - Dec 11)
    makeTx({
      id: 'TRX-CUR-1',
      date: '2026-12-10T09:30:00',
      total: 60000,
      method: 'qris',
      items: [{ productId: 'P1', id: 'P1', name: 'Kopi Susu', category: 'Minuman', price: 20000, qty: 3 } as never],
    }),
    makeTx({
      id: 'TRX-CUR-2',
      date: '2026-12-11T14:15:00',
      total: 25000,
      method: 'cash',
      items: [{ productId: 'P2', id: 'P2', name: 'Croissant', category: 'Makanan', price: 25000, qty: 1 } as never],
    }),
    // Pending cancel should be counted in pendingCancelCount but excluded from completed revenue
    makeTx({
      id: 'TRX-PEND-1',
      date: '2026-12-11T15:00:00',
      total: 99000,
      method: 'transfer',
      status: 'pending_cancel',
    }),
    // Different branch should be excluded when filtering store_pusat
    makeTx({
      id: 'TRX-SEL-1',
      date: '2026-12-11T16:00:00',
      total: 50000,
      storeId: 'store_selatan',
      branch_id: 'store_selatan',
      branch: 'Selatan',
    }),
  ];

  const snap = buildAdminDashboardSnapshot({
    transactions,
    products: sampleProducts,
    stores: sampleStores,
    customers: sampleCustomers,
    dateStart: '2026-12-10',
    dateEnd: '2026-12-11',
    storeIdFilter: 'store_pusat',
  });

  assert.equal(snap.revenue, 85000);
  assert.equal(snap.prevRevenue, 40000);
  assert.equal(snap.revenueDeltaPct, 112.5);
  assert.equal(snap.txCount, 2);
  assert.equal(snap.avgOrderValue, 42500);
  assert.equal(snap.itemsSold, 4);
  // Cost = 3 * 8000 (24000) + 1 * 12000 (12000) = 36000 => Profit = 49000
  assert.equal(snap.estimatedProfit, 49000);
  assert.equal(snap.profitMarginPct, 58);
  assert.equal(snap.pendingCancelCount, 1);
  // QRIS = 60000 / 85000 => 71%
  assert.equal(snap.nonCashPct, 71);
  assert.equal(snap.totalProducts, 3);
  assert.equal(snap.totalCustomers, 2);
  assert.equal(snap.lowStock.totalLowCount, 1);
  assert.equal(snap.stockHealthPct, 67);
  assert.equal(snap.daySeries.length, 2);
  assert.equal(snap.categoryBreakdown[0].category, 'Minuman');
  assert.equal(snap.categoryBreakdown[0].revenue, 60000);
});

test('DASH-02: Single-day range builds 7-day rolling chart series and selectedIsoDate filters recentTransactions cleanly', () => {
  const transactions: StoredTransaction[] = [
    makeTx({ id: 'TRX-D1', date: '2026-12-09T10:00:00', total: 20000 }),
    makeTx({ id: 'TRX-D2', date: '2026-12-11T10:00:00', total: 45000 }),
  ];

  const snap = buildAdminDashboardSnapshot({
    transactions,
    products: sampleProducts,
    stores: sampleStores,
    dateStart: '2026-12-11',
    dateEnd: '2026-12-11',
    storeIdFilter: 'all',
    selectedIsoDate: '2026-12-09',
  });

  // Single-day filter expands bar chart series to 7-day trailing context ending on Dec 11
  assert.equal(snap.daySeries.length, 7);
  assert.equal(snap.daySeries[6].isoDate, '2026-12-11');
  assert.equal(snap.daySeries[6].revenue, 45000);
  assert.equal(snap.daySeries[4].isoDate, '2026-12-09');
  assert.equal(snap.daySeries[4].revenue, 20000);

  // Clicking bar for 2026-12-09 filters recentTransactions strictly to that day
  assert.equal(snap.recentTransactions.length, 1);
  assert.equal(snap.recentTransactions[0].id, 'TRX-D1');
});

test('DASH-03: Excludes tax and service from profit base, honors item costPrice snapshot, and reports negative profit on loss', () => {
  const transactions: StoredTransaction[] = [
    // Subtotal 100,000 + Tax 11,000 + Service 5,000 = Total 116,000.
    // Item snapshot costPrice = 60,000 (overrides product catalog costPrice = 8,000).
    // Net sales = 100,000 -> Profit = 40,000 (NOT 56,000).
    makeTx({
      id: 'TRX-TAX-1',
      date: '2026-12-11T10:00:00',
      subtotal: 100000,
      tax: 11000,
      service: 5000,
      total: 116000,
      items: [
        {
          productId: 'P1',
          id: 'P1',
          name: 'Kopi Susu',
          category: 'Minuman',
          price: 100000,
          costPrice: 60000,
          qty: 1,
        } as never,
      ],
    }),
  ];

  const snapWithTax = buildAdminDashboardSnapshot({
    transactions,
    products: sampleProducts,
    stores: sampleStores,
    dateStart: '2026-12-11',
    dateEnd: '2026-12-11',
    storeIdFilter: 'store_pusat',
  });

  assert.equal(snapWithTax.revenue, 116000);
  assert.equal(snapWithTax.estimatedProfit, 40000);
  assert.equal(snapWithTax.profitMarginPct, 40);

  // Heavy discount loss scenario: Net sales 10,000 vs HPP 15,000 => Profit -5,000 (-50%)
  const lossSnap = buildAdminDashboardSnapshot({
    transactions: [
      makeTx({
        id: 'TRX-LOSS-1',
        date: '2026-12-11T11:00:00',
        subtotal: 20000,
        tax: 0,
        service: 0,
        total: 10000,
        items: [
          {
            productId: 'P1',
            id: 'P1',
            name: 'Kopi Susu',
            category: 'Minuman',
            price: 20000,
            costPrice: 15000,
            qty: 1,
          } as never,
        ],
      }),
    ],
    products: sampleProducts,
    stores: sampleStores,
    dateStart: '2026-12-11',
    dateEnd: '2026-12-11',
    storeIdFilter: 'store_pusat',
  });

  assert.equal(lossSnap.estimatedProfit, -5000);
  assert.equal(lossSnap.profitMarginPct, -50);
});

