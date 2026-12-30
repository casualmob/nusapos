import type {
  BranchInventoryRecord,
  CartItem,
  Customer,
  Product,
  StockConflict,
  StockLedgerEntry,
  StoreBranch,
  Transaction,
  Voucher,
} from '../types/pos';
import { hashSecretV3, verifySecretHash } from './authClient';
import { buildBranchInventoryKey, isValidPermanentBranchId } from './branchIdentity';

export interface CartCalculation {
  subtotal: number;
  tax: number;
  service: number;
  total: number;
  taxRate: number;
  serviceRate: number;
  roundedTotal: number;
}

export function formatRupiah(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  return `Rp ${safe.toLocaleString('id-ID')}`;
}

export function getInitials(name: string): string {
  if (!name || typeof name !== 'string') return 'NP';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'NP';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function computeVoucherDiscount(
  unitPrice: number,
  qty: number,
  voucherIds: string[],
  vouchers: Voucher[]
): number {
  const lineGross = Math.max(0, unitPrice * qty);
  let totalDiscount = 0;
  for (const id of voucherIds) {
    const v = vouchers.find((x) => x.id === id);
    if (!v) continue;
    if (v.type === 'percent') {
      totalDiscount += lineGross * (v.amount / 100);
    } else {
      totalDiscount += v.amount;
    }
  }
  return Math.min(lineGross, Math.max(0, Math.round(totalDiscount)));
}

export function calculateCartTotals(
  cart: CartItem[],
  splitMode: boolean,
  taxRate: number,
  serviceRate: number
): CartCalculation {
  const safeTaxRate = Number.isFinite(taxRate) ? Math.max(0, taxRate) : 0;
  const safeServiceRate = Number.isFinite(serviceRate) ? Math.max(0, serviceRate) : 0;

  let subtotal = 0;
  if (splitMode) {
    subtotal = cart.reduce((sum, item) => {
      if (!item.splitSelected) return sum;
      const lineTotal = Math.max(0, item.price * item.qty - (item.voucher || 0));
      const unitNet = item.qty > 0 ? lineTotal / item.qty : 0;
      const count = item.splitCount > 0 ? Math.min(item.splitCount, item.qty) : item.qty;
      return sum + unitNet * count;
    }, 0);
  } else {
    subtotal = cart.reduce((sum, item) => {
      const lineTotal = Math.max(0, item.price * item.qty - (item.voucher || 0));
      return sum + lineTotal;
    }, 0);
  }

  const tax = subtotal * (safeTaxRate / 100);
  const service = subtotal * (safeServiceRate / 100);
  const total = subtotal + tax + service;

  return {
    subtotal: Math.round(subtotal),
    tax: Math.round(tax),
    service: Math.round(service),
    total,
    roundedTotal: Math.round(total),
    taxRate: safeTaxRate,
    serviceRate: safeServiceRate,
  };
}

/**
 * Generates collision-free multi-cashier IDs by embedding sanitized terminalId + timestamp + random hex.
 */
export function generateCollisionFreeId(
  prefix: string,
  terminalId: string,
  now: Date = new Date()
): string {
  const term = (terminalId || 'K01').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6) || 'K01';
  const dateStr =
    now.getFullYear().toString() +
    (now.getMonth() + 1).toString().padStart(2, '0') +
    now.getDate().toString().padStart(2, '0');
  const timeStr =
    now.getHours().toString().padStart(2, '0') +
    now.getMinutes().toString().padStart(2, '0') +
    now.getSeconds().toString().padStart(2, '0');
  const rand = Math.floor(Math.random() * 0xffff)
    .toString(16)
    .toUpperCase()
    .padStart(4, '0');
  return `${prefix}-${term}-${dateStr}-${timeStr}-${rand}`;
}

export function validateStockForCartAddition(
  product: Product,
  currentCartQty: number,
  addQty = 1
): { ok: boolean; reason?: string } {
  if (product.stock === null || product.stock === undefined) {
    return { ok: true };
  }
  const available = Number(product.stock);
  if (available <= 0) {
    return { ok: false, reason: `Stok ${product.name} habis.` };
  }
  if (currentCartQty + addQty > available) {
    return { ok: false, reason: `Stok ${product.name} tidak cukup (sisa ${available}).` };
  }
  return { ok: true };
}

export interface AtomicStockOperation {
  opId: string;
  mode: 'sale' | 'add' | 'set' | 'cancel_restore' | 'unlimited';
  items: Array<{
    productId: string;
    qty: number; // positive for sale/add/cancel_restore; target value for set
  }>;
  note: string;
  cashier: string;
  terminalId: string;
  branch: string;
  allowNegative?: boolean;
  timestamp?: string;
}

export interface AtomicStockResult {
  ok: boolean;
  duplicate: boolean;
  products: Product[];
  conflicts: StockConflict[];
  ledgerEntries: StockLedgerEntry[];
}

/**
 * Pure, atomic stock transition engine (mirrors Google Apps Script ScriptLock logic).
 * - Checks idempotency via processedOpIds so retries never double-deduct or double-restock.
 * - Validates all line items BEFORE mutating any stock (all-or-nothing atomicity).
 * - Applies deltas (+qty / -qty) instead of blind overwrites so concurrent restocks & sales commute.
 */
export function applyAtomicStockDelta(
  products: Product[],
  op: AtomicStockOperation,
  processedOpIds: Set<string>
): AtomicStockResult {
  if (processedOpIds.has(op.opId)) {
    return {
      ok: true,
      duplicate: true,
      products,
      conflicts: [],
      ledgerEntries: [],
    };
  }

  // Aggregate quantities per productId in case cart has split lines (e.g. different notes)
  const aggregated = new Map<string, number>();
  for (const item of op.items) {
    if (op.mode === 'set') {
      aggregated.set(item.productId, item.qty);
    } else {
      aggregated.set(item.productId, (aggregated.get(item.productId) || 0) + item.qty);
    }
  }

  // Phase 1: Validate all items atomically before mutating anything
  const conflicts: StockConflict[] = [];
  if (op.mode === 'sale' && !op.allowNegative) {
    for (const [productId, requestedQty] of aggregated.entries()) {
      const prod = products.find((p) => p.id === productId);
      if (!prod) continue;
      if (prod.stock !== null && prod.stock !== undefined) {
        if (prod.stock < requestedQty) {
          conflicts.push({
            productId: prod.id,
            productName: prod.name,
            requestedQty,
            availableStock: prod.stock,
          });
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      duplicate: false,
      products,
      conflicts,
      ledgerEntries: [],
    };
  }

  // Phase 2: Commit mutations atomically and produce StockLedger entries
  const nowIso = op.timestamp || new Date().toISOString();
  const nowMs = Date.now();
  const ledgerEntries: StockLedgerEntry[] = [];

  const nextProducts = products.map((prod) => {
    const req = aggregated.get(prod.id);
    if (req === undefined) return prod;

    // Unlimited products don't change on sale/cancel_restore, unless explicitly set/add
    if (prod.stock === null && (op.mode === 'sale' || op.mode === 'cancel_restore')) {
      return prod;
    }

    const prevStock = prod.stock;
    let newStock: number | null;
    let delta: number;

    if (op.mode === 'unlimited') {
      newStock = null;
      delta = prevStock === null ? 0 : -prevStock;
    } else if (op.mode === 'sale') {
      const current = prevStock ?? 0;
      newStock = op.allowNegative ? current - req : Math.max(0, current - req);
      delta = newStock - current;
    } else if (op.mode === 'add' || op.mode === 'cancel_restore') {
      const current = prevStock ?? 0;
      newStock = Math.max(0, current + req);
      delta = newStock - current;
    } else {
      // 'set'
      newStock = Math.max(0, Math.round(req));
      delta = prevStock === null ? newStock : newStock - prevStock;
    }

    ledgerEntries.push({
      id: `${op.opId}-${prod.id}`,
      opId: op.opId,
      productId: prod.id,
      productName: prod.name,
      barcode: prod.barcode,
      delta,
      mode: op.mode,
      previousStock: prevStock,
      newStock,
      note: op.note,
      cashier: op.cashier,
      terminalId: op.terminalId,
      branch: op.branch,
      createdAt: nowIso,
      synced: false,
    });

    return {
      ...prod,
      stock: newStock,
      version: (prod.version || 1) + 1,
      updatedAt: nowMs,
    };
  });

  return {
    ok: true,
    duplicate: false,
    products: nextProducts,
    conflicts: [],
    ledgerEntries,
  };
}

export interface PendingProductOpLike {
  opId?: string;
  type?: string;
  action?: string;
  id?: string;
  branch_id?: string;
  storeId?: string;
  stockMode?: string;
  stockDelta?: number;
  stockDeltas?: Array<{ productId?: string; branch_id?: string; delta?: number; mode?: string }>;
  cancelOpKey?: string;
  newStock?: number | null;
  data?: Partial<Product> & { id?: string; status?: string; branch_id?: string; storeId?: string };
}

/**
 * Reconciles local cached products with the authoritative Spreadsheet snapshot
 * while preserving un-uploaded local pending operations (offline queue) until flushed.
 *
 * Transitional safety with legacy Google Apps Script:
 * - Pending `cancel_restore` deltas are ONLY re-applied on top of Spreadsheet stock
 *   when the target transaction is NOT yet marked `cancelled` on the server snapshot.
 *   Once GAS has processed the cancellation (or returns the transaction as `cancelled`),
 *   its restored stock is already reflected in `serverProducts` and MUST NOT be added twice.
 */
export function reconcileAuthoritativeProducts(
  localProducts: Product[],
  serverProducts: Product[],
  options?: {
    fullSnapshot?: boolean;
    deletedIds?: string[];
    pendingOps?: PendingProductOpLike[];
    serverCancelledTxIds?: Iterable<string>;
    serverTransactions?: Array<{ id?: string; status?: string }>;
  }
): Product[] {
  const fullSnapshot = options?.fullSnapshot === true;
  const deletedSet = new Set((options?.deletedIds || []).map(String));
  const pendingOps = options?.pendingOps || [];

  const serverCancelledSet = new Set<string>();
  if (options?.serverCancelledTxIds) {
    for (const id of options.serverCancelledTxIds) {
      if (id) serverCancelledSet.add(String(id));
    }
  }
  if (Array.isArray(options?.serverTransactions)) {
    for (const tx of options.serverTransactions) {
      if (tx && tx.id && String(tx.status) === 'cancelled') {
        serverCancelledSet.add(String(tx.id));
      }
    }
  }

  // Track pending deltas, absolute stock overrides & offline-created products not yet flushed
  const pendingDeltas = new Map<string, number>();
  const pendingAbsoluteStock = new Map<string, number | null>();
  const pendingCreated = new Map<string, Product>();
  const recordedTxRoots = new Set<string>();
  const recordedCancelTxIds = new Set<string>();

  for (const op of pendingOps) {
    if (op.type === 'transaction' && op.action === 'create' && Array.isArray(op.stockDeltas)) {
      if (op.opId) recordedTxRoots.add(String(op.opId));
      for (const d of op.stockDeltas) {
        if (!d?.productId || typeof d.delta !== 'number') continue;
        const pid = String(d.productId);
        pendingDeltas.set(pid, (pendingDeltas.get(pid) || 0) + d.delta);
      }
    } else if (
      op.type === 'transaction' &&
      op.action === 'update' &&
      String(op.data?.status || '') === 'cancelled' &&
      Array.isArray(op.stockDeltas)
    ) {
      const txId = String(op.data?.id || op.id || '');
      // Prevent double-restore: skip if server snapshot already shows tx cancelled, or duplicate pending entry
      if (txId && (serverCancelledSet.has(txId) || recordedCancelTxIds.has(txId))) {
        continue;
      }
      if (txId) recordedCancelTxIds.add(txId);
      for (const d of op.stockDeltas) {
        if (!d?.productId || typeof d.delta !== 'number') continue;
        const pid = String(d.productId);
        pendingDeltas.set(pid, (pendingDeltas.get(pid) || 0) + d.delta);
      }
    } else if (op.type === 'product') {
      const pid = String(op.data?.id || op.id || '');
      if (!pid) continue;
      if (op.action === 'create' && op.data) {
        pendingCreated.set(pid, {
          id: pid,
          name: String(op.data.name || ''),
          barcode: String(op.data.barcode || ''),
          category: String(op.data.category || 'Umum'),
          price: Number(op.data.price || 0),
          stock: op.data.stock === undefined ? null : op.data.stock,
          storeId: String(op.data.storeId || 'all'),
          version: Number(op.data.version || 1),
          updatedAt: Number(op.data.updatedAt || Date.now()),
        });
      } else if (op.stockMode === 'sale') {
        const rootOp = op.opId ? String(op.opId).split('-PRD-')[0] : '';
        if (!rootOp || !recordedTxRoots.has(rootOp)) {
          const delta = Number(op.stockDelta || 0);
          if (delta !== 0) {
            pendingDeltas.set(pid, (pendingDeltas.get(pid) || 0) + delta);
          }
        }
      } else if (op.stockMode === 'add' && typeof op.stockDelta === 'number') {
        pendingDeltas.set(pid, (pendingDeltas.get(pid) || 0) + op.stockDelta);
      } else if (op.stockMode === 'unlimited') {
        pendingAbsoluteStock.set(pid, null);
        pendingDeltas.delete(pid);
      } else if (op.stockMode === 'set' || op.stockMode === 'limited') {
        const target =
          op.newStock !== undefined
            ? op.newStock
            : op.data?.stock !== undefined
            ? op.data.stock
            : null;
        pendingAbsoluteStock.set(pid, target === null ? null : Math.max(0, Number(target) || 0));
        pendingDeltas.delete(pid);
      } else if (op.action === 'update' && op.data && op.newStock !== undefined) {
        pendingAbsoluteStock.set(
          pid,
          op.newStock === null ? null : Math.max(0, Number(op.newStock) || 0)
        );
        pendingDeltas.delete(pid);
      }
    }
  }

  const serverMap = new Map<string, Product>();
  for (const raw of serverProducts) {
    if (!raw || !raw.id) continue;
    const pid = String(raw.id);
    if ((raw as { deleted?: boolean }).deleted || deletedSet.has(pid)) continue;
    const normStock =
      raw.stock === null || raw.stock === undefined || (raw.stock as unknown) === ''
        ? null
        : Math.max(0, Number(raw.stock));
    serverMap.set(pid, {
      ...raw,
      id: pid,
      price: Number(raw.price || 0),
      stock: normStock,
      storeId: String(raw.storeId || 'all'),
      version: Number(raw.version || 1),
      updatedAt: Number(raw.updatedAt || Date.now()),
    });
  }

  const merged: Product[] = [];
  if (fullSnapshot) {
    for (const sp of serverMap.values()) {
      merged.push(sp);
    }
    for (const [pid, createdProd] of pendingCreated.entries()) {
      if (!serverMap.has(pid)) {
        merged.push(createdProd);
      }
    }
  } else {
    const seen = new Set<string>();
    for (const lp of localProducts) {
      const pid = String(lp.id);
      if (deletedSet.has(pid)) continue;
      if (serverMap.has(pid)) {
        merged.push(serverMap.get(pid)!);
      } else {
        merged.push(lp);
      }
      seen.add(pid);
    }
    for (const [pid, sp] of serverMap.entries()) {
      if (!seen.has(pid)) {
        merged.push(sp);
        seen.add(pid);
      }
    }
    for (const [pid, cp] of pendingCreated.entries()) {
      if (!seen.has(pid)) {
        merged.push(cp);
      }
    }
  }

  // Re-apply un-uploaded pending absolute overrides & deltas on top of Spreadsheet truth
  if (pendingDeltas.size === 0 && pendingAbsoluteStock.size === 0) return merged;
  return merged.map((p) => {
    const pid = String(p.id);
    let nextStock = p.stock;
    if (pendingAbsoluteStock.has(pid)) {
      nextStock = pendingAbsoluteStock.get(pid) ?? null;
    }
    const delta = pendingDeltas.get(pid);
    if (delta && nextStock !== null && nextStock !== undefined) {
      nextStock = Math.max(0, nextStock + delta);
    }
    if (nextStock === p.stock) return p;
    return {
      ...p,
      stock: nextStock,
    };
  });
}

/**
 * Reconciles `branch_inventory` strictly for `targetBranchId` from an authoritative
 * server product snapshot (e.g., legacy GAS or future Drive/central sync).
 *
 * Isolation guarantees (Phase 2.7):
 * 1. Inventory rows belonging to OTHER branches (`row.branch_id !== targetBranchId`) are
 *    preserved 100% untouched — sync for Branch A can NEVER overwrite or corrupt Branch B!
 * 2. Pending offline deltas are filtered strictly to `targetBranchId` so Branch A's
 *    un-uploaded sales/restocks never leak into Branch B.
 * 3. Server products exclusively assigned to another branch (`p.storeId !== 'all' && p.storeId !== targetBranchId`)
 *    are NEVER injected into `targetBranchId`'s inventory.
 */
export function reconcileBranchInventory(
  localInventory: BranchInventoryRecord[],
  serverProducts: Product[],
  targetBranchId: string,
  options?: {
    deletedIds?: string[];
    pendingOps?: PendingProductOpLike[];
    serverCancelledTxIds?: Iterable<string>;
    serverTransactions?: Array<{ id?: string; status?: string }>;
    nowMs?: number;
  }
): BranchInventoryRecord[] {
  const cleanTarget = String(targetBranchId || '').trim();
  if (!isValidPermanentBranchId(cleanTarget)) {
    return [...(localInventory || [])];
  }

  const nowMs = options?.nowMs ?? Date.now();
  const deletedSet = new Set((options?.deletedIds || []).map(String));

  // Separate untouched other-branch rows from target-branch rows
  const otherBranchRows: BranchInventoryRecord[] = [];
  const localTargetMap = new Map<string, BranchInventoryRecord>();
  for (const row of localInventory || []) {
    if (!row || !row.product_id || !row.branch_id) continue;
    if (String(row.branch_id) !== cleanTarget) {
      otherBranchRows.push(row);
    } else if (!deletedSet.has(String(row.product_id))) {
      localTargetMap.set(String(row.product_id), row);
    }
  }

  // Filter pending ops STRICTLY to targetBranchId (Phase 2.7.1: never accept missing or 'all' branch_id!)
  const targetPendingOps = (options?.pendingOps || []).filter((op) => {
    const opBranch = String(op.branch_id || op.storeId || op.data?.branch_id || op.data?.storeId || '').trim();
    if (!isValidPermanentBranchId(opBranch)) return false;
    return opBranch === cleanTarget;
  });

  // Filter server products relevant to targetBranchId:
  // - Products explicitly assigned to cleanTarget (pStore === cleanTarget) are reconciled.
  // - Global products (storeId === 'all' or '') are ONLY reconciled if this branch ALREADY
  //   holds an explicit `branch_inventory` record — never blindly injecting global `prod.stock`!
  const relevantServerProducts = (serverProducts || []).filter((p) => {
    if (!p || !p.id) return false;
    const pid = String(p.id);
    const pStore = String(p.storeId || 'all').trim();
    if (pStore === cleanTarget) return true;
    if (pStore === 'all' || pStore === '') {
      return localTargetMap.has(pid);
    }
    return false;
  });

  const localProjectedProducts: Product[] = Array.from(localTargetMap.values()).map((inv) => ({
    id: inv.product_id,
    name: '',
    barcode: '',
    category: 'Umum',
    price: 0,
    stock: inv.quantity,
    storeId: cleanTarget,
    version: inv.version,
    updatedAt: inv.updated_at,
  }));

  const reconciledProducts = reconcileAuthoritativeProducts(
    localProjectedProducts,
    relevantServerProducts,
    {
      fullSnapshot: false,
      deletedIds: options?.deletedIds,
      pendingOps: targetPendingOps,
      serverCancelledTxIds: options?.serverCancelledTxIds,
      serverTransactions: options?.serverTransactions,
    }
  );

  const nextTargetRows: BranchInventoryRecord[] = [];
  for (const rp of reconciledProducts) {
    const pid = String(rp.id);
    if (deletedSet.has(pid)) continue;
    const prev = localTargetMap.get(pid);
    const nextQty =
      rp.stock === null || rp.stock === undefined
        ? null
        : Math.max(0, Number.parseInt(String(rp.stock), 10) || 0);
    const changed = !prev || prev.quantity !== nextQty;
    nextTargetRows.push({
      id: buildBranchInventoryKey(cleanTarget, pid),
      branch_id: cleanTarget,
      product_id: pid,
      quantity: nextQty,
      updated_at: changed ? nowMs : prev.updated_at,
      version: prev ? (changed ? prev.version + 1 : prev.version) : 1,
    });
  }

  return [...otherBranchRows, ...nextTargetRows];
}

export function generateProductCsvTemplate(): string {
  const headers = ['Barcode', 'Nama Produk', 'Deskripsi', 'Kategori', 'Harga', 'Stok', 'Cabang'];
  const rows = [
    ['8991002101015', 'Kopi Susu Gula Aren', '250ml Dingin / Gula Aren Asli', 'Minuman', '18000', '50', 'all'],
    ['8991002101022', 'Nasi Goreng Kampung', 'Pedas Sedang + Telur Mata Sapi', 'Makanan', '25000', '', 'all'],
    ['8991002101039', 'Air Mineral 600ml', 'Botol 600ml', 'Minuman', '5000', '120', 'all'],
  ];
  return '\uFEFF' + [headers.join(';'), ...rows.map((r) => r.join(';'))].join('\r\n');
}

export function parseProductCsv(
  text: string,
  existingProducts: Product[]
): { imported: Product[]; skipped: number } {
  const cleanText = text.replace(/^\uFEFF/, '');
  const lines = cleanText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { imported: [], skipped: 0 };
  }

  const headerLine = lines[0];
  const delimiter = headerLine.includes(';') ? ';' : ',';
  const headers = headerLine.split(delimiter).map((h) => h.trim().toLowerCase().replace(/"/g, ''));

  const findIdx = (keys: string[], fallback: number) => {
    const idx = headers.findIndex((h) => keys.some((k) => h.includes(k)));
    return idx >= 0 ? idx : fallback;
  };

  // Supports both "Barcode;Nama;Deskripsi;Kategori;Harga;Stok;Cabang" and legacy 6-col formats
  const barcodeFirst = headers[0]?.includes('barcode') || headers[0]?.includes('kode');
  const idxBarcode = findIdx(['barcode', 'kode'], barcodeFirst ? 0 : 1);
  const idxName = findIdx(['nama', 'name', 'produk'], barcodeFirst ? 1 : 0);
  const idxDescription = headers.findIndex((h) =>
    ['deskripsi', 'description', 'desc', 'keterangan'].some((k) => h.includes(k))
  );
  const hasDescCol = idxDescription >= 0;
  const idxCategory = findIdx(['kategori', 'category'], hasDescCol ? 3 : 2);
  const idxPrice = findIdx(['harga', 'price'], hasDescCol ? 4 : 3);
  const idxStock = findIdx(['stok', 'stock'], hasDescCol ? 5 : 4);
  const idxStore = findIdx(['cabang', 'store'], hasDescCol ? 6 : 5);

  const existingBarcodes = new Set(
    existingProducts.map((p) => p.barcode.trim()).filter((b) => b.length > 0)
  );
  const imported: Product[] = [];
  let skipped = 0;
  const now = Date.now();

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ''));
    const name = cols[idxName] || '';
    if (!name) {
      skipped++;
      continue;
    }

    const barcode = cols[idxBarcode] || '';
    if (barcode && existingBarcodes.has(barcode)) {
      skipped++;
      continue;
    }

    const description = idxDescription >= 0 ? (cols[idxDescription] || '').trim() : '';
    const category = cols[idxCategory] || 'Umum';
    const rawPrice = (cols[idxPrice] || '0').replace(/[^0-9.-]/g, '');
    const price = Math.max(0, Number.parseFloat(rawPrice) || 0);
    const rawStock = (cols[idxStock] || '').trim().toLowerCase();
    const stock =
      rawStock === '' || rawStock === 'unlimited' || rawStock === 'tak terbatas'
        ? null
        : Math.max(0, Number.parseInt(rawStock, 10) || 0);
    const storeId = cols[idxStore] || 'all';

    if (barcode) existingBarcodes.add(barcode);
    imported.push({
      id: `PRD-${now}-${i}`,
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
  }

  return { imported, skipped };
}

export async function hashBranchPassword(password: string, salt?: string): Promise<{ hash: string; salt: string }> {
  return hashSecretV3(password, salt);
}

export async function verifyBranchPassword(password: string, expectedHash?: string, salt?: string): Promise<boolean> {
  return verifySecretHash(password, expectedHash, salt);
}

export function getEffectiveReceiptConfig(
  stores: StoreBranch[],
  branchName: string,
  globalConfig: { header?: string; footer?: string; logo?: string | null }
): { header: string; footer: string; logo: string | null } {
  const norm = (v?: string) => String(v || '').trim().toLowerCase();
  const branchStore = stores.find((s) => norm(s.name) === norm(branchName) || s.id === branchName);
  const branchCfg = branchStore?.receiptConfig;
  return {
    logo: branchCfg && branchCfg.logo !== undefined ? branchCfg.logo : globalConfig?.logo || null,
    header: branchCfg && branchCfg.header !== undefined ? branchCfg.header : globalConfig?.header || '',
    footer:
      branchCfg && branchCfg.footer !== undefined
        ? branchCfg.footer
        : globalConfig?.footer || 'Terima Kasih',
  };
}

export const DEFAULT_STORES: StoreBranch[] = [
  {
    id: 'store_pusat',
    branch_id: 'store_pusat',
    name: 'Pusat',
    address: 'Jl. Merdeka No. 10, Jakarta',
    tax: null,
    service: null,
    username: 'pusat',
    terminalId: 'K01',
    cashierName: 'Kasir Pusat',
    active: true,
    receiptConfig: null,
  },
];

// Tidak ada data mock bawaan; produk, voucher, dan pelanggan berasal mutlak dari Spreadsheet / input admin.
export const DEFAULT_PRODUCTS: Product[] = [];

export const DEFAULT_VOUCHERS: Voucher[] = [];

export const DEFAULT_CUSTOMERS: Customer[] = [];

export interface ApiConfigRecord {
  configured?: boolean;
  url?: string;
}

export function resolvePersistedApiUrl(
  savedLocalStorage: string | null | undefined,
  dbConfig?: ApiConfigRecord | null,
  envUrl?: string,
  defaultUrl = ''
): string {
  if (typeof savedLocalStorage === 'string') {
    return savedLocalStorage;
  }
  if (dbConfig && dbConfig.configured) {
    return String(dbConfig.url || '');
  }
  if (typeof envUrl === 'string' && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  return defaultUrl;
}

export interface ProductSalesRankItem {
  name: string;
  category: string;
  qty: number;
  revenue: number;
  avgQty: string;
  avgRev: number;
}

export function computeProductSalesRanking(
  transactions: Array<Partial<Transaction>>,
  daysDiff = 1
): ProductSalesRankItem[] {
  const safeDays = Math.max(1, Number(daysDiff) || 1);
  const stats = new Map<string, { qty: number; revenue: number; category: string }>();

  for (const trx of transactions) {
    if (!trx || !Array.isArray(trx.items)) continue;
    for (const item of trx.items) {
      const name = String(item?.name || 'Tanpa Nama');
      const qty = Number(item?.qty || 0);
      const price = Number(item?.price || 0);
      const voucher = Number(item?.voucher || 0);
      const lineRev = Math.max(0, price * qty - voucher);
      const existing = stats.get(name) || {
        qty: 0,
        revenue: 0,
        category: String(item?.category || '-'),
      };
      existing.qty += qty;
      existing.revenue += lineRev;
      stats.set(name, existing);
    }
  }

  return Array.from(stats.entries())
    .map(([name, val]) => ({
      name,
      category: val.category,
      qty: val.qty,
      revenue: Math.round(val.revenue),
      avgQty: (val.qty / safeDays).toFixed(1),
      avgRev: Math.round(val.revenue / safeDays),
    }))
    .sort((a, b) => {
      if (b.qty !== a.qty) return b.qty - a.qty;
      if (b.revenue !== a.revenue) return b.revenue - a.revenue;
      return a.name.localeCompare(b.name);
    });
}

export interface LowStockDetailItem {
  id: string;
  name: string;
  barcode: string;
  category: string;
  price: number;
  stock: number;
  storeId: string;
  branchName: string;
}

export function getLowStockProducts(
  products: Product[],
  stores: StoreBranch[],
  storeFilter = 'all',
  threshold = 5,
  mode: 'all' | 'empty' | 'critical' = 'all'
): { items: LowStockDetailItem[]; outOfStockCount: number; criticalCount: number; totalLowCount: number } {
  const storeNameMap = new Map(stores.map((s) => [s.id, s.name]));
  const normalized: LowStockDetailItem[] = [];
  let outOfStockCount = 0;
  let criticalCount = 0;

  for (const p of products) {
    if (!p || p.stock === null || p.stock === undefined || (p.stock as unknown) === '') continue;
    if (storeFilter !== 'all' && p.storeId !== 'all' && p.storeId !== storeFilter) continue;
    const qty = Math.max(0, Number.parseInt(String(p.stock), 10) || 0);
    if (qty >= threshold) continue;

    if (qty <= 0) outOfStockCount++;
    else criticalCount++;

    if (mode === 'empty' && qty > 0) continue;
    if (mode === 'critical' && qty <= 0) continue;

    normalized.push({
      id: p.id,
      name: p.name,
      barcode: p.barcode || '',
      category: p.category || 'Umum',
      price: Number(p.price || 0),
      stock: qty,
      storeId: p.storeId || 'all',
      branchName: p.storeId === 'all' ? 'Semua Cabang' : storeNameMap.get(p.storeId) || 'Cabang Lain',
    });
  }

  normalized.sort((a, b) => {
    if (a.stock !== b.stock) return a.stock - b.stock;
    return a.name.localeCompare(b.name);
  });

  return {
    items: normalized,
    outOfStockCount,
    criticalCount,
    totalLowCount: outOfStockCount + criticalCount,
  };
}

export interface PaginatedResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

export function paginateItems<T>(items: T[], requestedPage = 1, pageSize = 5): PaginatedResult<T> {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
  const page = Math.min(totalPages, Math.max(1, Math.floor(requestedPage || 1)));
  const start = (page - 1) * safeSize;
  const slice = items.slice(start, start + safeSize);

  return {
    items: slice,
    page,
    pageSize: safeSize,
    totalItems,
    totalPages,
    startIndex: totalItems === 0 ? 0 : start + 1,
    endIndex: Math.min(totalItems, start + slice.length),
  };
}

export function filterAdminTransactions<T extends Partial<Transaction>>(
  transactions: T[],
  stores: StoreBranch[],
  filter: { startDate?: string; endDate?: string; storeId?: string } = {}
): T[] {
  const storeId = filter.storeId || 'all';
  const selectedStore = stores.find((s) => s.id === storeId);
  const selectedStoreName = selectedStore ? selectedStore.name : '';
  const d1 = filter.startDate ? new Date(`${filter.startDate}T00:00:00`) : null;
  const d2 = filter.endDate ? new Date(`${filter.endDate}T23:59:59`) : null;

  return transactions
    .filter((t) => {
      if (!t || !t.date) return false;
      const d = new Date(t.date);
      if (Number.isNaN(d.getTime())) return false;
      if (d1 && d < d1) return false;
      if (d2 && d > d2) return false;
      if (storeId !== 'all') {
        const txBranchId = t.branch_id || t.storeId;
        const matchId = txBranchId === storeId;
        const matchBranch = !txBranchId && t.branch === selectedStoreName;
        if (!matchId && !matchBranch) return false;
      }
      return true;
    })
    .sort((a, b) => new Date(String(b.date)).getTime() - new Date(String(a.date)).getTime());
}

export function isTransientNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (!error) return false;
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name || '')
      : '';
  const message =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message?: unknown }).message || '')
      : '';

  if (name === 'AbortError' || name === 'TimeoutError') return true;

  const lower = message.toLowerCase();
  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network request failed') ||
    lower.includes('load failed') ||
    lower.includes('internet disconnected') ||
    lower.includes('connection reset') ||
    lower.includes('timeout') ||
    lower.includes('aborted')
  ) {
    return true;
  }

  return name === 'TypeError' && (lower.includes('fetch') || lower.includes('network') || lower === '');
}

export interface AppsScriptResponse<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  message?: string;
  code?: string;
  conflicts?: StockConflict[];
  duplicate?: boolean;
  isNetworkOrGatewayError?: boolean;
}

export function parseAppsScriptJson<T = Record<string, unknown>>(
  rawText: string,
  status = 200,
  ok = true
): AppsScriptResponse<T> {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return {
      success: false,
      message: ok ? 'Respon server kosong' : `HTTP ${status}`,
      isNetworkOrGatewayError: !ok || status >= 500 || status === 429,
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as AppsScriptResponse<T>;
    if (!parsed || typeof parsed !== 'object') {
      return {
        success: false,
        message: 'Format respon server tidak valid',
        isNetworkOrGatewayError: !ok,
      };
    }
    if (!ok && parsed.success === undefined) {
      return {
        ...parsed,
        success: false,
        message: parsed.message || `HTTP ${status}`,
        isNetworkOrGatewayError: status >= 500 || status === 429,
      };
    }
    return parsed;
  } catch {
    const looksLikeHtml = /^</.test(trimmed);
    return {
      success: false,
      message: looksLikeHtml
        ? `Server mengembalikan halaman non-JSON (HTTP ${status})`
        : `Respon JSON tidak valid (HTTP ${status})`,
      isNetworkOrGatewayError: !ok || looksLikeHtml || status >= 500 || status === 429,
    };
  }
}

export function computeSyncBackoffMs(consecutiveFailures: number): number {
  const count = Math.max(0, Math.floor(Number(consecutiveFailures) || 0));
  if (count <= 0) return 0;
  // 25s -> 50s -> 100s -> capped at 120s (2 minutes)
  return Math.min(120000, 25000 * Math.pow(2, count - 1));
}

export const DEFAULT_PRODUCT_CATEGORIES: string[] = ['Makanan', 'Minuman', 'Cemilan', 'Umum'];

export function normalizeCategoryName(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ');
}

export function parseStoredCategories(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed;
      } else {
        list = raw.split(',');
      }
    } catch {
      list = raw.split(',');
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of list) {
    const clean = normalizeCategoryName(item);
    if (!clean || clean.toLowerCase() === 'semua') continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

export function mergeAvailableCategories(
  products: Array<Partial<Product>>,
  customCategories: string[] = [],
  options?: { fallbackDefaults?: boolean }
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];

  const pushUnique = (raw: unknown) => {
    const clean = normalizeCategoryName(raw);
    if (!clean || clean.toLowerCase() === 'semua') return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(clean);
    }
  };

  for (const cat of customCategories || []) pushUnique(cat);
  for (const prod of products || []) {
    if (prod && prod.category) pushUnique(prod.category);
  }

  if (merged.length === 0 && options?.fallbackDefaults !== false) {
    for (const defCat of DEFAULT_PRODUCT_CATEGORIES) pushUnique(defCat);
  }

  return merged;
}

export function renameCategoryInData(
  products: Product[],
  customCategories: string[],
  oldName: string,
  newName: string,
  nowMs = Date.now()
): {
  ok: boolean;
  reason?: string;
  products: Product[];
  updatedProducts: Product[];
  customCategories: string[];
} {
  const cleanOld = normalizeCategoryName(oldName);
  const cleanNew = normalizeCategoryName(newName);

  if (!cleanOld) return { ok: false, reason: 'Kategori asal tidak valid', products, updatedProducts: [], customCategories };
  if (!cleanNew) return { ok: false, reason: 'Nama kategori baru wajib diisi', products, updatedProducts: [], customCategories };
  if (cleanNew.toLowerCase() === 'semua') {
    return { ok: false, reason: 'Nama "Semua" tidak dapat digunakan sebagai kategori', products, updatedProducts: [], customCategories };
  }

  const oldKey = cleanOld.toLowerCase();
  const baseCats = mergeAvailableCategories(products, customCategories, { fallbackDefaults: false });
  const nextCats: string[] = [];
  const seen = new Set<string>();

  for (const cat of baseCats) {
    const target = cat.toLowerCase() === oldKey ? cleanNew : cat;
    const key = target.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      nextCats.push(target);
    }
  }
  if (!seen.has(cleanNew.toLowerCase())) {
    nextCats.push(cleanNew);
  }

  const updatedProducts: Product[] = [];
  const nextProducts = products.map((p) => {
    if (normalizeCategoryName(p.category).toLowerCase() !== oldKey) return p;
    const updated: Product = {
      ...p,
      category: cleanNew,
      updatedAt: nowMs,
    };
    updatedProducts.push(updated);
    return updated;
  });

  return {
    ok: true,
    products: nextProducts,
    updatedProducts,
    customCategories: nextCats,
  };
}

export function deleteCategoryFromData(
  products: Product[],
  customCategories: string[],
  targetName: string,
  fallbackCategory = 'Umum',
  nowMs = Date.now()
): {
  ok: boolean;
  reason?: string;
  products: Product[];
  updatedProducts: Product[];
  customCategories: string[];
} {
  const cleanTarget = normalizeCategoryName(targetName);
  if (!cleanTarget) {
    return { ok: false, reason: 'Kategori tidak valid', products, updatedProducts: [], customCategories };
  }

  const targetKey = cleanTarget.toLowerCase();
  const cleanFallback = normalizeCategoryName(fallbackCategory) || 'Umum';
  const actualFallback = cleanFallback.toLowerCase() === targetKey ? 'Lainnya' : cleanFallback;

  const updatedProducts: Product[] = [];
  const nextProducts = products.map((p) => {
    if (normalizeCategoryName(p.category).toLowerCase() !== targetKey) return p;
    const updated: Product = {
      ...p,
      category: actualFallback,
      updatedAt: nowMs,
    };
    updatedProducts.push(updated);
    return updated;
  });

  const baseCats = mergeAvailableCategories(products, customCategories, { fallbackDefaults: false });
  const nextCats = baseCats.filter((c) => c.toLowerCase() !== targetKey);
  if (updatedProducts.length > 0 && !nextCats.some((c) => c.toLowerCase() === actualFallback.toLowerCase())) {
    nextCats.push(actualFallback);
  }

  return {
    ok: true,
    products: nextProducts,
    updatedProducts,
    customCategories: nextCats,
  };
}

export interface BlackoutGuardResult {
  allowed: boolean;
  isBlackout: boolean;
  isPrimaryDevice: boolean;
  reason?: string;
}

/**
 * During a blackout (device completely offline), only 1 designated primary cashier device
 * per branch is permitted to transact so stock cannot diverge between multiple offline devices.
 */
export function evaluateBlackoutCheckoutGuard(params: {
  isOnline: boolean;
  localDeviceId: string;
  primaryBlackoutDeviceId?: string | null;
  primaryBlackoutDeviceLabel?: string | null;
}): BlackoutGuardResult {
  const localId = String(params.localDeviceId || '').trim();
  const primaryId = String(params.primaryBlackoutDeviceId || '').trim();
  const isPrimaryDevice = !primaryId || (Boolean(localId) && primaryId === localId);

  if (params.isOnline) {
    return {
      allowed: true,
      isBlackout: false,
      isPrimaryDevice,
    };
  }

  if (isPrimaryDevice) {
    return {
      allowed: true,
      isBlackout: true,
      isPrimaryDevice: true,
    };
  }

  const label = String(params.primaryBlackoutDeviceLabel || '').trim() || 'Kasir Utama';
  return {
    allowed: false,
    isBlackout: true,
    isPrimaryDevice: false,
    reason: `Mode Blackout (Offline): Hanya perangkat ${label} yang dapat bertransaksi saat jaringan terputus untuk mencegah selisih stok.`,
  };
}


