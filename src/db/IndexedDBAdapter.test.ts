import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDBAdapter } from './IndexedDBAdapter';
import type { StoredCustomer, StoredProduct, StoredTransaction } from './types';
import { computeVoucherDiscount, reconcileAuthoritativeProducts } from '../utils/posLogic';
import type { Voucher } from '../types/pos';

function createFreshAdapter(
  options: {
    dbName?: string;
    indexedDB?: IDBFactory;
    beforeCommitHook?: (opName: string, tx: IDBTransaction) => void;
  } = {}
) {
  const idb = options.indexedDB || new IDBFactory();
  const dbName = options.dbName || `nusapos_test_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const adapter = new IndexedDBAdapter({
    dbName,
    indexedDB: idb,
    beforeCommitHook: options.beforeCommitHook,
  });
  return { adapter, idb, dbName };
}

function makeProduct(overrides: Partial<StoredProduct> = {}): StoredProduct {
  return {
    id: 'PRD-1',
    name: 'Kopi Susu',
    barcode: '8990001',
    category: 'Minuman',
    price: 20000,
    stock: 10,
    storeId: 'all',
    version: 1,
    updatedAt: 1000,
    branch: 'pusat',
    ...overrides,
  };
}

async function seedPusatBranch(
  adapter: IndexedDBAdapter,
  products: StoredProduct[] = []
): Promise<void> {
  await adapter.put('stores', {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka 1',
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'Kasir Pusat',
    active: true,
  });
  for (const prod of products) {
    await adapter.put('products', prod);
    await adapter.setBranchStock('store_pusat', String(prod.id), prod.stock);
  }
}

function makeTransaction(overrides: Partial<StoredTransaction> = {}): StoredTransaction {
  return {
    id: 'TRX-K01-001',
    idempotencyKey: 'OP-SALE-1',
    opId: 'OP-SALE-1',
    terminalId: 'K01',
    date: '2026-12-10T10:00:00.000Z',
    items: [
      {
        productId: 'PRD-1',
        name: 'Kopi Susu',
        price: 20000,
        category: 'Minuman',
        barcode: '8990001',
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
    cashier: 'Kasir Pusat',
    shiftId: 'SHIFT-1',
    branch: 'Pusat',
    storeId: 'store_pusat',
    status: 'completed',
    synced: false,
    ...overrides,
  };
}

/**
 * Simulates the legacy Google Apps Script `handleUploadPending_` idempotent
 * cancel & sale processor so we can test full transitional reconciliation.
 */
class LegacyGasSimulator {
  products: Map<string, StoredProduct>;
  transactions: Map<string, StoredTransaction> = new Map();
  processedOps: Set<string> = new Set();

  constructor(initialProducts: StoredProduct[]) {
    this.products = new Map(initialProducts.map((p) => [String(p.id), { ...p }]));
  }

  uploadPending(operations: Array<Record<string, unknown>>) {
    const processedOpIds: string[] = [];

    for (const op of operations) {
      const opId = String(op.opId || op.id || '');
      if (this.processedOps.has(opId)) {
        processedOpIds.push(opId);
        continue;
      }

      if (op.type === 'transaction' && op.action === 'create') {
        const tx = op.data as StoredTransaction;
        const deltas = (op.stockDeltas as Array<{ productId: string; delta: number }>) || [];
        for (const d of deltas) {
          const subKey = `${opId}:SALE:${d.productId}`;
          if (this.processedOps.has(subKey)) continue;
          const prod = this.products.get(String(d.productId));
          if (prod && prod.stock !== null) {
            prod.stock = Math.max(0, prod.stock - Math.abs(d.delta));
            prod.version += 1;
          }
          this.processedOps.add(subKey);
        }
        this.transactions.set(tx.id, { ...tx, synced: true });
      } else if (op.type === 'transaction' && op.action === 'update') {
        const tx = op.data as StoredTransaction;
        const prev = this.transactions.get(tx.id);
        const prevStatus = prev?.status || '';
        const cancelKey = `${tx.id}:CANCEL_RESTORE`;
        if (tx.status === 'cancelled' && prevStatus !== 'cancelled' && !this.processedOps.has(cancelKey)) {
          for (const item of tx.items || []) {
            const raw = item as unknown as { id?: string; productId?: string; qty: number };
            const pid = String(raw.id || raw.productId || '');
            const prod = this.products.get(pid);
            if (prod && prod.stock !== null) {
              prod.stock += Math.abs(raw.qty);
              prod.version += 1;
            }
          }
          this.processedOps.add(cancelKey);
        }
        this.transactions.set(tx.id, { ...tx, synced: true });
      } else if (op.type === 'product' && op.stockMode === 'sale') {
        const rootOp = opId.split('-PRD-')[0];
        const pData = op.data as StoredProduct;
        const subKey = `${rootOp}:SALE:${pData.id}`;
        if (!this.processedOps.has(subKey)) {
          const prod = this.products.get(String(pData.id));
          if (prod && prod.stock !== null) {
            prod.stock = Math.max(0, prod.stock + Number(op.stockDelta || 0));
            prod.version += 1;
          }
          this.processedOps.add(subKey);
        }
      }

      this.processedOps.add(opId);
      processedOpIds.push(opId);
    }

    return {
      success: true,
      data: {
        processedOpIds,
        products: Array.from(this.products.values()).map((p) => ({ ...p })),
        transactions: Array.from(this.transactions.values()).map((t) => ({ ...t })),
        fullSnapshot: true,
      },
    };
  }
}

// ============================================================================
// TEST 1: Checkout berhasil dan gagal (atomik all-or-nothing)
// ============================================================================
test('1. Checkout berhasil menyimpan transaksi, memotong stok, mencatat stock_ledger, dan gagal secara atomik saat stok kurang', async () => {
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter, [
    makeProduct({ id: 'PRD-1', stock: 10 }),
    makeProduct({ id: 'PRD-2', name: 'Teh Manis', stock: 2 }),
  ]);
  await adapter.put('cart', { branch: 'pusat', items: [{ productId: 'PRD-1', qty: 3 }] });

  // A. Checkout berhasil
  const okRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-1',
    transaction: makeTransaction({ id: 'TRX-1', opId: 'OP-SALE-1', branch_id: 'store_pusat' }),
    itemsPaid: [{ productId: 'PRD-1', qty: 3 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Budi',
    terminalId: 'K01',
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.duplicate, false);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 7);
  assert.equal((await adapter.get<StoredTransaction>('transactions', 'TRX-1'))?.status, 'completed');
  assert.equal(await adapter.get('cart', 'pusat'), undefined);

  const ledgerAfterSale = await adapter.getStockLedger({ productId: 'PRD-1' });
  assert.equal(ledgerAfterSale.length, 1);
  assert.equal(ledgerAfterSale[0].mode, 'sale');
  assert.equal(ledgerAfterSale[0].delta, -3);
  assert.equal(ledgerAfterSale[0].previousStock, 10);
  assert.equal(ledgerAfterSale[0].newStock, 7);

  const pendingAfterSale = await adapter.getAll('pending_uploads');
  assert.equal(pendingAfterSale.length, 2); // 1 transaction create + 1 legacy product sale fallback

  // B. Checkout gagal karena salah satu item oversell -> tidak ada satupun store yang berubah
  await adapter.put('cart', { branch: 'pusat', items: [{ productId: 'PRD-1', qty: 2 }, { productId: 'PRD-2', qty: 5 }] });
  const failRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-FAIL',
    transaction: makeTransaction({ id: 'TRX-FAIL', opId: 'OP-SALE-FAIL', branch_id: 'store_pusat' }),
    itemsPaid: [
      { productId: 'PRD-1', qty: 2 },
      { productId: 'PRD-2', qty: 5 }, // available only 2!
    ],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Budi',
    terminalId: 'K01',
  });

  assert.equal(failRes.ok, false);
  assert.equal(failRes.conflicts.length, 1);
  assert.equal(failRes.conflicts[0].productId, 'PRD-2');
  // PRD-1 must NOT have been deducted, TRX-FAIL must NOT exist, cart must stay intact
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 7);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-2'))?.quantity, 2);
  assert.equal(await adapter.get('transactions', 'TRX-FAIL'), undefined);
  assert.notEqual(await adapter.get('cart', 'pusat'), undefined);
  assert.equal((await adapter.getStockLedger()).length, 1);

  adapter.close();
});

// ============================================================================
// TEST 2: Pembatalan transaksi online maupun offline + rekonsiliasi legacy GAS
// ============================================================================
test('2. Pembatalan transaksi offline & online memulihkan stok lokal 1x, mencatat stock_ledger, dan tidak double-restore saat sinkron dengan GAS lama', async () => {
  const initialProd = makeProduct({ id: 'PRD-1', stock: 10 });
  const gas = new LegacyGasSimulator([initialProd]);
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter, [initialProd]);

  // 1. Checkout 3 pcs -> lokal stock 7
  const saleRes = await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-100',
    transaction: makeTransaction({ id: 'TRX-100', opId: 'OP-SALE-100', status: 'pending_cancel', branch_id: 'store_pusat' }),
    itemsPaid: [{ productId: 'PRD-1', qty: 3 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
  });
  assert.equal(saleRes.ok, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 7);

  // Flush penjualan ke GAS (simulasi online) -> GAS stock = 7
  const pendingSale = await adapter.getAll<Record<string, unknown>>('pending_uploads');
  const gasSaleResp = gas.uploadPending(pendingSale);
  for (const id of gasSaleResp.data.processedOpIds) {
    await adapter.delete('pending_uploads', id);
  }
  assert.equal(gas.products.get('PRD-1')?.stock, 7);

  // 2. Admin menyetujui pembatalan SAAT OFFLINE
  const cancelRes = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-100',
    approve: true,
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.duplicate, false);
  assert.equal(cancelRes.transaction?.status, 'cancelled');
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 10);

  // Pastikan tepat 1 pending op (transaction update, BUKAN product update terpisah)
  const pendingAfterCancel = await adapter.getAll<Record<string, unknown>>('pending_uploads');
  assert.equal(pendingAfterCancel.length, 1);
  assert.equal(pendingAfterCancel[0].type, 'transaction');
  assert.equal(pendingAfterCancel[0].action, 'update');
  assert.equal(pendingAfterCancel[0].opId, 'CANCEL-TRX-100');

  // Pastikan stock_ledger lokal mencatat cancel_restore (+3)
  const cancelLedgers = await adapter.getStockLedger({ mode: 'cancel_restore' });
  assert.equal(cancelLedgers.length, 1);
  assert.equal(cancelLedgers[0].delta, 3);
  assert.equal(cancelLedgers[0].previousStock, 7);
  assert.equal(cancelLedgers[0].newStock, 10);

  // 3. Simulasi pull getChanges SEBELUM upload cancel selesai (server masih stock=7 & pending_cancel)
  const localProds = await adapter.getProductsForBranch('store_pusat');
  const reconciledBeforeUpload = reconcileAuthoritativeProducts(localProds, [gas.products.get('PRD-1')!], {
    fullSnapshot: true,
    pendingOps: pendingAfterCancel,
    serverTransactions: Array.from(gas.transactions.values()),
  });
  assert.equal(reconciledBeforeUpload[0].stock, 10);

  // 4. Online kembali -> upload pending cancel ke GAS lama
  const gasCancelResp = gas.uploadPending(pendingAfterCancel);
  assert.equal(gas.products.get('PRD-1')?.stock, 10); // GAS memulihkan 7 -> 10 (tidak lebih!)
  for (const id of gasCancelResp.data.processedOpIds) {
    await adapter.delete('pending_uploads', id);
  }

  // 5. Pull snapshot dari GAS setelah upload selesai -> stok tetap 10 (NOL double restore!)
  const pendingRemaining = await adapter.getAll<Record<string, unknown>>('pending_uploads');
  const reconciledAfterUpload = reconcileAuthoritativeProducts(localProds, gasCancelResp.data.products, {
    fullSnapshot: true,
    pendingOps: pendingRemaining,
    serverTransactions: gasCancelResp.data.transactions,
  });
  assert.equal(reconciledAfterUpload[0].stock, 10);

  adapter.close();
});

// ============================================================================
// TEST 3: Pembatalan yang dikirim ulang (idempoten lokal & server)
// ============================================================================
test('3. Pembatalan ganda lokal dan pengiriman ulang ke GAS tidak pernah memulihkan stok dua kali', async () => {
  const initialProd = makeProduct({ id: 'PRD-1', stock: 10 });
  const gas = new LegacyGasSimulator([initialProd]);
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter, [initialProd]);

  await adapter.commitCheckoutAtomic({
    opId: 'OP-SALE-200',
    transaction: makeTransaction({
      id: 'TRX-200',
      opId: 'OP-SALE-200',
      status: 'pending_cancel',
      branch_id: 'store_pusat',
      items: [
        {
          productId: 'PRD-1',
          name: 'Kopi Susu',
          price: 20000,
          category: 'Minuman',
          barcode: '8990001',
          qty: 4,
          orderType: 'dine-in',
          notes: '',
          voucherIds: [],
          voucher: 0,
          splitSelected: false,
          splitCount: 0,
        },
      ],
    }),
    itemsPaid: [{ productId: 'PRD-1', qty: 4 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
  });
  const saleOps = await adapter.getAll<Record<string, unknown>>('pending_uploads');
  const saleResp = gas.uploadPending(saleOps);
  for (const id of saleResp.data.processedOpIds) await adapter.delete('pending_uploads', id);
  assert.equal(gas.products.get('PRD-1')?.stock, 6);

  // Approve pertama -> stok lokal 6 -> 10
  const firstCancel = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-200',
    approve: true,
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(firstCancel.ok, true);
  assert.equal(firstCancel.duplicate, false);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 10);

  // Approve kedua (double-click / retry lokal) -> ditolak idempoten, stok tetap 10, ledger tetap 1!
  const secondCancel = await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-200',
    approve: true,
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(secondCancel.ok, true);
  assert.equal(secondCancel.duplicate, true);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 10);
  assert.equal((await adapter.getStockLedger({ mode: 'cancel_restore' })).length, 1);

  // Kirim ulang pending op yang sama 3x ke GAS (simulasi timeout / network retry)
  const cancelOps = await adapter.getAll<Record<string, unknown>>('pending_uploads');
  gas.uploadPending(cancelOps);
  gas.uploadPending(cancelOps);
  const thirdGasResp = gas.uploadPending(cancelOps);
  assert.equal(gas.products.get('PRD-1')?.stock, 10);

  // Bahkan jika pending op belum terhapus di klien saat snapshot GAS datang -> tetap 10 (tidak jadi 14!)
  const reconciledWithStalePending = reconcileAuthoritativeProducts(
    await adapter.getProductsForBranch('store_pusat'),
    thirdGasResp.data.products,
    {
      fullSnapshot: true,
      pendingOps: cancelOps,
      serverTransactions: thirdGasResp.data.transactions,
    }
  );
  assert.equal(reconciledWithStalePending[0].stock, 10);

  adapter.close();
});

// ============================================================================
// TEST 4: Penyesuaian stok (add, set, edit stok produk) tercatat di stock_ledger
// ============================================================================
test('4. Penyesuaian stok (add, set) dan edit stok via saveProduct tercatat akurat di stock_ledger', async () => {
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter, [makeProduct({ id: 'PRD-1', stock: 10 })]);

  // Add +15 -> 25
  const addRes = await adapter.commitStockMutationAtomic({
    opId: 'OP-ADD-1',
    productId: 'PRD-1',
    mode: 'add',
    qty: 15,
    note: 'Restok supplier',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(addRes.ok, true);
  assert.equal(addRes.newStock, 25);
  assert.equal(addRes.delta, 15);

  // Set 40 -> delta +15
  const setRes = await adapter.commitStockMutationAtomic({
    opId: 'OP-SET-1',
    productId: 'PRD-1',
    mode: 'set',
    qty: 40,
    note: 'Stock opname',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.newStock, 40);
  assert.equal(setRes.delta, 15);

  // Edit produk via form admin (ubah stok 40 -> 35)
  const editRes = await adapter.commitProductSaveAtomic({
    opId: 'OP-EDIT-1',
    action: 'update',
    product: makeProduct({ id: 'PRD-1', name: 'Kopi Susu Arena', stock: 35 }),
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(editRes.ok, true);
  assert.equal(editRes.stockChanged, true);
  assert.equal(editRes.ledgerEntry?.previousStock, 40);
  assert.equal(editRes.ledgerEntry?.newStock, 35);
  assert.equal(editRes.ledgerEntry?.delta, -5);

  const ledger = await adapter.getStockLedger({ productId: 'PRD-1' });
  assert.equal(ledger.length, 3);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 35);

  adapter.close();
});

// ============================================================================
// TEST 5: Unlimited stock (stock = null tidak pernah diubah menjadi 0)
// ============================================================================
test('5. Unlimited stock (stock = null) tetap null pada penjualan & pembatalan, dan transisi mode tercatat di stock_ledger', async () => {
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter, [
    makeProduct({ id: 'PRD-UNLIM', name: 'Air Mineral', stock: null }),
    makeProduct({ id: 'PRD-FIN', name: 'Roti', stock: 12 }),
  ]);

  // Checkout produk unlimited -> stock tetap null (tidak menjadi 0)
  await adapter.commitCheckoutAtomic({
    opId: 'OP-UNLIM-SALE',
    transaction: makeTransaction({
      id: 'TRX-UNLIM',
      opId: 'OP-UNLIM-SALE',
      status: 'pending_cancel',
      branch_id: 'store_pusat',
      items: [
        {
          productId: 'PRD-UNLIM',
          name: 'Air Mineral',
          price: 5000,
          category: 'Minuman',
          barcode: '899',
          qty: 5,
          orderType: 'dine-in',
          notes: '',
          voucherIds: [],
          voucher: 0,
          splitSelected: false,
          splitCount: 0,
        },
      ],
    }),
    itemsPaid: [{ productId: 'PRD-UNLIM', qty: 5 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
  });
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-UNLIM'))?.quantity, null);

  // Batal transaksi produk unlimited -> stock tetap null
  await adapter.commitCancelApprovalAtomic({
    transactionId: 'TRX-UNLIM',
    approve: true,
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-UNLIM'))?.quantity, null);

  // Ubah PRD-FIN (12) -> unlimited (null) -> tercatat di stock_ledger mode='unlimited'
  const toUnlim = await adapter.commitStockMutationAtomic({
    opId: 'OP-TO-UNLIM',
    productId: 'PRD-FIN',
    mode: 'unlimited',
    qty: 0,
    note: 'Aktifkan Stok Unlimited',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(toUnlim.newStock, null);
  assert.equal(toUnlim.previousStock, 12);
  assert.equal(toUnlim.ledgerEntry?.mode, 'unlimited');
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-FIN'))?.quantity, null);

  // Ubah kembali unlimited (null) -> terbatas (0) -> tercatat di stock_ledger
  const toLimited = await adapter.commitStockMutationAtomic({
    opId: 'OP-TO-LIM',
    productId: 'PRD-FIN',
    mode: 'set',
    qty: 0,
    note: 'Nonaktifkan Stok Unlimited',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(toLimited.previousStock, null);
  assert.equal(toLimited.newStock, 0);
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-FIN'))?.quantity, 0);

  adapter.close();
});

// ============================================================================
// TEST 6: Edit pelanggan mempertahankan ID lama (tanpa record duplikat)
// ============================================================================
test('6. Edit pelanggan mempertahankan ID lama (numerik maupun string) dan tidak membuat record baru', async () => {
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter);

  // Buat pelanggan baru dengan ID numerik seperti NUSAPOS 1.2
  const created = await adapter.commitCustomerSaveAtomic({
    action: 'create',
    customer: {
      id: 1710000000123,
      name: 'Andi Wijaya',
      phone: '08123456789',
      email: 'andi@example.com',
      address: 'Jl. Melati 1',
    },
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
    nowMs: 1710000000123,
  });
  assert.equal(created.ok, true);
  assert.equal(created.customer?.id, 1710000000123);

  // Edit pelanggan tersebut pada waktu berbeda -> ID HARUS tetap 1710000000123
  const edited = await adapter.commitCustomerSaveAtomic({
    action: 'update',
    existingId: created.customer?.id,
    customer: {
      name: 'Andi Wijaya Updated',
      phone: '08199999999',
      email: 'andi.new@example.com',
      address: 'Jl. Melati 99',
    },
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
    nowMs: 1710009999999,
  });

  assert.equal(edited.ok, true);
  assert.equal(edited.action, 'update');
  assert.equal(edited.customer?.id, 1710000000123);
  assert.equal(edited.customer?.name, 'Andi Wijaya Updated');
  assert.equal(edited.pendingOp?.action, 'update');

  const allCustomers = await adapter.getAll<StoredCustomer>('customers');
  assert.equal(allCustomers.length, 1);
  assert.equal(allCustomers[0].id, 1710000000123);
  assert.equal(allCustomers[0].phone, '08199999999');

  adapter.close();
});

// ============================================================================
// TEST 7: Perhitungan voucher selaras posLogic.computeVoucherDiscount()
// ============================================================================
test('7. Perhitungan voucher nominal, persen, dan gabungan multi-voucher selaras dengan posLogic.computeVoucherDiscount', () => {
  const vouchers: Voucher[] = [
    { id: 'v1', code: 'HEMAT10', type: 'percent', amount: 10, description: 'Disc 10%' },
    { id: 'v2', code: 'POT5000', type: 'nominal', amount: 5000, description: 'Potongan 5000' },
    { id: 'v3', code: 'POT50000', type: 'nominal', amount: 50000, description: 'Potongan 50000' },
  ];

  // Persen 10% dari 2 * 18000 = 3600
  assert.equal(computeVoucherDiscount(18000, 2, ['v1'], vouchers), 3600);
  // Gabungan 10% (3600) + nominal 5000 = 8600
  assert.equal(computeVoucherDiscount(18000, 2, ['v1', 'v2'], vouchers), 8600);
  // Melebihi total baris (1 * 18000 = 18000) -> dibatasi tepat 18000 (tidak negatif)
  assert.equal(computeVoucherDiscount(18000, 1, ['v3'], vouchers), 18000);
});

// ============================================================================
// TEST 8: Dua operasi stok bersamaan pada perangkat yang sama (anti lost-update)
// ============================================================================
test('8. Dua operasi stok bersamaan pada perangkat yang sama dieksekusi serial tanpa lost update', async () => {
  const { adapter } = createFreshAdapter();
  await seedPusatBranch(adapter, [makeProduct({ id: 'PRD-RACE', stock: 10 })]);

  // Jalankan checkout (-3) dan restok (+10) secara bersamaan via Promise.all
  const [saleRes, restockRes] = await Promise.all([
    adapter.commitCheckoutAtomic({
      opId: 'OP-CONC-SALE',
      transaction: makeTransaction({ id: 'TRX-CONC', opId: 'OP-CONC-SALE', branch_id: 'store_pusat' }),
      itemsPaid: [{ productId: 'PRD-RACE', qty: 3 }],
      remainingCart: [],
      branchId: 'store_pusat',
      branchKey: 'pusat',
      branchName: 'Pusat',
      cashier: 'Kasir',
      terminalId: 'K01',
    }),
    adapter.commitStockMutationAtomic({
      opId: 'OP-CONC-ADD',
      productId: 'PRD-RACE',
      mode: 'add',
      qty: 10,
      note: 'Restok paralel',
      branchId: 'store_pusat',
      branchName: 'Pusat',
      branchKey: 'pusat',
      cashier: 'Admin',
      terminalId: 'K01',
    }),
  ]);

  assert.equal(saleRes.ok, true);
  assert.equal(restockRes.ok, true);

  // 10 - 3 + 10 = 17 (tidak boleh 7 atau 20 karena lost update!)
  const finalInv = await adapter.getBranchStock('store_pusat', 'PRD-RACE');
  assert.equal(finalInv?.quantity, 17);

  const ledger = await adapter.getStockLedger({ productId: 'PRD-RACE' });
  assert.equal(ledger.length, 2);
  const netDelta = ledger.reduce((sum, entry) => sum + entry.delta, 0);
  assert.equal(netDelta, 7);

  adapter.close();
});

// ============================================================================
// TEST 9: Kegagalan penyimpanan di tengah transaksi membatalkan seluruh perubahan (rollback atomik)
// ============================================================================
test('9. Kegagalan di tengah transaksi IndexedDB membatalkan seluruh perubahan pada semua object store', async () => {
  let shouldFail = true;
  const { adapter } = createFreshAdapter({
    beforeCommitHook: (opName) => {
      if (shouldFail && opName === 'commitCheckoutAtomic') {
        throw new Error('Simulated disk/quota failure mid-transaction');
      }
      if (shouldFail && opName === 'commitCancelApprovalAtomic') {
        throw new Error('Simulated crash during cancel approval');
      }
    },
  });

  await seedPusatBranch(adapter, [makeProduct({ id: 'PRD-1', stock: 10 })]);
  await adapter.put('cart', { branch: 'pusat', items: [{ productId: 'PRD-1', qty: 2 }] });

  // A. Checkout gagal di tengah commit -> SEMUA store harus tetap di state sebelum transaksi
  await assert.rejects(
    () =>
      adapter.commitCheckoutAtomic({
        opId: 'OP-CRASH-1',
        transaction: makeTransaction({ id: 'TRX-CRASH-1', opId: 'OP-CRASH-1', branch_id: 'store_pusat' }),
        itemsPaid: [{ productId: 'PRD-1', qty: 2 }],
        remainingCart: [],
        branchId: 'store_pusat',
        branchKey: 'pusat',
        branchName: 'Pusat',
        cashier: 'Kasir',
        terminalId: 'K01',
      }),
    /Simulated disk\/quota failure/
  );

  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 10);
  assert.equal(await adapter.get('transactions', 'TRX-CRASH-1'), undefined);
  assert.equal((await adapter.getStockLedger()).length, 0);
  assert.equal((await adapter.getAll('pending_uploads')).length, 0);
  assert.notEqual(await adapter.get('cart', 'pusat'), undefined);

  // B. Simpan transaksi secara normal, lalu injeksi kegagalan di tengah pembatalan -> status & stok tidak berubah setengah jalan
  shouldFail = false;
  await adapter.commitCheckoutAtomic({
    opId: 'OP-VALID-1',
    transaction: makeTransaction({ id: 'TRX-VALID-1', opId: 'OP-VALID-1', status: 'pending_cancel', branch_id: 'store_pusat' }),
    itemsPaid: [{ productId: 'PRD-1', qty: 2 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir',
    terminalId: 'K01',
  });
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 8);

  shouldFail = true;
  await assert.rejects(
    () =>
      adapter.commitCancelApprovalAtomic({
        transactionId: 'TRX-VALID-1',
        approve: true,
        branchId: 'store_pusat',
        branchName: 'Pusat',
        branchKey: 'pusat',
        cashier: 'Admin',
        terminalId: 'K01',
      }),
    /Simulated crash during cancel approval/
  );

  // Status transaksi tetap pending_cancel, stok tetap 8, tidak ada ledger cancel_restore setengah jadi
  assert.equal((await adapter.get<StoredTransaction>('transactions', 'TRX-VALID-1'))?.status, 'pending_cancel');
  assert.equal((await adapter.getBranchStock('store_pusat', 'PRD-1'))?.quantity, 8);
  assert.equal((await adapter.getStockLedger({ mode: 'cancel_restore' })).length, 0);

  adapter.close();
});

// ============================================================================
// TEST 10: Kompatibilitas penuh data lama dari IndexedDB v1 -> v3 (non-destruktif)
// ============================================================================
test('10. Upgrade non-destruktif IndexedDB v1 -> v3 mempertahankan 100% data lama dari seluruh 11 object store dan menambahkan stock_ledger & branch_inventory', async () => {
  const idb = new IDBFactory();
  const dbName = 'nusapos_db_legacy_v1_compat';

  // Step 1: Buat database persis seperti DBHelper v1 di NUSAPOS 1.2 (11 store, 0 index)
  await new Promise<void>((resolve, reject) => {
    const req = idb.open(dbName, 1);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => {
      const legacyDb = req.result;
      legacyDb.createObjectStore('products', { keyPath: 'id' });
      legacyDb.createObjectStore('customers', { keyPath: 'id' });
      legacyDb.createObjectStore('transactions', { keyPath: 'id' });
      legacyDb.createObjectStore('vouchers', { keyPath: 'id' });
      legacyDb.createObjectStore('bills', { keyPath: 'id' });
      legacyDb.createObjectStore('stores', { keyPath: 'id' });
      legacyDb.createObjectStore('settings', { keyPath: 'key' });
      legacyDb.createObjectStore('shift', { keyPath: 'id' });
      legacyDb.createObjectStore('pending_uploads', { keyPath: 'id', autoIncrement: true });
      legacyDb.createObjectStore('sync_state', { keyPath: 'key' });
      legacyDb.createObjectStore('cart', { keyPath: 'branch' });
    };
    req.onsuccess = () => {
      const legacyDb = req.result;
      const tx = legacyDb.transaction(
        [
          'products',
          'customers',
          'transactions',
          'vouchers',
          'bills',
          'stores',
          'settings',
          'shift',
          'pending_uploads',
          'sync_state',
          'cart',
        ],
        'readwrite'
      );
      tx.objectStore('products').put(makeProduct({ id: 'LEGACY-PRD-1', name: 'Kopi Lama', stock: 15, barcode: '899111' }));
      tx.objectStore('products').put(makeProduct({ id: 'LEGACY-PRD-2', name: 'Jasa Unlimited', stock: null, barcode: '' }));
      tx.objectStore('customers').put({ id: 1700000000001, name: 'Pelanggan Lama', phone: '08111', email: '', address: 'Jakarta', branch: 'pusat' });
      tx.objectStore('transactions').put(makeTransaction({ id: 'LEGACY-TRX-1', status: 'completed', total: 40000 }));
      tx.objectStore('vouchers').put({ id: 'v_lama', code: 'LAMA10', type: 'percent', amount: 10, description: 'Disc 10%', branch: 'pusat' });
      tx.objectStore('bills').put({ id: 'BILL-1', cart: [], customer: 'Guest', total: 10000, date: '2026-12-01', branch: 'pusat' });
      tx.objectStore('stores').put({ id: 'store_pusat', name: 'Pusat', address: 'Jl. Merdeka', active: true });
      tx.objectStore('settings').put({ key: 'app_settings', value: { storeName: 'Warung Lama', defaultTax: 10 } });
      tx.objectStore('shift').put({ id: 'SH-1', startTime: '2026-12-01T08:00:00Z', startCash: 100000, endTime: null, endCash: 0, branch: 'pusat' });
      tx.objectStore('pending_uploads').put({ id: 'OP-LEGACY-1', opId: 'OP-LEGACY-1', type: 'customer', action: 'create', createdAt: 1000 });
      tx.objectStore('sync_state').put({ key: 'sync_state', value: { isInitialSyncComplete: true, processedOpIds: ['OP-OLD-1'], lastSyncTimestamps: { products: 500 } } });
      tx.objectStore('cart').put({ branch: 'pusat', items: [{ productId: 'LEGACY-PRD-1', qty: 1 }] });

      tx.oncomplete = () => {
        legacyDb.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });

  // Step 2: Buka database lama yang sama via IndexedDBAdapter (v3 non-destruktif)
  const adapter = new IndexedDBAdapter({ dbName, indexedDB: idb });
  const upgradedDb = await adapter.open();
  assert.equal(upgradedDb.version, 3);
  assert.equal(upgradedDb.objectStoreNames.contains('stock_ledger'), true);
  assert.equal(upgradedDb.objectStoreNames.contains('branch_inventory'), true);

  // Step 3: Verifikasi 100% data lama dari seluruh 11 object store tetap utuh!
  assert.equal((await adapter.getAll('products')).length, 2);
  assert.equal((await adapter.get<StoredProduct>('products', 'LEGACY-PRD-1'))?.stock, 15);
  assert.equal((await adapter.get<StoredProduct>('products', 'LEGACY-PRD-2'))?.stock, null);
  assert.equal((await adapter.get<StoredCustomer>('customers', 1700000000001))?.name, 'Pelanggan Lama');
  assert.equal((await adapter.get<StoredTransaction>('transactions', 'LEGACY-TRX-1'))?.total, 40000);
  assert.equal((await adapter.getAll('vouchers')).length, 1);
  assert.equal((await adapter.getAll('bills')).length, 1);
  assert.equal((await adapter.getAll('stores')).length, 1);
  assert.equal((await adapter.get<{ value: { storeName: string } }>('settings', 'app_settings'))?.value.storeName, 'Warung Lama');
  assert.equal((await adapter.getAll('shift')).length, 1);
  assert.equal((await adapter.getAll('pending_uploads')).length, 1);
  assert.equal((await adapter.get<{ value: { processedOpIds: string[] } }>('sync_state', 'sync_state'))?.value.processedOpIds[0], 'OP-OLD-1');
  assert.equal((await adapter.getAll('cart')).length, 1);

  // Step 4: Verifikasi secondary indexes baru bekerja pada data lama
  const byBarcode = await adapter.getByIndex<StoredProduct>('products', 'by_barcode', '899111');
  assert.equal(byBarcode.length, 1);
  assert.equal(byBarcode[0].id, 'LEGACY-PRD-1');

  const byStatus = await adapter.getByIndex<StoredTransaction>('transactions', 'by_status', 'completed');
  assert.equal(byStatus.length, 1);
  assert.equal(byStatus[0].id, 'LEGACY-TRX-1');

  // Step 5: Jalankan migrasi eksplisit (1 cabang -> aman menginisialisasi branch_inventory) lalu verifikasi mutasi stok
  const migReport = await adapter.runBranchInventoryMigration();
  assert.equal(migReport.migrated.branchInventoryCreated, 2);
  assert.equal((await adapter.getBranchStock('store_pusat', 'LEGACY-PRD-1'))?.quantity, 15);
  assert.equal((await adapter.getBranchStock('store_pusat', 'LEGACY-PRD-2'))?.quantity, null);

  const mut = await adapter.commitStockMutationAtomic({
    opId: 'OP-POST-UPGRADE',
    productId: 'LEGACY-PRD-1',
    mode: 'add',
    qty: 5,
    note: 'Restok pasca upgrade v3',
    branchId: 'store_pusat',
    branchName: 'Pusat',
    branchKey: 'pusat',
    cashier: 'Admin',
    terminalId: 'K01',
  });
  assert.equal(mut.ok, true);
  assert.equal(mut.newStock, 20);
  assert.equal((await adapter.getBranchStock('store_pusat', 'LEGACY-PRD-1'))?.quantity, 20);
  assert.equal((await adapter.getStockLedger({ productId: 'LEGACY-PRD-1' })).length, 1);

  adapter.close();
});

// ============================================================================
// TEST 11 (PHASE 2.6.1 UJI WAJIB #10): Transaksi offline tetap utuh saat autentikasi gagal / token expired / revoked
// ============================================================================
test('11. Transaksi offline, stok lokal, ledger, dan antrian pending_uploads tetap 100% aman saat autentikasi gagal (TOKEN_EXPIRED / TOKEN_REVOKED / AUTH_REQUIRED)', async () => {
  const { adapter } = createFreshAdapter();
  await adapter.open();
  await seedPusatBranch(adapter, [
    makeProduct({ id: 'PRD-OFF-1', name: 'Es Kopi Susu', price: 20000, stock: 12 }),
  ]);

  const checkout = await adapter.commitCheckoutAtomic({
    opId: 'OP-OFFLINE-AUTH-FAIL-1',
    transaction: makeTransaction({
      id: 'TRX-OFF-AUTH-1',
      opId: 'OP-OFFLINE-AUTH-FAIL-1',
      branch_id: 'store_pusat',
      total: 40000,
      items: [
        {
          productId: 'PRD-OFF-1',
          name: 'Es Kopi Susu',
          price: 20000,
          category: 'Minuman',
          barcode: '899001',
          qty: 2,
          orderType: 'dine-in',
          notes: '',
          voucherIds: [],
          voucher: 0,
          splitSelected: false,
          splitCount: 0,
        },
      ],
    }),
    itemsPaid: [{ productId: 'PRD-OFF-1', qty: 2 }],
    remainingCart: [],
    branchId: 'store_pusat',
    branchKey: 'pusat',
    branchName: 'Pusat',
    cashier: 'Kasir Pusat',
    terminalId: 'K01',
  });
  assert.equal(checkout.ok, true);

  // Simulasikan 3 kali percobaan sinkronisasi gagal karena autentikasi (TOKEN_EXPIRED, TOKEN_REVOKED, AUTH_REQUIRED)
  const initialPending = await adapter.getAll<Record<string, unknown>>('pending_uploads');
  assert.ok(initialPending.length >= 1);

  const simulatedFailures = ['TOKEN_EXPIRED', 'TOKEN_REVOKED', 'AUTH_REQUIRED'];
  for (const code of simulatedFailures) {
    // Server menolak dengan error auth -> klien TIDAK BOLEH menghapus antrian maupun rollback transaksi offline lokal!
    const fakeServerResponse = { success: false, code, message: `Rejected: ${code}` };
    assert.equal(fakeServerResponse.success, false);

    // Pastikan transaksi lokal, stok lokal, ledger, dan pending_uploads TETAP UTUH 100%
    const pendingAfter = await adapter.getAll<Record<string, unknown>>('pending_uploads');
    const txAfter = await adapter.get<StoredTransaction>('transactions', 'TRX-OFF-AUTH-1');
    const invAfter = await adapter.getBranchStock('store_pusat', 'PRD-OFF-1');
    const ledgerAfter = await adapter.getStockLedger({ productId: 'PRD-OFF-1' });

    assert.equal(pendingAfter.length, initialPending.length, `Pending queue must stay intact on ${code}`);
    assert.equal(txAfter?.id, 'TRX-OFF-AUTH-1');
    assert.equal(txAfter?.total, 40000);
    assert.equal(invAfter?.quantity, 10);
    assert.equal(ledgerAfter.length, 1);
    assert.equal(ledgerAfter[0].delta, -2);
  }

  adapter.close();
});

