import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDBAdapter } from './IndexedDBAdapter';
import type {
  BranchInventoryRecord,
  BranchMigrationReport,
  StoreBranch,
} from '../types/pos';
import type {
  PendingUploadRecord,
  SettingRecord,
  StoredProduct,
  StoredTransaction,
} from './types';
import {
  buildBranchInventoryKey,
  ensureStorePermanentBranchId,
  generatePermanentBranchId,
  isCanonicalPermanentBranchId,
  matchesBranchIdentity,
  projectProductsForBranch,
  resolvePermanentBranchId,
  validateRegisteredBranchId,
} from '../utils/branchIdentity';
import {
  computeVoucherDiscount,
  filterAdminTransactions,
  reconcileBranchInventory,
} from '../utils/posLogic';

function createFreshAdapter(
  options: { dbName?: string; indexedDB?: IDBFactory } = {}
) {
  const idb = options.indexedDB || new IDBFactory();
  const dbName =
    options.dbName ||
    `nusapos_p27_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const adapter = new IndexedDBAdapter({ dbName, indexedDB: idb });
  return { adapter, idb, dbName };
}

function makeMasterProduct(overrides: Partial<StoredProduct> = {}): StoredProduct {
  return {
    id: 'PRD-SHARED',
    name: 'Kopi Susu Gula Aren',
    barcode: '8990001001',
    category: 'Minuman',
    price: 20000,
    stock: 20,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeBranchTx(
  branchId: string,
  branchName: string,
  overrides: Partial<StoredTransaction> = {}
): StoredTransaction {
  return {
    id: `TRX-${branchId}-001`,
    idempotencyKey: `OP-SALE-${branchId}-001`,
    opId: `OP-SALE-${branchId}-001`,
    terminalId: 'K01',
    date: '2026-12-10T10:00:00.000Z',
    items: [
      {
        productId: 'PRD-SHARED',
        name: 'Kopi Susu Gula Aren',
        price: 20000,
        category: 'Minuman',
        barcode: '8990001001',
        qty: 3,
        orderType: 'dine-in',
        notes: '',
        voucherIds: [],
        voucher: 0,
        splitSelected: false,
        splitCount: 0,
      },
    ],
    subtotal: 60000,
    tax: 0,
    service: 0,
    taxRate: 0,
    serviceRate: 0,
    total: 60000,
    payAmount: 60000,
    change: 0,
    method: 'cash',
    customer: 'Guest',
    cashier: `Kasir ${branchName}`,
    shiftId: 'SHIFT-1',
    branch: branchName,
    storeId: branchId,
    branch_id: branchId,
    status: 'completed',
    synced: false,
    ...overrides,
  };
}

async function seedTwoBranchesWithSharedProduct(adapter: IndexedDBAdapter) {
  const storeA: StoreBranch = {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'Kasir Pusat',
    active: true,
  };
  const storeB: StoreBranch = {
    id: 'store_selatan',
    branch_id: 'store_selatan',
    name: 'Cabang Selatan',
    address: 'Jl. Selatan 2',
    username: 'selatan',
    terminalId: 'K02',
    cashierName: 'Kasir Selatan',
    active: true,
  };

  await adapter.put('stores', storeA);
  await adapter.put('stores', storeB);
  await adapter.put('products', makeMasterProduct({ id: 'PRD-SHARED', stock: 0 }));
  await adapter.setBranchStock('store_pusat', 'PRD-SHARED', 20);
  await adapter.setBranchStock('store_selatan', 'PRD-SHARED', 50);

  return { storeA, storeB };
}

// ============================================================================
// TEST 1: Cabang A dan Cabang B punya produk sama dengan stok berbeda
// ============================================================================
test('P27-01: Branch A & Branch B hold the same master product with independent stocks', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  const stockA = await adapter.getBranchStock('store_pusat', 'PRD-SHARED');
  const stockB = await adapter.getBranchStock('store_selatan', 'PRD-SHARED');
  assert.equal(stockA?.quantity, 20);
  assert.equal(stockB?.quantity, 50);
  assert.equal(stockA?.id, buildBranchInventoryKey('store_pusat', 'PRD-SHARED'));
  assert.equal(stockB?.id, buildBranchInventoryKey('store_selatan', 'PRD-SHARED'));

  const productsForA = await adapter.getProductsForBranch('store_pusat');
  const productsForB = await adapter.getProductsForBranch('store_selatan');
  assert.equal(productsForA.find((p) => p.id === 'PRD-SHARED')?.stock, 20);
  assert.equal(productsForB.find((p) => p.id === 'PRD-SHARED')?.stock, 50);

  adapter.close();
});

// ============================================================================
// TEST 2: Penjualan di Cabang A hanya mengurangi stok Cabang A (Cabang B utuh)
// ============================================================================
test('P27-02: Sale and manual stock adjustment in Branch A never affect Branch B inventory', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  // Voucher-discounted checkout of 3 units in Branch A
  const discount = computeVoucherDiscount(20000, 3, ['v1'], [
    { id: 'v1', code: 'DISC10', type: 'percent', amount: 10, description: '10%' },
  ]);
  assert.equal(discount, 6000);

  const txA = makeBranchTx('store_pusat', 'Pusat', {
    subtotal: 54000,
    total: 54000,
    payAmount: 54000,
  });
  const saleRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-A-1',
    transaction: txA,
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 3 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });

  assert.equal(saleRes.ok, true);
  assert.equal(saleRes.branchId, 'store_pusat');
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 17);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  // Manual restock +5 in Branch A -> Branch A becomes 22, Branch B stays 50!
  const restockA = await adapter.commitStockMutationAtomic({
    opId: 'OP-RESTOCK-A-1',
    productId: 'PRD-SHARED',
    mode: 'add',
    qty: 5,
    note: 'Restock Pusat',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(restockA.ok, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 22);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  adapter.close();
});

// ============================================================================
// TEST 3: Pembatalan transaksi hanya memulihkan stok cabang asal transaksi
// ============================================================================
test('P27-03: Cancel approval restores stock ONLY to original transaction branch even when Admin views another branch', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  // Sale of 4 units in Branch A (20 -> 16)
  const txA = makeBranchTx('store_pusat', 'Pusat', {
    id: 'TRX-A-CANCEL',
    items: [
      {
        productId: 'PRD-SHARED',
        name: 'Kopi Susu Gula Aren',
        price: 20000,
        category: 'Minuman',
        barcode: '8990001001',
        qty: 4,
        orderType: 'dine-in',
        notes: '',
        voucherIds: [],
        voucher: 0,
        splitSelected: false,
        splitCount: 0,
      },
    ],
  });
  await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-A-CANCEL',
    transaction: txA,
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 4 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 16);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  // Admin approves cancellation while viewing Branch B! Must restore Branch A (16 -> 20), NOT Branch B!
  const cancelRes = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-A-CANCEL',
    approve: true,
    branchId: 'store_selatan',
    branchKey: 'cabang_selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Admin',
    terminalId: 'K02',
  });

  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.duplicate, false);
  assert.equal(cancelRes.branchId, 'store_pusat');
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 20);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  adapter.close();
});

// ============================================================================
// TEST 4: Retry checkout tidak memotong stok dua kali
// ============================================================================
test('P27-04: Retrying checkout with the same opId never double-deducts branch stock', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  const txA = makeBranchTx('store_pusat', 'Pusat', { id: 'TRX-RETRY-1' });
  const input = {
    opId: 'OP-RETRY-SALE-1',
    transaction: txA,
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 5 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  };

  const first = await adapter.commitCheckoutAtomic(input);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 15);

  const retry = await adapter.commitCheckoutAtomic(input);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 15);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  const ledger = await adapter.getStockLedger({ branchId: 'store_pusat', productId: 'PRD-SHARED' });
  assert.equal(ledger.length, 1);

  adapter.close();
});

// ============================================================================
// TEST 5: Retry pembatalan tidak memulihkan stok dua kali
// ============================================================================
test('P27-05: Retrying cancel approval never double-restores branch stock', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  const txA = makeBranchTx('store_pusat', 'Pusat', { id: 'TRX-CANCEL-RETRY' });
  await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-FOR-CANCEL-RETRY',
    transaction: txA,
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 3 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 17);

  const firstCancel = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-CANCEL-RETRY',
    approve: true,
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(firstCancel.ok, true);
  assert.equal(firstCancel.duplicate, false);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 20);

  // Retry with same opId AND retry with different opId — both must be blocked!
  const retrySameOp = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-CANCEL-RETRY',
    approve: true,
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(retrySameOp.duplicate, true);

  const retryDifferentOp = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-CANCEL-RETRY',
    approve: true,
    opId: 'CANCEL-ALT-OP',
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(retryDifferentOp.duplicate, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 20);

  adapter.close();
});

// ============================================================================
// TEST 6: Import CSV untuk Cabang B tidak menimpa stok Cabang A
// ============================================================================
test('P27-06: CSV/product import for Branch B never overwrites Branch A stock', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  // Branch A currently has PRD-SHARED = 20.
  // Import into Branch B: updates/seeds PRD-SHARED with qty 99 (overwriteExistingTargetBranch=true)
  // plus adds a brand-new product PRD-NEW-B with qty 35 ONLY for Branch B!
  const impRes = await adapter.commitProductImportAtomic({
    opId: 'OP-IMPORT-B-1',
    items: [
      {
        product: makeMasterProduct({ id: 'PRD-SHARED', stock: 99, storeId: 'store_selatan' }),
        branchId: 'store_selatan',
      },
      {
        product: makeMasterProduct({
          id: 'PRD-NEW-B',
          name: 'Teh Tarik Selatan',
          barcode: '8990002222',
          stock: 35,
          storeId: 'store_selatan',
        }),
        branchId: 'store_selatan',
      },
    ],
    branchId: 'store_selatan',
    branchName: 'Cabang Selatan',
    branchKey: 'cabang_selatan',
    cashier: 'Admin',
    terminalId: 'K02',
    overwriteExistingTargetBranch: true,
  });

  assert.equal(impRes.ok, true);
  assert.equal(impRes.duplicate, false);
  // Branch A stock MUST be completely untouched (20)!
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 20);
  // Branch B received its imported stock!
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 99);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-NEW-B'))?.quantity, 35);
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-NEW-B'), undefined);

  // Ledger entries carry mode='import' and branch_id='store_selatan'
  const importLedger = await adapter.getStockLedger({ mode: 'import', branchId: 'store_selatan' });
  assert.equal(importLedger.length, 2);
  assert.ok(importLedger.every((l) => l.branch_id === 'store_selatan'));

  adapter.close();
});

// ============================================================================
// TEST 7: Hapus produk tidak merusak transaksi historis
// ============================================================================
test('P27-07: Deleting a product removes branch_inventory cleanly without corrupting historical transactions', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  // Record a historical sale in Branch A
  const txA = makeBranchTx('store_pusat', 'Pusat', { id: 'TRX-HIST-001' });
  await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-HIST-1',
    transaction: txA,
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 2 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });

  // Delete master product PRD-SHARED atomically
  const delRes = await adapter.commitProductDeleteAtomic({
    opId: 'OP-DEL-PRD-SHARED',
    productId: 'PRD-SHARED',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });

  assert.equal(delRes.ok, true);
  assert.equal(delRes.removedInventoryCount, 2); // Both Branch A & Branch B inventory rows cleaned
  assert.equal(await adapter.get('products', 'PRD-SHARED'), undefined);
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-SHARED'), undefined);
  assert.equal(await adapter.getBranchStock('store_selatan', 'PRD-SHARED'), undefined);

  // Historical transaction MUST remain 100% intact with all item details preserved!
  const histTx = await adapter.get<StoredTransaction>('transactions', 'TRX-HIST-001');
  assert.ok(histTx);
  assert.equal(histTx.id, 'TRX-HIST-001');
  assert.equal(histTx.branch_id, 'store_pusat');
  assert.equal(histTx.items[0].productId, 'PRD-SHARED');
  assert.equal(histTx.items[0].name, 'Kopi Susu Gula Aren');
  assert.equal(histTx.total, 60000);

  // Audit trail includes both the original sale AND the delete entries
  const deleteLedger = await adapter.getStockLedger({ mode: 'delete', productId: 'PRD-SHARED' });
  assert.equal(deleteLedger.length, 2);

  adapter.close();
});

// ============================================================================
// TEST 8: Rename nama Cabang A tidak mengubah branch_id atau memutus histori
// ============================================================================
test('P27-08: Renaming Branch A keeps permanent branch_id immutable and preserves all history & inventory', async () => {
  const { adapter } = createFreshAdapter();
  const { storeA } = await seedTwoBranchesWithSharedProduct(adapter);

  // Make a sale while branch is named "Pusat"
  const txBefore = makeBranchTx('store_pusat', 'Pusat', { id: 'TRX-BEFORE-RENAME' });
  await adapter.commitCheckoutAtomic({
    opId: 'OP-BEFORE-RENAME',
    transaction: txBefore,
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 2 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });

  // Rename storeA from "Pusat" -> "Pusat Utama Flagship"
  const renamedStore = ensureStorePermanentBranchId({
    ...storeA,
    name: 'Pusat Utama Flagship',
  });
  await adapter.put('stores', renamedStore);

  // Permanent branch_id MUST NOT change!
  assert.equal(renamedStore.id, 'store_pusat');
  assert.equal(renamedStore.branch_id, 'store_pusat');

  // New branch ID generator creates unique collision-free permanent IDs
  const newBr1 = generatePermanentBranchId(1700000000000);
  const newBr2 = generatePermanentBranchId(1700000000000);
  assert.match(newBr1, /^br_[a-z0-9]+_[a-f0-9]{8}$/);
  assert.notEqual(newBr1, newBr2);

  // Historical transaction still matches renamed branch via permanent branch_id!
  const storedTx = await adapter.get<StoredTransaction>('transactions', 'TRX-BEFORE-RENAME');
  assert.ok(storedTx);
  assert.equal(matchesBranchIdentity(storedTx, renamedStore.branch_id, renamedStore.name), true);

  // Admin report filter by storeId still includes pre-rename transaction
  const filtered = filterAdminTransactions([storedTx], [renamedStore], { storeId: 'store_pusat' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'TRX-BEFORE-RENAME');

  // Branch inventory remains intact at 18 under store_pusat
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 18);

  adapter.close();
});

// ============================================================================
// TEST 9: Migrasi data lama menghasilkan branch_inventory yang benar tanpa kehilangan stok
//         dan menandai record ambigu/tidak dikenal tanpa menebak!
// ============================================================================
test('P27-09: Non-destructive legacy migration populates branch_inventory without stock loss and flags unmapped/ambiguous records', async () => {
  const idb = new IDBFactory();
  const dbName = `nusapos_legacy_v2_to_v3_${Date.now()}`;

  // Step 1: Seed a legacy v2 database BEFORE v3 upgrade (no branch_inventory, no branch_id)
  await new Promise<void>((resolve, reject) => {
    const req = idb.open(dbName, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, keyPath, auto] of [
        ['products', 'id', false],
        ['customers', 'id', false],
        ['transactions', 'id', false],
        ['vouchers', 'id', false],
        ['bills', 'id', false],
        ['stores', 'id', false],
        ['settings', 'key', false],
        ['shift', 'id', false],
        ['pending_uploads', 'id', true],
        ['sync_state', 'key', false],
        ['cart', 'branch', false],
        ['stock_ledger', 'id', false],
      ] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath, ...(auto ? { autoIncrement: true } : {}) });
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(
        ['stores', 'products', 'transactions', 'stock_ledger', 'pending_uploads'],
        'readwrite'
      );
      // 2 unique branches + 2 ambiguous-name branches ("Cabang Kembar") to test non-guessing
      tx.objectStore('stores').put({ id: 'store_pusat', name: 'Pusat', address: 'A' });
      tx.objectStore('stores').put({ id: 'store_barat', name: 'Barat', address: 'B' });
      tx.objectStore('stores').put({ id: 'store_dup_1', name: 'Cabang Kembar', address: 'C1' });
      tx.objectStore('stores').put({ id: 'store_dup_2', name: 'Cabang Kembar', address: 'C2' });

      // Legacy global finite product (stock=30 -> MUST NOT auto-duplicate across 4 branches!),
      // Legacy global unlimited product (stock=null -> safe to seed to all 4 branches),
      // and branch-exclusive product (stock=12 for store_barat -> safe to seed to store_barat)
      tx.objectStore('products').put({
        id: 'PRD-GLOBAL',
        name: 'Air Mineral',
        barcode: '111',
        category: 'Minuman',
        price: 5000,
        stock: 30,
        storeId: 'all',
        version: 1,
        updatedAt: 1000,
      });
      tx.objectStore('products').put({
        id: 'PRD-GLOBAL-UNLIM',
        name: 'Jasa Bungkus',
        barcode: '112',
        category: 'Layanan',
        price: 1000,
        stock: null,
        storeId: 'all',
        version: 1,
        updatedAt: 1000,
      });
      tx.objectStore('products').put({
        id: 'PRD-BARAT',
        name: 'Kopi Barat',
        barcode: '222',
        category: 'Minuman',
        price: 15000,
        stock: 12,
        storeId: 'store_barat',
        version: 1,
        updatedAt: 1000,
      });

      // Legacy transactions: 1 unique-name, 1 unknown-name, 1 ambiguous-name
      tx.objectStore('transactions').put({
        id: 'TRX-LEG-OK',
        date: '2026-10-01T09:00:00.000Z',
        branch: 'Pusat',
        storeId: '',
        total: 10000,
        status: 'completed',
        items: [],
      });
      tx.objectStore('transactions').put({
        id: 'TRX-LEG-UNKNOWN',
        date: '2026-10-01T09:05:00.000Z',
        branch: 'Cabang Gaib',
        storeId: '',
        total: 15000,
        status: 'completed',
        items: [],
      });
      tx.objectStore('transactions').put({
        id: 'TRX-LEG-AMBIG',
        date: '2026-10-01T09:10:00.000Z',
        branch: 'Cabang Kembar',
        storeId: '',
        total: 20000,
        status: 'completed',
        items: [],
      });

      // Legacy ledger entry & pending upload
      tx.objectStore('stock_ledger').put({
        id: 'LED-LEG-1',
        opId: 'OP-LEG-1',
        productId: 'PRD-BARAT',
        productName: 'Kopi Barat',
        barcode: '222',
        delta: 12,
        mode: 'set',
        previousStock: null,
        newStock: 12,
        note: 'Awal',
        cashier: 'Admin',
        terminalId: 'K01',
        branch: 'Barat',
        createdAt: '2026-10-01T08:00:00.000Z',
        synced: true,
      });
      tx.objectStore('pending_uploads').put({
        id: 'OP-PEND-LEG-1',
        opId: 'OP-PEND-LEG-1',
        idempotencyKey: 'OP-PEND-LEG-1',
        type: 'transaction',
        action: 'create',
        branch: 'Pusat',
        createdAt: 1000,
      });

      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  // Step 2: Open with v3 IndexedDBAdapter and run non-destructive migration (default safe policy)
  const adapter = new IndexedDBAdapter({ dbName, indexedDB: idb });
  const report = await adapter.runBranchInventoryMigration({ nowMs: 2000 });

  assert.equal(report.version, 3);
  assert.equal(report.runCount, 1);
  assert.equal(report.policy, 'manual_if_multi_branch');
  assert.equal(report.before.branchInventoryCount, 0);

  // PRD-GLOBAL (finite stock=30, 4 branches) MUST NOT be duplicated!
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-GLOBAL'), undefined);
  assert.equal(await adapter.getBranchStock('store_barat', 'PRD-GLOBAL'), undefined);
  assert.equal(report.globalProductsReport.globalProductsFound, 2);
  assert.equal(report.globalProductsReport.manualMappingRequiredCount, 1);
  assert.equal(report.globalProductsReport.manualMappingRequired[0].productId, 'PRD-GLOBAL');
  assert.equal(report.globalProductsReport.manualMappingRequired[0].legacyStock, 30);
  assert.equal(report.globalProductsReport.manualMappingRequired[0].affectedBranchIds.length, 4);

  // PRD-GLOBAL-UNLIM (stock=null -> 4 branches) + PRD-BARAT (store_barat -> 1 branch) = 5 rows!
  assert.equal(report.after.branchInventoryCount, 5);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-GLOBAL-UNLIM'))?.quantity, null);
  assert.equal((await adapter.getBranchStock('store_barat', 'PRD-GLOBAL-UNLIM'))?.quantity, null);
  assert.equal((await adapter.getBranchStock('store_barat', 'PRD-BARAT'))?.quantity, 12);
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-BARAT'), undefined);

  // Legacy product catalog remains untouched (non-destructive)
  assert.equal((await adapter.get<StoredProduct>('products', 'PRD-GLOBAL'))?.stock, 30);

  // Mapped legacy transaction gets permanent branch_id
  const mappedTx = await adapter.get<StoredTransaction>('transactions', 'TRX-LEG-OK');
  assert.equal(mappedTx?.branch_id, 'store_pusat');
  assert.equal(mappedTx?.migration_status, 'mapped');

  // Unknown & ambiguous transactions MUST NOT be guessed; flagged as unmapped_branch!
  const unknownTx = await adapter.get<StoredTransaction>('transactions', 'TRX-LEG-UNKNOWN');
  assert.equal(unknownTx?.branch_id, undefined);
  assert.equal(unknownTx?.migration_status, 'unmapped_branch');

  const ambigTx = await adapter.get<StoredTransaction>('transactions', 'TRX-LEG-AMBIG');
  assert.equal(ambigTx?.branch_id, undefined);
  assert.equal(ambigTx?.migration_status, 'unmapped_branch');

  // Report lists both unmapped transactions + manual-mapping global product & is persisted in settings
  assert.ok(report.unmappedRecords.some((r) => r.recordId === 'TRX-LEG-UNKNOWN'));
  assert.ok(report.unmappedRecords.some((r) => r.recordId === 'TRX-LEG-AMBIG'));
  assert.ok(report.unmappedRecords.some((r) => r.recordId === 'PRD-GLOBAL'));

  const savedReport = await adapter.get<SettingRecord<BranchMigrationReport>>(
    'settings',
    'branch_migration_report'
  );
  assert.equal(savedReport?.value.runCount, 1);

  // Verify resolvePermanentBranchId helper also refuses to guess ambiguous names
  const stores = await adapter.getAll<StoreBranch>('stores');
  assert.equal(
    resolvePermanentBranchId(stores, { branch: 'Cabang Kembar' }).matchedBy,
    'ambiguous'
  );

  adapter.close();
});

// ============================================================================
// TEST 10: Migrasi dijalankan ulang tidak membuat duplikasi atau menimpa stok
// ============================================================================
test('P27-10: Re-running branch inventory migration is 100% idempotent with zero duplicates', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  const run1 = await adapter.runBranchInventoryMigration({ nowMs: 1000 });
  assert.equal(run1.runCount, 1);
  assert.equal(run1.migrated.branchInventoryCreated, 0); // Already seeded

  // Mutate Branch A stock to 7
  await adapter.setBranchStock('store_pusat', 'PRD-SHARED', 7);

  // Re-run migration twice!
  const run2 = await adapter.runBranchInventoryMigration({ nowMs: 2000 });
  const run3 = await adapter.runBranchInventoryMigration({ nowMs: 3000 });

  assert.equal(run2.runCount, 2);
  assert.equal(run3.runCount, 3);
  assert.equal(run2.migrated.branchInventoryCreated, 0);
  assert.equal(run3.migrated.branchInventoryCreated, 0);

  // Total inventory rows stay exactly 2 and modified Branch A stock (7) is preserved!
  const allInv = await adapter.getBranchInventory();
  assert.equal(allInv.length, 2);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 7);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  adapter.close();
});

// ============================================================================
// TEST 11: pending_uploads menyertakan branch_id yang benar di semua mutasi
// ============================================================================
test('P27-11: All pending_uploads operations carry canonical permanent branch_id & storeId', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  await adapter.commitCheckoutAtomic({
    opId: 'OP-P11-SALE',
    transaction: makeBranchTx('store_selatan', 'Cabang Selatan', { id: 'TRX-P11' }),
    itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 1 }],
    remainingCart: [],
    branchId: 'store_selatan',
    branchKey: 'cabang_selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Kasir Selatan',
    terminalId: 'K02',
  });

  await adapter.commitStockMutationAtomic({
    opId: 'OP-P11-STOCK',
    productId: 'PRD-SHARED',
    mode: 'add',
    qty: 5,
    note: 'Restock',
    branchId: 'store_selatan',
    branchName: 'Cabang Selatan',
    branchKey: 'cabang_selatan',
    cashier: 'Admin',
    terminalId: 'K02',
  });

  await adapter.commitCustomerSaveAtomic({
    opId: 'OP-P11-CUST',
    action: 'create',
    customer: { id: 'CUST-S1', name: 'Budi', phone: '08123', email: '', address: '' },
    branchId: 'store_selatan',
    branchKey: 'cabang_selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Kasir Selatan',
    terminalId: 'K02',
  });

  const pending = await adapter.getAll<PendingUploadRecord>('pending_uploads');
  assert.ok(pending.length >= 4);
  for (const op of pending) {
    assert.equal(op.branch_id, 'store_selatan', `Op ${op.opId} must carry branch_id='store_selatan'`);
    assert.equal(op.storeId, 'store_selatan', `Op ${op.opId} must carry storeId='store_selatan'`);
  }

  adapter.close();
});

// ============================================================================
// TEST 12: Sinkronisasi / rekonsiliasi tidak mencampur data antar cabang
// ============================================================================
test('P27-12: Sync reconciliation updates only target branch inventory and never mixes Branch A and Branch B', () => {
  const localInventory: BranchInventoryRecord[] = [
    { id: 'store_pusat::PRD-SHARED', branch_id: 'store_pusat', product_id: 'PRD-SHARED', quantity: 18, updated_at: 1000, version: 2 },
    { id: 'store_selatan::PRD-SHARED', branch_id: 'store_selatan', product_id: 'PRD-SHARED', quantity: 50, updated_at: 1000, version: 1 },
    { id: 'store_selatan::PRD-ONLY-B', branch_id: 'store_selatan', product_id: 'PRD-ONLY-B', quantity: 15, updated_at: 1000, version: 1 },
  ];

  // Server snapshot for Pusat says PRD-SHARED=25, plus has an un-uploaded local sale of -2 in Pusat
  // AND an un-uploaded local sale of -4 in Selatan (which MUST NOT be applied to Pusat!)
  const serverProducts = [
    makeMasterProduct({ id: 'PRD-SHARED', stock: 25, storeId: 'all' }),
    makeMasterProduct({ id: 'PRD-ONLY-B', stock: 10, storeId: 'store_selatan' }),
  ];

  const reconciled = reconcileBranchInventory(localInventory, serverProducts, 'store_pusat', {
    pendingOps: [
      {
        opId: 'OP-SALE-PUSAT',
        type: 'transaction',
        action: 'create',
        branch_id: 'store_pusat',
        stockDeltas: [{ productId: 'PRD-SHARED', branch_id: 'store_pusat', delta: -2, mode: 'sale' }],
      },
      {
        opId: 'OP-SALE-SELATAN',
        type: 'transaction',
        action: 'create',
        branch_id: 'store_selatan',
        stockDeltas: [{ productId: 'PRD-SHARED', branch_id: 'store_selatan', delta: -4, mode: 'sale' }],
      },
    ],
  });

  // Pusat: 25 (server) - 2 (Pusat pending) = 23 (Selatan's -4 did NOT leak!)
  const pusatShared = reconciled.find(
    (r) => r.branch_id === 'store_pusat' && r.product_id === 'PRD-SHARED'
  );
  assert.equal(pusatShared?.quantity, 23);

  // Pusat MUST NOT receive PRD-ONLY-B
  assert.equal(
    reconciled.find((r) => r.branch_id === 'store_pusat' && r.product_id === 'PRD-ONLY-B'),
    undefined
  );

  // Selatan rows MUST remain 100% untouched (50 and 15)!
  assert.equal(
    reconciled.find((r) => r.branch_id === 'store_selatan' && r.product_id === 'PRD-SHARED')?.quantity,
    50
  );
  assert.equal(
    reconciled.find((r) => r.branch_id === 'store_selatan' && r.product_id === 'PRD-ONLY-B')?.quantity,
    15
  );
});

// ============================================================================
// TEST 13: Audit stock_ledger konsisten 100% dengan branch_inventory per cabang
// ============================================================================
test('P27-13: stock_ledger net delta sum reconciles 100% with branch_inventory per branch and product', async () => {
  const { adapter } = createFreshAdapter();
  await adapter.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    active: true,
  });
  await adapter.put('stores', {
    id: 'store_selatan',
    branch_id: 'store_selatan',
    name: 'Cabang Selatan',
    address: 'Jl. Selatan 2',
    active: true,
  });

  // Create product in Branch A with initial stock 30 via commitProductSaveAtomic
  await adapter.commitProductSaveAtomic({
    opId: 'OP-INIT-A',
    action: 'create',
    product: makeMasterProduct({ id: 'PRD-RECON', stock: 30, storeId: 'all' }),
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });

  // Explicitly initialize Branch B with initial stock 40 via commitStockMutationAtomic (mode: 'set')
  // Phase 2.7.1: previousStock MUST be null (never reading global prod.stock=30!), so delta = +40!
  const initB = await adapter.commitStockMutationAtomic({
    opId: 'OP-INIT-B',
    productId: 'PRD-RECON',
    mode: 'set',
    qty: 40,
    note: 'Stok awal Selatan',
    branchId: 'store_selatan',
    branchName: 'Cabang Selatan',
    branchKey: 'cabang_selatan',
    cashier: 'Admin',
    terminalId: 'K02',
  });
  assert.equal(initB.ok, true);
  assert.equal(initB.previousStock, null);
  assert.equal(initB.delta, 40);

  // Branch A: sell 6 (-6), sell 4 (-4), cancel first sale (+6), restock (+10) => 30 - 6 - 4 + 6 + 10 = 36
  await adapter.commitCheckoutAtomic({
    opId: 'OP-A-S1',
    transaction: makeBranchTx('store_pusat', 'Pusat', {
      id: 'TRX-A-S1',
      items: [{ productId: 'PRD-RECON', name: 'Kopi', price: 20000, category: 'Minuman', barcode: '1', qty: 6, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 }],
    }),
    itemsPaid: [{ id: 'PRD-RECON', productId: 'PRD-RECON', qty: 6 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });
  await adapter.commitCheckoutAtomic({
    opId: 'OP-A-S2',
    transaction: makeBranchTx('store_pusat', 'Pusat', {
      id: 'TRX-A-S2',
      items: [{ productId: 'PRD-RECON', name: 'Kopi', price: 20000, category: 'Minuman', barcode: '1', qty: 4, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 }],
    }),
    itemsPaid: [{ id: 'PRD-RECON', productId: 'PRD-RECON', qty: 4 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });
  await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-A-S1',
    approve: true,
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  await adapter.commitStockMutationAtomic({
    opId: 'OP-A-ADD',
    productId: 'PRD-RECON',
    mode: 'add',
    qty: 10,
    note: 'Restock A',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });

  // Branch B: sell 15 (-15), restock (+5) => 40 - 15 + 5 = 30
  await adapter.commitCheckoutAtomic({
    opId: 'OP-B-S1',
    transaction: makeBranchTx('store_selatan', 'Cabang Selatan', {
      id: 'TRX-B-S1',
      items: [{ productId: 'PRD-RECON', name: 'Kopi', price: 20000, category: 'Minuman', barcode: '1', qty: 15, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 }],
    }),
    itemsPaid: [{ id: 'PRD-RECON', productId: 'PRD-RECON', qty: 15 }],
    remainingCart: [],
    branchId: 'store_selatan',
    branchKey: 'cabang_selatan',
    branchName: 'Cabang Selatan',
    cashier: 'Kasir Selatan',
    terminalId: 'K02',
  });
  await adapter.commitStockMutationAtomic({
    opId: 'OP-B-ADD',
    productId: 'PRD-RECON',
    mode: 'add',
    qty: 5,
    note: 'Restock B',
    branchId: 'store_selatan',
    branchName: 'Cabang Selatan',
    branchKey: 'cabang_selatan',
    cashier: 'Admin',
    terminalId: 'K02',
  });

  // Verify Branch A: ledger sum == branch_inventory.quantity == 36 & every entry carries store_pusat
  const invA = await adapter.getBranchStock('store_pusat', 'PRD-RECON');
  const ledgerA = await adapter.getStockLedger({ branchId: 'store_pusat', productId: 'PRD-RECON' });
  const sumDeltaA = ledgerA.reduce((acc, e) => acc + Number(e.delta || 0), 0);
  assert.equal(invA?.quantity, 36);
  assert.equal(sumDeltaA, 36);
  assert.ok(ledgerA.every((e) => e.branch_id === 'store_pusat'));

  // Verify Branch B: ledger sum == branch_inventory.quantity == 30 (exact 1:1 with zero global fallback!)
  const invB = await adapter.getBranchStock('store_selatan', 'PRD-RECON');
  const ledgerB = await adapter.getStockLedger({ branchId: 'store_selatan', productId: 'PRD-RECON' });
  const sumDeltaB = ledgerB.reduce((acc, e) => acc + Number(e.delta || 0), 0);
  assert.equal(invB?.quantity, 30);
  assert.equal(sumDeltaB, 30);
  assert.ok(ledgerB.every((e) => e.branch_id === 'store_selatan'));

  adapter.close();
});

// ============================================================================
// PHASE 2.7.1 HARDENING TESTS (AUDIT REMEDIATION)
// ============================================================================

// P271-01 (Uji Wajib #1): Cabang A tidak punya branch_inventory -> checkout, cancel, add stock GAGAL
// (TIDAK PERNAH fallback ke global prod.stock!)
test('P271-01: Missing branch_inventory in Branch A rejects checkout, cancel, and relative add without ever reading global prod.stock', async () => {
  const { adapter } = createFreshAdapter();
  await adapter.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. A',
    active: true,
  });
  await adapter.put('stores', {
    id: 'store_selatan',
    branch_id: 'store_selatan',
    name: 'Cabang Selatan',
    address: 'Jl. B',
    active: true,
  });

  // Master product has legacy global stock=50, and ONLY Branch B has branch_inventory=30.
  // Branch A has NO branch_inventory row!
  await adapter.put('products', makeMasterProduct({ id: 'PRD-NO-INV-A', stock: 50, storeId: 'all' }));
  await adapter.setBranchStock('store_selatan', 'PRD-NO-INV-A', 30);

  // 1. Checkout in Branch A MUST FAIL with MISSING_BRANCH_INVENTORY (never using prod.stock=50!)
  const checkoutRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-NO-INV-SALE-A',
    transaction: makeBranchTx('store_pusat', 'Pusat', {
      id: 'TRX-NO-INV-A',
      items: [{ productId: 'PRD-NO-INV-A', name: 'Kopi', price: 20000, category: 'Minuman', barcode: '1', qty: 1, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 }],
    }),
    itemsPaid: [{ id: 'PRD-NO-INV-A', productId: 'PRD-NO-INV-A', qty: 1 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });
  assert.equal(checkoutRes.ok, false);
  assert.equal(checkoutRes.errorCode, 'MISSING_BRANCH_INVENTORY');
  assert.deepEqual(checkoutRes.missingInventoryProductIds, ['PRD-NO-INV-A']);
  assert.equal(await adapter.get('transactions', 'TRX-NO-INV-A'), undefined);
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-NO-INV-A'), undefined);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-NO-INV-A'))?.quantity, 30);
  assert.equal((await adapter.getStockLedger({ productId: 'PRD-NO-INV-A' })).length, 0);

  // 2. Relative stock adjustment (mode='add') in Branch A MUST FAIL with MISSING_BRANCH_INVENTORY!
  const addRes = await adapter.commitStockMutationAtomic({
    opId: 'OP-NO-INV-ADD-A',
    productId: 'PRD-NO-INV-A',
    mode: 'add',
    qty: 5,
    note: 'Attempt add without init',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(addRes.ok, false);
  assert.equal(addRes.errorCode, 'MISSING_BRANCH_INVENTORY');
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-NO-INV-A'), undefined);

  // 3. Cancel approval for a legacy transaction in Branch A where branch_inventory is missing MUST FAIL!
  await adapter.put(
    'transactions',
    makeBranchTx('store_pusat', 'Pusat', {
      id: 'TRX-LEGACY-NO-INV',
      status: 'pending_cancel',
      items: [{ productId: 'PRD-NO-INV-A', name: 'Kopi', price: 20000, category: 'Minuman', barcode: '1', qty: 2, orderType: 'dine-in', notes: '', voucherIds: [], voucher: 0, splitSelected: false, splitCount: 0 }],
    })
  );
  const cancelRes = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-LEGACY-NO-INV',
    approve: true,
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.errorCode, 'MISSING_BRANCH_INVENTORY');
  assert.deepEqual(cancelRes.missingInventoryProductIds, ['PRD-NO-INV-A']);
  assert.equal((await adapter.get<StoredTransaction>('transactions', 'TRX-LEGACY-NO-INV'))?.status, 'pending_cancel');

  // 4. Projection for Branch A MUST keep historical product displayable WITHOUT exposing global stock=50!
  const projectedA = await adapter.getProductsForBranch('store_pusat');
  const prodInA = projectedA.find((p) => p.id === 'PRD-NO-INV-A');
  assert.ok(prodInA, 'Historical product remains displayable in branch catalog');
  assert.equal(prodInA?.inventoryInitialized, false);
  assert.equal(prodInA?.stock, 0, 'Must NEVER expose global prod.stock (50) or false unlimited (null)');

  // 5. Explicit initialization (mode='set') succeeds cleanly with previousStock=null (never reading 50!)
  const initRes = await adapter.commitStockMutationAtomic({
    opId: 'OP-EXPLICIT-INIT-A',
    productId: 'PRD-NO-INV-A',
    mode: 'set',
    qty: 12,
    note: 'Inisialisasi stok eksplisit Pusat',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.previousStock, null);
  assert.equal(initRes.newStock, 12);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-NO-INV-A'))?.quantity, 12);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-NO-INV-A'))?.quantity, 30);

  adapter.close();
});

// P271-02 (Uji Wajib #5 & #6): Kebijakan migrasi produk global storeId='all' anti-duplikasi & idempoten
test('P271-02: Global product (storeId="all") finite stock never auto-duplicates across multi-branch DB; explicit policies & single-branch work safely', async () => {
  const { adapter } = createFreshAdapter();
  await adapter.put('stores', { id: 'store_pusat', branch_id: 'store_pusat', name: 'Pusat', address: 'A', active: true });
  await adapter.put('stores', { id: 'store_utara', branch_id: 'store_utara', name: 'Utara', address: 'B', active: true });
  await adapter.put('stores', { id: 'store_timur', branch_id: 'store_timur', name: 'Timur', address: 'C', active: true });

  await adapter.put('products', makeMasterProduct({ id: 'PRD-G1', name: 'Biji Kopi', stock: 100, storeId: 'all' }));
  await adapter.put('products', makeMasterProduct({ id: 'PRD-G2', name: 'Es Batu Unlimited', stock: null, storeId: 'all' }));

  // 1. Default policy ('manual_if_multi_branch'): PRD-G1 (finite=100) MUST NOT duplicate to 300!
  const defaultReport = await adapter.runBranchInventoryMigration({ nowMs: 1000 });
  assert.equal(defaultReport.policy, 'manual_if_multi_branch');
  assert.equal(defaultReport.globalProductsReport.globalProductsFound, 2);
  assert.equal(defaultReport.globalProductsReport.manualMappingRequiredCount, 1);
  assert.equal(defaultReport.globalProductsReport.manualMappingRequired[0].productId, 'PRD-G1');
  assert.equal(defaultReport.globalProductsReport.manualMappingRequired[0].legacyStock, 100);
  assert.equal(await adapter.getBranchStock('store_pusat', 'PRD-G1'), undefined);
  assert.equal(await adapter.getBranchStock('store_utara', 'PRD-G1'), undefined);
  assert.equal(await adapter.getBranchStock('store_timur', 'PRD-G1'), undefined);
  // Unlimited PRD-G2 safely seeded to all 3 branches
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-G2'))?.quantity, null);
  assert.equal((await adapter.getBranchStock('store_utara', 'PRD-G2'))?.quantity, null);
  assert.equal((await adapter.getBranchStock('store_timur', 'PRD-G2'))?.quantity, null);

  // 2. Explicit distribution policy allocates exact branch stocks without inflating total stock (60 + 25 + 15 = 100)
  const distReport = await adapter.runBranchInventoryMigration({
    nowMs: 2000,
    globalProductPolicy: 'explicit_distribution',
    explicitDistribution: {
      'PRD-G1': {
        store_pusat: 60,
        store_utara: 25,
        store_timur: 15,
      },
    },
  });
  assert.equal(distReport.policy, 'explicit_distribution');
  assert.equal(distReport.globalProductsReport.manualMappingRequiredCount, 0);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-G1'))?.quantity, 60);
  assert.equal((await adapter.getBranchStock('store_utara', 'PRD-G1'))?.quantity, 25);
  assert.equal((await adapter.getBranchStock('store_timur', 'PRD-G1'))?.quantity, 15);

  // 3. Re-running migration creates 0 duplicates and preserves modified stock
  await adapter.setBranchStock('store_pusat', 'PRD-G1', 55);
  const rerunReport = await adapter.runBranchInventoryMigration({ nowMs: 3000 });
  assert.equal(rerunReport.migrated.branchInventoryCreated, 0);
  assert.equal(rerunReport.globalProductsReport.manualMappingRequiredCount, 0);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-G1'))?.quantity, 55);
  assert.equal((await adapter.getBranchInventory()).length, 6);

  adapter.close();

  // 4. Separate test: single_primary_branch policy assigns ONLY to primaryBranchId
  const { adapter: adapter2 } = createFreshAdapter();
  await adapter2.put('stores', { id: 'store_pusat', branch_id: 'store_pusat', name: 'Pusat', address: 'A', active: true });
  await adapter2.put('stores', { id: 'store_barat', branch_id: 'store_barat', name: 'Barat', address: 'B', active: true });
  await adapter2.put('products', makeMasterProduct({ id: 'PRD-PRIM', stock: 40, storeId: 'all' }));

  const primReport = await adapter2.runBranchInventoryMigration({
    globalProductPolicy: 'single_primary_branch',
    primaryBranchId: 'store_pusat',
  });
  assert.equal((await adapter2.getBranchStock('store_pusat', 'PRD-PRIM'))?.quantity, 40);
  assert.equal(await adapter2.getBranchStock('store_barat', 'PRD-PRIM'), undefined);
  assert.equal(primReport.globalProductsReport.inventoryRecordsCreated, 1);
  adapter2.close();
});

// P271-03 (Uji Wajib #8): Operasi tanpa permanent branch_id valid/terdaftar DITOLAK di semua jalur
test('P271-03: All branch operations reject empty, "all", display-name slug, and unregistered branch IDs without silent fallback to store_pusat', async () => {
  const { adapter } = createFreshAdapter();
  await seedTwoBranchesWithSharedProduct(adapter);

  const stores = await adapter.getAll<StoreBranch>('stores');
  assert.equal(isCanonicalPermanentBranchId('store_pusat'), true);
  assert.equal(isCanonicalPermanentBranchId('br_123_abcd1234'), true);
  assert.equal(isCanonicalPermanentBranchId('pusat'), false);
  assert.equal(isCanonicalPermanentBranchId('all'), false);
  assert.equal(validateRegisteredBranchId('pusat', stores).ok, false);
  assert.equal(validateRegisteredBranchId('store_ghost', stores).ok, false);

  const invalidCases: Array<{ branchId: string | undefined; expectedCode: 'INVALID_BRANCH_ID' | 'UNREGISTERED_BRANCH_ID' }> = [
    { branchId: '', expectedCode: 'INVALID_BRANCH_ID' },
    { branchId: 'all', expectedCode: 'INVALID_BRANCH_ID' },
    { branchId: 'pusat', expectedCode: 'INVALID_BRANCH_ID' },
    { branchId: 'store_ghost', expectedCode: 'UNREGISTERED_BRANCH_ID' },
  ];

  for (let i = 0; i < invalidCases.length; i++) {
    const { branchId, expectedCode } = invalidCases[i];

    // 1. Checkout rejected
    const chk = await adapter.commitCheckoutAtomic({
      opId: `OP-INV-CHK-${i}`,
      transaction: makeBranchTx(branchId || '', 'Unknown', { id: `TRX-INV-${i}` }),
      itemsPaid: [{ id: 'PRD-SHARED', productId: 'PRD-SHARED', qty: 1 }],
      remainingCart: [],
      branchId,
      branchKey: 'pusat',
      branchName: 'Pusat',
      cashier: 'Kasir',
      terminalId: 'K01',
    });
    assert.equal(chk.ok, false);
    assert.equal(chk.errorCode, expectedCode);

    // 2. Stock mutation rejected
    const mut = await adapter.commitStockMutationAtomic({
      opId: `OP-INV-MUT-${i}`,
      productId: 'PRD-SHARED',
      mode: 'set',
      qty: 99,
      note: 'Invalid branch test',
      branchId,
      branchName: 'Pusat',
      branchKey: 'pusat',
      cashier: 'Admin',
      terminalId: 'K01',
    });
    assert.equal(mut.ok, false);
    assert.equal(mut.errorCode, expectedCode);

    // 3. Product save rejected
    const psave = await adapter.commitProductSaveAtomic({
      opId: `OP-INV-SAVE-${i}`,
      action: 'create',
      product: makeMasterProduct({ id: `PRD-BAD-${i}`, stock: 10, storeId: 'all' }),
      branchId,
      branchName: 'Pusat',
      branchKey: 'pusat',
      cashier: 'Admin',
      terminalId: 'K01',
    });
    assert.equal(psave.ok, false);
    assert.equal(psave.errorCode, expectedCode);

    // 4. Product import rejected
    const pimp = await adapter.commitProductImportAtomic({
      opId: `OP-INV-IMP-${i}`,
      items: [{ product: makeMasterProduct({ id: `PRD-IMP-BAD-${i}`, stock: 5, storeId: 'all' }), branchId }],
      branchId: branchId || '',
      branchName: 'Pusat',
      branchKey: 'pusat',
      cashier: 'Admin',
      terminalId: 'K01',
    });
    assert.equal(pimp.ok, false);
    assert.equal(pimp.errorCode, expectedCode);

    // 5. Customer save rejected
    const csave = await adapter.commitCustomerSaveAtomic({
      opId: `OP-INV-CUST-${i}`,
      action: 'create',
      customer: { id: `CUST-BAD-${i}`, name: 'Test', phone: '081', email: '', address: '' },
      branchId,
      branchKey: 'pusat',
      branchName: 'Pusat',
      cashier: 'Kasir',
      terminalId: 'K01',
    });
    assert.equal(csave.ok, false);
    assert.equal(csave.errorCode, expectedCode);
  }

  // 6. setBranchStock rejects unregistered branchId
  await assert.rejects(
    () => adapter.setBranchStock('store_ghost', 'PRD-SHARED', 10),
    /UNREGISTERED_BRANCH_ID/
  );

  // 7. Cancel approval rejects transaction with unregistered/missing branch_id
  await adapter.put(
    'transactions',
    makeBranchTx('store_ghost', 'Ghost', { id: 'TRX-GHOST-CANCEL', status: 'pending_cancel' })
  );
  const badCancel = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-GHOST-CANCEL',
    approve: true,
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(badCancel.ok, false);
  assert.equal(badCancel.errorCode, 'UNREGISTERED_BRANCH_ID');

  // Verify Branch A & B stocks remain 100% untouched (20 and 50)!
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-SHARED'))?.quantity, 20);
  assert.equal((await adapter.getBranchStock('store_selatan', 'PRD-SHARED'))?.quantity, 50);

  adapter.close();
});

// P271-04 (Uji Wajib #10): Rekonsiliasi sinkronisasi menolak pending op tanpa branch_id & tidak menyuntik stok global uninitialized
test('P271-04: Sync reconciliation ignores un-scoped pending ops and never injects uninitialized global server stock into a branch', () => {
  const localInventory: BranchInventoryRecord[] = [
    { id: 'store_pusat::PRD-INIT', branch_id: 'store_pusat', product_id: 'PRD-INIT', quantity: 10, updated_at: 1000, version: 1 },
    { id: 'store_selatan::PRD-INIT', branch_id: 'store_selatan', product_id: 'PRD-INIT', quantity: 40, updated_at: 1000, version: 1 },
  ];

  // Server sends PRD-INIT (initialized in Pusat) + PRD-GLOBAL-UNINIT (global storeId='all', NOT initialized in Pusat!)
  const serverProducts = [
    makeMasterProduct({ id: 'PRD-INIT', stock: 12, storeId: 'all' }),
    makeMasterProduct({ id: 'PRD-GLOBAL-UNINIT', stock: 99, storeId: 'all' }),
  ];

  const reconciled = reconcileBranchInventory(localInventory, serverProducts, 'store_pusat', {
    pendingOps: [
      // Ambiguous pending op with branch_id='all' MUST be ignored (never leaking into store_pusat!)
      {
        opId: 'OP-LEAK-ALL',
        type: 'transaction',
        action: 'create',
        branch_id: 'all',
        stockDeltas: [{ productId: 'PRD-INIT', delta: -5, mode: 'sale' }],
      },
      // Valid store_pusat pending op (-2) MUST be applied
      {
        opId: 'OP-VALID-PUSAT',
        type: 'transaction',
        action: 'create',
        branch_id: 'store_pusat',
        stockDeltas: [{ productId: 'PRD-INIT', branch_id: 'store_pusat', delta: -2, mode: 'sale' }],
      },
    ],
  });

  // store_pusat PRD-INIT = 12 - 2 = 10 (OP-LEAK-ALL did NOT deduct -5!)
  assert.equal(
    reconciled.find((r) => r.branch_id === 'store_pusat' && r.product_id === 'PRD-INIT')?.quantity,
    10
  );
  // store_pusat MUST NOT receive uninitialized global product PRD-GLOBAL-UNINIT!
  assert.equal(
    reconciled.find((r) => r.branch_id === 'store_pusat' && r.product_id === 'PRD-GLOBAL-UNINIT'),
    undefined
  );
  // store_selatan stays 40 untouched!
  assert.equal(
    reconciled.find((r) => r.branch_id === 'store_selatan' && r.product_id === 'PRD-INIT')?.quantity,
    40
  );

  // projectProductsForBranch rejects invalid branchId safely
  assert.deepEqual(projectProductsForBranch(serverProducts, localInventory, ''), []);
  assert.deepEqual(projectProductsForBranch(serverProducts, localInventory, 'all'), []);
});

// P271-05 (Schema Alignment Check): src/db/schema.sql selaras 100% dengan IndexedDB v3 & types.ts
test('P271-05: SQL schema blueprint (src/db/schema.sql) aligns semantically with IndexedDB v3 and Phase 2.7.1 types', () => {
  const schemaPath = path.resolve(process.cwd(), 'src/db/schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');

  // branch_inventory uses `quantity` (matching BranchInventoryRecord.quantity), composite PK, and FK to stores(branch_id)
  assert.match(sql, /CREATE TABLE IF NOT EXISTS branch_inventory[\s\S]*?quantity INTEGER NULL/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS branch_inventory[\s\S]*?PRIMARY KEY \(branch_id, product_id\)/);
  assert.match(sql, /FOREIGN KEY \(branch_id\) REFERENCES stores\(branch_id\) ON DELETE RESTRICT/);

  // stores carries immutable UNIQUE branch_id + offline_verifier_json
  assert.match(sql, /CREATE TABLE IF NOT EXISTS stores[\s\S]*?branch_id TEXT NOT NULL UNIQUE/);
  assert.match(sql, /offline_verifier_json TEXT NULL/);

  // stock_ledger CHECK constraint includes import and delete, and has branch_id + migration_status
  assert.match(sql, /CHECK \(mode IN \('add', 'set', 'sale', 'cancel_restore', 'unlimited', 'import', 'delete'\)\)/);
  assert.match(sql, /idx_stock_ledger_branch_id/);

  // transactions has NO unsafe DEFAULT 'store_pusat'
  assert.doesNotMatch(sql, /DEFAULT 'store_pusat'/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS transactions[\s\S]*?branch_id TEXT NOT NULL/);
  assert.match(sql, /cancel_op_key TEXT NULL/);
  assert.match(sql, /idx_transactions_branch_id/);
});
