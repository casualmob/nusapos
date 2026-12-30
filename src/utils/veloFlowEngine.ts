import type { StoredTransaction } from '../db/types';
import type { StoreBranch } from '../types/pos';
import type {
  VeloFlowDataset,
  VeloImportPreviewSummary,
  VeloIngredient,
  VeloMenuPlanItem,
  VeloRecipeProduct,
  VeloRoutineRule,
  VeloSaleRecord,
  VeloShoppingLineItem,
  VeloShrinkageRecord,
  VeloUnitAuditIssue,
} from '../types/veloFlow';

export function createEmptyVeloFlowDataset(nowMs = Date.now()): VeloFlowDataset {
  return {
    version: 1,
    updatedAt: nowMs,
    ingredients: [],
    recipes: [],
    routineRules: [],
    snapshots: [],
    importedSales: [],
    shrinkageRecords: [],
    deletedIngredientIds: {},
    deletedRecipeIds: {},
    deletedRoutineIds: {},
    deletedSnapshotIds: {},
  };
}

export function normalizeVeloFlowDataset(raw: unknown): VeloFlowDataset {
  const empty = createEmptyVeloFlowDataset(0);
  if (!raw || typeof raw !== 'object') return empty;
  const obj = raw as Partial<VeloFlowDataset>;
  return {
    version: 1,
    updatedAt: Number(obj.updatedAt) || 0,
    ingredients: Array.isArray(obj.ingredients) ? obj.ingredients.filter((x) => Boolean(x?.id)) : [],
    recipes: Array.isArray(obj.recipes) ? obj.recipes.filter((x) => Boolean(x?.id)) : [],
    routineRules: Array.isArray(obj.routineRules) ? obj.routineRules.filter((x) => Boolean(x?.id)) : [],
    snapshots: Array.isArray(obj.snapshots) ? obj.snapshots.filter((x) => Boolean(x?.id)) : [],
    importedSales: Array.isArray(obj.importedSales) ? obj.importedSales.filter((x) => Boolean(x?.id)) : [],
    shrinkageRecords: Array.isArray(obj.shrinkageRecords)
      ? obj.shrinkageRecords.filter((x) => Boolean(x?.id))
      : [],
    deletedIngredientIds:
      obj.deletedIngredientIds && typeof obj.deletedIngredientIds === 'object'
        ? { ...obj.deletedIngredientIds }
        : {},
    deletedRecipeIds:
      obj.deletedRecipeIds && typeof obj.deletedRecipeIds === 'object'
        ? { ...obj.deletedRecipeIds }
        : {},
    deletedRoutineIds:
      obj.deletedRoutineIds && typeof obj.deletedRoutineIds === 'object'
        ? { ...obj.deletedRoutineIds }
        : {},
    deletedSnapshotIds:
      obj.deletedSnapshotIds && typeof obj.deletedSnapshotIds === 'object'
        ? { ...obj.deletedSnapshotIds }
        : {},
  };
}

function mergeTombstones(
  a?: Record<string, number>,
  b?: Record<string, number>
): Record<string, number> {
  const out: Record<string, number> = { ...(a || {}) };
  for (const [id, ts] of Object.entries(b || {})) {
    const numTs = Number(ts) || 0;
    if (!out[id] || numTs > out[id]) {
      out[id] = numTs;
    }
  }
  return out;
}

function mergeTimestampedRecords<T extends { id: string; updatedAt?: number }>(
  localList: T[],
  remoteList: T[],
  tombstones: Record<string, number>
): T[] {
  const map = new Map<string, T>();
  for (const item of localList) {
    if (!item?.id) continue;
    const delTs = tombstones[item.id] ?? -1;
    if (delTs >= (item.updatedAt ?? 0)) continue;
    map.set(item.id, item);
  }
  for (const item of remoteList) {
    if (!item?.id) continue;
    const delTs = tombstones[item.id] ?? -1;
    const itemTs = item.updatedAt ?? 0;
    if (delTs >= itemTs) continue;
    const prev = map.get(item.id);
    if (!prev || itemTs >= (prev.updatedAt ?? 0)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

/**
 * Deterministic LWW + tombstone merge across local & remote devices (Google Drive, Device Backup, LAN Sync).
 */
export function mergeVeloFlowDatasets(
  localRaw: unknown,
  remoteRaw: unknown
): VeloFlowDataset {
  const local = normalizeVeloFlowDataset(localRaw);
  const remote = normalizeVeloFlowDataset(remoteRaw);

  const deletedIngredientIds = mergeTombstones(
    local.deletedIngredientIds,
    remote.deletedIngredientIds
  );
  const deletedRecipeIds = mergeTombstones(local.deletedRecipeIds, remote.deletedRecipeIds);
  const deletedRoutineIds = mergeTombstones(local.deletedRoutineIds, remote.deletedRoutineIds);
  const deletedSnapshotIds = mergeTombstones(local.deletedSnapshotIds, remote.deletedSnapshotIds);

  return {
    version: 1,
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    ingredients: mergeTimestampedRecords(
      local.ingredients,
      remote.ingredients,
      deletedIngredientIds
    ),
    recipes: mergeTimestampedRecords(local.recipes, remote.recipes, deletedRecipeIds),
    routineRules: mergeTimestampedRecords(
      local.routineRules,
      remote.routineRules,
      deletedRoutineIds
    ),
    snapshots: mergeTimestampedRecords(local.snapshots, remote.snapshots, deletedSnapshotIds),
    importedSales: mergeTimestampedRecords(local.importedSales, remote.importedSales, {}),
    shrinkageRecords: mergeTimestampedRecords(
      local.shrinkageRecords,
      remote.shrinkageRecords,
      {}
    ),
    deletedIngredientIds,
    deletedRecipeIds,
    deletedRoutineIds,
    deletedSnapshotIds,
  };
}

export function toIsoDate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function normalizeIsoDate(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return toIsoDate(parsed);
  }
  return s;
}

export function cleanNumber(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined || val === '') return 0;

  let str = String(val).replace(/rp/gi, '').replace(/\s+/g, '').trim();
  if (!str) return 0;

  const hasComma = str.includes(',');
  const hasDot = str.includes('.');

  if (hasDot && hasComma) {
    str = str.replace(/\./g, '').replace(/,/g, '.');
  } else if (hasComma && !hasDot) {
    str = str.replace(/,/g, '.');
  } else if (hasDot && !hasComma) {
    if (/^-?\d{1,3}(\.\d{3})+$/.test(str)) {
      str = str.replace(/\./g, '');
    }
  }

  str = str.replace(/[^0-9.-]/g, '');
  const parsed = parseFloat(str);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sanitizeOdooCode(raw: unknown): {
  code: string;
  wasCleaned: boolean;
  isScientificCorrupt: boolean;
} {
  if (raw === null || raw === undefined) {
    return { code: '', wasCleaned: false, isScientificCorrupt: false };
  }
  const original = String(raw).trim();
  if (!original) {
    return { code: '', wasCleaned: false, isScientificCorrupt: false };
  }

  const isScientific = /^[0-9]+([.,][0-9]+)?[eE][+-]?[0-9]+$/.test(original);
  const cleaned = original.replace(/^['#]+/, '').trim();

  return {
    code: cleaned,
    wasCleaned: cleaned !== original,
    isScientificCorrupt: isScientific,
  };
}

export function parsePackageFromName(name: string): {
  konversi: number;
  satuanPakai: string;
  satuanBeli: string;
  label: string;
} | null {
  if (!name) return null;
  const text = name.trim();

  const weightMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(kg|kilo|kilogram|gr|gram|g)\b/i);
  if (weightMatch) {
    const rawNum = parseFloat(weightMatch[1].replace(',', '.'));
    const unitRaw = weightMatch[2].toLowerCase();
    if (Number.isFinite(rawNum) && rawNum > 0) {
      if (unitRaw === 'kg' || unitRaw === 'kilo' || unitRaw === 'kilogram') {
        const grams = Math.round(rawNum * 1000 * 100) / 100;
        const buyUnit = rawNum >= 10 ? 'Sak' : 'Pack';
        return {
          konversi: grams,
          satuanPakai: 'Gram',
          satuanBeli: buyUnit,
          label: `${weightMatch[1]}${unitRaw}`,
        };
      }
      return {
        konversi: rawNum,
        satuanPakai: 'Gram',
        satuanBeli: 'Pack',
        label: `${weightMatch[1]}${unitRaw}`,
      };
    }
  }

  const volMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(ltr|liter|lt|l|ml|mililiter)\b/i);
  if (volMatch) {
    const rawNum = parseFloat(volMatch[1].replace(',', '.'));
    const unitRaw = volMatch[2].toLowerCase();
    if (Number.isFinite(rawNum) && rawNum > 0) {
      if (unitRaw === 'ml' || unitRaw === 'mililiter') {
        return {
          konversi: rawNum,
          satuanPakai: 'Mililiter',
          satuanBeli: rawNum >= 250 ? 'Botol' : 'Pack',
          label: `${volMatch[1]}${unitRaw}`,
        };
      }
      const ml = Math.round(rawNum * 1000 * 100) / 100;
      return {
        konversi: ml,
        satuanPakai: 'Mililiter',
        satuanBeli: rawNum >= 2 ? 'Jerigen' : 'Botol',
        label: `${volMatch[1]}${unitRaw}`,
      };
    }
  }

  const iktMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(ikt|ikat)\b/i);
  if (iktMatch) {
    const rawNum = parseFloat(iktMatch[1].replace(',', '.')) || 1;
    return {
      konversi: rawNum,
      satuanPakai: 'Ikat',
      satuanBeli: 'Ikat',
      label: `${iktMatch[1]}ikt`,
    };
  }

  const pcsMatch = text.match(/(\d+)\s*(pcs|pc|lbr|lembar)\b/i);
  if (pcsMatch) {
    const rawNum = parseInt(pcsMatch[1], 10);
    const u = pcsMatch[2].toLowerCase();
    const isLbr = u === u.match(/lbr|lembar/)?.[0];
    if (rawNum > 0) {
      return {
        konversi: rawNum,
        satuanPakai: isLbr ? 'LBR' : 'Pcs',
        satuanBeli: 'Pack',
        label: `${rawNum}${u}`,
      };
    }
  }

  return null;
}

export function auditIngredientsForOdoo(ingredients: VeloIngredient[]): VeloUnitAuditIssue[] {
  const issues: VeloUnitAuditIssue[] = [];

  for (const ing of ingredients) {
    const codeCheck = sanitizeOdooCode(ing.kode);
    if (codeCheck.isScientificCorrupt || codeCheck.wasCleaned) {
      issues.push({
        ingredientId: ing.id,
        kode: ing.kode,
        nama: ing.nama,
        issueType: 'barcode_corrupt',
        message: codeCheck.isScientificCorrupt
          ? `Kode "${ing.kode}" rusak menjadi notasi ilmiah Excel.`
          : `Kode "${ing.kode}" memiliki simbol awalan tidak valid.`,
        suggestedKode: codeCheck.isScientificCorrupt ? undefined : codeCheck.code,
      });
    }

    if (!ing.konversi || ing.konversi <= 0) {
      const parsed = parsePackageFromName(ing.nama);
      issues.push({
        ingredientId: ing.id,
        kode: ing.kode,
        nama: ing.nama,
        issueType: 'zero_conversion',
        message: `Konversi tidak valid (${ing.konversi}).`,
        suggestedKonversi: parsed?.konversi ?? 1,
        suggestedSatuanBeli: parsed?.satuanBeli ?? ing.satuan_beli,
        suggestedSatuanPakai: parsed?.satuanPakai ?? ing.satuan_pakai,
      });
      continue;
    }

    const buyNorm = (ing.satuan_beli || '').trim().toLowerCase();
    const useNorm = (ing.satuan_pakai || '').trim().toLowerCase();
    const isBaseSmallUnit = ['gram', 'gr', 'g', 'mililiter', 'ml'].includes(buyNorm);
    const parsed = parsePackageFromName(ing.nama);

    if (
      (isBaseSmallUnit && buyNorm === useNorm && (ing.konversi <= 1 || ing.harga_beli >= 1500)) ||
      (parsed && isBaseSmallUnit && ing.konversi !== parsed.konversi)
    ) {
      const targetKonv = parsed?.konversi ?? (ing.harga_beli >= 5000 ? 1000 : ing.konversi);
      const targetBuy =
        parsed?.satuanBeli ?? (buyNorm.includes('mili') || buyNorm === 'ml' ? 'Liter' : 'Kg');
      const targetUse = parsed?.satuanPakai ?? ing.satuan_pakai;

      issues.push({
        ingredientId: ing.id,
        kode: ing.kode,
        nama: ing.nama,
        issueType: 'unit_mismatch',
        message: `Satuan Beli tercatat "${ing.satuan_beli}" (konversi ${ing.konversi}). Sebaiknya gunakan ${targetBuy} (isi ${targetKonv} ${targetUse}).`,
        suggestedSatuanBeli: targetBuy,
        suggestedKonversi: targetKonv,
        suggestedSatuanPakai: targetUse,
      });
    }
  }

  return issues;
}

export function getIngredientMatchKey(
  ing: Pick<VeloIngredient, 'kode' | 'tenant' | 'nama'>
): {
  byCode: string | null;
  byName: string;
} {
  const tenantNorm = (ing.tenant || 'GENERAL').trim().toUpperCase();
  const namaNorm = (ing.nama || '').trim().replace(/\s+/g, ' ').toUpperCase();
  const { code, isScientificCorrupt } = sanitizeOdooCode(ing.kode);
  const codeUpper = code.toUpperCase();

  const validCode =
    codeUpper &&
    codeUpper !== 'AUTO' &&
    codeUpper !== '-' &&
    !isScientificCorrupt &&
    !/^0+$/.test(codeUpper);

  return {
    byCode: validCode ? `${tenantNorm}::CODE::${codeUpper}` : null,
    byName: `${tenantNorm}::NAME::${namaNorm}`,
  };
}

export function prepareIngredientImport(
  rawRows: Record<string, unknown>[],
  existingIngredients: VeloIngredient[],
  autoParseUnits = true
): VeloImportPreviewSummary {
  const nowMs = Date.now();
  const existingByCode = new Map<string, VeloIngredient>();
  const existingByName = new Map<string, VeloIngredient>();

  for (const item of existingIngredients) {
    const keys = getIngredientMatchKey(item);
    if (keys.byCode) existingByCode.set(keys.byCode, item);
    existingByName.set(keys.byName, item);
  }

  const seenIncomingKeys = new Map<string, number>();
  const toInsert: VeloIngredient[] = [];
  const toUpdateMap = new Map<string, { existing: VeloIngredient; incoming: VeloIngredient }>();

  let skippedRows = 0;
  let cleanedCodes = 0;
  let autoParsedPacks = 0;

  const pick = (row: Record<string, unknown>, candidates: string[]): unknown => {
    const rowKeys = Object.keys(row);
    for (const c of candidates) {
      if (row[c] !== undefined && row[c] !== '') return row[c];
      const match = rowKeys.find(
        (k) =>
          k.trim().toLowerCase().replace(/[\s_-]+/g, '') ===
          c.toLowerCase().replace(/[\s_-]+/g, '')
      );
      if (match && row[match] !== undefined && row[match] !== '') return row[match];
    }
    return undefined;
  };

  rawRows.forEach((row, index) => {
    const namaRaw = pick(row, [
      'Nama_Bahan',
      'Nama Bahan',
      'Nama',
      'Name',
      'Product Name',
      'Display Name',
    ]);
    const nama = namaRaw ? String(namaRaw).trim() : '';
    if (!nama) {
      skippedRows++;
      return;
    }

    const tenantRaw = pick(row, ['Cabang', 'Nama_Cabang', 'Tenant', 'Nama_Tenant', 'Branch']);
    const tenant = tenantRaw ? String(tenantRaw).trim().toUpperCase() : 'GENERAL';

    const kodeRaw = pick(row, [
      'Kode',
      'Kode_Item',
      'Kode Item',
      'Internal Reference',
      'default_code',
      'Barcode',
      'SKU',
    ]);
    const codeCheck = sanitizeOdooCode(kodeRaw);
    if (codeCheck.wasCleaned) cleanedCodes++;
    const kode = codeCheck.code || `BHN-${String(index + 1).padStart(4, '0')}`;

    const kategoriRaw = pick(row, ['Kategori', 'Product Category', 'Category']);
    const kategori = kategoriRaw ? String(kategoriRaw).trim() : 'Bahan Umum';

    const hargaRaw = pick(row, [
      'Harga_Beli',
      'Harga_Beli_Total',
      'Harga Beli',
      'Harga',
      'Cost',
      'Standard Price',
    ]);
    const harga_beli = cleanNumber(hargaRaw);

    let satuan_beli = String(
      pick(row, [
        'Satuan_Beli',
        'Satuan Beli',
        'Purchase Unit of Measure',
        'Purchase UoM',
        'Satuan',
      ]) || 'Pack'
    ).trim();

    let satuan_pakai = String(
      pick(row, ['Satuan_Pakai', 'Satuan Pakai', 'Unit of Measure', 'UoM', 'Pakai']) ||
        satuan_beli ||
        'Gram'
    ).trim();

    const konvRaw = pick(row, ['Konversi', 'Isi_Konversi', 'Isi Konversi', 'Ratio', 'Pack Size']);
    let konversi = cleanNumber(konvRaw);

    const parsedPack = autoParseUnits ? parsePackageFromName(nama) : null;
    if (parsedPack) {
      const buyLow = satuan_beli.toLowerCase();
      const useLow = satuan_pakai.toLowerCase();
      if (
        konversi <= 0 ||
        (konversi === 1 &&
          buyLow === useLow &&
          ['gram', 'gr', 'mililiter', 'ml'].includes(buyLow))
      ) {
        konversi = parsedPack.konversi;
        satuan_beli = parsedPack.satuanBeli;
        satuan_pakai = parsedPack.satuanPakai;
        autoParsedPacks++;
      }
    }
    if (konversi <= 0) konversi = 1;

    const stokRaw = pick(row, [
      'Stok',
      'Stok_Awal',
      'Stok Awal',
      'Quantity On Hand',
      'On Hand',
      'Qty',
    ]);
    const stok = cleanNumber(stokRaw);

    const candidate: VeloIngredient = {
      id: `bhn-${kode.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || index}-${tenant
        .toLowerCase()
        .replace(/\s+/g, '')}`,
      kode,
      tenant,
      nama,
      kategori,
      harga_beli,
      satuan_beli,
      konversi,
      satuan_pakai,
      stok,
      updatedAt: nowMs,
    };

    const keys = getIngredientMatchKey(candidate);
    const existing =
      (keys.byCode ? existingByCode.get(keys.byCode) : undefined) ||
      existingByName.get(keys.byName);

    if (existing) {
      const merged: VeloIngredient = {
        ...candidate,
        id: existing.id,
        updatedAt: nowMs,
      };
      toUpdateMap.set(existing.id, { existing, incoming: merged });
      return;
    }

    const internalKey = keys.byCode || keys.byName;
    const prevIdx = seenIncomingKeys.get(internalKey);
    if (prevIdx !== undefined) {
      toInsert[prevIdx] = candidate;
    } else {
      seenIncomingKeys.set(internalKey, toInsert.length);
      toInsert.push(candidate);
    }
  });

  return {
    totalRows: rawRows.length,
    toInsert,
    toUpdate: Array.from(toUpdateMap.values()),
    skippedRows,
    cleanedCodes,
    autoParsedPacks,
  };
}

export function applyIngredientUpsert(
  existing: VeloIngredient[],
  preview: VeloImportPreviewSummary
): VeloIngredient[] {
  const updateById = new Map(preview.toUpdate.map((u) => [u.existing.id, u.incoming]));
  const updated = existing.map((item) => updateById.get(item.id) ?? item);
  return [...updated, ...preview.toInsert];
}

export function normalizeQuantity(qty: number, importUnit: string, dbUnit: string): number {
  if (!importUnit || !dbUnit) return qty;
  const mapUnit = (raw: string) => {
    const u = raw.toLowerCase().replace(/\s/g, '').trim();
    if (['kg', 'kilo', 'kilogram', 'kgs'].includes(u)) return 'kg';
    if (['gr', 'gram', 'grams', 'g', 'gramm'].includes(u)) return 'gram';
    if (['ml', 'milli', 'milliliter', 'mililiter'].includes(u)) return 'ml';
    if (['l', 'lt', 'ltr', 'liter', 'liters'].includes(u)) return 'liter';
    if (['pcs', 'pc', 'bh', 'buah', 'biji', 'piece', 'unit', 'units'].includes(u)) return 'pcs';
    if (['lusin', 'dozen', 'lsn'].includes(u)) return 'lusin';
    return u;
  };

  const u1 = mapUnit(importUnit);
  const u2 = mapUnit(dbUnit);
  if (u1 === u2) return qty;

  if (u1 === 'kg' && u2 === 'gram') return qty * 1000;
  if (u1 === 'gram' && u2 === 'kg') return qty / 1000;
  if (u1 === 'liter' && u2 === 'ml') return qty * 1000;
  if (u1 === 'ml' && u2 === 'liter') return qty / 1000;
  if (u1 === 'lusin' && u2 === 'pcs') return qty * 12;
  if (u1 === 'pcs' && u2 === 'lusin') return qty / 12;

  return qty;
}

export function getProductFinancials(
  prod: VeloRecipeProduct,
  ingredients: VeloIngredient[]
): {
  totalHPP: number;
  hargaJual: number;
  profit: number;
  grossMarginPct: number;
  hppPct: number;
  hasError: boolean;
} {
  let hasError = false;
  const ingMap = new Map(ingredients.map((i) => [i.id, i]));

  const hppBahan = (prod.recipe || []).reduce((sum, r) => {
    const ing = ingMap.get(r.id);
    if (!ing) {
      hasError = true;
      return sum;
    }
    const konv = ing.konversi > 0 ? ing.konversi : 1;
    return sum + (ing.harga_beli / konv) * r.qty;
  }, 0);

  const hppLain = (prod.additionalCosts || []).reduce(
    (sum, c) => sum + (Number(c.amount) || 0),
    0
  );
  const totalHPP = hppBahan + hppLain;

  let hargaJual = 0;
  if (prod.fixedPrice && prod.fixedPrice > 0) {
    hargaJual = prod.fixedPrice;
  } else {
    let margin = Number(prod.margin) || 0;
    if (margin >= 100) margin = 99.9;
    if (totalHPP > 0) {
      const rawPrice = totalHPP / (1 - margin / 100);
      hargaJual = Math.ceil(rawPrice / 500) * 500;
    }
  }

  const profit = hargaJual - totalHPP;
  const grossMarginPct = hargaJual > 0 ? (profit / hargaJual) * 100 : 0;
  const hppPct = hargaJual > 0 ? (totalHPP / hargaJual) * 100 : 0;

  return { totalHPP, hargaJual, profit, grossMarginPct, hppPct, hasError };
}

/**
 * Extracts real completed POS transactions from NusaPOS into VeloSaleRecord[]
 * and deduplicates against any imported historical spreadsheet sales.
 */
export function buildUnifiedSalesRecords(params: {
  posTransactions: StoredTransaction[];
  stores: StoreBranch[];
  importedSales: VeloSaleRecord[];
}): VeloSaleRecord[] {
  const branchNameById = new Map<string, string>();
  for (const st of params.stores || []) {
    if (st.id) branchNameById.set(String(st.id), (st.name || st.id).trim().toUpperCase());
    if (st.branch_id) {
      branchNameById.set(String(st.branch_id), (st.name || st.branch_id).trim().toUpperCase());
    }
  }

  const posRecords: VeloSaleRecord[] = [];
  for (const tx of params.posTransactions || []) {
    if (!tx || tx.status !== 'completed') continue;
    const isoDate = normalizeIsoDate(tx.date);
    if (!isoDate) continue;
    const branchKey = String(tx.branch_id || tx.storeId || '');
    const tenantLabel =
      (tx.branch ? String(tx.branch).trim().toUpperCase() : '') ||
      branchNameById.get(branchKey) ||
      'PUSAT';

    (tx.items || []).forEach((it, idx) => {
      const qty = Number(it.qty) || 0;
      if (qty <= 0) return;
      const lineDiscount = Number(it.voucher) || 0;
      const effectiveUnitPrice = Math.max(
        0,
        (Number(it.price || 0) * qty - lineDiscount) / qty
      );
      posRecords.push({
        id: `pos-${tx.id}-${idx}`,
        code: String(it.barcode || it.productId || tx.id),
        menu: String(it.name || 'Menu POS').trim(),
        productId: it.productId ? String(it.productId) : undefined,
        tenant: tenantLabel,
        date: isoDate,
        price: Math.round(effectiveUnitPrice),
        qty,
        source: 'pos',
      });
    });
  }

  const seenIds = new Set(posRecords.map((r) => r.id));
  const merged = [...posRecords];
  for (const imp of params.importedSales || []) {
    if (!imp?.id || seenIds.has(imp.id)) continue;
    seenIds.add(imp.id);
    merged.push({
      ...imp,
      date: normalizeIsoDate(imp.date),
      source: imp.source || 'imported',
    });
  }

  return merged.sort((a, b) => b.date.localeCompare(a.date));
}

export function forecastMenuPlanFromSales(params: {
  salesData: VeloSaleRecord[];
  products: VeloRecipeProduct[];
  startDate: string;
  endDate: string;
  roundUp: boolean;
}): {
  plans: VeloMenuPlanItem[];
  matchedTransactions: number;
  rangeDays: number;
  unmatchedMenus: string[];
} {
  const { salesData, products, startDate, endDate, roundUp } = params;
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T23:59:59`);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return { plans: [], matchedTransactions: 0, rangeDays: 1, unmatchedMenus: [] };
  }

  const rangeDays = Math.max(
    1,
    Math.floor((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1
  );
  const summary = new Map<
    string,
    { menu: string; productId?: string; tenant: string; qty: number }
  >();
  let matchedTransactions = 0;

  for (const s of salesData) {
    const isoDate = normalizeIsoDate(s.date);
    const dt = new Date(`${isoDate}T12:00:00`);
    if (Number.isNaN(dt.getTime())) continue;
    if (dt >= start && dt <= end) {
      matchedTransactions++;
      const key = `${s.productId || s.menu.trim().toLowerCase()}|${(s.tenant || '')
        .trim()
        .toLowerCase()}`;
      const prev = summary.get(key);
      if (prev) {
        prev.qty += s.qty;
      } else {
        summary.set(key, {
          menu: s.menu.trim(),
          productId: s.productId,
          tenant: (s.tenant || '').trim(),
          qty: s.qty,
        });
      }
    }
  }

  const plansByProdId = new Map<string, VeloMenuPlanItem>();
  const unmatchedMenus: string[] = [];

  for (const entry of summary.values()) {
    const menuNorm = entry.menu.replace(/\s+/g, ' ').toLowerCase();
    const tenantNorm = entry.tenant.replace(/\s+/g, ' ').toLowerCase();

    let prod =
      (entry.productId
        ? products.find((p) => p.linkedPosProductId === entry.productId || p.id === entry.productId)
        : undefined) ||
      products.find(
        (p) =>
          p.nama.replace(/\s+/g, ' ').toLowerCase() === menuNorm &&
          (!tenantNorm ||
            p.tenant.toLowerCase() === 'general' ||
            p.tenant.replace(/\s+/g, ' ').toLowerCase() === tenantNorm)
      ) ||
      products.find((p) => p.nama.replace(/\s+/g, ' ').toLowerCase() === menuNorm);

    if (prod) {
      const existingPlan = plansByProdId.get(prod.id);
      const avgDaily = entry.qty / rangeDays;
      const combinedAvg = existingPlan ? existingPlan.qty + avgDaily : avgDaily;
      let qty = roundUp ? Math.ceil(combinedAvg) : Number(combinedAvg.toFixed(2));
      if (combinedAvg > 0 && qty < 1 && roundUp) qty = 1;

      plansByProdId.set(prod.id, {
        id: `plan-${prod.id}`,
        productId: prod.id,
        productName: prod.nama,
        tenant: prod.tenant,
        qty,
      });
    } else {
      unmatchedMenus.push(`${entry.menu}${entry.tenant ? ` (${entry.tenant})` : ''}`);
    }
  }

  const plans = Array.from(plansByProdId.values()).sort((a, b) => b.qty - a.qty);
  return { plans, matchedTransactions, rangeDays, unmatchedMenus };
}

export function calculateShoppingForecast(params: {
  menuPlans: VeloMenuPlanItem[];
  products: VeloRecipeProduct[];
  ingredients: VeloIngredient[];
  routineRules: VeloRoutineRule[];
  days: number;
  bufferPct: number;
}): {
  items: VeloShoppingLineItem[];
  totalExactCost: number;
  totalOrderCost: number;
  totalCashierRounded: number;
  shortageItemCount: number;
  coveredByStockCount: number;
} {
  const { menuPlans, products, ingredients, routineRules, days, bufferPct } = params;
  const safeDays = Math.max(1, Math.floor(days) || 1);
  const bufferMultiplier = 1 + Math.max(0, bufferPct || 0) / 100;

  const prodMap = new Map(products.map((p) => [p.id, p]));
  const ingMap = new Map(ingredients.map((i) => [i.id, i]));

  const usageAgg = new Map<string, number>();
  const routineAgg = new Map<string, number>();

  for (const plan of menuPlans) {
    const prod = prodMap.get(plan.productId);
    if (!prod) continue;
    for (const r of prod.recipe || []) {
      if (!ingMap.has(r.id)) continue;
      const prev = usageAgg.get(r.id) || 0;
      const added = r.qty * plan.qty * safeDays * bufferMultiplier;
      usageAgg.set(r.id, Number((prev + added).toFixed(4)));
    }
  }

  for (const rule of routineRules) {
    if (!ingMap.has(rule.ingId) || rule.interval <= 0 || rule.qty <= 0) continue;
    const prev = routineAgg.get(rule.ingId) || 0;
    const added = (safeDays / rule.interval) * rule.qty;
    routineAgg.set(rule.ingId, Number((prev + added).toFixed(4)));
  }

  const allIds = Array.from(new Set([...usageAgg.keys(), ...routineAgg.keys()]));
  const auditIssues = new Set(
    auditIngredientsForOdoo(ingredients)
      .filter((a) => a.issueType === 'unit_mismatch' || a.issueType === 'zero_conversion')
      .map((a) => a.ingredientId)
  );

  const items: VeloShoppingLineItem[] = [];
  let totalExactCost = 0;
  let totalOrderCost = 0;
  let shortageItemCount = 0;
  let coveredByStockCount = 0;

  allIds.forEach((id) => {
    const ing = ingMap.get(id);
    if (!ing) return;

    const konversiSafe = ing.konversi > 0 ? ing.konversi : 1;
    const grossNeed = usageAgg.get(id) || 0;
    const currentStock = Math.max(0, ing.stok || 0);
    const netNeedFromUsage = Math.max(0, grossNeed - currentStock);

    const routinePacks = Math.ceil(routineAgg.get(id) || 0);
    const packsFromUsage = Math.ceil(netNeedFromUsage / konversiSafe);
    const totalPacksToBuy = packsFromUsage + routinePacks;

    const displayNetNeed = Number((netNeedFromUsage + routinePacks * konversiSafe).toFixed(2));
    const exactCost = (netNeedFromUsage / konversiSafe) * ing.harga_beli;
    const orderCost = totalPacksToBuy * ing.harga_beli;

    totalExactCost += exactCost;
    totalOrderCost += orderCost;

    if (totalPacksToBuy > 0) shortageItemCount++;
    else coveredByStockCount++;

    items.push({
      no: 0,
      ingredientId: ing.id,
      kode: ing.kode,
      nama_bahan: ing.nama,
      tenant: ing.tenant,
      kategori: ing.kategori,
      stok_gudang_val: currentStock,
      stok_gudang_sat: ing.satuan_pakai,
      total_pakai_val: Number(grossNeed.toFixed(2)),
      total_pakai_sat: ing.satuan_pakai,
      kurang_net_val: displayNetNeed,
      kurang_net_sat: ing.satuan_pakai,
      qty_beli: totalPacksToBuy,
      satuan_beli: ing.satuan_beli,
      konversi: konversiSafe,
      harga_beli: ing.harga_beli,
      biaya: Math.round(orderCost),
      routine_packs: routinePacks,
      is_unit_warning: auditIssues.has(ing.id),
    });
  });

  items.sort((a, b) => {
    if (b.qty_beli > 0 !== a.qty_beli > 0) return b.qty_beli > 0 ? 1 : -1;
    return b.biaya - a.biaya;
  });

  items.forEach((item, idx) => {
    item.no = idx + 1;
  });

  const roundedOrderTotal = Math.round(totalOrderCost);
  const totalCashierRounded = Math.ceil(roundedOrderTotal / 100) * 100;

  return {
    items,
    totalExactCost: Math.round(totalExactCost),
    totalOrderCost: roundedOrderTotal,
    totalCashierRounded,
    shortageItemCount,
    coveredByStockCount,
  };
}

export function computeShrinkageTotal(shrinkageRecords: VeloShrinkageRecord[]): number {
  return Math.round(
    (shrinkageRecords || []).reduce((sum, r) => sum + Math.max(0, Number(r.costValue) || 0), 0)
  );
}

export function computeSalesProfitMetrics(params: {
  recipes: VeloRecipeProduct[];
  ingredients: VeloIngredient[];
  salesData: VeloSaleRecord[];
  shrinkageRecords: VeloShrinkageRecord[];
  posProductCostsById?: Map<string, number>;
}): {
  totalRevenue: number;
  totalActualHpp: number;
  shrinkageExpense: number;
  netMarginRp: number;
  netMarginPct: number;
  totalPortions: number;
} {
  const { recipes, ingredients, salesData, shrinkageRecords, posProductCostsById } = params;
  const finByName = new Map<string, number>();
  const finByPosId = new Map<string, number>();

  for (const r of recipes) {
    const fin = getProductFinancials(r, ingredients);
    finByName.set(r.nama.trim().toLowerCase(), fin.totalHPP);
    if (r.linkedPosProductId) {
      finByPosId.set(String(r.linkedPosProductId), fin.totalHPP);
    }
  }

  let totalRevenue = 0;
  let totalActualHpp = 0;
  let totalPortions = 0;

  for (const s of salesData) {
    const qty = Number(s.qty) || 0;
    const price = Number(s.price) || 0;
    if (qty <= 0) continue;
    totalRevenue += price * qty;
    totalPortions += qty;

    const unitHpp =
      (s.productId ? finByPosId.get(s.productId) : undefined) ??
      finByName.get((s.menu || '').trim().toLowerCase()) ??
      (s.productId ? posProductCostsById?.get(s.productId) : undefined) ??
      price * 0.65;

    totalActualHpp += unitHpp * qty;
  }

  const shrinkageExpense = computeShrinkageTotal(shrinkageRecords);
  const netMarginRp = totalRevenue - totalActualHpp - shrinkageExpense;
  const netMarginPct = totalRevenue > 0 ? (netMarginRp / totalRevenue) * 100 : 0;

  return {
    totalRevenue: Math.round(totalRevenue),
    totalActualHpp: Math.round(totalActualHpp),
    shrinkageExpense: Math.round(shrinkageExpense),
    netMarginRp: Math.round(netMarginRp),
    netMarginPct,
    totalPortions,
  };
}

export function formatRupiah(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Math.round(amount || 0));
}

export function formatNumber(n: number, maxDecimals = 2): string {
  return new Intl.NumberFormat('id-ID', {
    maximumFractionDigits: maxDecimals,
  }).format(Number.isFinite(n) ? n : 0);
}

export function getMarginBadgeClass(pct: number): string {
  if (pct >= 45) return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  if (pct >= 25) return 'bg-blue-50 text-blue-700 border-blue-200';
  if (pct > 0) return 'bg-amber-50 text-amber-700 border-amber-200';
  return 'bg-red-50 text-red-700 border-red-200';
}

export function getMarginTextClass(pct: number): string {
  if (pct >= 45) return 'text-emerald-600';
  if (pct >= 25) return 'text-[#105BFF]';
  if (pct > 0) return 'text-amber-600';
  return 'text-red-600';
}
