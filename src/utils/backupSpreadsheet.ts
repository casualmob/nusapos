import type { NusaPosBackupPackage } from '../types/googleDrive';
import { VELO_FLOW_SETTING_KEY } from '../types/veloFlow';
import { getProductFinancials, normalizeVeloFlowDataset } from './veloFlowEngine';

export interface SpreadsheetSheet {
  name: string;
  headers: string[];
  rows: Array<Array<string | number>>;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeCellString(raw: unknown): string {
  const str = String(raw ?? '')
    // Strip illegal XML 1.0 control characters
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .trim();
  // Neutralize spreadsheet formula injection when exporting user-supplied text
  if (/^[=+\-@]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function colIndexToLetter(index: number): string {
  let col = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

function buildWorksheetXml(sheet: SpreadsheetSheet): string {
  const allRows: Array<{ cells: Array<string | number>; isHeader: boolean }> = [
    { cells: sheet.headers, isHeader: true },
    ...sheet.rows.map((r) => ({ cells: r, isHeader: false })),
  ];

  const rowsXml = allRows
    .map((rowObj, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = rowObj.cells
        .map((val, cIdx) => {
          const ref = `${colIndexToLetter(cIdx)}${rowNum}`;
          const styleAttr = rowObj.isHeader ? ' s="1"' : '';
          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}"${styleAttr}><v>${val}</v></c>`;
          }
          const safeText = escapeXml(sanitizeCellString(val));
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t>${safeText}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join('');

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rowsXml}</sheetData>` +
    '</worksheet>'
  );
}

/**
 * Builds a standards-compliant, uncompressed (Store method) ZIP archive in pure TypeScript
 * so `.xlsx` workbooks work identically in browser, Android WebView, and Node.js with zero deps.
 */
function buildStoredZip(files: Array<{ path: string; content: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.path);
    const dataBytes = encoder.encode(file.content);
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Compression method 0 = stored
    lv.setUint16(10, 0, true); // Mod time
    lv.setUint16(12, 0x5421, true); // Mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, dataBytes);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8
    cv.setUint16(10, 0, true); // Stored
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralChunks.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD signature
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const chunk of localChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  for (const chunk of centralChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  out.set(eocd, pos);
  return out;
}

export interface SpreadsheetBuildOptions {
  /** Optional `YYYY-MM` partition so large transaction histories roll cleanly into monthly spreadsheets. */
  monthKey?: string;
}

/**
 * Extracts structured spreadsheet tabs from a verified NUSAPOS backup package:
 * 1. Ringkasan  2. Transaksi  3. Detail_Item  4. Produk_Stok  5. Cabang  6. Pelanggan_Shift
 */
export function buildBackupSpreadsheetSheets(
  pkg: NusaPosBackupPackage,
  options?: SpreadsheetBuildOptions
): SpreadsheetSheet[] {
  const payload = pkg.payload;
  const monthKey = options?.monthKey && /^\d{4}-\d{2}$/.test(options.monthKey)
    ? options.monthKey
    : '';
  const monthFilter = (isoDate?: string | null): boolean =>
    !monthKey || String(isoDate || '').startsWith(monthKey);

  const scopedTransactions = (payload.transactions || []).filter((t) => monthFilter(t.date));
  const completedTrx = scopedTransactions.filter((t) => t.status === 'completed');
  const totalRevenue = completedTrx.reduce((sum, t) => sum + Number(t.total || 0), 0);
  const totalItemsSold = completedTrx.reduce(
    (sum, t) => sum + (t.items || []).reduce((s, i) => s + Number(i.qty || 0), 0),
    0
  );

  const methodTotals = new Map<string, number>();
  for (const t of completedTrx) {
    const key = String(t.method || 'cash').toUpperCase();
    methodTotals.set(key, (methodTotals.get(key) || 0) + Number(t.total || 0));
  }

  const branchNameById = new Map<string, string>();
  for (const s of payload.stores || []) {
    branchNameById.set(s.branch_id || s.id, s.name || s.id);
  }

  const branchInvAll = payload.branch_inventory || [];
  const branchInvProductIds = new Set(
    branchInvAll
      .filter((inv) => pkg.scope !== 'branch' || inv.branch_id === pkg.branchId)
      .map((inv) => inv.product_id)
  );
  const scopedProducts = (payload.products || []).filter((p) => {
    if (pkg.scope !== 'branch') return true;
    return (
      !p.storeId ||
      p.storeId === 'all' ||
      p.storeId === pkg.branchId ||
      p.branch_id === pkg.branchId ||
      branchInvProductIds.has(p.id)
    );
  });

  const productCostById = new Map<string, number>();
  const productCostByName = new Map<string, number>();
  for (const p of payload.products || []) {
    const extProd = p as typeof p & { costPrice?: number; buyPrice?: number };
    const cost = Number(extProd.costPrice ?? extProd.buyPrice ?? 0);
    if (cost > 0) {
      if (p.id) productCostById.set(String(p.id), cost);
      if (p.name) productCostByName.set(String(p.name).toLowerCase(), cost);
    }
  }

  let totalNetRevenue = 0;
  let totalEstimatedCost = 0;
  for (const t of completedTrx) {
    const total = Number(t.total || 0);
    const txTax = Math.max(0, Number(t.tax || 0));
    const txService = Math.max(0, Number(t.service || 0));
    const txNetRevenue = Math.max(0, total - txTax - txService);
    totalNetRevenue += txNetRevenue;

    const txGrossItemsRev = (t.items || []).reduce(
      (sum, it) => sum + Number(it.price || 0) * Number(it.qty || 0),
      0
    );

    for (const it of t.items || []) {
      const qty = Number(it.qty || 0);
      const price = Number(it.price || 0);
      const lineRev = price * qty;
      const extIt = it as typeof it & { id?: string; costPrice?: number; buyPrice?: number };
      const snapshotCost = Number(extIt.costPrice ?? extIt.buyPrice ?? 0);
      const itemKey = String(it.productId || extIt.id || '');
      const unitCost =
        snapshotCost > 0
          ? snapshotCost
          : ((itemKey ? productCostById.get(itemKey) : undefined) ??
            productCostByName.get(String(it.name || '').toLowerCase()) ??
            0);

      if (unitCost > 0) {
        totalEstimatedCost += unitCost * qty;
      } else {
        const netLineRev =
          txGrossItemsRev > 0 ? (lineRev / txGrossItemsRev) * txNetRevenue : lineRev;
        totalEstimatedCost += Math.round(netLineRev * 0.65);
      }
    }
  }
  const estimatedProfit = Math.round(totalNetRevenue - totalEstimatedCost);
  const profitMarginPct = totalNetRevenue > 0 ? Math.round((estimatedProfit / totalNetRevenue) * 100) : 0;

  const summaryRows: Array<Array<string | number>> = [
    ['Nama Cabang / Cakupan', pkg.scope === 'full_database' ? 'Semua Cabang (Full)' : pkg.branchName],
    ['ID Cabang', pkg.branchId],
    ['Periode Bulan', monthKey || 'Semua Bulan'],
    ['Tanggal Backup', pkg.createdAt],
    ['Akun Google', pkg.createdByGoogleEmail || '-'],
    ['Total Cabang', (payload.stores || []).length],
    ['Total Produk', scopedProducts.length],
    ['Total Pelanggan', (payload.customers || []).length],
    ['Total Transaksi Selesai', completedTrx.length],
    ['Total Item Terjual', totalItemsSold],
    ['Total Omzet (Rp)', totalRevenue],
    ['Estimasi Laba (Rp)', estimatedProfit],
    ['Margin Laba (%)', profitMarginPct],
    ['---', '---'],
    ...Array.from(methodTotals.entries()).map(([m, amt]) => [`Pembayaran ${m} (Rp)`, amt]),
  ];

  const txRows: Array<Array<string | number>> = scopedTransactions.map((t) => {
    const extTx = t as typeof t & { discount?: number };
    const itemsSummary = (t.items || [])
      .map((i) => `${i.name} x${i.qty}`)
      .join('; ');
    const voucherDiscount = (t.items || []).reduce((sum, i) => sum + Number(i.voucher || 0), 0);
    return [
      t.id,
      t.date,
      t.branch || branchNameById.get(t.branch_id || t.storeId || '') || t.storeId || pkg.branchName,
      t.cashier || '-',
      t.customer || 'Pelanggan Umum',
      String(t.method || 'cash').toUpperCase(),
      Number(t.subtotal || 0),
      Number(extTx.discount ?? voucherDiscount),
      Number(t.tax || 0),
      Number(t.service || 0),
      Number(t.total || 0),
      Number(t.payAmount || 0),
      Number(t.change || 0),
      t.status || 'completed',
      itemsSummary,
    ];
  });

  const itemDetailRows: Array<Array<string | number>> = [];
  for (const t of scopedTransactions) {
    for (const item of t.items || []) {
      const qty = Number(item.qty || 0);
      const price = Number(item.price || 0);
      itemDetailRows.push([
        t.id,
        t.date,
        t.branch || branchNameById.get(t.branch_id || t.storeId || '') || t.storeId || pkg.branchName,
        item.name || '-',
        item.category || 'Umum',
        qty,
        price,
        qty * price,
        t.status || 'completed',
      ]);
    }
  }

  const stockByProduct = new Map<string, string[]>();
  for (const inv of branchInvAll) {
    if (pkg.scope === 'branch' && inv.branch_id !== pkg.branchId) continue;
    const list = stockByProduct.get(inv.product_id) || [];
    const bName = branchNameById.get(inv.branch_id) || inv.branch_id;
    list.push(`${bName}: ${inv.quantity === null || inv.quantity === undefined ? 'Unlimited' : inv.quantity}`);
    stockByProduct.set(inv.product_id, list);
  }

  const productRows: Array<Array<string | number>> = scopedProducts.map((p) => {
    const extProd = p as typeof p & { costPrice?: number; buyPrice?: number };
    const assignedBranchLabel =
      !p.storeId || p.storeId === 'all'
        ? 'Semua Cabang'
        : branchNameById.get(p.storeId) || p.storeId;
    const stockVal = p.stock === null || p.stock === undefined ? 'Unlimited' : Number(p.stock);
    return [
      p.id,
      p.barcode || '-',
      p.name,
      p.category || 'Umum',
      Number(p.price || 0),
      Number(extProd.costPrice ?? extProd.buyPrice ?? 0),
      assignedBranchLabel,
      stockVal,
      (stockByProduct.get(p.id) || []).join('; ') || `${pkg.branchName}: ${stockVal}`,
    ];
  });

  const branchRows: Array<Array<string | number>> = (payload.stores || []).map((st) => {
    const extStore = st as typeof st & {
      tax?: number | string | null;
      service?: number | string | null;
      username?: string;
      terminalId?: string;
      cashierName?: string;
    };
    return [
      st.branch_id || st.id,
      st.name || st.id,
      st.address || '-',
      extStore.username || '-',
      extStore.terminalId || 'K01',
      extStore.cashierName || '-',
      st.active === false ? 'Nonaktif' : 'Aktif',
      extStore.tax !== undefined && extStore.tax !== null && String(extStore.tax) !== '' ? Number(extStore.tax) : 0,
      extStore.service !== undefined && extStore.service !== null && String(extStore.service) !== '' ? Number(extStore.service) : 0,
    ];
  });

  const scopedShifts = (payload.shift || []).filter((sh) => monthFilter(sh.startTime));
  const customerAndShiftRows: Array<Array<string | number>> = [
    ...(payload.customers || []).map((c) => {
      const extCust = c as typeof c & { points?: number };
      return [
        'PELANGGAN',
        c.name,
        c.phone || '-',
        c.email || '-',
        c.address || '-',
        Number(extCust.points || 0),
        c.branch_id || c.storeId || pkg.branchId,
      ];
    }),
    ...scopedShifts.map((sh) => {
      const extShift = sh as typeof sh & { cashSales?: number; nonCashSales?: number };
      const totalShiftVal =
        extShift.cashSales !== undefined || extShift.nonCashSales !== undefined
          ? Number(extShift.cashSales || 0) + Number(extShift.nonCashSales || 0)
          : Number(sh.endCash || 0);
      return [
        'SHIFT',
        sh.cashier || '-',
        sh.startTime || '-',
        sh.endTime || 'Aktif',
        `Modal: Rp ${Number(sh.startCash || 0).toLocaleString('id-ID')}`,
        totalShiftVal,
        sh.branch_id || sh.storeId || pkg.branchId,
      ];
    }),
  ];

  const baseSheets: SpreadsheetSheet[] = [
    {
      name: 'Ringkasan',
      headers: ['Keterangan', 'Nilai'],
      rows: summaryRows,
    },
    {
      name: 'Transaksi',
      headers: [
        'ID Transaksi',
        'Tanggal',
        'Cabang',
        'Kasir',
        'Pelanggan',
        'Metode Bayar',
        'Subtotal (Rp)',
        'Diskon (Rp)',
        'Pajak (Rp)',
        'Layanan (Rp)',
        'Total (Rp)',
        'Bayar (Rp)',
        'Kembalian (Rp)',
        'Status',
        'Ringkasan Item',
      ],
      rows: txRows,
    },
    {
      name: 'Detail_Item',
      headers: [
        'ID Transaksi',
        'Tanggal',
        'Cabang',
        'Nama Produk',
        'Kategori',
        'Qty',
        'Harga Satuan (Rp)',
        'Total Baris (Rp)',
        'Status Transaksi',
      ],
      rows: itemDetailRows,
    },
    {
      name: 'Produk_Stok',
      headers: [
        'ID Produk',
        'Barcode',
        'Nama Produk',
        'Kategori',
        'Harga Jual (Rp)',
        'Harga Modal (Rp)',
        'Dijual di Cabang',
        'Stok Utama',
        'Rincian Stok Cabang',
      ],
      rows: productRows,
    },
    {
      name: 'Cabang',
      headers: [
        'ID Cabang',
        'Nama Cabang',
        'Alamat',
        'Username Kasir',
        'Terminal',
        'Nama Kasir',
        'Status',
        'Pajak (%)',
        'Layanan (%)',
      ],
      rows: branchRows,
    },
    {
      name: 'Pelanggan_Shift',
      headers: [
        'Tipe',
        'Nama / Kasir',
        'Telepon / Mulai Shift',
        'Email / Tutup Shift',
        'Alamat / Modal Awal',
        'Poin / Total Penjualan',
        'Cabang',
      ],
      rows: customerAndShiftRows,
    },
  ];

  const veloSetting = (payload.settings || []).find((s) => s.key === VELO_FLOW_SETTING_KEY);
  if (veloSetting?.value) {
    const veloData = normalizeVeloFlowDataset(veloSetting.value);
    if (veloData.ingredients.length > 0 || veloData.recipes.length > 0) {
      baseSheets.push({
        name: 'Bahan_Baku',
        headers: [
          'Kode',
          'Cabang',
          'Nama Bahan',
          'Kategori',
          'Harga Beli (Rp)',
          'Satuan Beli',
          'Konversi',
          'Satuan Pakai',
          'Stok',
          'Nilai Aset (Rp)',
        ],
        rows: veloData.ingredients.map((ing) => {
          const unitCost = ing.konversi > 0 ? ing.harga_beli / ing.konversi : ing.harga_beli;
          return [
            ing.kode,
            ing.tenant || 'GENERAL',
            ing.nama,
            ing.kategori,
            Number(ing.harga_beli || 0),
            ing.satuan_beli,
            Number(ing.konversi || 1),
            ing.satuan_pakai,
            Number(ing.stok || 0),
            Math.round(Math.max(0, Number(ing.stok || 0)) * unitCost),
          ];
        }),
      });

      baseSheets.push({
        name: 'Resep_HPP',
        headers: [
          'Cabang',
          'Nama Menu',
          'Jumlah Bahan',
          'Total HPP (Rp)',
          'Harga Jual (Rp)',
          'Profit / Porsi (Rp)',
          'Margin (%)',
        ],
        rows: veloData.recipes.map((rec) => {
          const fin = getProductFinancials(rec, veloData.ingredients);
          return [
            rec.tenant || 'GENERAL',
            rec.nama,
            (rec.recipe || []).length,
            Math.round(fin.totalHPP),
            Math.round(fin.hargaJual),
            Math.round(fin.profit),
            Number(fin.grossMarginPct.toFixed(1)),
          ];
        }),
      });
    }
  }

  return baseSheets;
}

export function buildSpreadsheetFileName(
  pkg: NusaPosBackupPackage,
  options?: SpreadsheetBuildOptions
): string {
  const monthPart =
    options?.monthKey && /^\d{4}-\d{2}$/.test(options.monthKey)
      ? options.monthKey
      : String(pkg.createdAt || '').slice(0, 7) || new Date().toISOString().slice(0, 7);
  const scopeTag =
    pkg.scope === 'full_database'
      ? 'SemuaCabang'
      : pkg.branchName.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 28) || pkg.branchId;
  return `NUSAPOS_Laporan_${scopeTag}_${monthPart}`;
}

/**
 * Generates a valid multi-sheet Office Open XML `.xlsx` workbook buffer (`Uint8Array`)
 * that Google Drive converts natively into Google Sheets (`application/vnd.google-apps.spreadsheet`).
 */
export function buildBackupXlsxBytes(
  pkg: NusaPosBackupPackage,
  options?: SpreadsheetBuildOptions
): Uint8Array {
  const sheets = buildBackupSpreadsheetSheets(pkg, options);

  const sheetOverrides = sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('');

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheetOverrides +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookSheetsXml = sheets
    .map(
      (s, i) =>
        `<sheet name="${escapeXml(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
    )
    .join('');

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${workbookSheetsXml}</sheets>` +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="10"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF105BFF"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
    '</cellXfs>' +
    '</styleSheet>';

  const entries: Array<{ path: string; content: string }> = [
    { path: '[Content_Types].xml', content: contentTypesXml },
    { path: '_rels/.rels', content: rootRelsXml },
    { path: 'xl/workbook.xml', content: workbookXml },
    { path: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
    { path: 'xl/styles.xml', content: stylesXml },
    ...sheets.map((s, i) => ({
      path: `xl/worksheets/sheet${i + 1}.xml`,
      content: buildWorksheetXml(s),
    })),
  ];

  return buildStoredZip(entries);
}
