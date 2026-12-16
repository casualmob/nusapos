import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBackupSpreadsheetSheets,
  buildBackupXlsxBytes,
  buildSpreadsheetFileName,
} from './backupSpreadsheet';
import { uploadBackupSpreadsheetToDrive } from '../services/googleDriveService';
import type { NusaPosBackupPackage } from '../types/googleDrive';

function createSampleBackupPackage(): NusaPosBackupPackage {
  return {
    format: 'nusapos-backup',
    formatVersion: 1,
    appVersion: '3.0.0',
    dbEngine: 'sqlite',
    schemaVersion: 3,
    createdAt: '2026-12-11T08:30:00.000Z',
    branchId: 'store_pusat',
    branchName: 'Cabang Pusat',
    scope: 'full_database',
    reason: 'manual',
    createdByRole: 'admin',
    createdByGoogleEmail: 'owner@nusapos.id',
    recordCounts: {
      stores: 1,
      products: 1,
      branch_inventory: 1,
      transactions: 1,
      stock_ledger: 0,
      customers: 1,
      vouchers: 0,
      bills: 0,
      shift: 1,
      pending_uploads: 0,
      settings: 0,
      sync_state: 0,
      cart: 0,
    },
    checksumSha256: 'a'.repeat(64),
    payload: {
      stores: [
        {
          id: 'store_pusat',
          branch_id: 'store_pusat',
          name: 'Cabang Pusat',
          address: 'Jl. Merdeka 10',
          active: true,
        },
      ],
      products: [
        {
          id: 'PRD-01',
          barcode: '899123',
          name: '=HYPERLINK("http://evil") Kopi & Teh',
          category: 'Minuman',
          price: 18000,
          stock: 42,
          storeId: 'all',
          version: 1,
          updatedAt: 1700000000000,
        },
      ],
      branch_inventory: [
        {
          id: 'store_pusat::PRD-01',
          branch_id: 'store_pusat',
          product_id: 'PRD-01',
          quantity: 42,
          updated_at: 1700000000000,
          version: 1,
        },
      ],
      transactions: [
        {
          id: 'TRX-20261211-01',
          idempotencyKey: 'IDEMP-1',
          date: '2026-12-11T08:15:00.000Z',
          items: [
            {
              productId: 'PRD-01',
              name: '=SUM(A1:A2)',
              price: 18000,
              category: 'Minuman',
              barcode: '899123',
              qty: 2,
              orderType: 'dine-in',
              notes: '',
              voucherIds: [],
              voucher: 0,
              splitSelected: false,
              splitCount: 0,
            },
          ],
          subtotal: 36000,
          tax: 0,
          service: 0,
          taxRate: 0,
          serviceRate: 0,
          total: 36000,
          payAmount: 50000,
          change: 14000,
          method: 'qris',
          customer: 'Andi <VIP>',
          cashier: 'Kasir Pagi',
          terminalId: 'K01',
          shiftId: 'SHF-1',
          branch: 'Cabang Pusat',
          storeId: 'store_pusat',
          branch_id: 'store_pusat',
          status: 'completed',
          synced: true,
        },
      ],
      stock_ledger: [],
      customers: [
        {
          id: 'CUST-1',
          name: 'Andi <VIP>',
          phone: '0812345678',
          email: 'andi@example.com',
          address: 'Jakarta',
          branch_id: 'store_pusat',
        },
      ],
      vouchers: [],
      bills: [],
      shift: [
        {
          id: 'SHF-1',
          cashier: 'Kasir Pagi',
          startTime: '2026-12-11T07:00:00.000Z',
          endTime: null,
          startCash: 200000,
          endCash: 336000,
          branch: 'Cabang Pusat',
          terminalId: 'K01',
          branch_id: 'store_pusat',
        },
      ],
      pending_uploads: [],
      settings: [],
      sync_state: [],
      cart: [],
    },
  };
}

test('XLSX-01: Extracts all 6 backup spreadsheet tabs with accurate transaction, item, product, branch, and customer/shift data', () => {
  const pkg = createSampleBackupPackage();
  const sheets = buildBackupSpreadsheetSheets(pkg, { monthKey: '2026-12' });

  assert.deepEqual(
    sheets.map((s) => s.name),
    ['Ringkasan', 'Transaksi', 'Detail_Item', 'Produk_Stok', 'Cabang', 'Pelanggan_Shift']
  );

  const txSheet = sheets.find((s) => s.name === 'Transaksi')!;
  assert.equal(txSheet.rows.length, 1);
  assert.equal(txSheet.rows[0][0], 'TRX-20261211-01');
  assert.equal(txSheet.rows[0][5], 'QRIS');
  assert.equal(txSheet.rows[0][10], 36000);

  const itemSheet = sheets.find((s) => s.name === 'Detail_Item')!;
  assert.equal(itemSheet.rows.length, 1);
  assert.equal(itemSheet.rows[0][5], 2);
  assert.equal(itemSheet.rows[0][7], 36000);

  const branchSheet = sheets.find((s) => s.name === 'Cabang')!;
  assert.equal(branchSheet.rows.length, 1);
  assert.equal(branchSheet.rows[0][0], 'store_pusat');
  assert.equal(branchSheet.rows[0][1], 'Cabang Pusat');

  const custShiftSheet = sheets.find((s) => s.name === 'Pelanggan_Shift')!;
  assert.equal(custShiftSheet.rows.length, 2);
  assert.equal(custShiftSheet.rows[0][0], 'PELANGGAN');
  assert.equal(custShiftSheet.rows[1][0], 'SHIFT');

  assert.equal(buildSpreadsheetFileName(pkg, { monthKey: '2026-12' }), 'NUSAPOS_Laporan_SemuaCabang_2026-12');
});

test('XLSX-02: Generates valid PK ZIP .xlsx archive with escaped XML and neutralized spreadsheet formulas', () => {
  const pkg = createSampleBackupPackage();
  const bytes = buildBackupXlsxBytes(pkg);

  // ZIP local file header signature "PK\x03\x04"
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.equal(bytes[2], 0x03);
  assert.equal(bytes[3], 0x04);

  // End of Central Directory signature "PK\x05\x06" at tail
  const eocdOffset = bytes.length - 22;
  assert.equal(bytes[eocdOffset], 0x50);
  assert.equal(bytes[eocdOffset + 1], 0x4b);
  assert.equal(bytes[eocdOffset + 2], 0x05);
  assert.equal(bytes[eocdOffset + 3], 0x06);

  // Stored ZIP contains readable UTF-8 XML entries
  const decoded = new TextDecoder().decode(bytes);
  assert.match(decoded, /\[Content_Types\]\.xml/);
  assert.match(decoded, /xl\/workbook\.xml/);
  assert.match(decoded, /xl\/worksheets\/sheet6\.xml/);
  assert.match(decoded, /name="Transaksi"/);
  assert.match(decoded, /name="Detail_Item"/);
  assert.match(decoded, /name="Cabang"/);
  assert.match(decoded, /Andi &lt;VIP&gt;/);
  // Formula injection MUST be neutralized with a leading apostrophe (&apos;=SUM...)
  assert.match(decoded, /&apos;=SUM\(A1:A2\)/);
  assert.match(decoded, /&apos;=HYPERLINK/);
});

test('XLSX-03: uploadBackupSpreadsheetToDrive uploads multipart .xlsx converted to Google Sheets with nusaposSpreadsheet appProperty', async () => {
  const pkg = createSampleBackupPackage();
  let capturedUrl = '';
  let capturedContentType = '';
  const capturedBodies: Uint8Array[] = [];

  const stubFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    capturedContentType = headers['Content-Type'] || '';
    if (init?.body instanceof Uint8Array) {
      capturedBodies.push(init.body);
    }
    return new Response(
      JSON.stringify({
        id: 'sheet_file_99',
        name: buildSpreadsheetFileName(pkg),
        mimeType: 'application/vnd.google-apps.spreadsheet',
        createdTime: '2026-12-11T08:30:05.000Z',
        modifiedTime: '2026-12-11T08:30:05.000Z',
        size: 4096,
      }),
      { status: 200 }
    );
  };

  const uploaded = await uploadBackupSpreadsheetToDrive('token_test', 'folder_root_1', pkg, {
    fetchImpl: stubFetch,
  });

  assert.equal(uploaded.id, 'sheet_file_99');
  assert.match(capturedUrl, /upload\/drive\/v3\/files\?uploadType=multipart/);
  assert.match(capturedContentType, /^multipart\/related; boundary=/);
  assert.equal(capturedBodies.length, 1);
  assert.ok(capturedBodies[0].length > 500);

  const multipartText = new TextDecoder().decode(capturedBodies[0]);
  assert.match(multipartText, /"mimeType":"application\/vnd\.google-apps\.spreadsheet"/);
  assert.match(multipartText, /"nusaposSpreadsheet":"true"/);
  assert.match(
    multipartText,
    /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/
  );
  assert.match(multipartText, /PK\x03\x04/);
});

test('XLSX-04: Filters spreadsheet rows by YYYY-MM monthKey and isolates multi-branch Produk_Stok & Transaksi when scope is branch', () => {
  const pkg = createSampleBackupPackage();
  pkg.payload.stores.push({
    id: 'store_barat',
    branch_id: 'store_barat',
    name: 'Cabang Barat',
    address: 'Jl. Sudirman 5',
    active: true,
  });
  pkg.payload.products.push({
    id: 'PRD-BARAT',
    barcode: '899456',
    name: 'Roti Bakar Barat',
    category: 'Makanan',
    price: 22000,
    stock: 15,
    storeId: 'store_barat',
    version: 1,
    updatedAt: 1700000000000,
  });
  pkg.payload.transactions.push(
    {
      ...pkg.payload.transactions[0],
      id: 'TRX-NOV-OLD',
      idempotencyKey: 'IDEMP-NOV',
      date: '2026-11-25T10:00:00.000Z',
    },
    {
      ...pkg.payload.transactions[0],
      id: 'TRX-BARAT-DEC',
      idempotencyKey: 'IDEMP-BARAT-DEC',
      date: '2026-12-12T09:00:00.000Z',
      branch: 'Cabang Barat',
      storeId: 'store_barat',
      branch_id: 'store_barat',
    }
  );

  // Month key 2026-12 excludes 2026-11 transactions
  const decMaster = buildBackupSpreadsheetSheets(pkg, { monthKey: '2026-12' });
  const decTx = decMaster.find((s) => s.name === 'Transaksi')!;
  assert.equal(decTx.rows.length, 2);
  assert.ok(!decTx.rows.some((r) => r[0] === 'TRX-NOV-OLD'));

  // Branch scope isolates Produk_Stok to 'all' + 'store_barat' only
  const branchPkg: NusaPosBackupPackage = {
    ...pkg,
    scope: 'branch',
    branchId: 'store_barat',
    branchName: 'Cabang Barat',
    payload: {
      ...pkg.payload,
      transactions: pkg.payload.transactions.filter((t) => t.branch_id === 'store_barat'),
    },
  };
  const baratSheets = buildBackupSpreadsheetSheets(branchPkg, { monthKey: '2026-12' });
  const prodSheet = baratSheets.find((s) => s.name === 'Produk_Stok')!;
  assert.equal(prodSheet.rows.length, 2);
  assert.equal(prodSheet.rows[1][6], 'Cabang Barat');
  assert.equal(
    buildSpreadsheetFileName(branchPkg, { monthKey: '2026-12' }),
    'NUSAPOS_Laporan_Cabang_Barat_2026-12'
  );
});

test('XLSX-05: Ringkasan profit and Produk_Stok Harga Modal honor product costPrice instead of locking to 35%', () => {
  const pkg = createSampleBackupPackage();
  pkg.payload.products[0].costPrice = 9000; // price = 18000, qty = 2 -> profit = 18000 (50%)

  const sheets = buildBackupSpreadsheetSheets(pkg, { monthKey: '2026-12' });
  const summarySheet = sheets.find((s) => s.name === 'Ringkasan')!;
  const profitRow = summarySheet.rows.find((r) => r[0] === 'Estimasi Laba (Rp)');
  const marginRow = summarySheet.rows.find((r) => r[0] === 'Margin Laba (%)');
  assert.equal(profitRow?.[1], 18000);
  assert.equal(marginRow?.[1], 50);

  const prodSheet = sheets.find((s) => s.name === 'Produk_Stok')!;
  assert.equal(prodSheet.rows[0][5], 9000);
});

