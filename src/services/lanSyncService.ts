import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import type { StoredProduct, StoredTransaction } from '../db/types';
import type { BranchInventoryRecord, StockLedgerEntry } from '../types/pos';
import type { VeloFlowDataset } from '../types/veloFlow';
import { VELO_FLOW_SETTING_KEY } from '../types/veloFlow';
import { mergeVeloFlowDatasets } from '../utils/veloFlowEngine';
import { buildBranchInventoryKey } from '../utils/branchIdentity';

export interface LanSyncPacket {
  v: 1;
  opId: string;
  deviceId: string;
  branchId: string;
  scope: 'branch' | 'all';
  kind: 'checkout' | 'stock' | 'product' | 'cancel' | 'velo';
  sentAt: number;
  products?: StoredProduct[];
  deletedProductIds?: string[];
  branchInventory?: BranchInventoryRecord[];
  transaction?: StoredTransaction | null;
  ledgerEntries?: StockLedgerEntry[];
  veloFlow?: VeloFlowDataset;
}

export interface LanSyncApplyResult {
  applied: boolean;
  duplicate?: boolean;
  updatedProducts: number;
  updatedInventory: number;
  addedTransactions: number;
}

const NativeLanSync = registerPlugin<{
  start: (opts: { branchId: string; deviceId: string }) => Promise<{ ok: boolean; listening?: boolean; port?: number }>;
  stop: () => Promise<{ ok: boolean }>;
  broadcast: (opts: { payloadJson: string }) => Promise<{ ok: boolean }>;
  addListener: (
    eventName: 'lanSyncEvent',
    listenerFunc: (event: { payloadJson: string; senderIp?: string }) => void
  ) => Promise<PluginListenerHandle>;
}>('NusaPosLanSync');

const MAX_SEEN_OP_IDS = 500;
const seenOpIdsByDb = new WeakMap<DatabaseAdapter, Set<string>>();

function getSeenSet(db: DatabaseAdapter): Set<string> {
  let s = seenOpIdsByDb.get(db);
  if (!s) {
    s = new Set<string>();
    seenOpIdsByDb.set(db, s);
  }
  return s;
}

function recordSeenOp(set: Set<string>, opId: string): void {
  set.add(opId);
  if (set.size > MAX_SEEN_OP_IDS) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
}

export function isNativeLanSyncSupported(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export async function startLanSyncListener(opts: {
  branchId: string;
  deviceId: string;
  onPacket: (payloadJson: string, senderIp?: string) => void;
}): Promise<() => Promise<void>> {
  if (!isNativeLanSyncSupported()) {
    return async () => {};
  }
  try {
    const handle = await NativeLanSync.addListener('lanSyncEvent', (ev) => {
      if (ev?.payloadJson) {
        opts.onPacket(ev.payloadJson, ev.senderIp);
      }
    });
    await NativeLanSync.start({
      branchId: opts.branchId,
      deviceId: opts.deviceId,
    });
    return async () => {
      await handle.remove().catch(() => {});
      await NativeLanSync.stop().catch(() => {});
    };
  } catch {
    return async () => {};
  }
}

export async function updateLanSyncIdentity(branchId: string, deviceId: string): Promise<void> {
  if (!isNativeLanSyncSupported()) return;
  try {
    await NativeLanSync.start({ branchId, deviceId });
  } catch {
    // Ignore when running outside native Android
  }
}

export async function broadcastLanSyncPacket(packet: LanSyncPacket): Promise<boolean> {
  if (!isNativeLanSyncSupported()) return false;
  try {
    const payloadJson = JSON.stringify(packet);
    if (payloadJson.length > 58000) {
      // Trim heavy transaction items if a single packet is unusually large, keeping inventory/products intact
      const compact: LanSyncPacket = {
        ...packet,
        transaction: null,
        ledgerEntries: undefined,
      };
      const res = await NativeLanSync.broadcast({ payloadJson: JSON.stringify(compact) });
      return Boolean(res?.ok);
    }
    const res = await NativeLanSync.broadcast({ payloadJson });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

/**
 * Applies an incoming LAN Wi-Fi sync packet into the local DatabaseAdapter without
 * overwriting newer local edits or losing unsynced local stock deltas.
 */
export async function applyIncomingLanSyncPacket(
  db: DatabaseAdapter,
  rawJsonOrPacket: string | LanSyncPacket,
  options: {
    activeBranchId: string | null;
    localDeviceId: string;
  }
): Promise<LanSyncApplyResult> {
  let packet: LanSyncPacket;
  if (typeof rawJsonOrPacket === 'string') {
    try {
      packet = JSON.parse(rawJsonOrPacket) as LanSyncPacket;
    } catch {
      return { applied: false, updatedProducts: 0, updatedInventory: 0, addedTransactions: 0 };
    }
  } else {
    packet = rawJsonOrPacket;
  }

  if (!packet || packet.v !== 1 || !packet.opId || !packet.branchId) {
    return { applied: false, updatedProducts: 0, updatedInventory: 0, addedTransactions: 0 };
  }
  if (packet.deviceId && packet.deviceId === options.localDeviceId) {
    return { applied: false, updatedProducts: 0, updatedInventory: 0, addedTransactions: 0 };
  }
  if (
    packet.scope !== 'all' &&
    options.activeBranchId &&
    packet.branchId !== options.activeBranchId
  ) {
    return { applied: false, updatedProducts: 0, updatedInventory: 0, addedTransactions: 0 };
  }

  await db.open();
  const seen = getSeenSet(db);
  if (seen.has(packet.opId)) {
    return {
      applied: false,
      duplicate: true,
      updatedProducts: 0,
      updatedInventory: 0,
      addedTransactions: 0,
    };
  }
  recordSeenOp(seen, packet.opId);

  let updatedProducts = 0;
  let updatedInventory = 0;
  let addedTransactions = 0;
  let updatedVeloFlow = false;

  if (packet.veloFlow && typeof packet.veloFlow === 'object') {
    const localRec = await db.get<{ key: string; value: unknown }>('settings', VELO_FLOW_SETTING_KEY);
    const mergedVelo = mergeVeloFlowDatasets(localRec?.value, packet.veloFlow);
    await db.put('settings', { key: VELO_FLOW_SETTING_KEY, value: mergedVelo });
    updatedVeloFlow = true;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nusapos:velo-flow-updated'));
    }
  }

  if (Array.isArray(packet.products) && packet.products.length > 0) {
    const localProds = await db.getAll<StoredProduct>('products');
    const localById = new Map(localProds.map((p) => [String(p.id), p]));
    for (const remoteProd of packet.products) {
      if (!remoteProd || !remoteProd.id) continue;
      const local = localById.get(String(remoteProd.id));
      if (!local || (remoteProd.updatedAt ?? 0) >= (local.updatedAt ?? 0)) {
        await db.put('products', remoteProd);
        updatedProducts++;
      }
    }
  }

  if (Array.isArray(packet.deletedProductIds) && packet.deletedProductIds.length > 0) {
    const deleteSet = new Set(packet.deletedProductIds.map((id) => String(id)));
    const allInv = await db.getAll<BranchInventoryRecord>('branch_inventory');
    for (const delId of deleteSet) {
      await db.delete('products', delId).catch(() => {});
      updatedProducts++;
    }
    for (const inv of allInv) {
      if (inv && deleteSet.has(String(inv.product_id))) {
        await db.delete('branch_inventory', inv.id).catch(() => {});
        updatedInventory++;
      }
    }
  }

  if (Array.isArray(packet.branchInventory) && packet.branchInventory.length > 0) {
    const [allInv, allLedger] = await Promise.all([
      db.getAll<BranchInventoryRecord>('branch_inventory'),
      db.getAll<StockLedgerEntry>('stock_ledger'),
    ]);
    const localInvMap = new Map(
      allInv.map((inv) => [buildBranchInventoryKey(inv.branch_id, inv.product_id), inv])
    );

    const unsyncedDeltaByKey = new Map<string, number>();
    for (const l of allLedger) {
      if (l.synced) continue;
      if (l.opId === packet.opId) continue;
      const bid = l.branch_id || l.storeId;
      if (!bid || !l.productId) continue;
      if (l.mode === 'sale' || l.mode === 'add' || l.mode === 'cancel_restore') {
        const k = buildBranchInventoryKey(bid, l.productId);
        unsyncedDeltaByKey.set(k, (unsyncedDeltaByKey.get(k) || 0) + (Number(l.delta) || 0));
      }
    }

    for (const remoteInv of packet.branchInventory) {
      if (!remoteInv || !remoteInv.branch_id || !remoteInv.product_id) continue;
      if (options.activeBranchId && remoteInv.branch_id !== options.activeBranchId) continue;
      const key = buildBranchInventoryKey(remoteInv.branch_id, remoteInv.product_id);
      const localInv = localInvMap.get(key);

      if (localInv && (remoteInv.updated_at ?? 0) < (localInv.updated_at ?? 0)) {
        // Even if local timestamp is newer (e.g. clock skew or concurrent sale), apply unseen delta from ledgerEntries
        if (Array.isArray(packet.ledgerEntries) && localInv.quantity !== null) {
          let unseenRemoteDelta = 0;
          for (const entry of packet.ledgerEntries) {
            if (!entry || !entry.id) continue;
            const entryBid = entry.branch_id || entry.storeId;
            if (entryBid !== remoteInv.branch_id || String(entry.productId) !== String(remoteInv.product_id)) continue;
            if (entry.mode !== 'sale' && entry.mode !== 'add' && entry.mode !== 'cancel_restore') continue;
            const existingLed = await db.get<StockLedgerEntry>('stock_ledger', entry.id);
            if (!existingLed) {
              unseenRemoteDelta += Number(entry.delta) || 0;
            }
          }
          if (unseenRemoteDelta !== 0) {
            await db.put('branch_inventory', {
              ...localInv,
              id: key,
              quantity: Math.max(0, Number(localInv.quantity) + unseenRemoteDelta),
              updated_at: Math.max(localInv.updated_at ?? 0, remoteInv.updated_at ?? 0),
              version: Math.max(localInv.version ?? 1, remoteInv.version ?? 1) + 1,
            });
            updatedInventory++;
          }
        }
        continue;
      }

      // If this device has unsynced local deltas recorded AFTER the remote timestamp, preserve them on top
      const localUnsyncedDelta =
        localInv && (localInv.updated_at ?? 0) > (remoteInv.updated_at ?? 0)
          ? (unsyncedDeltaByKey.get(key) ?? 0)
          : 0;
      const nextQty =
        remoteInv.quantity === null
          ? null
          : Math.max(0, Number(remoteInv.quantity) + localUnsyncedDelta);

      await db.put('branch_inventory', {
        ...remoteInv,
        id: key,
        quantity: nextQty,
        updated_at: Math.max(remoteInv.updated_at ?? 0, localInv?.updated_at ?? 0),
        version: Math.max(remoteInv.version ?? 1, localInv?.version ?? 1),
      });
      updatedInventory++;
    }
  }

  if (packet.transaction && packet.transaction.id) {
    const existingTx = await db.get<StoredTransaction>('transactions', packet.transaction.id);
    if (!existingTx || (packet.kind === 'cancel' && existingTx.status !== packet.transaction.status)) {
      await db.put('transactions', packet.transaction);
      addedTransactions++;
    }
  }

  if (Array.isArray(packet.ledgerEntries)) {
    for (const entry of packet.ledgerEntries) {
      if (!entry || !entry.id) continue;
      const existingLed = await db.get<StockLedgerEntry>('stock_ledger', entry.id);
      if (!existingLed) {
        await db.put('stock_ledger', entry);
      }
    }
  }

  return {
    applied: updatedProducts > 0 || updatedInventory > 0 || addedTransactions > 0,
    updatedProducts,
    updatedInventory,
    addedTransactions,
  };
}
