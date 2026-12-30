import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { IndexedDBAdapter } from '../db/IndexedDBAdapter';
import { buildBackupPackage, restoreBackupPackage } from './backupRestoreService';
import { applyIncomingLanSyncPacket } from './lanSyncService';
import {
  loadVeloFlowDataset,
  saveVeloFlowDataset,
  syncRecipesToPosProducts,
} from './veloFlowService';
import {
  buildUnifiedSalesRecords,
  calculateShoppingForecast,
  computeSalesProfitMetrics,
  createEmptyVeloFlowDataset,
  forecastMenuPlanFromSales,
  getProductFinancials,
} from '../utils/veloFlowEngine';
import { buildBackupSpreadsheetSheets } from '../utils/backupSpreadsheet';
import { buildMultiSheetXlsxBytes, parseXlsxBytes } from '../utils/veloSpreadsheet';
import type { StoredProduct, StoredTransaction } from '../db/types';
import type { StoreBranch } from '../types/pos';
import type { VeloIngredient, VeloRecipeProduct } from '../types/veloFlow';

function createDb(name: string): IndexedDBAdapter {
  return new IndexedDBAdapter({
    dbName: `NusaPOS_VeloTest_${name}_${Date.now()}_${Math.random()}`,
  });
}

test('VELO-01: Two-way Recipe HPP sync updates NusaPOS products costPrice, forecasts from real POS sales, and reconciles profit', async () => {
  const db = createDb('velo01');
  await db.open();

  const store: StoreBranch = {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Utama 1',
    active: true,
    updatedAt: 1700000000000,
  };
  await db.put('stores', store);

  const posProduct: StoredProduct = {
    id: 'PRD-KOPI-01',
    name: 'Kopi Susu Gula Aren',
    barcode: '899001',
    category: 'Minuman',
    price: 18000,
    costPrice: 0,
    stock: 25,
    storeId: 'store_pusat',
    branch_id: 'store_pusat',
    version: 1,
    updatedAt: 1700000000000,
  };
  await db.put('products', posProduct);

  const ingredients: VeloIngredient[] = [
    {
      id: 'bhn-kopi',
      kode: 'BHN-01',
      tenant: 'PUSAT',
      nama: 'Biji Kopi House Blend 1kg',
      kategori: 'Bahan Kering',
      harga_beli: 150000,
      satuan_beli: 'Pack',
      konversi: 1000,
      satuan_pakai: 'Gram',
      stok: 300,
      updatedAt: 1700000001000,
    },
    {
      id: 'bhn-susu',
      kode: 'BHN-02',
      tenant: 'PUSAT',
      nama: 'Susu UHT Full Cream 1ltr',
      kategori: 'Minuman & Susu',
      harga_beli: 20000,
      satuan_beli: 'Botol',
      konversi: 1000,
      satuan_pakai: 'Mililiter',
      stok: 500,
      updatedAt: 1700000001000,
    },
  ];

  const recipe: VeloRecipeProduct = {
    id: 'rcp-kopi-01',
    linkedPosProductId: 'PRD-KOPI-01',
    tenant: 'PUSAT',
    nama: 'Kopi Susu Gula Aren',
    fixedPrice: 18000,
    margin: 0,
    recipe: [
      { id: 'bhn-kopi', nama: 'Biji Kopi House Blend 1kg', qty: 18, unit: 'Gram' }, // 18 * 150 = 2700
      { id: 'bhn-susu', nama: 'Susu UHT Full Cream 1ltr', qty: 120, unit: 'Mililiter' }, // 120 * 20 = 2400
    ],
    additionalCosts: [{ name: 'Cup & Sedotan', amount: 1400 }],
    updatedAt: 1700000002000,
  };

  const fin = getProductFinancials(recipe, ingredients);
  assert.equal(Math.round(fin.totalHPP), 6500);
  assert.equal(Math.round(fin.profit), 11500);

  const syncRes = await syncRecipesToPosProducts(db, {
    recipes: [recipe],
    ingredients,
    stores: [store],
    syncSellPrice: false,
    createIfMissing: false,
  });

  assert.equal(syncRes.touchedProducts.length, 1);
  const updatedPosProd = await db.get<StoredProduct>('products', 'PRD-KOPI-01');
  assert.equal(updatedPosProd?.costPrice, 6500);
  assert.equal(updatedPosProd?.price, 18000);

  // Record a real completed POS transaction and verify Ramal + Keuntungan read it automatically
  const tx: StoredTransaction = {
    id: 'TRX-K01-20261230-0001',
    idempotencyKey: 'IDEMP-VELO-1',
    date: '2026-12-30T10:15:00.000Z',
    items: [
      {
        productId: 'PRD-KOPI-01',
        name: 'Kopi Susu Gula Aren',
        price: 18000,
        category: 'Minuman',
        barcode: '899001',
        qty: 10,
        orderType: 'take-away',
        notes: '',
        voucherIds: [],
        voucher: 0,
        splitSelected: false,
        splitCount: 0,
      },
    ],
    subtotal: 180000,
    tax: 0,
    service: 0,
    taxRate: 0,
    serviceRate: 0,
    total: 180000,
    payAmount: 200000,
    change: 20000,
    method: 'cash',
    customer: 'Guest',
    cashier: 'Kasir Pusat',
    branch: 'Pusat',
    storeId: 'store_pusat',
    branch_id: 'store_pusat',
    terminalId: 'K01',
    shiftId: 'SHF-1',
    status: 'completed',
    synced: true,
  };
  await db.put('transactions', tx);

  const unifiedSales = buildUnifiedSalesRecords({
    posTransactions: [tx],
    stores: [store],
    importedSales: [],
  });
  assert.equal(unifiedSales.length, 1);
  assert.equal(unifiedSales[0].qty, 10);
  assert.equal(unifiedSales[0].source, 'pos');

  const planRes = forecastMenuPlanFromSales({
    salesData: unifiedSales,
    products: syncRes.updatedRecipes,
    startDate: '2026-12-30',
    endDate: '2026-12-30',
    roundUp: true,
  });
  assert.equal(planRes.plans.length, 1);
  assert.equal(planRes.plans[0].qty, 10);

  const shop = calculateShoppingForecast({
    menuPlans: planRes.plans,
    products: syncRes.updatedRecipes,
    ingredients,
    routineRules: [],
    days: 7,
    bufferPct: 0,
  });
  // 10 cups/day * 7 days = 70 cups -> 70 * 18g = 1260g coffee (stock 300g -> net 960g -> 1 Pack)
  // 70 * 120ml = 8400ml milk (stock 500ml -> net 7900ml -> 8 Botol)
  assert.equal(shop.shortageItemCount, 2);
  assert.equal(shop.totalOrderCost, 1 * 150000 + 8 * 20000);

  const profit = computeSalesProfitMetrics({
    recipes: syncRes.updatedRecipes,
    ingredients,
    salesData: unifiedSales,
    shrinkageRecords: [],
  });
  assert.equal(profit.totalRevenue, 180000);
  assert.equal(profit.totalActualHpp, 65000);
  assert.equal(profit.netMarginRp, 115000);

  db.close();
});

test('VELO-02: Velo Flow dataset persists in Device/Drive Backup JSON, merges cleanly across devices, syncs over LAN, and exports Spreadsheet sheets', async () => {
  const dbA = createDb('velo02A');
  const dbB = createDb('velo02B');
  await dbA.open();
  await dbB.open();

  const store: StoreBranch = {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Utama 1',
    active: true,
    updatedAt: 1700000000000,
  };
  await dbA.put('stores', store);
  await dbB.put('stores', store);

  const dsA = {
    ...createEmptyVeloFlowDataset(),
    ingredients: [
      {
        id: 'bhn-gula',
        kode: 'BHN-99',
        tenant: 'GENERAL',
        nama: 'Gula Aren Cair 1ltr',
        kategori: 'Minuman & Susu',
        harga_beli: 45000,
        satuan_beli: 'Botol',
        konversi: 1000,
        satuan_pakai: 'Mililiter',
        stok: 2000,
        updatedAt: 1000,
      },
    ],
    recipes: [
      {
        id: 'rcp-aren',
        tenant: 'GENERAL',
        nama: 'Es Kopi Aren',
        fixedPrice: 20000,
        margin: 50,
        recipe: [{ id: 'bhn-gula', nama: 'Gula Aren Cair 1ltr', qty: 30, unit: 'Mililiter' }],
        additionalCosts: [],
        updatedAt: 1000,
      },
    ],
  };

  const savedA = await saveVeloFlowDataset(dbA, dsA);
  const pkg = await buildBackupPackage(dbA, {
    branchId: 'store_pusat',
    scope: 'full_database',
    reason: 'manual',
    createdByRole: 'admin',
  });

  // Verify Google Drive Spreadsheet includes Bahan_Baku & Resep_HPP sheets
  const sheets = buildBackupSpreadsheetSheets(pkg);
  const sheetNames = sheets.map((s) => s.name);
  assert.ok(sheetNames.includes('Bahan_Baku'));
  assert.ok(sheetNames.includes('Resep_HPP'));

  // Device B already has a newer local ingredient; merge_dedupe must keep both!
  await saveVeloFlowDataset(dbB, {
    ...createEmptyVeloFlowDataset(),
    ingredients: [
      {
        id: 'bhn-teh',
        kode: 'BHN-100',
        tenant: 'GENERAL',
        nama: 'Daun Teh Melati 500gr',
        kategori: 'Bahan Kering',
        harga_beli: 30000,
        satuan_beli: 'Pack',
        konversi: 500,
        satuan_pakai: 'Gram',
        stok: 1000,
        updatedAt: 2000,
      },
    ],
  });

  const restoreRes = await restoreBackupPackage(dbB, JSON.stringify(pkg), {
    accessContext: { sessionRole: 'admin', sessionBranchId: 'store_pusat' },
    mode: 'merge_dedupe',
    skipPreRestoreBackup: true,
  });
  assert.equal(restoreRes.ok, true);

  const mergedB = await loadVeloFlowDataset(dbB);
  assert.equal(mergedB.ingredients.length, 2);
  assert.equal(mergedB.recipes.length, 1);

  // Verify LAN Sync packet updates stock across devices
  const updatedGula = {
    ...savedA,
    updatedAt: Date.now() + 5000,
    ingredients: [
      {
        ...savedA.ingredients[0],
        stok: 1500,
        updatedAt: 5000,
      },
    ],
  };
  await applyIncomingLanSyncPacket(
    dbB,
    {
      v: 1,
      opId: 'lan-velo-1',
      deviceId: 'device-A',
      branchId: 'store_pusat',
      scope: 'all',
      kind: 'velo',
      sentAt: Date.now(),
      veloFlow: updatedGula,
    },
    { activeBranchId: 'store_pusat', localDeviceId: 'device-B' }
  );

  const afterLanB = await loadVeloFlowDataset(dbB);
  const gulaOnB = afterLanB.ingredients.find((i) => i.id === 'bhn-gula');
  assert.equal(gulaOnB?.stok, 1500);

  // Verify zero-dependency .xlsx round-trip
  const xlsxBytes = buildMultiSheetXlsxBytes([
    {
      name: 'Data_Bahan',
      headers: ['Kode', 'Nama_Bahan', 'Harga_Beli', 'Konversi'],
      rows: [['788953', 'Saus Tiram 510gr', 41667, 510]],
    },
  ]);
  const parsedRows = await parseXlsxBytes(xlsxBytes);
  assert.equal(parsedRows.length, 1);
  assert.equal(parsedRows[0]['Kode'], '788953');
  assert.equal(parsedRows[0]['Nama_Bahan'], 'Saus Tiram 510gr');

  dbA.close();
  dbB.close();
});
