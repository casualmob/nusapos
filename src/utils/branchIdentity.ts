import type { BranchInventoryRecord, Product, StoreBranch } from '../types/pos';

export const INVALID_BRANCH_ID_VALUES = new Set([
  '',
  'all',
  'semua',
  'null',
  'undefined',
  'store_default',
]);

/**
 * Generates a globally collision-free permanent `branch_id` for newly created branches.
 * Combines base-36 timestamp + 8 cryptographic random hex chars so two devices creating
 * branches offline at the same millisecond never collide upon sync.
 */
export function generatePermanentBranchId(nowMs = Date.now()): string {
  const tsPart = Math.max(0, Math.floor(nowMs)).toString(36);
  let randHex = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    randHex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } else {
    randHex = Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, '0');
  }
  return `br_${tsPart}_${randHex}`;
}

export function isValidPermanentBranchId(value?: string | null): boolean {
  if (typeof value !== 'string') return false;
  const clean = value.trim();
  if (!clean) return false;
  return !INVALID_BRANCH_ID_VALUES.has(clean.toLowerCase());
}

/**
 * Verifies canonical permanent branch_id format (`store_*` or `br_*`).
 * Prevents display-name slugs like "pusat" or "cabang_a" from silently posing as permanent IDs.
 */
export function isCanonicalPermanentBranchId(value?: string | null): boolean {
  if (!isValidPermanentBranchId(value)) return false;
  const clean = String(value).trim();
  return /^(store_|br_)[A-Za-z0-9_-]+$/.test(clean);
}

export type RegisteredBranchValidationResult =
  | { ok: true; branchId: string }
  | { ok: false; code: 'INVALID_BRANCH_ID' | 'UNREGISTERED_BRANCH_ID'; message: string };

/**
 * Strictly validates that `candidateId` is a valid, registered permanent `branch_id`
 * present in `stores`. NEVER synthesizes an ID from display names or branchKey, and
 * NEVER falls back silently to `'store_pusat'`.
 */
export function validateRegisteredBranchId(
  candidateId: string | null | undefined,
  stores: Array<Partial<StoreBranch>>
): RegisteredBranchValidationResult {
  if (!isValidPermanentBranchId(candidateId)) {
    return {
      ok: false,
      code: 'INVALID_BRANCH_ID',
      message: `Branch ID tidak valid atau kosong: "${String(candidateId ?? '')}". Operasi dihentikan.`,
    };
  }

  const clean = String(candidateId).trim();
  const registeredIds = new Set<string>();
  for (const s of stores || []) {
    if (!s) continue;
    if (isValidPermanentBranchId(s.branch_id)) {
      registeredIds.add(String(s.branch_id).trim());
    }
    if (isValidPermanentBranchId(s.id)) {
      registeredIds.add(String(s.id).trim());
    }
  }

  if (registeredIds.has(clean)) {
    return { ok: true, branchId: clean };
  }

  if (!isCanonicalPermanentBranchId(clean)) {
    return {
      ok: false,
      code: 'INVALID_BRANCH_ID',
      message: `Branch ID "${clean}" bukan permanent branch_id yang valid (tidak boleh menggunakan nama cabang/slug).`,
    };
  }

  return {
    ok: false,
    code: 'UNREGISTERED_BRANCH_ID',
    message: `Branch ID "${clean}" tidak terdaftar di daftar cabang lokal. Daftarkan cabang terlebih dahulu.`,
  };
}

/**
 * Normalizes a store record so `branch_id` and `id` share the same immutable permanent ID.
 * Existing stable IDs (e.g. `store_pusat`, `store_171...`, `br_...`) are preserved unchanged
 * so legacy Sheets, auth tokens, and historical records stay 100% compatible.
 */
export function ensureStorePermanentBranchId<T extends Partial<StoreBranch>>(
  store: T,
  nowMs = Date.now()
): T & { id: string; branch_id: string } {
  const existingBranchId = isValidPermanentBranchId(store.branch_id)
    ? String(store.branch_id).trim()
    : '';
  const existingId = isValidPermanentBranchId(store.id) ? String(store.id).trim() : '';
  const canonicalId = existingBranchId || existingId || generatePermanentBranchId(nowMs);

  return {
    ...store,
    id: canonicalId,
    branch_id: canonicalId,
  };
}

export function getStoreBranchId(store: Partial<StoreBranch> | null | undefined): string {
  if (!store) return '';
  if (isValidPermanentBranchId(store.branch_id)) return String(store.branch_id).trim();
  if (isValidPermanentBranchId(store.id)) return String(store.id).trim();
  return ensureStorePermanentBranchId(store).branch_id;
}

/**
 * Composite primary key for `branch_inventory` records (`${branch_id}::${product_id}`).
 * Deterministic and directly portable to SQLite (`PRIMARY KEY (branch_id, product_id)`).
 */
export function buildBranchInventoryKey(branchId: string, productId: string): string {
  const b = String(branchId || '').trim();
  const p = String(productId || '').trim();
  if (!isValidPermanentBranchId(b)) {
    throw new Error(`Invalid permanent branch_id for inventory key: "${branchId}"`);
  }
  if (!p) {
    throw new Error('product_id is required for branch inventory key');
  }
  return `${b}::${p}`;
}

export function normalizeBranchNameKey(name?: string | null): string {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

export interface BranchLookupResult {
  branchId: string | null;
  branchName: string;
  matchedBy: 'branch_id' | 'store_id' | 'unique_name' | 'ambiguous' | 'unmapped';
}

/**
 * Resolves a legacy or modern record's branch references against the authoritative store list.
 * NEVER guesses when a branch name is unknown or ambiguous across multiple branches!
 */
export function resolvePermanentBranchId(
  stores: Array<Partial<StoreBranch>>,
  hints: {
    branch_id?: string | null;
    storeId?: string | null;
    branch?: string | null;
  }
): BranchLookupResult {
  const normalizedStores = (stores || [])
    .filter((s) => s && (isValidPermanentBranchId(s.branch_id) || isValidPermanentBranchId(s.id)))
    .map((s) => {
      const canonical = isValidPermanentBranchId(s.branch_id)
        ? String(s.branch_id).trim()
        : String(s.id).trim();
      return {
        canonical,
        name: String(s.name || '').trim(),
        nameKey: normalizeBranchNameKey(s.name),
      };
    });

  const byId = new Map(normalizedStores.map((s) => [s.canonical, s]));

  // 1. Direct canonical branch_id match
  if (isValidPermanentBranchId(hints.branch_id)) {
    const clean = String(hints.branch_id).trim();
    const hit = byId.get(clean);
    if (hit) {
      return { branchId: hit.canonical, branchName: hit.name, matchedBy: 'branch_id' };
    }
  }

  // 2. Legacy storeId match
  if (isValidPermanentBranchId(hints.storeId)) {
    const clean = String(hints.storeId).trim();
    const hit = byId.get(clean);
    if (hit) {
      return { branchId: hit.canonical, branchName: hit.name, matchedBy: 'store_id' };
    }
  }

  // 3. Unique normalized display-name match (legacy migration fallback only; never guesses on ambiguity)
  const rawNameKey = normalizeBranchNameKey(hints.branch);
  if (rawNameKey) {
    const matches = normalizedStores.filter((s) => s.nameKey === rawNameKey);
    if (matches.length === 1) {
      return {
        branchId: matches[0].canonical,
        branchName: matches[0].name,
        matchedBy: 'unique_name',
      };
    }
    if (matches.length > 1) {
      return { branchId: null, branchName: String(hints.branch || ''), matchedBy: 'ambiguous' };
    }
  }

  return {
    branchId: null,
    branchName: String(hints.branch || ''),
    matchedBy: 'unmapped',
  };
}

/**
 * Checks whether a record belongs to a target branch using permanent `branch_id` first,
 * falling back to legacy `storeId` or `branch` name ONLY when `branch_id` is absent.
 * Ensures renaming a branch NEVER disconnects historical transactions, shifts, or customers!
 */
export function matchesBranchIdentity(
  record: { branch_id?: string | null; storeId?: string | null; branch?: string | null } | null | undefined,
  targetBranchId: string | null | undefined,
  targetBranchName?: string | null
): boolean {
  if (!record) return false;
  const targetId = isValidPermanentBranchId(targetBranchId) ? String(targetBranchId).trim() : '';

  // Primary match: permanent branch_id
  if (targetId && isValidPermanentBranchId(record.branch_id)) {
    return String(record.branch_id).trim() === targetId;
  }

  // Secondary match: legacy storeId
  if (targetId && isValidPermanentBranchId(record.storeId)) {
    return String(record.storeId).trim() === targetId;
  }

  // Legacy fallback: normalized display name ONLY if record lacks any branch/store ID
  if (targetBranchName && record.branch) {
    return normalizeBranchNameKey(record.branch) === normalizeBranchNameKey(targetBranchName);
  }

  return false;
}

/**
 * Projects a master product list onto a specific branch by overlaying `branch_inventory`
 * quantities for `branchId`.
 *
 * Phase 2.7.1 Hardening:
 * - NEVER falls back to global `prod.stock` when `branch_inventory` is missing!
 * - Products without a `branch_inventory` row for `branchId` remain displayable as historical
 *   catalog entries (`inventoryInitialized: false`, `stock: 0`), while stock-mutating operations
 *   (checkout, cancel, stock adjustment) strictly reject missing `branch_inventory`.
 * - Other branches' inventory rows are completely ignored.
 */
export function projectProductsForBranch<T extends Product>(
  products: T[],
  branchInventory: BranchInventoryRecord[],
  branchId: string,
  options?: { includeUnassignedGlobal?: boolean }
): Array<T & { branch_id: string; inventoryInitialized: boolean }> {
  const cleanBranchId = String(branchId || '').trim();
  if (!isValidPermanentBranchId(cleanBranchId)) {
    return [];
  }

  const invByProductId = new Map<string, BranchInventoryRecord>();
  for (const inv of branchInventory || []) {
    if (!inv || String(inv.branch_id) !== cleanBranchId) continue;
    invByProductId.set(String(inv.product_id), inv);
  }

  const includeGlobal = options?.includeUnassignedGlobal !== false;
  const result: Array<T & { branch_id: string; inventoryInitialized: boolean }> = [];

  for (const prod of products || []) {
    if (!prod || !prod.id) continue;
    const pid = String(prod.id);
    const inv = invByProductId.get(pid);
    const pStoreId = String(prod.storeId || 'all').trim();

    const visibleInBranch =
      inv !== undefined ||
      pStoreId === cleanBranchId ||
      (includeGlobal && (pStoreId === 'all' || pStoreId === ''));

    if (!visibleInBranch) continue;

    result.push({
      ...prod,
      stock: inv !== undefined ? inv.quantity : 0,
      version: inv !== undefined ? inv.version : prod.version,
      branch_id: cleanBranchId,
      inventoryInitialized: inv !== undefined,
    });
  }

  return result;
}
