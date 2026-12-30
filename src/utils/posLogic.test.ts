import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAtomicStockDelta,
  calculateCartTotals,
  computeProductSalesRanking,
  computeVoucherDiscount,
  evaluateBlackoutCheckoutGuard,
  filterAdminTransactions,
  generateCollisionFreeId,
  generateProductCsvTemplate,
  getEffectiveReceiptConfig,
  getLowStockProducts,
  hashBranchPassword,
  paginateItems,
  parseProductCsv,
  resolvePersistedApiUrl,
  validateStockForCartAddition,
  verifyBranchPassword,
} from './posLogic';
import type { CartItem, Product, StoreBranch, Transaction, Voucher } from '../types/pos';
import {
  buildProductExcelTemplateBytes,
  parseProductExcelBytes,
  parseSpreadsheetFile,
} from './veloSpreadsheet';
import { buildClonedVeloDataForTargetBranch } from '../services/veloFlowService';
import { createEmptyVeloFlowDataset } from './veloFlowEngine';

const sampleProducts: Product[] = [
  {
    id: 'P1',
    name: 'Kopi Susu',
    barcode: '8991001',
    category: 'Minuman',
    price: 20000,
    stock: 10,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  },
  {
    id: 'P2',
    name: 'Nasi Goreng',
    barcode: '8991002',
    category: 'Makanan',
    price: 25000,
    stock: null,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
  },
];

const sampleVouchers: Voucher[] = [
  { id: 'V1', code: 'DISC10', type: 'percent', amount: 10, description: 'Diskon 10%' },
  { id: 'V2', code: 'POT5K', type: 'nominal', amount: 5000, description: 'Potongan 5000' },
];

test('computeVoucherDiscount supports percent and nominal vouchers and caps at line gross', () => {
  assert.equal(computeVoucherDiscount(20000, 2, ['V1'], sampleVouchers), 4000);
  assert.equal(computeVoucherDiscount(20000, 1, ['V2'], sampleVouchers), 5000);
  assert.equal(computeVoucherDiscount(3000, 1, ['V2'], sampleVouchers), 3000);
});

test('calculateCartTotals computes subtotal, tax, service, and split bill accurately', () => {
  const cart: CartItem[] = [
    {
      productId: 'P1',
      name: 'Kopi Susu',
      price: 20000,
      category: 'Minuman',
      barcode: '8991001',
      qty: 2,
      orderType: 'dine-in',
      notes: '',
      voucherIds: ['V1'],
      voucher: 4000,
      splitSelected: true,
      splitCount: 1,
    },
    {
      productId: 'P2',
      name: 'Nasi Goreng',
      price: 25000,
      category: 'Makanan',
      barcode: '8991002',
      qty: 1,
      orderType: 'dine-in',
      notes: '',
      voucherIds: [],
      voucher: 0,
      splitSelected: false,
      splitCount: 0,
    },
  ];

  // Full cart: (40000 - 4000) + 25000 = 61000; tax 10% = 6100; service 5% = 3050; total = 70150
  const full = calculateCartTotals(cart, false, 10, 5);
  assert.equal(full.subtotal, 61000);
  assert.equal(full.tax, 6100);
  assert.equal(full.service, 3050);
  assert.equal(full.roundedTotal, 70150);

  // Split bill: 1 of 2 Kopi Susu = 18000; tax 10% = 1800; service 0 = 0; total = 19800
  const split = calculateCartTotals(cart, true, 10, 0);
  assert.equal(split.subtotal, 18000);
  assert.equal(split.roundedTotal, 19800);
});

test('generateCollisionFreeId embeds distinct terminal IDs for multi-cashier safety', () => {
  const fixedNow = new Date('2026-12-03T10:15:30Z');
  const idA = generateCollisionFreeId('TRX', 'KASIR-01', fixedNow);
  const idB = generateCollisionFreeId('TRX', 'KASIR-02', fixedNow);
  assert.ok(idA.startsWith('TRX-KASIR0-'));
  assert.ok(idB.startsWith('TRX-KASIR0-') || idB.startsWith('TRX-'));
  assert.notEqual(idA, idB);

  const idShortA = generateCollisionFreeId('TRX', 'K01', fixedNow);
  const idShortB = generateCollisionFreeId('TRX', 'K02', fixedNow);
  assert.ok(idShortA.includes('-K01-'));
  assert.ok(idShortB.includes('-K02-'));
});

test('applyAtomicStockDelta prevents race-condition double deduction (idempotency) and overselling', () => {
  const processed = new Set<string>();

  // Kasir 1 sells 2
  const r1 = applyAtomicStockDelta(
    sampleProducts,
    {
      opId: 'OP-SALE-1',
      mode: 'sale',
      items: [{ productId: 'P1', qty: 2 }, { productId: 'P2', qty: 1 }],
      note: 'Sale K01',
      cashier: 'Budi',
      terminalId: 'K01',
      branch: 'Pusat',
    },
    processed
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, false);
  assert.equal(r1.products[0].stock, 8);
  assert.equal(r1.products[0].version, 2);
  assert.equal(r1.products[1].stock, null); // unlimited untouched
  processed.add('OP-SALE-1');

  // Retried same OP-SALE-1 must NOT deduct again
  const retry = applyAtomicStockDelta(
    r1.products,
    {
      opId: 'OP-SALE-1',
      mode: 'sale',
      items: [{ productId: 'P1', qty: 2 }],
      note: 'Retry',
      cashier: 'Budi',
      terminalId: 'K01',
      branch: 'Pusat',
    },
    processed
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.products[0].stock, 8);

  // Admin scans camera barcode and adds +24 stock concurrently (delta-based, not blind overwrite!)
  const r2 = applyAtomicStockDelta(
    r1.products,
    {
      opId: 'OP-RESTOCK-1',
      mode: 'add',
      items: [{ productId: 'P1', qty: 24 }],
      note: 'Restock via kamera',
      cashier: 'Admin',
      terminalId: 'TAB-01',
      branch: 'Pusat',
    },
    processed
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.products[0].stock, 32); // 10 - 2 + 24 = 32
  assert.equal(r2.ledgerEntries[0].delta, 24);
  processed.add('OP-RESTOCK-1');

  // Kasir 2 tries to oversell 50 units -> rejected atomically with conflict info
  const oversell = applyAtomicStockDelta(
    r2.products,
    {
      opId: 'OP-SALE-OVERSELL',
      mode: 'sale',
      items: [{ productId: 'P1', qty: 50 }],
      note: 'Oversell',
      cashier: 'Siti',
      terminalId: 'K02',
      branch: 'Pusat',
    },
    processed
  );
  assert.equal(oversell.ok, false);
  assert.equal(oversell.conflicts.length, 1);
  assert.equal(oversell.conflicts[0].availableStock, 32);
  assert.equal(oversell.products[0].stock, 32);
});

test('validateStockForCartAddition enforces remaining stock limits', () => {
  assert.equal(validateStockForCartAddition(sampleProducts[0], 9, 1).ok, true);
  assert.equal(validateStockForCartAddition(sampleProducts[0], 10, 1).ok, false);
  assert.equal(validateStockForCartAddition(sampleProducts[1], 100, 1).ok, true);
});

test('CSV template round-trip and comma-separated fallback both parse cleanly', () => {
  const csv = generateProductCsvTemplate();
  const parsed = parseProductCsv(csv, []);
  assert.equal(parsed.imported.length, 3);
  assert.equal(parsed.imported[0].barcode, '8991002101015');
  assert.equal(parsed.imported[0].stock, 50);
  assert.equal(parsed.imported[1].stock, null);

  // Re-importing same barcodes skips duplicates
  const dup = parseProductCsv(csv, parsed.imported);
  assert.equal(dup.imported.length, 0);
  assert.equal(dup.skipped, 3);

  // Comma-delimited legacy order
  const legacyCsv = 'Nama,Barcode,Kategori,Harga,Stok\nTeh Tarik,8999999,Minuman,12000,15';
  const parsedLegacy = parseProductCsv(legacyCsv, []);
  assert.equal(parsedLegacy.imported.length, 1);
  assert.equal(parsedLegacy.imported[0].name, 'Teh Tarik');
  assert.equal(parsedLegacy.imported[0].barcode, '8999999');
  assert.equal(parsedLegacy.imported[0].stock, 15);
});

test('applyAtomicStockDelta supports switching a product to unlimited (null) stock', () => {
  const res = applyAtomicStockDelta(
    sampleProducts,
    {
      opId: 'OP-UNLIM-1',
      mode: 'unlimited',
      items: [{ productId: 'P1', qty: 0 }],
      note: 'Set unlimited',
      cashier: 'Admin',
      terminalId: 'ADMIN',
      branch: 'Pusat',
    },
    new Set()
  );
  assert.equal(res.ok, true);
  assert.equal(res.products[0].stock, null);
  assert.equal(res.ledgerEntries[0].newStock, null);
  assert.equal(res.ledgerEntries[0].delta, -10);
});

test('hashBranchPassword and verifyBranchPassword verify PBKDF2 v3 credentials safely without plaintext fallback', async () => {
  const { hash, salt } = await hashBranchPassword('RahasiaKuat#2026');
  assert.match(hash, /^v3\$pbkdf2-sha256\$100000\$[a-f0-9]{64}$/);
  assert.equal(salt.length, 32);
  assert.equal(await verifyBranchPassword('RahasiaKuat#2026', hash, salt), true);
  assert.equal(await verifyBranchPassword('salah', hash, salt), false);

  // Supports legacy v1 salted SHA-256 during transition
  const legacySalt = 'a1b2c3d4e5f60708';
  const legacyDigest = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${legacySalt}:KuatLama99`)))
  )
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  assert.equal(await verifyBranchPassword('KuatLama99', legacyDigest, legacySalt), true);
  assert.equal(await verifyBranchPassword('salah', legacyDigest, legacySalt), false);

  // Strictly rejects plaintext / default '1234' fallback
  assert.equal(await verifyBranchPassword('1234', '1234', '1234'), false);
  assert.equal(await verifyBranchPassword('1234', '1234', ''), false);
  assert.equal(await verifyBranchPassword('1234', '', ''), false);
});

test('getEffectiveReceiptConfig resolves branch-specific header/footer/logo or falls back to global', () => {
  const stores: StoreBranch[] = [
    {
      id: 's1',
      name: 'Pusat',
      address: 'Jl. A',
      receiptConfig: { header: 'Header Pusat', footer: 'Footer Pusat' },
    },
    {
      id: 's2',
      name: 'Cabang Selatan',
      address: 'Jl. B',
      receiptConfig: null,
    },
  ];
  const globalCfg = { header: 'Global Header', footer: 'Global Footer', logo: 'data:image/png;base64,abc' };
  const pusat = getEffectiveReceiptConfig(stores, 'Pusat', globalCfg);
  assert.equal(pusat.header, 'Header Pusat');
  assert.equal(pusat.footer, 'Footer Pusat');
  assert.equal(pusat.logo, 'data:image/png;base64,abc');

  const selatan = getEffectiveReceiptConfig(stores, 'Cabang Selatan', globalCfg);
  assert.equal(selatan.header, 'Global Header');
  assert.equal(selatan.footer, 'Global Footer');
});

test('reconcileAuthoritativeProducts treats Spreadsheet as absolute truth while preserving queued offline deltas', async () => {
  const { reconcileAuthoritativeProducts } = await import('./posLogic');
  const local: Product[] = [
    { id: 'P1', name: 'Kopi', barcode: '1', category: 'Minuman', price: 10000, stock: 8, storeId: 'all', version: 2, updatedAt: 100 },
    { id: 'P_DELETED', name: 'Lama', barcode: '2', category: 'Minuman', price: 5000, stock: 3, storeId: 'all', version: 1, updatedAt: 100 },
  ];
  const server: Product[] = [
    { id: 'P1', name: 'Kopi', barcode: '1', category: 'Minuman', price: 12000, stock: 5, storeId: 'all', version: 4, updatedAt: 200 },
    { id: 'P2', name: 'Teh', barcode: '3', category: 'Minuman', price: 8000, stock: 20, storeId: 'all', version: 1, updatedAt: 200 },
  ];

  // Clean queue: Spreadsheet wins 100%, deleted products pruned on fullSnapshot
  const cleanMerged = reconcileAuthoritativeProducts(local, server, { fullSnapshot: true, pendingOps: [] });
  assert.equal(cleanMerged.length, 2);
  assert.equal(cleanMerged.find((p) => p.id === 'P1')?.stock, 5);
  assert.equal(cleanMerged.find((p) => p.id === 'P1')?.price, 12000);
  assert.equal(cleanMerged.find((p) => p.id === 'P_DELETED'), undefined);

  // With un-uploaded offline transaction + duplicated product delta from same opId: applies delta ONCE on top of Sheet stock
  const withPending = reconcileAuthoritativeProducts(local, server, {
    fullSnapshot: true,
    pendingOps: [
      { opId: 'OP-1', type: 'transaction', action: 'create', stockDeltas: [{ productId: 'P1', delta: -2 }] },
      { opId: 'OP-1-PRD-P1', type: 'product', action: 'update', stockMode: 'sale', stockDelta: -2, data: { id: 'P1' } },
      { opId: 'OP-2', type: 'product', action: 'create', data: { id: 'P_OFFLINE', name: 'Baru Offline', barcode: '9', category: 'Umum', price: 9000, stock: 10, storeId: 'all', version: 1, updatedAt: 300 } },
    ],
  });
  assert.equal(withPending.find((p) => p.id === 'P1')?.stock, 3); // Sheet 5 - 2 = 3 (not 1!)
  assert.equal(withPending.find((p) => p.id === 'P_OFFLINE')?.name, 'Baru Offline');
});

test('App ships without mock products, customers, vouchers, or extra mock branches', async () => {
  const { DEFAULT_PRODUCTS, DEFAULT_VOUCHERS, DEFAULT_CUSTOMERS, DEFAULT_STORES } = await import('./posLogic');
  assert.equal(DEFAULT_PRODUCTS.length, 0);
  assert.equal(DEFAULT_VOUCHERS.length, 0);
  assert.equal(DEFAULT_CUSTOMERS.length, 0);
  assert.equal(DEFAULT_STORES.length, 1);
  assert.equal(DEFAULT_STORES[0].id, 'store_pusat');
});

test('resolvePersistedApiUrl preserves cleared empty URL and custom replacement after reload', () => {
  const defaultUrl = 'https://script.google.com/macros/s/DEFAULT/exec';
  // Admin never saved anything -> fallback to defaultUrl
  assert.equal(resolvePersistedApiUrl(null, null, undefined, defaultUrl), defaultUrl);
  // Admin explicitly cleared URL and pressed Simpan -> empty string MUST stay empty!
  assert.equal(resolvePersistedApiUrl('', { configured: true, url: '' }, undefined, defaultUrl), '');
  // IndexedDB backup restores cleared URL if localStorage was wiped
  assert.equal(resolvePersistedApiUrl(null, { configured: true, url: '' }, undefined, defaultUrl), '');
  // Admin replaced URL with a custom endpoint
  const custom = 'https://script.google.com/macros/s/CUSTOM/exec';
  assert.equal(resolvePersistedApiUrl(custom, null, undefined, defaultUrl), custom);
});

test('computeProductSalesRanking sorts sold products from highest qty to lowest qty', () => {
  const trxs: Array<Partial<Transaction>> = [
    {
      id: 'T1',
      status: 'completed',
      items: [
        { productId: '1', name: 'Es Teh', price: 5000, category: 'Minuman', barcode: '', qty: 2, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 },
        { productId: '2', name: 'Kopi Susu', price: 18000, category: 'Minuman', barcode: '', qty: 7, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 },
      ],
    },
    {
      id: 'T2',
      status: 'completed',
      items: [
        { productId: '3', name: 'Nasi Goreng', price: 25000, category: 'Makanan', barcode: '', qty: 4, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 1000, splitSelected: false, splitCount: 0 },
        { productId: '2', name: 'Kopi Susu', price: 18000, category: 'Minuman', barcode: '', qty: 3, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 },
      ],
    },
  ];
  const ranked = computeProductSalesRanking(trxs, 2);
  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].name, 'Kopi Susu');
  assert.equal(ranked[0].qty, 10);
  assert.equal(ranked[1].name, 'Nasi Goreng');
  assert.equal(ranked[1].qty, 4);
  assert.equal(ranked[1].revenue, 99000);
  assert.equal(ranked[2].name, 'Es Teh');
  assert.equal(ranked[2].qty, 2);
});

test('getLowStockProducts + paginateItems returns sorted low-stock list and accurate pagination', () => {
  const stores: StoreBranch[] = [
    { id: 'store_pusat', name: 'Pusat', address: '' },
    { id: 'store_2', name: 'Cabang 2', address: '' },
  ];
  const products: Product[] = [
    { id: '1', name: 'Zebra Snack', barcode: '01', category: 'Cemilan', price: 5000, stock: 3, storeId: 'all', version: 1, updatedAt: 1 },
    { id: '2', name: 'Alpha Kopi', barcode: '02', category: 'Minuman', price: 10000, stock: 0, storeId: 'store_pusat', version: 1, updatedAt: 1 },
    { id: '3', name: 'Beta Teh', barcode: '03', category: 'Minuman', price: 8000, stock: 2, storeId: 'store_2', version: 1, updatedAt: 1 },
    { id: '4', name: 'Unlimited Air', barcode: '04', category: 'Minuman', price: 3000, stock: null, storeId: 'all', version: 1, updatedAt: 1 },
    { id: '5', name: 'Aman Roti', barcode: '05', category: 'Makanan', price: 12000, stock: 10, storeId: 'all', version: 1, updatedAt: 1 },
    { id: '6', name: 'Charlie Mie', barcode: '06', category: 'Makanan', price: 15000, stock: 1, storeId: 'all', version: 1, updatedAt: 1 },
    { id: '7', name: 'Delta Susu', barcode: '07', category: 'Minuman', price: 9000, stock: 4, storeId: 'all', version: 1, updatedAt: 1 },
    { id: '8', name: 'Echo Jus', barcode: '08', category: 'Minuman', price: 11000, stock: 0, storeId: 'all', version: 1, updatedAt: 1 },
  ];

  const allLow = getLowStockProducts(products, stores, 'all', 5, 'all');
  assert.equal(allLow.outOfStockCount, 2);
  assert.equal(allLow.criticalCount, 4);
  assert.equal(allLow.totalLowCount, 6);
  // Sorted stock 0 first (Alpha Kopi, Echo Jus), then 1..4
  assert.equal(allLow.items[0].name, 'Alpha Kopi');
  assert.equal(allLow.items[1].name, 'Echo Jus');
  assert.equal(allLow.items[2].stock, 1);

  const page1 = paginateItems(allLow.items, 1, 5);
  assert.equal(page1.items.length, 5);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.startIndex, 1);
  assert.equal(page1.endIndex, 5);

  const page2 = paginateItems(allLow.items, 2, 5);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].name, 'Delta Susu');
  assert.equal(page2.startIndex, 6);
  assert.equal(page2.endIndex, 6);
});

test('filterAdminTransactions returns ALL transactions by default when dates are blank', () => {
  const stores: StoreBranch[] = [
    { id: 'store_pusat', name: 'Pusat', address: '' },
    { id: 'store_2', name: 'Cabang 2', address: '' },
  ];
  const trxs: Array<Partial<Transaction>> = [
    { id: 'OLD', date: '2026-10-01T10:00:00.000Z', branch: 'Cabang 2', storeId: 'store_2', total: 15000, status: 'completed' },
    { id: 'NEW', date: '2026-12-04T08:00:00.000Z', branch: 'Pusat', storeId: 'store_pusat', total: 25000, status: 'completed' },
  ];

  const all = filterAdminTransactions(trxs, stores, {});
  assert.equal(all.length, 2);
  assert.equal(all[0].id, 'NEW');
  assert.equal(all[1].id, 'OLD');

  const branchOnly = filterAdminTransactions(trxs, stores, { storeId: 'store_2' });
  assert.equal(branchOnly.length, 1);
  assert.equal(branchOnly[0].id, 'OLD');
});

test('isTransientNetworkError detects Failed to fetch, AbortError, and network dropouts', async () => {
  const { isTransientNetworkError } = await import('./posLogic');
  assert.equal(isTransientNetworkError(new TypeError('Failed to fetch')), true);
  assert.equal(isTransientNetworkError(new TypeError('Load failed')), true);
  assert.equal(isTransientNetworkError(new DOMException('The user aborted a request.', 'AbortError')), true);
  assert.equal(isTransientNetworkError(new Error('NetworkError when attempting to fetch resource.')), true);
  assert.equal(isTransientNetworkError(new Error('Invalid JSON schema')), false);
});

test('parseAppsScriptJson safely handles valid JSON, empty body, and HTML error pages', async () => {
  const { parseAppsScriptJson } = await import('./posLogic');
  const valid = parseAppsScriptJson<{ count: number }>('{"success":true,"data":{"count":3}}', 200, true);
  assert.equal(valid.success, true);
  assert.equal(valid.data?.count, 3);

  const htmlErr = parseAppsScriptJson('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', 502, false);
  assert.equal(htmlErr.success, false);
  assert.equal(htmlErr.isNetworkOrGatewayError, true);

  const emptyErr = parseAppsScriptJson('', 503, false);
  assert.equal(emptyErr.success, false);
  assert.equal(emptyErr.isNetworkOrGatewayError, true);
});

test('computeSyncBackoffMs scales exponentially and caps at 2 minutes', async () => {
  const { computeSyncBackoffMs } = await import('./posLogic');
  assert.equal(computeSyncBackoffMs(0), 0);
  assert.equal(computeSyncBackoffMs(1), 25000);
  assert.equal(computeSyncBackoffMs(2), 50000);
  assert.equal(computeSyncBackoffMs(3), 100000);
  assert.equal(computeSyncBackoffMs(5), 120000);
});

test('mergeAvailableCategories & parseStoredCategories merge custom and Spreadsheet product categories cleanly', async () => {
  const { mergeAvailableCategories, parseStoredCategories } = await import('./posLogic');
  assert.deepEqual(parseStoredCategories('["Sembako","ATK","Semua","atk"]'), ['Sembako', 'ATK']);

  const merged = mergeAvailableCategories(
    [
      { id: '1', name: 'Beras', category: 'Sembako' },
      { id: '2', name: 'Pulpen', category: 'ATK' },
      { id: '3', name: 'Kopi', category: 'Minuman' },
    ],
    ['Sembako', 'Elektronik']
  );
  assert.deepEqual(merged, ['Sembako', 'Elektronik', 'ATK', 'Minuman']);

  // Empty data falls back to sensible defaults when fallbackDefaults is enabled
  const emptyDefaults = mergeAvailableCategories([], [], { fallbackDefaults: true });
  assert.ok(emptyDefaults.includes('Makanan'));
  assert.ok(emptyDefaults.includes('Umum'));
});

test('renameCategoryInData and deleteCategoryFromData update categories and affected products cleanly', async () => {
  const { renameCategoryInData, deleteCategoryFromData } = await import('./posLogic');
  const prods: Product[] = [
    { id: 'P1', name: 'Beras 5kg', barcode: '1', category: 'Sembako', price: 70000, stock: 10, storeId: 'all', version: 1, updatedAt: 100 },
    { id: 'P2', name: 'Minyak 1L', barcode: '2', category: 'sembako', price: 18000, stock: 20, storeId: 'all', version: 1, updatedAt: 100 },
    { id: 'P3', name: 'Pulpen', barcode: '3', category: 'ATK', price: 3000, stock: 50, storeId: 'all', version: 1, updatedAt: 100 },
  ];

  const renamed = renameCategoryInData(prods, ['Sembako', 'ATK'], 'Sembako', 'Kebutuhan Pokok', 500);
  assert.equal(renamed.ok, true);
  assert.equal(renamed.updatedProducts.length, 2);
  assert.equal(renamed.products[0].category, 'Kebutuhan Pokok');
  assert.equal(renamed.products[1].category, 'Kebutuhan Pokok');
  assert.equal(renamed.products[2].category, 'ATK');
  assert.deepEqual(renamed.customCategories, ['Kebutuhan Pokok', 'ATK']);

  // Reject reserved name "Semua"
  const invalidRename = renameCategoryInData(prods, ['Sembako'], 'Sembako', 'Semua', 500);
  assert.equal(invalidRename.ok, false);

  // Deleting a category reassigns its products to Umum
  const deleted = deleteCategoryFromData(renamed.products, renamed.customCategories, 'Kebutuhan Pokok', 'Umum', 900);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.updatedProducts.length, 2);
  assert.equal(deleted.products[0].category, 'Umum');
  assert.equal(deleted.products[2].category, 'ATK');
  assert.deepEqual(deleted.customCategories, ['ATK', 'Umum']);
});

test('reconcileAuthoritativeProducts never double-restores cancelled stock during legacy GAS sync transition', async () => {
  const { reconcileAuthoritativeProducts } = await import('./posLogic');

  // Product started at 10, sold 2 -> server & local at 8, then cancelled offline -> local at 10
  const localAfterOfflineCancel: Product[] = [
    { id: 'P1', name: 'Kopi', barcode: '1', category: 'Minuman', price: 10000, stock: 10, storeId: 'all', version: 3, updatedAt: 300 },
  ];
  const pendingCancelOp = {
    opId: 'CANCEL-TRX-1',
    type: 'transaction',
    action: 'update',
    cancelOpKey: 'TRX-1:CANCEL_RESTORE',
    stockDeltas: [{ productId: 'P1', delta: 2, mode: 'cancel_restore' }],
    data: { id: 'TRX-1', status: 'cancelled' },
  };

  // Case A: Pull happens BEFORE cancel op uploaded (server still has stock=8 and TRX-1 status='completed')
  const beforeUploadPull = reconcileAuthoritativeProducts(
    localAfterOfflineCancel,
    [{ id: 'P1', name: 'Kopi', barcode: '1', category: 'Minuman', price: 10000, stock: 8, storeId: 'all', version: 2, updatedAt: 200 }],
    {
      fullSnapshot: true,
      pendingOps: [pendingCancelOp],
      serverTransactions: [{ id: 'TRX-1', status: 'completed' }],
    }
  );
  assert.equal(beforeUploadPull[0].stock, 10);

  // Case B: Server ALREADY processed cancel (server has stock=10 and TRX-1 status='cancelled'),
  // even if pendingCancelOp was still sitting in local pending_uploads due to dropped response!
  const afterServerAlreadyCancelled = reconcileAuthoritativeProducts(
    localAfterOfflineCancel,
    [{ id: 'P1', name: 'Kopi', barcode: '1', category: 'Minuman', price: 10000, stock: 10, storeId: 'all', version: 3, updatedAt: 350 }],
    {
      fullSnapshot: true,
      pendingOps: [pendingCancelOp],
      serverTransactions: [{ id: 'TRX-1', status: 'cancelled' }],
    }
  );
  assert.equal(afterServerAlreadyCancelled[0].stock, 10); // MUST stay 10, NEVER 12!

  // Case C: Pending op cleared after normal upload -> server has stock=10, pendingOps=[]
  const afterCleanUpload = reconcileAuthoritativeProducts(
    localAfterOfflineCancel,
    [{ id: 'P1', name: 'Kopi', barcode: '1', category: 'Minuman', price: 10000, stock: 10, storeId: 'all', version: 3, updatedAt: 350 }],
    {
      fullSnapshot: true,
      pendingOps: [],
      serverTransactions: [{ id: 'TRX-1', status: 'cancelled' }],
    }
  );
  assert.equal(afterCleanUpload[0].stock, 10);
});

test('computeVoucherDiscount handles multi-voucher stacking and caps total at line gross without negative totals', () => {
  const vouchers: Voucher[] = [
    { id: 'V1', code: 'DISC50', type: 'percent', amount: 50, description: 'Disc 50%' },
    { id: 'V2', code: 'POT15K', type: 'nominal', amount: 15000, description: 'Potongan 15rb' },
    { id: 'V3', code: 'DISC15', type: 'percent', amount: 15, description: 'Disc 15%' },
  ];
  // 2 * 10000 = 20000; 50% (10000) + 15000 = 25000 -> capped at 20000
  assert.equal(computeVoucherDiscount(10000, 2, ['V1', 'V2'], vouchers), 20000);
  // 1 * 15000 = 15000; 15% = 2250
  assert.equal(computeVoucherDiscount(15000, 1, ['V3'], vouchers), 2250);
  // Unknown voucher IDs ignored gracefully
  assert.equal(computeVoucherDiscount(10000, 1, ['UNKNOWN'], vouchers), 0);
});

test('evaluateBlackoutCheckoutGuard enforces single primary cashier during offline blackout while allowing single-cashier offline mode', () => {
  // Skema 1 (Online): both primary and secondary cashiers can transact
  assert.equal(
    evaluateBlackoutCheckoutGuard({
      isOnline: true,
      localDeviceId: 'DEV-KASIR-2',
      primaryBlackoutDeviceId: 'DEV-KASIR-1',
      primaryBlackoutDeviceLabel: 'K01 (Kasir 1)',
    }).allowed,
    true
  );

  // Skema 1 (Offline / Blackout): Kasir 1 (Primary) is allowed
  const kasir1Offline = evaluateBlackoutCheckoutGuard({
    isOnline: false,
    localDeviceId: 'DEV-KASIR-1',
    primaryBlackoutDeviceId: 'DEV-KASIR-1',
    primaryBlackoutDeviceLabel: 'K01 (Kasir 1)',
  });
  assert.equal(kasir1Offline.allowed, true);
  assert.equal(kasir1Offline.isBlackout, true);
  assert.equal(kasir1Offline.isPrimaryDevice, true);

  // Skema 1 (Offline / Blackout): Kasir 2 (Secondary) is blocked
  const kasir2Offline = evaluateBlackoutCheckoutGuard({
    isOnline: false,
    localDeviceId: 'DEV-KASIR-2',
    primaryBlackoutDeviceId: 'DEV-KASIR-1',
    primaryBlackoutDeviceLabel: 'K01 (Kasir 1)',
  });
  assert.equal(kasir2Offline.allowed, false);
  assert.equal(kasir2Offline.isBlackout, true);
  assert.equal(kasir2Offline.isPrimaryDevice, false);
  assert.match(kasir2Offline.reason || '', /K01 \(Kasir 1\)/);

  // Skema 2 (1 cabang hanya 1 kasir / belum ada primaryBlackoutDeviceId): allowed offline
  const singleCashierOffline = evaluateBlackoutCheckoutGuard({
    isOnline: false,
    localDeviceId: 'DEV-SINGLE',
    primaryBlackoutDeviceId: undefined,
  });
  assert.equal(singleCashierOffline.allowed, true);
});

test('generateProductCsvTemplate includes Deskripsi and parseProductCsv supports both 7-column and legacy 6-column CSV', () => {
  const template = generateProductCsvTemplate();
  const lines = template.split('\n');
  assert.match(lines[0], /Deskripsi/);

  const parsedTemplate = parseProductCsv(template, []);
  assert.equal(parsedTemplate.skipped, 0);
  assert.equal(parsedTemplate.imported.length >= 1, true);
  assert.equal(typeof parsedTemplate.imported[0].description, 'string');
  assert.ok((parsedTemplate.imported[0].description || '').length > 0);

  const legacyCsv = [
    'Nama,Barcode,Kategori,Harga,Stok,Cabang',
    'Teh Tarik,8991234567890,Minuman,12000,15,all',
  ].join('\n');
  const parsedLegacy = parseProductCsv(legacyCsv, []);
  assert.equal(parsedLegacy.skipped, 0);
  assert.equal(parsedLegacy.imported.length, 1);
  assert.equal(parsedLegacy.imported[0].name, 'Teh Tarik');
  assert.equal(parsedLegacy.imported[0].description, '');
});

test('buildProductExcelTemplateBytes and parseProductExcelBytes round-trip .xlsx with Deskripsi and reject CSV', async () => {
  const xlsxBytes = buildProductExcelTemplateBytes();
  assert.equal(xlsxBytes[0], 0x50);
  assert.equal(xlsxBytes[1], 0x4b);

  const parsed = await parseProductExcelBytes(xlsxBytes, []);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.imported.length, 1);
  assert.equal(parsed.imported[0].name, 'Kopi Susu Gula Aren');
  assert.equal(parsed.imported[0].description, 'Cup 250ml, Dingin');
  assert.equal(parsed.imported[0].barcode, '8991234567890');
  assert.equal(parsed.imported[0].price, 18000);
  assert.equal(parsed.imported[0].stock, 25);

  const fakeCsvBytes = new TextEncoder().encode('Nama,Harga\nKopi,10000');
  await assert.rejects(() => parseProductExcelBytes(fakeCsvBytes, []), /Excel \(\.xlsx\)/);

  const fakeCsvFile = new File(['Nama,Harga\nKopi,10000'], 'produk.csv', { type: 'text/csv' });
  await assert.rejects(() => parseSpreadsheetFile(fakeCsvFile), /Excel \(\.xlsx\)/);
});

test('buildClonedVeloDataForTargetBranch clones ingredients & recipes to target branch without mutating source', () => {
  const base = createEmptyVeloFlowDataset(1000);
  const srcIng = {
    id: 'ing-src-1',
    kode: 'B01',
    tenant: 'CABANG A',
    nama: 'Susu UHT',
    kategori: 'Minuman & Susu',
    harga_beli: 20000,
    satuan_beli: 'Liter',
    konversi: 1000,
    satuan_pakai: 'Mililiter',
    stok: 5000,
  };
  const srcRec = {
    id: 'rec-src-1',
    tenant: 'CABANG A',
    nama: 'Kopi Susu',
    recipe: [{ id: 'ing-src-1', nama: 'Susu UHT', qty: 150, unit: 'Mililiter' }],
    additionalCosts: [],
    margin: 45,
    fixedPrice: 18000,
    linkedPosProductId: 'PRD-OLD-A',
  };
  base.ingredients.push(srcIng);
  base.recipes.push(srcRec);

  const res = buildClonedVeloDataForTargetBranch({
    existingDataset: base,
    pulledIngredients: [srcIng],
    pulledRecipes: [srcRec],
    targetBranchLabel: 'CABANG B',
    copyStock: false,
  });

  assert.equal(res.addedIngredients, 1);
  assert.equal(res.addedRecipes, 1);
  const clonedIng = res.nextDataset.ingredients.find((i) => i.tenant === 'CABANG B');
  const clonedRec = res.nextDataset.recipes.find((r) => r.tenant === 'CABANG B');
  assert.ok(clonedIng);
  assert.ok(clonedRec);
  assert.equal(clonedIng?.stok, 0);
  assert.notEqual(clonedIng?.id, srcIng.id);
  assert.equal(clonedRec?.recipe[0]?.id, clonedIng?.id);
  assert.equal(clonedRec?.linkedPosProductId, undefined);
});




