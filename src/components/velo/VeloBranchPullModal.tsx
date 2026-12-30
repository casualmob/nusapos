import { CloudDownload, Loader2, Save, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { PulledBranchVeloPreview } from '../../services/veloFlowService';
import type { StoreBranch } from '../../types/pos';
import { formatNumber, formatRupiah } from '../../utils/veloFlowEngine';

interface VeloBranchPullModalProps {
  open: boolean;
  mode: 'ingredients' | 'recipes';
  stores: StoreBranch[];
  onClose: () => void;
  onPullPreview: (sourceBranchLabel: string) => Promise<PulledBranchVeloPreview>;
  onSavePulledData: (params: {
    preview: PulledBranchVeloPreview;
    targetBranchLabel: string;
    copyStock: boolean;
  }) => Promise<void>;
}

export function VeloBranchPullModal({
  open,
  mode,
  stores,
  onClose,
  onPullPreview,
  onSavePulledData,
}: VeloBranchPullModalProps) {
  const branchChoices = Array.from(
    new Set([
      'GENERAL',
      ...stores.map((s) => (s.name || '').trim().toUpperCase()).filter(Boolean),
    ])
  );

  const [sourceBranch, setSourceBranch] = useState(branchChoices[0] || 'GENERAL');
  const [targetBranch, setTargetBranch] = useState(
    branchChoices[1] || branchChoices[0] || 'GENERAL'
  );
  const [pulling, setPulling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copyStock, setCopyStock] = useState(false);
  const [preview, setPreview] = useState<PulledBranchVeloPreview | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setPreview(null);
      setErrorMsg(null);
      setPulling(false);
      setSaving(false);
    }
  }, [open]);

  if (!open) return null;

  const handlePull = async () => {
    setPulling(true);
    setErrorMsg(null);
    try {
      const res = await onPullPreview(sourceBranch);
      setPreview(res);
      const count =
        mode === 'ingredients' ? res.ingredients.length : res.recipes.length;
      if (count === 0) {
        setErrorMsg(
          `Tidak ditemukan data ${mode === 'ingredients' ? 'bahan baku' : 'menu resep'} pada cabang "${sourceBranch}".`
        );
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Gagal menarik data dari cabang sumber.'
      );
    } finally {
      setPulling(false);
    }
  };

  const handleSave = async () => {
    if (!preview) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSavePulledData({
        preview,
        targetBranchLabel: targetBranch,
        copyStock,
      });
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Gagal menyimpan data ke perangkat.'
      );
    } finally {
      setSaving(false);
    }
  };

  const itemCount = preview
    ? mode === 'ingredients'
      ? preview.ingredients.length
      : preview.recipes.length
    : 0;

  return (
    <div
      className="fixed inset-0 z-[80] bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
      onClick={() => !pulling && !saving && onClose()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-xl bg-white rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        {/* Overlay saat menarik data dari cabang lain */}
        {(pulling || saving) && (
          <div className="absolute inset-0 z-20 bg-white/90 backdrop-blur-xs flex flex-col items-center justify-center gap-3 p-6 text-center">
            <Loader2 className="w-9 h-9 text-[#105BFF] animate-spin" />
            <div>
              <p className="text-sm font-bold text-slate-900">
                {pulling
                  ? `Menarik data dari cabang ${sourceBranch}...`
                  : `Menyimpan data ke perangkat (${targetBranch})...`}
              </p>
              <p className="text-xs text-slate-500 mt-1">
                {pulling
                  ? 'Mengambil data terbaru dari Google Drive & penyimpanan lokal.'
                  : 'Data disimpan lokal terlebih dahulu, lalu backup Drive berjalan di latar belakang.'}
              </p>
            </div>
          </div>
        )}

        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Tarik Data {mode === 'ingredients' ? 'Bahan Baku' : 'Menu & Resep'} dari Cabang Lain
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Salin data dari cabang sumber, simpan ke perangkat, dan sinkron otomatis ke Google Drive.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-600 mb-1">
                Tarik dari Cabang Sumber
              </label>
              <select
                value={sourceBranch}
                onChange={(e) => {
                  setSourceBranch(e.target.value);
                  setPreview(null);
                }}
                className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800"
              >
                {branchChoices.map((b) => (
                  <option key={b} value={b}>
                    {b === 'GENERAL' ? 'GENERAL (Master)' : b}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-600 mb-1">
                Simpan untuk Cabang Tujuan
              </label>
              <select
                value={targetBranch}
                onChange={(e) => setTargetBranch(e.target.value)}
                className="w-full h-10 px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-800"
              >
                {branchChoices.map((b) => (
                  <option key={b} value={b}>
                    {b === 'GENERAL' ? 'GENERAL (Semua)' : b}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handlePull()}
            disabled={pulling}
            className="w-full h-10 rounded-xl bg-blue-50 hover:bg-blue-100 border border-blue-200 text-[#105BFF] text-xs font-bold inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <CloudDownload className="w-4 h-4" />
            <span>Tarik Data Cabang Sekarang</span>
          </button>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 font-medium">
              {errorMsg}
            </div>
          )}

          {preview && itemCount > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-800">
                  Ditemukan {itemCount} {mode === 'ingredients' ? 'bahan baku' : 'menu resep'}
                </span>
                <span className="px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold text-[11px]">
                  Sumber: {preview.sourceOrigin === 'drive' ? 'Google Drive' : 'Database Lokal'}
                </span>
              </div>

              <div className="border border-slate-200 rounded-xl max-h-52 overflow-y-auto divide-y divide-slate-100 text-xs">
                {mode === 'ingredients'
                  ? preview.ingredients.map((ing) => (
                      <div key={ing.id} className="px-3 py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-semibold text-slate-900 truncate">{ing.nama}</p>
                          <p className="text-[11px] text-slate-500">
                            {ing.kategori} &bull; {formatRupiah(ing.harga_beli)}/{ing.satuan_beli}
                          </p>
                        </div>
                        <span className="font-mono text-slate-700 shrink-0">
                          {formatNumber(ing.stok, 1)} {ing.satuan_pakai}
                        </span>
                      </div>
                    ))
                  : preview.recipes.map((rec) => (
                      <div key={rec.id} className="px-3 py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-semibold text-slate-900 truncate">{rec.nama}</p>
                          <p className="text-[11px] text-slate-500">
                            {rec.recipe.length} bahan baku
                          </p>
                        </div>
                        <span className="font-bold text-[#105BFF] shrink-0">
                          {formatRupiah(rec.fixedPrice || rec.cachedHpp || 0)}
                        </span>
                      </div>
                    ))}
              </div>

              {mode === 'ingredients' && (
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={copyStock}
                    onChange={(e) => setCopyStock(e.target.checked)}
                    className="w-4 h-4 accent-[#105BFF] rounded"
                  />
                  <span>Ikut salin jumlah stok fisik dari cabang sumber (jika tidak, stok awal diset 0)</span>
                </label>
              )}

              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving}
                className="w-full h-11 rounded-xl bg-[#105BFF] hover:bg-blue-700 text-white text-sm font-bold inline-flex items-center justify-center gap-2 cursor-pointer shadow-sm"
              >
                <Save className="w-4 h-4" />
                <span>Simpan Data ke Perangkat ({targetBranch})</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
