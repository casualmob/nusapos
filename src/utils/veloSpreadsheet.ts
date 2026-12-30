import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { exportFileToDevice } from '../services/deviceStorageService';
import type { Product } from '../types/pos';
import type { SpreadsheetSheet } from './backupSpreadsheet';
import type {
  VeloIngredient,
  VeloMenuPlanItem,
  VeloRecipeProduct,
  VeloSaleRecord,
  VeloShoppingLineItem,
  VeloShrinkageRecord,
} from '../types/veloFlow';
import {
  computeSalesProfitMetrics,
  formatNumber,
  formatRupiah,
  getProductFinancials,
  toIsoDate,
} from './veloFlowEngine';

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

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function sanitizeCell(raw: unknown): string {
  const str = String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .trim();
  if (/^[=+\-@]/.test(str)) return `'${str}`;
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

function colLetterToIndex(letters: string): number {
  let idx = 0;
  const up = letters.toUpperCase();
  for (let i = 0; i < up.length; i++) {
    idx = idx * 26 + (up.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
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
          const safeText = escapeXml(sanitizeCell(val));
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

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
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
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(offset + centralSize + eocd.length);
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

export function buildMultiSheetXlsxBytes(sheets: SpreadsheetSheet[]): Uint8Array {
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

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

async function downloadXlsxSheets(filename: string, sheets: SpreadsheetSheet[]): Promise<void> {
  const bytes = buildMultiSheetXlsxBytes(sheets);
  await exportFileToDevice({
    filename,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64Data: uint8ToBase64(bytes),
    dialogTitle: filename,
  });
}

function parseCsvText(text: string): Record<string, unknown>[] {
  const cleaned = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const firstLine = cleaned.split('\n').find((l) => l.trim().length > 0) || '';
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const delim = tabCount > semiCount && tabCount > commaCount ? '\t' : semiCount > commaCount ? ';' : ',';

  const rows: string[][] = [];
  let curRow: string[] = [];
  let curCell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          curCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        curCell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      curRow.push(curCell.trim());
      curCell = '';
    } else if (ch === '\n') {
      curRow.push(curCell.trim());
      if (curRow.some((c) => c !== '')) rows.push(curRow);
      curRow = [];
      curCell = '';
    } else {
      curCell += ch;
    }
  }
  if (curCell.length > 0 || curRow.length > 0) {
    curRow.push(curCell.trim());
    if (curRow.some((c) => c !== '')) rows.push(curRow);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h, i) => h || `Col_${i + 1}`);
  return rows.slice(1).map((r) => {
    const obj: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      obj[h] = r[i] ?? '';
    });
    return obj;
  });
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser tidak mendukung DecompressionStream untuk membaca berkas .xlsx terkompresi.');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  void writer.write(compressed as unknown as BufferSource);
  void writer.close();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export async function parseXlsxBytes(bytes: Uint8Array): Promise<Record<string, unknown>[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Format berkas .xlsx tidak valid.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const xmlFiles = new Map<string, string>();

  let ptr = centralOffset;
  for (let e = 0; e < totalEntries && ptr + 46 <= bytes.length; e++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const entryName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (
      entryName === 'xl/sharedStrings.xml' ||
      /^xl\/worksheets\/sheet1\.xml$/i.test(entryName)
    ) {
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const rawSlice = bytes.subarray(dataStart, dataStart + compSize);
      const uncompressed = method === 8 ? await inflateRawBytes(rawSlice) : rawSlice;
      xmlFiles.set(entryName, decoder.decode(uncompressed));
    }
  }

  const sharedStrings: string[] = [];
  const sstXml = xmlFiles.get('xl/sharedStrings.xml') || '';
  if (sstXml) {
    const siMatches = sstXml.match(/<si[\s>][\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || [];
      const text = tMatches
        .map((t) => unescapeXml(t.replace(/^<t(?:\s[^>]*)?>|<\/t>$/g, '')))
        .join('');
      sharedStrings.push(text);
    }
  }

  const sheetXml =
    xmlFiles.get('xl/worksheets/sheet1.xml') ||
    Array.from(xmlFiles.entries()).find(([k]) => k.startsWith('xl/worksheets/'))?.[1] ||
    '';
  if (!sheetXml) return [];

  const rowMatches = sheetXml.match(/<row[\s>][\s\S]*?<\/row>/g) || [];
  const matrix: string[][] = [];

  for (const rowXml of rowMatches) {
    const cellMatches = rowXml.match(/<c\b[\s\S]*?(?:\/>|<\/c>)/g) || [];
    const rowArr: string[] = [];
    for (const cellXml of cellMatches) {
      const refMatch = cellXml.match(/\br="([A-Za-z]+)\d+"/);
      const colIdx = refMatch ? colLetterToIndex(refMatch[1]) : rowArr.length;
      const typeMatch = cellXml.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : '';

      let val = '';
      if (cellType === 'inlineStr') {
        const tMatches = cellXml.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || [];
        val = tMatches
          .map((t) => unescapeXml(t.replace(/^<t(?:\s[^>]*)?>|<\/t>$/g, '')))
          .join('');
      } else {
        const vMatch = cellXml.match(/<v>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? unescapeXml(vMatch[1]) : '';
        if (cellType === 's') {
          const sIdx = parseInt(rawV, 10);
          val = Number.isFinite(sIdx) ? (sharedStrings[sIdx] ?? '') : '';
        } else {
          val = rawV;
        }
      }
      while (rowArr.length <= colIdx) rowArr.push('');
      rowArr[colIdx] = val.trim();
    }
    if (rowArr.some((c) => c !== '')) {
      matrix.push(rowArr);
    }
  }

  if (matrix.length < 2) return [];
  const headers = matrix[0].map((h, i) => h || `Col_${i + 1}`);
  return matrix.slice(1).map((r) => {
    const obj: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      obj[h] = r[i] ?? '';
    });
    return obj;
  });
}

export async function parseSpreadsheetFile(file: File): Promise<Record<string, unknown>[]> {
  const name = (file.name || '').toLowerCase();
  const buf = new Uint8Array(await file.arrayBuffer());
  const isZip =
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04;

  if (!isZip && !name.endsWith('.xlsx')) {
    throw new Error('Format file harus Excel (.xlsx). Silakan unduh template Excel terlebih dahulu.');
  }
  return parseXlsxBytes(buf);
}

const PRODUCT_TEMPLATE_HEADERS = ['Nama', 'Deskripsi', 'Barcode', 'Kategori', 'Harga', 'Stok', 'Cabang'];

export function buildProductExcelTemplateBytes(): Uint8Array {
  return buildMultiSheetXlsxBytes([
    {
      name: 'Template_Produk',
      headers: PRODUCT_TEMPLATE_HEADERS,
      rows: [
        ['Kopi Susu Gula Aren', 'Cup 250ml, Dingin', '8991234567890', 'Minuman', 18000, 25, 'all'],
      ],
    },
  ]);
}

export async function downloadProductExcelTemplate(): Promise<void> {
  await downloadXlsxSheets('Template_Produk_NusaPOS.xlsx', [
    {
      name: 'Template_Produk',
      headers: PRODUCT_TEMPLATE_HEADERS,
      rows: [
        ['Kopi Susu Gula Aren', 'Cup 250ml, Dingin', '8991234567890', 'Minuman', 18000, 25, 'all'],
      ],
    },
  ]);
}

function getRowFieldByKeywords(
  row: Record<string, unknown>,
  keywords: string[]
): string {
  for (const [rawKey, val] of Object.entries(row)) {
    const k = rawKey.trim().toLowerCase();
    if (keywords.some((kw) => k.includes(kw))) {
      return String(val ?? '').trim();
    }
  }
  return '';
}

export function parseProductExcelRows(
  rows: Record<string, unknown>[],
  existingProducts: Product[] = []
): { imported: Product[]; skipped: number } {
  const existingBarcodes = new Set(
    existingProducts.map((p) => String(p.barcode || '').trim()).filter((b) => b.length > 0)
  );
  const imported: Product[] = [];
  let skipped = 0;
  const now = Date.now();

  rows.forEach((row, idx) => {
    const name = getRowFieldByKeywords(row, ['nama', 'name', 'produk']);
    if (!name) {
      skipped++;
      return;
    }

    const barcode = getRowFieldByKeywords(row, ['barcode', 'kode']);
    if (barcode && existingBarcodes.has(barcode)) {
      skipped++;
      return;
    }

    const description = getRowFieldByKeywords(row, ['deskripsi', 'description', 'desc', 'keterangan']);
    const category = getRowFieldByKeywords(row, ['kategori', 'category']) || 'Umum';
    const rawPrice = getRowFieldByKeywords(row, ['harga', 'price']).replace(/[^0-9.-]/g, '');
    const price = Math.max(0, Number.parseFloat(rawPrice) || 0);
    const rawStock = getRowFieldByKeywords(row, ['stok', 'stock']).toLowerCase();
    const stock =
      rawStock === '' || rawStock === 'unlimited' || rawStock === 'tak terbatas' || rawStock === '∞'
        ? null
        : Math.max(0, Number.parseInt(rawStock, 10) || 0);
    const storeId = getRowFieldByKeywords(row, ['cabang', 'store', 'branch']) || 'all';

    if (barcode) existingBarcodes.add(barcode);
    imported.push({
      id: `PRD-${now}-${idx + 1}`,
      name,
      description,
      barcode,
      category,
      price,
      stock,
      storeId,
      version: 1,
      updatedAt: now,
    });
  });

  return { imported, skipped };
}

export async function parseProductExcelBytes(
  bytes: Uint8Array,
  existingProducts: Product[] = []
): Promise<{ imported: Product[]; skipped: number }> {
  const isZip =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;
  if (!isZip) {
    throw new Error('Format file harus Excel (.xlsx). Unduh Template Excel terlebih dahulu.');
  }
  const rows = await parseXlsxBytes(bytes);
  return parseProductExcelRows(rows, existingProducts);
}

export async function parseProductExcelFile(
  file: File,
  existingProducts: Product[] = []
): Promise<{ imported: Product[]; skipped: number }> {
  const name = (file.name || '').toLowerCase();
  const buf = new Uint8Array(await file.arrayBuffer());
  const isZip =
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04;
  if (!isZip && !name.endsWith('.xlsx')) {
    throw new Error('Format file harus Excel (.xlsx). Unduh Template Excel terlebih dahulu.');
  }
  return parseProductExcelBytes(buf, existingProducts);
}

export async function downloadBahanTemplate(): Promise<void> {
  await downloadXlsxSheets('Template_Bahan_NusaPOS.xlsx', [
    {
      name: 'Data_Bahan',
      headers: [
        'Kode',
        'Cabang',
        'Nama_Bahan',
        'Kategori',
        'Harga_Beli',
        'Satuan_Beli',
        'Konversi',
        'Satuan_Pakai',
        'Stok',
      ],
      rows: [
        ['78895300024', 'GENERAL', 'LEE KUM KEE SAUS TIRAM 510gr', 'Bahan Kering', 41667, 'Pack', 510, 'Gram', 1000],
        ['5000183', 'GENERAL', 'MAYORI PREMIUM BERAS 25kg', 'Bahan Kering', 395000, 'Sak', 25000, 'Gram', 15000],
        ['5000077', 'GENERAL', 'JAR MINYAK GORENG 2ltr', 'Bahan Kering', 38500, 'Jerigen', 2000, 'Mililiter', 4000],
      ],
    },
  ]);
}

export async function downloadMenuTemplate(): Promise<void> {
  await downloadXlsxSheets('Template_Resep_HPP_NusaPOS.xlsx', [
    {
      name: 'Template_Menu',
      headers: [
        'Nama_Cabang',
        'Nama_Menu',
        'Harga_Jual',
        'Margin_Persen',
        'Nama_Bahan',
        'Qty_Pakai',
        'Satuan_Aplikasi_Wajib',
        'Nama_Biaya_Lain',
        'Nominal_Biaya',
      ],
      rows: [
        ['GENERAL', 'Nasi Goreng Ayam Spesial', 28000, '', 'MAYORI PREMIUM BERAS 25kg', 200, 'Gram', 'Gas & Kemasan', 1500],
        ['GENERAL', 'Nasi Goreng Ayam Spesial', '', '', 'LEE KUM KEE SAUS TIRAM 510gr', 25, 'Gram', '', ''],
      ],
    },
  ]);
}

export async function downloadPlanTemplate(): Promise<void> {
  await downloadXlsxSheets('Template_Rencana_Menu_NusaPOS.xlsx', [
    {
      name: 'Rencana_Harian',
      headers: ['Nama_Cabang', 'Nama_Menu', 'Porsi_Rencana'],
      rows: [
        ['GENERAL', 'Nasi Goreng Ayam Spesial', 40],
        ['GENERAL', 'Kopi Susu Gula Aren', 25],
      ],
    },
  ]);
}

export async function downloadSalesTemplate(): Promise<void> {
  await downloadXlsxSheets('Template_Penjualan_NusaPOS.xlsx', [
    {
      name: 'Template_Sales',
      headers: ['Kode_Item', 'Nama_Item', 'Nama_Cabang', 'Tanggal', 'Harga', 'QTY_Terjual'],
      rows: [
        ['MN-001', 'Nasi Goreng Ayam Spesial', 'PUSAT', toIsoDate(), 28000, 32],
        ['MN-002', 'Kopi Susu Gula Aren', 'PUSAT', toIsoDate(), 18000, 24],
      ],
    },
  ]);
}

export async function exportForecastOrderExcel(params: {
  items: VeloShoppingLineItem[];
  menuPlans: VeloMenuPlanItem[];
  orderDate: string;
  days: number;
}): Promise<void> {
  const buyItems = params.items.filter((i) => i.qty_beli > 0);
  await downloadXlsxSheets(`Order_Belanja_NusaPOS_${params.orderDate}.xlsx`, [
    {
      name: 'Order_Belanja',
      headers: [
        'No',
        'Kode SKU',
        'Cabang',
        'Nama Bahan',
        'Kategori',
        'Stok Gudang',
        'Satuan Pakai',
        'Total Pakai',
        'Kurang Net',
        'Qty Beli',
        'Satuan Beli',
        'Isi Konversi',
        'Harga Satuan (Rp)',
        'Estimasi Biaya (Rp)',
      ],
      rows: buyItems.map((item, idx) => [
        idx + 1,
        item.kode,
        item.tenant,
        item.nama_bahan,
        item.kategori,
        item.stok_gudang_val,
        item.stok_gudang_sat,
        item.total_pakai_val,
        item.kurang_net_val,
        item.qty_beli,
        item.satuan_beli,
        item.konversi,
        item.harga_beli,
        item.biaya,
      ]),
    },
    {
      name: 'Rencana_Menu',
      headers: ['No', 'Cabang', 'Nama Menu', 'Porsi / Hari', 'Total Porsi'],
      rows: params.menuPlans.map((p, idx) => [
        idx + 1,
        p.tenant,
        p.productName,
        p.qty,
        p.qty * params.days,
      ]),
    },
  ]);
}

export async function exportAssetAndProfitExcel(
  ingredients: VeloIngredient[],
  recipes: VeloRecipeProduct[]
): Promise<void> {
  const prodRows = recipes
    .map((p) => ({ p, f: getProductFinancials(p, ingredients) }))
    .sort((a, b) => b.f.grossMarginPct - a.f.grossMarginPct)
    .map(({ p, f }, idx) => [
      idx + 1,
      p.tenant,
      p.nama,
      Math.round(f.totalHPP),
      Math.round(f.hargaJual),
      Math.round(f.profit),
      Number(f.grossMarginPct.toFixed(1)),
      Number(f.hppPct.toFixed(1)),
    ]);

  const stokRows = ingredients.map((i) => {
    const unitCost = i.konversi > 0 ? i.harga_beli / i.konversi : i.harga_beli;
    return [
      i.kode,
      i.tenant,
      i.nama,
      i.kategori,
      i.harga_beli,
      i.satuan_beli,
      i.konversi,
      i.satuan_pakai,
      i.stok,
      Math.round(i.stok * unitCost),
    ];
  });

  await downloadXlsxSheets(`Laporan_Aset_Profitabilitas_NusaPOS_${toIsoDate()}.xlsx`, [
    {
      name: 'Valuasi_Aset_Bahan',
      headers: [
        'Kode',
        'Cabang',
        'Nama Bahan',
        'Kategori',
        'Harga Beli',
        'Satuan Beli',
        'Konversi',
        'Satuan Pakai',
        'Stok Saat Ini',
        'Nilai Aset (Rp)',
      ],
      rows: stokRows,
    },
    {
      name: 'Profitabilitas_Menu',
      headers: [
        'Peringkat',
        'Cabang',
        'Nama Menu',
        'HPP (Modal)',
        'Harga Jual',
        'Profit (Rp)',
        'Margin (%)',
        'HPP / Cost (%)',
      ],
      rows: prodRows,
    },
  ]);
}

async function savePdfDocToDevice(doc: jsPDF, filename: string): Promise<void> {
  const dataUri = doc.output('datauristring');
  const base64Data = dataUri.includes(',') ? dataUri.split(',')[1] : dataUri;
  await exportFileToDevice({
    filename,
    mimeType: 'application/pdf',
    base64Data,
    dialogTitle: filename,
  });
}

export async function exportValuationPdf(
  ingredients: VeloIngredient[],
  shrinkageValue: number
): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const today = toIsoDate();

  const rows = ingredients
    .map((ing) => {
      const unitCost = ing.konversi > 0 ? ing.harga_beli / ing.konversi : ing.harga_beli;
      const assetValue = Math.round(Math.max(0, ing.stok) * unitCost);
      return { ing, unitCost, assetValue };
    })
    .sort((a, b) => b.assetValue - a.assetValue);

  const totalAssetValue = rows.reduce((sum, r) => sum + r.assetValue, 0);

  const catMap = new Map<string, number>();
  for (const r of rows) {
    catMap.set(r.ing.kategori, (catMap.get(r.ing.kategori) || 0) + r.assetValue);
  }
  const catRows = Array.from(catMap.entries())
    .map(([kategori, val]) => [
      kategori,
      formatRupiah(val),
      `${totalAssetValue > 0 ? ((val / totalAssetValue) * 100).toFixed(1) : '0.0'}%`,
    ])
    .sort((a, b) => parseFloat(b[2]) - parseFloat(a[2]));

  doc.setFillColor(16, 91, 255);
  doc.rect(0, 0, 210, 26, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text('NUSAPOS — LAPORAN VALUASI ASET BAHAN BAKU', 14, 12);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`Tanggal Cetak: ${today}  |  Total SKU Aktif: ${ingredients.length} bahan`, 14, 19);

  doc.setFillColor(241, 245, 249);
  doc.roundedRect(14, 32, 90, 18, 3, 3, 'F');
  doc.roundedRect(108, 32, 88, 18, 3, 3, 'F');

  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text('TOTAL VALUASI ASET AKTIF', 18, 38);
  doc.text('BEBAN SUSUT / WASTAGE', 112, 38);

  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(formatRupiah(totalAssetValue), 18, 46);
  doc.text(formatRupiah(shrinkageValue), 112, 46);

  doc.setFontSize(10);
  doc.text('Komposisi Nilai Aset per Kategori', 14, 59);

  autoTable(doc, {
    startY: 62,
    head: [['Kategori Bahan', 'Nilai Aset', 'Proporsi']],
    body: catRows,
    theme: 'grid',
    headStyles: { fillColor: [16, 91, 255], textColor: 255, fontSize: 8.5, fontStyle: 'bold' },
    bodyStyles: { fontSize: 8, textColor: [15, 23, 42] },
    columnStyles: {
      1: { halign: 'right' },
      2: { halign: 'right' },
    },
    margin: { left: 14, right: 14 },
  });

  const lastY =
    (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY ?? 110;

  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Buku Besar Valuasi Persediaan Bahan Baku', 14, lastY + 9);

  autoTable(doc, {
    startY: lastY + 12,
    head: [['SKU', 'Nama Bahan', 'Kategori', 'Stok Fisik', 'Modal / Unit', 'Nilai Aset']],
    body: rows.map(({ ing, unitCost, assetValue }) => [
      ing.kode,
      ing.nama,
      ing.kategori,
      `${formatNumber(ing.stok, 0)} ${ing.satuan_pakai}`,
      formatRupiah(unitCost),
      formatRupiah(assetValue),
    ]),
    theme: 'striped',
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 8, fontStyle: 'bold' },
    bodyStyles: { fontSize: 7.5, textColor: [15, 23, 42] },
    columnStyles: {
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right', fontStyle: 'bold' },
    },
    margin: { left: 14, right: 14 },
  });

  await savePdfDocToDevice(doc, `Valuasi_Aset_NusaPOS_${today}.pdf`);
}

export async function exportForecastPdf(params: {
  items: VeloShoppingLineItem[];
  orderDate: string;
  forecastDays: number;
  leadTimeDays: number;
  bufferPct: number;
  totalOrderCost: number;
}): Promise<void> {
  const { items, orderDate, forecastDays, leadTimeDays, bufferPct, totalOrderCost } = params;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const dateTag = orderDate || toIsoDate();

  doc.setFillColor(16, 91, 255);
  doc.rect(0, 0, 210, 26, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text('NUSAPOS — DAFTAR ORDER BELANJA PROYEKSI BAHAN', 14, 12);
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.text(
    `Tanggal Order: ${dateTag}  |  Horizon: ${forecastDays} Hari  |  Lead Time: ${leadTimeDays} Hari  |  Buffer: ${bufferPct}%`,
    14,
    19
  );

  doc.setFillColor(241, 245, 249);
  doc.roundedRect(14, 32, 182, 16, 3, 3, 'F');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text('ESTIMASI TOTAL BELANJA ORDER', 18, 38);
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(`${formatRupiah(totalOrderCost)}  (${items.length} bahan perlu dibeli)`, 18, 44.5);

  autoTable(doc, {
    startY: 54,
    head: [['No', 'Nama Bahan', 'Stok Gudang', 'Kebutuhan Total', 'Qty Beli', 'Estimasi Biaya']],
    body: items.map((item, i) => [
      String(i + 1),
      item.nama_bahan,
      `${formatNumber(item.stok_gudang_val, 0)} ${item.stok_gudang_sat}`,
      `${formatNumber(item.total_pakai_val, 0)} ${item.total_pakai_sat}`,
      `${formatNumber(item.qty_beli, 0)} ${item.satuan_beli}`,
      formatRupiah(item.biaya),
    ]),
    theme: 'striped',
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 8, fontStyle: 'bold' },
    bodyStyles: { fontSize: 7.8, textColor: [15, 23, 42] },
    columnStyles: {
      0: { halign: 'center', cellWidth: 10 },
      2: { halign: 'right' },
      3: { halign: 'right' },
      4: { halign: 'right', fontStyle: 'bold' },
      5: { halign: 'right', fontStyle: 'bold' },
    },
    margin: { left: 14, right: 14 },
  });

  await savePdfDocToDevice(doc, `Order_Belanja_NusaPOS_${dateTag}.pdf`);
}

export async function exportProfitPdf(params: {
  ingredients: VeloIngredient[];
  recipes: VeloRecipeProduct[];
  salesData: VeloSaleRecord[];
  shrinkageRecords: VeloShrinkageRecord[];
}): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const today = toIsoDate();
  const metrics = computeSalesProfitMetrics(params);
  const prodRows = params.recipes
    .map((p) => ({ prod: p, fin: getProductFinancials(p, params.ingredients) }))
    .sort((a, b) => b.fin.grossMarginPct - a.fin.grossMarginPct);

  doc.setFillColor(16, 91, 255);
  doc.rect(0, 0, 210, 26, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text('NUSAPOS — LAPORAN KEUNTUNGAN & MARGIN RESEP', 14, 12);
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.text(
    `Tanggal Cetak: ${today}  |  ${params.recipes.length} Resep Aktif  |  ${formatNumber(metrics.totalPortions, 0)} Porsi Terjual`,
    14,
    19
  );

  doc.setFillColor(241, 245, 249);
  doc.roundedRect(14, 32, 58, 18, 3, 3, 'F');
  doc.roundedRect(76, 32, 58, 18, 3, 3, 'F');
  doc.roundedRect(138, 32, 58, 18, 3, 3, 'F');

  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text('PENDAPATAN PENJUALAN', 17, 38);
  doc.text('HPP AKTUAL RESEP', 79, 38);
  doc.text('MARGIN BERSIH', 141, 38);

  doc.setFontSize(10.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(formatRupiah(metrics.totalRevenue), 17, 45.5);
  doc.text(formatRupiah(metrics.totalActualHpp), 79, 45.5);
  doc.text(`${metrics.netMarginPct.toFixed(1)}% (${formatRupiah(metrics.netMarginRp)})`, 141, 45.5);

  autoTable(doc, {
    startY: 56,
    head: [['No', 'Cabang', 'Nama Menu', 'HPP', 'Harga Jual', 'Profit', 'Margin']],
    body: prodRows.map(({ prod, fin }, idx) => [
      String(idx + 1),
      (prod.tenant || 'GENERAL').toUpperCase(),
      prod.nama,
      formatRupiah(fin.totalHPP),
      formatRupiah(fin.hargaJual),
      formatRupiah(fin.profit),
      `${fin.grossMarginPct.toFixed(1)}%`,
    ]),
    theme: 'striped',
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 7.8, fontStyle: 'bold' },
    bodyStyles: { fontSize: 7.4, textColor: [15, 23, 42] },
    columnStyles: {
      0: { halign: 'center', cellWidth: 9 },
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right' },
      6: { halign: 'right', fontStyle: 'bold' },
    },
    margin: { left: 14, right: 14 },
  });

  await savePdfDocToDevice(doc, `Laporan_Keuntungan_NusaPOS_${today}.pdf`);
}
