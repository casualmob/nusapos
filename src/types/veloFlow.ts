export type VeloAdminTab =
  | 'velo_ingredients'
  | 'velo_recipes'
  | 'velo_forecast'
  | 'velo_valuation'
  | 'velo_profit';

export const VELO_ADMIN_TABS: readonly VeloAdminTab[] = [
  'velo_ingredients',
  'velo_recipes',
  'velo_forecast',
  'velo_valuation',
  'velo_profit',
] as const;

export function isVeloAdminTab(tab: string | null | undefined): tab is VeloAdminTab {
  return Boolean(tab && (VELO_ADMIN_TABS as readonly string[]).includes(tab));
}

export const VELO_FLOW_SETTING_KEY = 'nusapos_velo_flow_v1';

export interface VeloIngredient {
  id: string;
  kode: string;
  tenant: string;
  nama: string;
  kategori: string;
  harga_beli: number;
  satuan_beli: string;
  konversi: number;
  satuan_pakai: string;
  stok: number;
  updatedAt?: number;
}

export interface VeloRecipeItem {
  id: string;
  nama: string;
  qty: number;
  unit: string;
}

export interface VeloAdditionalCost {
  name: string;
  amount: number;
}

export interface VeloRecipeProduct {
  id: string;
  /** Optional link to NusaPOS `products.id` for 2-way HPP & price synchronization */
  linkedPosProductId?: string | null;
  tenant: string;
  nama: string;
  margin: number;
  recipe: VeloRecipeItem[];
  additionalCosts: VeloAdditionalCost[];
  fixedPrice: number;
  cachedHpp?: number;
  updatedAt?: number;
}

export interface VeloSaleRecord {
  id: string;
  code: string;
  menu: string;
  productId?: string;
  tenant: string;
  date: string; // YYYY-MM-DD
  price: number;
  qty: number;
  source?: 'pos' | 'imported';
  updatedAt?: number;
}

export interface VeloMenuPlanItem {
  id: string;
  productId: string;
  productName: string;
  tenant: string;
  qty: number; // daily forecast portions
}

export interface VeloRoutineRule {
  id: string;
  ingId: string;
  ingName: string;
  interval: number; // every N days
  qty: number; // in satuan_beli
  updatedAt?: number;
}

export interface VeloShoppingLineItem {
  no: number;
  ingredientId: string;
  kode: string;
  nama_bahan: string;
  tenant: string;
  kategori: string;
  stok_gudang_val: number;
  stok_gudang_sat: string;
  total_pakai_val: number;
  total_pakai_sat: string;
  kurang_net_val: number;
  kurang_net_sat: string;
  qty_beli: number;
  satuan_beli: string;
  konversi: number;
  harga_beli: number;
  biaya: number;
  routine_packs: number;
  is_unit_warning: boolean;
}

export interface VeloForecastSnapshot {
  id: string;
  code: string;
  createdAt: string;
  createdBy: string;
  horizonDays: number;
  bufferPct: number;
  leadTimeDays: number;
  excludedAnomalyDates: string[];
  totalOrderCost: number;
  shortageItemCount: number;
  stockDeducted: boolean;
  menuPlan: VeloMenuPlanItem[];
  shoppingList: VeloShoppingLineItem[];
  updatedAt?: number;
}

export interface VeloShrinkageRecord {
  id: string;
  ingredientId: string;
  kode: string;
  nama: string;
  qty: number;
  unit: string;
  reason: string;
  costValue: number;
  createdAt: string;
  updatedAt?: number;
}

export interface VeloUnitAuditIssue {
  ingredientId: string;
  kode: string;
  nama: string;
  issueType: 'barcode_corrupt' | 'unit_mismatch' | 'zero_conversion';
  message: string;
  suggestedSatuanBeli?: string;
  suggestedKonversi?: number;
  suggestedSatuanPakai?: string;
  suggestedKode?: string;
}

export interface VeloImportPreviewSummary {
  totalRows: number;
  toInsert: VeloIngredient[];
  toUpdate: { existing: VeloIngredient; incoming: VeloIngredient }[];
  skippedRows: number;
  cleanedCodes: number;
  autoParsedPacks: number;
}

export interface VeloFlowDataset {
  version: 1;
  updatedAt: number;
  ingredients: VeloIngredient[];
  recipes: VeloRecipeProduct[];
  routineRules: VeloRoutineRule[];
  snapshots: VeloForecastSnapshot[];
  importedSales: VeloSaleRecord[];
  shrinkageRecords: VeloShrinkageRecord[];
  deletedIngredientIds?: Record<string, number>;
  deletedRecipeIds?: Record<string, number>;
  deletedRoutineIds?: Record<string, number>;
  deletedSnapshotIds?: Record<string, number>;
}
