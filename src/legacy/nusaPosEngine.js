/* eslint-disable */
// Extracted & upgraded from original NusaPOS frontend engine.
// Preserves original UI, IndexedDB storage, Bluetooth ESC/POS printing, and external Google Apps Script sync.

import { IndexedDBAdapter } from '../db/IndexedDBAdapter';
import {
  deleteMenuImageFromLocalCache,
  loadMenuImageCacheMap,
  saveMenuImageToLocalCache,
} from '../services/menuImageSyncService';
import {
  downloadProductExcelTemplate,
  parseProductExcelFile,
} from '../utils/veloSpreadsheet';

/** @param {Record<string, any>} [deps] */
export function initOriginalNusaPos(deps = {}) {
  const {
    Chart: InjectedChart,
    JsBarcode: InjectedJsBarcode,
    Html5Qrcode: InjectedHtml5Qrcode,
    Html5QrcodeSupportedFormats: InjectedFormats,
    jsPDF: InjectedJsPDF,
    posLogic = {},
    syncEngine = {},
    authClient = {},
    branchIdentity = {},
    adminDashboardMetrics = {},
    backNavigation = {},
    dbAdapter = null,
    pwa = {},
    googleDriveBridge = {}
  } = deps;

  const Chart = InjectedChart || window.Chart;
  const JsBarcode = InjectedJsBarcode || window.JsBarcode;
  const Html5Qrcode = InjectedHtml5Qrcode || window.Html5Qrcode;
  const Html5QrcodeSupportedFormats = InjectedFormats || window.Html5QrcodeSupportedFormats;
  if (InjectedJsPDF) {
    window.jspdf = { jsPDF: InjectedJsPDF };
  }

  const withExclusiveLock = syncEngine.withExclusiveLock || (async (fn) => await fn());
  const broadcastStateChange = syncEngine.broadcastStateChange || (() => {});
  const subscribeMultiTabSync = syncEngine.subscribeMultiTabSync || (() => () => {});

  // Phase 2.6: In-memory session tokens (never persisted in localStorage) & device ID
  const tokenStore = typeof authClient.createSessionTokenStore === 'function'
    ? authClient.createSessionTokenStore()
    : (authClient.sessionTokenStore || {
        setToken: () => {},
        getRecord: () => null,
        getToken: () => null,
        getActiveToken: () => ({ token: null, role: null }),
        isExpired: () => true,
        clearToken: () => {}
      });
  const getDeviceId = () => (typeof authClient.getOrCreateDeviceId === 'function' ? authClient.getOrCreateDeviceId() : 'DEV-LOCAL');
  const isAuthRejection = (code) => (typeof authClient.isAuthRejectionCode === 'function' ? authClient.isAuthRejectionCode(code) : false);
  const purgeLegacyPlaintext = () => {
    if (typeof authClient.purgeLegacyPlaintextCredentials === 'function') {
      authClient.purgeLegacyPlaintextCredentials();
    } else {
      try { localStorage.removeItem('nusapos_admin_pin'); } catch {}
    }
  };
  const getSessionAuthMeta = (preferredRole = 'cashier', strictRole = true) => {
    const active = tokenStore.getActiveToken(preferredRole, { strictRole: strictRole !== false });
    return {
      sessionToken: active.token,
      role: active.role,
      deviceId: getDeviceId()
    };
  };
  const handleAuthFailureResult = (result, roleHint) => {
    const code = String(result?.code || '').toUpperCase();
    if (code === 'TOKEN_EXPIRED' || code === 'TOKEN_REVOKED' || code === 'INVALID_TOKEN') {
      if (roleHint) tokenStore.clearToken(roleHint);
      else tokenStore.clearToken();
    }
  };
  const getOfflineLockMap = async () => {
    try {
      const entry = await db.get('settings', 'offline_auth_lock');
      return entry && entry.value && typeof entry.value === 'object' ? { ...entry.value } : {};
    } catch {
      return {};
    }
  };
  const checkOfflineLockStatus = async (scopeKey) => {
    const map = await getOfflineLockMap();
    const entry = map[scopeKey] || null;
    if (typeof authClient.evaluateOfflineLock === 'function') {
      return authClient.evaluateOfflineLock(entry);
    }
    return { blocked: false, retryAfterSec: 0 };
  };
  const recordOfflineLockFailure = async (scopeKey) => {
    if (typeof authClient.recordOfflineFailure !== 'function') return;
    try {
      const map = await getOfflineLockMap();
      map[scopeKey] = authClient.recordOfflineFailure(map[scopeKey] || null);
      await db.put('settings', { key: 'offline_auth_lock', value: map });
    } catch {
      // Ignore storage errors
    }
  };
  const clearOfflineLockStatus = async (scopeKey) => {
    try {
      const map = await getOfflineLockMap();
      if (map[scopeKey]) {
        delete map[scopeKey];
        await db.put('settings', { key: 'offline_auth_lock', value: map });
      }
    } catch {
      // Ignore storage errors
    }
  };
  purgeLegacyPlaintext();

        // ==========================================
        // 1. DATABASE ADAPTER (IndexedDB v2 Non-Destructive)
        // ==========================================
        const db = dbAdapter || new IndexedDBAdapter();

        // ==========================================
        // 2. KONFIGURASI OPSIONAL LEGACY APPS SCRIPT (kosong secara default — pakai Perangkat + Google Drive)
        // ==========================================
        const DEFAULT_API_URL = "";
        let API_URL = typeof posLogic.resolvePersistedApiUrl === 'function'
            ? posLogic.resolvePersistedApiUrl(
                localStorage.getItem('nusapos_api_url'),
                null,
                (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env.VITE_API_URL : undefined,
                DEFAULT_API_URL
              )
            : (localStorage.getItem('nusapos_api_url') !== null
                ? localStorage.getItem('nusapos_api_url')
                : DEFAULT_API_URL);

        async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
            const fetchOptions = {
                redirect: 'follow',
                credentials: 'omit',
                ...options
            };
            if (typeof AbortController === 'undefined') {
                return fetch(url, fetchOptions);
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                return await fetch(url, { ...fetchOptions, signal: controller.signal });
            } finally {
                clearTimeout(timer);
            }
        }

        function isTransientSyncError(error) {
            if (error && error.isTransient) return true;
            if (typeof posLogic.isTransientNetworkError === 'function') {
                return posLogic.isTransientNetworkError(error);
            }
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
            if (!error) return false;
            const msg = String(error.message || error || '').toLowerCase();
            return (
                error.name === 'AbortError' ||
                error.name === 'TimeoutError' ||
                msg.includes('failed to fetch') ||
                msg.includes('networkerror') ||
                msg.includes('load failed') ||
                msg.includes('timeout')
            );
        }

        async function parseAppsScriptResponse(response) {
            const rawText = await response.text();
            if (typeof posLogic.parseAppsScriptJson === 'function') {
                return posLogic.parseAppsScriptJson(rawText, response.status, response.ok);
            }
            try {
                return JSON.parse(rawText);
            } catch {
                return {
                    success: false,
                    message: `Respon server tidak valid (HTTP ${response.status})`,
                    isNetworkOrGatewayError: !response.ok
                };
            }
        }

// --- MODUL PRINTER (ESC/POS) & STRUK DAPUR (FINAL & BERSIH) ---
// --- MODUL PRINTER (ESC/POS) FINAL - BARCODE BESAR ---
// --- MODUL PRINTER (ESC/POS) FINAL - BARCODE SUPER JELAS ---
const ESCPOS = {
    INIT: [0x1B, 0x40],
    LF: [0x0A],
    CENTER: [0x1B, 0x61, 0x01],
    LEFT: [0x1B, 0x61, 0x00],
    RIGHT: [0x1B, 0x61, 0x02],
    BOLD_ON: [0x1B, 0x45, 0x01],
    BOLD_OFF: [0x1B, 0x45, 0x00],
    TEXT_BIG: [0x1D, 0x21, 0x11], 
    TEXT_NORMAL: [0x1D, 0x21, 0x00],
    
    // --- KONFIGURASI BARCODE MAKSIMAL ---
    BARCODE_WIDTH: [0x1D, 0x77, 0x04],  // Lebar 4 (Sangat Tebal/Hitam Pekat)
    BARCODE_HEIGHT: [0x1D, 0x68, 0xA2], // Tinggi 162 dots (~2 cm, Sangat Tinggi)
    BARCODE_HRI:   [0x1D, 0x48, 0x02],  // Angka tercetak di BAWAH barcode
    
    encode: function(text) { return new TextEncoder('utf-8').encode(text); },
    
    // 1. STRUK PELANGGAN
    generateReceiptData: function(trx, storeName, branch, headerMsg, footerMsg) {
        let commands = [];
        const add = (cmd) => commands.push(new Uint8Array(cmd));
        const text = (str) => commands.push(this.encode(str));
        
        const textRight = (left, right) => {
            let space = 32 - left.length - right.length;
            if (space < 0) space = 0;
            text(left + " ".repeat(space) + right + "\n");
        };

        add(this.INIT); add(this.CENTER); add(this.BOLD_ON);
        text(storeName + "\n"); add(this.BOLD_OFF); 
        text(branch + "\n");
        if(headerMsg) text(headerMsg + "\n");
        text("--------------------------------\n");
        
        const orderTypes = Array.from(new Set((trx.items || []).map(it => String(it.orderType || 'dine-in').toLowerCase().includes('take') ? 'TAKE AWAY' : 'DINE IN')));
        const orderTypeSummary = orderTypes.join(' & ') || 'DINE IN';

        add(this.LEFT); 
        text(`ID: ${trx.id}\n`); 
        text(`Tgl: ${new Date(trx.date).toLocaleString('id-ID')}\n`);
        text(`Tipe: ${orderTypeSummary}\n`);
        text("--------------------------------\n");
        
        if (trx.items && Array.isArray(trx.items)) {
             trx.items.forEach(item => {
                const total = ((item.price || 0) * (item.qty || 0)) - (item.voucher || 0);
                const taSuffix = item.orderType === 'take-away' ? ' [TA]' : '';
                text(`${(item.name + taSuffix).substring(0,32)}\n`);
                let infoLeft = `${item.qty}x`;
                if (item.qty > 1) infoLeft += ` @${(item.price || 0).toLocaleString()}`;
                textRight(infoLeft, total.toLocaleString());
                if(item.notes) text(`  (Note: ${item.notes})\n`);
            });
        }
       
        text("--------------------------------\n");
        const subtotal = trx.subtotal || (trx.total - (trx.tax||0) - (trx.service||0));
        if ((trx.tax > 0) || (trx.service > 0)) {
            textRight("Subtotal", subtotal.toLocaleString());
        }
        if (trx.tax > 0) textRight(`Pajak (${trx.taxRate}%)`, trx.tax.toLocaleString());
        if (trx.service > 0) textRight(`Layanan (${trx.serviceRate}%)`, trx.service.toLocaleString());
        
        add(this.BOLD_ON); 
        textRight("TOTAL", "Rp " + trx.total.toLocaleString());
        add(this.BOLD_OFF);
        
        textRight("Bayar", "Rp " + (trx.payAmount || trx.total).toLocaleString());
        textRight("Kembali", "Rp " + (trx.change || 0).toLocaleString());
        textRight("Metode", (trx.method || 'CASH').toUpperCase());
        
	text("--------------------------------\n");

        add(this.CENTER);
        if (footerMsg) {
            text(footerMsg + "\n");
        } else {
            text("Terima Kasih\n");
        }
        
        add(this.LF); add(this.LF); add(this.LF);
        
        let totalLen = commands.reduce((acc, curr) => acc + curr.length, 0);
        let merged = new Uint8Array(totalLen);
        let offset = 0;
        commands.forEach(cmd => { merged.set(cmd, offset); offset += cmd.length; });
        return merged;
    },

    // 2. STRUK DAPUR
    generateKitchenData: function(trx) {
        let commands = [];
        const add = (cmd) => commands.push(new Uint8Array(cmd));
        const text = (str) => commands.push(this.encode(str));
        
        add(this.INIT); add(this.CENTER); 
        add(this.BOLD_ON); add(this.TEXT_BIG);
        text("Pesanan\n");
        add(this.TEXT_NORMAL); add(this.BOLD_OFF);
        
        text("--------------------------------\n");
        add(this.LEFT);
        text(`Meja/Cust: ${trx.customer || 'Guest'}\n`);
        const shortId = trx.id.includes('-') ? trx.id.split('-').pop() : trx.id;
        text(`ID: ${shortId}\n`); 
        text(`Waktu: ${new Date(trx.date).toLocaleTimeString('id-ID')}\n`);
        
        add(this.BOLD_ON);
        const kitchenOrderTypes = Array.from(new Set((trx.items || []).map(it => String(it.orderType || 'dine-in').toLowerCase().includes('take') ? 'TAKE AWAY' : 'DINE IN')));
        const typeOrder = kitchenOrderTypes.join(' & ') || 'DINE IN';
        text(`TIPE: ${typeOrder}\n`);
        add(this.BOLD_OFF);
        
        text("--------------------------------\n");
        
        if (trx.items && Array.isArray(trx.items)) {
            trx.items.forEach(item => {
                add(this.BOLD_ON); add(this.TEXT_BIG);
                text(`${item.qty}x `);
                add(this.TEXT_NORMAL); 
                text(`${item.name}\n`);
                add(this.BOLD_OFF);
                if(item.notes) text(`   Catatan: ${item.notes}\n`);
                if(item.orderType === 'take-away') text(`   [BUNGKUS / TAKE AWAY]\n`);
                text("- - - - - - - - - - - - - - - -\n");
            });
        }
        
        add(this.CENTER);
        text("\n-- Support by NusaPOS --\n");
        add(this.LF); add(this.LF); add(this.LF); add(this.LF); 
        
        let totalLen = commands.reduce((acc, curr) => acc + curr.length, 0);
        let merged = new Uint8Array(totalLen);
        let offset = 0;
        commands.forEach(cmd => { merged.set(cmd, offset); offset += cmd.length; });
        return merged;
    },
    
    // 3. LAPORAN SHIFT
    generateMutationData: function(data, storeName, branch) { 
        let commands = [];
        const add = (cmd) => commands.push(new Uint8Array(cmd));
        const text = (str) => commands.push(this.encode(str));
        
        const { shiftStart, revenueByMethod, totalRevenue, aggregatedItems, startCash } = data;
        add(this.INIT); add(this.CENTER); add(this.BOLD_ON);
        text("LAPORAN SHIFT\n"); add(this.BOLD_OFF);
        text(storeName + "\n"); text(branch + "\n");
        text("--------------------------------\n");
        add(this.LEFT); text(`Tgl: ${shiftStart.toLocaleString('id-ID')}\n`);
        text(`Modal Awal: Rp ${startCash.toLocaleString()}\n`);
        text("--------------------------------\n");
        
        const methods = [
            {l: 'Tunai', v: revenueByMethod.cash}, {l: 'QRIS', v: revenueByMethod.qris},
            {l: 'Transfer', v: revenueByMethod.transfer}, {l: 'EDC', v: revenueByMethod.edc},
            {l: 'GoFood', v: revenueByMethod.gofood}, {l: 'Grab', v: revenueByMethod.grab}
        ];
        methods.forEach(m => {
            let line = `${m.l}:`; let val = m.v.toLocaleString();
            let spaces = 32 - line.length - val.length; if(spaces < 1) spaces = 1;
            text(line + " ".repeat(spaces) + val + "\n");
        });
        
        text("--------------------------------\n");
        add(this.BOLD_ON); text("TOTAL: Rp " + totalRevenue.toLocaleString() + "\n"); add(this.BOLD_OFF);
        add(this.LF); add(this.LF); add(this.LF);
        
        let totalLen = commands.reduce((acc, curr) => acc + curr.length, 0);
        let merged = new Uint8Array(totalLen);
        let offset = 0;
        commands.forEach(cmd => { merged.set(cmd, offset); offset += cmd.length; });
        return merged;
    }
};

const uint8ToBase64 = (bytes) => {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
};

const exportDeviceFile = async ({ filename, mimeType, textContent, base64Data, dialogTitle }) => {
    if (typeof googleDriveBridge.exportFileToDevice === 'function') {
        return await googleDriveBridge.exportFileToDevice({
            filename,
            mimeType,
            textContent,
            base64Data,
            dialogTitle,
        });
    }
    let blob;
    if (base64Data) {
        const binStr = atob(base64Data);
        const arr = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) arr[i] = binStr.charCodeAt(i);
        blob = new Blob([arr], { type: mimeType || 'application/octet-stream' });
    } else {
        blob = new Blob([textContent || ''], { type: mimeType || 'text/csv;charset=utf-8;' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return { ok: true, method: 'browser_download', fileName: filename, message: `File ${filename} berhasil diunduh.` };
};

const saveJsPdfDocument = async (doc, filename, dialogTitle) => {
    const safeFile = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
    const isNative = typeof googleDriveBridge.isNativePlatform === 'function' && googleDriveBridge.isNativePlatform();
    if (isNative && typeof googleDriveBridge.exportFileToDevice === 'function') {
        const dataUri = doc.output('datauristring');
        const base64Data = dataUri.includes(',') ? dataUri.split(',')[1] : dataUri;
        return await exportDeviceFile({
            filename: safeFile,
            mimeType: 'application/pdf',
            base64Data,
            dialogTitle: dialogTitle || safeFile,
        });
    }
    doc.save(safeFile);
    return { ok: true, method: 'browser_download', fileName: safeFile, message: `PDF ${safeFile} tersimpan.` };
};

// --- IMPLEMENTASI BLUETOOTH NYATA (ANDROID NATIVE SPP + WEB BLUETOOTH FALLBACK) ---
const BluetoothPrinter = {
    device: null,
    server: null,
    characteristic: null,
    nativeConnected: false,
    nativeDeviceName: null,
    nativeDeviceAddress: null,

    // UUID Standar untuk Printer Thermal BLE (Web Bluetooth)
    serviceUUID: '000018f0-0000-1000-8000-00805f9b34fb',
    charUUID: '00002af1-0000-1000-8000-00805f9b34fb',

    isNativeAvailable: function() {
        return Boolean(
            typeof googleDriveBridge.isNativePlatform === 'function' &&
            googleDriveBridge.isNativePlatform() &&
            googleDriveBridge.nativeBluetoothPrinter
        );
    },

    isConnected: function() {
        if (this.isNativeAvailable()) {
            return Boolean(this.nativeConnected);
        }
        return Boolean(this.device && this.device.gatt && this.device.gatt.connected && this.characteristic);
    },

    updateConnectedUI: function(deviceName) {
        const nameEl = document.getElementById('bt-device-name');
        const statusEl = document.getElementById('status-bt');
        const indicatorEl = document.getElementById('status-indicator');
        const connectBtn = document.getElementById('btn-bt-connect');
        const disconnectBtn = document.getElementById('btn-bt-disconnect');
        const testBtn = document.getElementById('btn-bt-test');
        const settingsBtn = document.getElementById('btn-connect-printer');
        const listEl = document.getElementById('bt-paired-list');
        if (nameEl) nameEl.innerText = deviceName || 'Printer Thermal';
        if (statusEl) statusEl.innerText = 'Terhubung';
        if (indicatorEl) {
            indicatorEl.classList.remove('status-pulse');
            indicatorEl.classList.add('bg-blue-500');
        }
        if (settingsBtn) settingsBtn.classList.add('bg-blue-50', 'text-blue-600', 'border-blue-200');
        if (connectBtn) connectBtn.classList.add('hidden');
        if (disconnectBtn) disconnectBtn.classList.remove('hidden');
        if (testBtn) testBtn.classList.remove('hidden');
        if (listEl) listEl.classList.add('hidden');
    },

    connectNativeDevice: async function(address, name) {
        if (!this.isNativeAvailable()) return;
        try {
            app.setLoading(true, `Menghubungkan ke ${name || address}...`);
            const res = await googleDriveBridge.nativeBluetoothPrinter.connect({ address });
            this.nativeConnected = Boolean(res && res.connected);
            this.nativeDeviceName = (res && res.name) || name || address;
            this.nativeDeviceAddress = (res && res.address) || address;
            if (this.nativeConnected) {
                this.updateConnectedUI(this.nativeDeviceName);
                app.showToast(`Printer terhubung: ${this.nativeDeviceName}`, 'success');
            }
        } catch (error) {
            console.error('Native BT Connect Error:', error);
            this.nativeConnected = false;
            app.showToast(error?.message || 'Gagal menghubungkan ke printer Bluetooth.', 'error');
        } finally {
            app.setLoading(false);
        }
    },

    connect: async function() {
        // 1. Jalur Native Android APK (Bluetooth Classic SPP)
        if (this.isNativeAvailable()) {
            try {
                app.setLoading(true, 'Mencari printer Bluetooth yang sudah di-pair...');
                const res = await googleDriveBridge.nativeBluetoothPrinter.listPairedDevices();
                const devices = Array.isArray(res?.devices) ? res.devices : [];
                const listEl = document.getElementById('bt-paired-list');

                if (devices.length === 0) {
                    if (listEl) listEl.classList.add('hidden');
                    app.showToast('Belum ada printer Bluetooth yang di-pair. Pair printer terlebih dahulu di Pengaturan Bluetooth HP.', 'warning');
                    return;
                }

                if (listEl) {
                    listEl.innerHTML = '<p class="text-[11px] font-bold text-gray-500 px-1 mb-1">Pilih Printer Thermal (Paired):</p>';
                    devices.forEach((dev) => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'w-full text-left px-3 py-2.5 bg-white hover:bg-blue-50 border border-gray-200 rounded-lg flex items-center justify-between transition';
                        btn.innerHTML = `<div class="min-w-0"><div class="text-xs font-bold text-gray-800 truncate">${app.escapeHtml(dev.name || 'Printer')}</div><div class="text-[10px] text-gray-400 font-mono">${app.escapeHtml(dev.address || '')}</div></div><span class="text-xs font-bold text-blue-600 shrink-0 ml-2">Hubungkan</span>`;
                        btn.onclick = () => BluetoothPrinter.connectNativeDevice(dev.address, dev.name);
                        listEl.appendChild(btn);
                    });
                    listEl.classList.remove('hidden');
                } else {
                    await this.connectNativeDevice(devices[0].address, devices[0].name);
                }
            } catch (error) {
                console.error('Native BT List Error:', error);
                app.showToast(error?.message || 'Gagal membaca daftar Bluetooth HP. Pastikan Bluetooth menyala.', 'error');
            } finally {
                app.setLoading(false);
            }
            return;
        }

        // 2. Jalur Desktop Web Browser (Web Bluetooth BLE)
        if (!navigator.bluetooth) {
            app.showToast('Browser ini tidak mendukung Bluetooth Web. Gunakan Chrome Desktop atau APK Android.', 'error');
            return;
        }

        try {
            app.setLoading(true, 'Mencari Printer...');
            this.device = await navigator.bluetooth.requestDevice({
                filters: [{ services: [this.serviceUUID] }],
                optionalServices: [this.serviceUUID]
            });

            this.device.addEventListener('gattserverdisconnected', this.onDisconnected);

            this.server = await this.device.gatt.connect();
            const service = await this.server.getPrimaryService(this.serviceUUID);
            this.characteristic = await service.getCharacteristic(this.charUUID);

            this.updateConnectedUI(this.device.name);
            app.showToast('Printer Terhubung!', 'success');
        } catch (error) {
            console.error('BT Error:', error);
            let msg = 'Gagal Koneksi';
            if (error.name === 'NotFoundError') msg = 'Dibatalkan pengguna';
            else if (error.name === 'SecurityError') msg = 'Izin Bluetooth ditolak';
            app.showToast(msg, 'error');
        } finally {
            app.setLoading(false);
        }
    },

    disconnect: async function() {
        if (this.isNativeAvailable()) {
            try {
                await googleDriveBridge.nativeBluetoothPrinter.disconnect();
            } catch {}
            this.onDisconnected();
            return;
        }
        if (this.device && this.device.gatt.connected) {
            this.device.gatt.disconnect();
        }
    },

    onDisconnected: function() {
        console.log('Printer Disconnected');
        BluetoothPrinter.device = null;
        BluetoothPrinter.characteristic = null;
        BluetoothPrinter.nativeConnected = false;
        BluetoothPrinter.nativeDeviceName = null;
        BluetoothPrinter.nativeDeviceAddress = null;

        const nameEl = document.getElementById('bt-device-name');
        const statusEl = document.getElementById('status-bt');
        const connectBtn = document.getElementById('btn-bt-connect');
        const disconnectBtn = document.getElementById('btn-bt-disconnect');
        const testBtn = document.getElementById('btn-bt-test');
        if (nameEl) nameEl.innerText = 'Terputus';
        if (statusEl) statusEl.innerText = 'Hubungkan Printer';
        if (connectBtn) connectBtn.classList.remove('hidden');
        if (disconnectBtn) disconnectBtn.classList.add('hidden');
        if (testBtn) testBtn.classList.add('hidden');
        app.showToast('Koneksi Printer Terputus', 'warning');
    },

    // Fungsi Print dengan Chunking (Native Android SPP & Web BLE)
    print: async function(uint8Array) {
        if (!this.isConnected()) {
            return false;
        }

        if (this.isNativeAvailable()) {
            try {
                const dataBase64 = uint8ToBase64(uint8Array);
                const res = await googleDriveBridge.nativeBluetoothPrinter.write({ dataBase64 });
                return Boolean(res && res.ok);
            } catch (error) {
                console.error('Native Print Error:', error);
                app.showToast(error?.message || 'Gagal mengirim data ke printer Bluetooth', 'error');
                this.onDisconnected();
                return false;
            }
        }

        try {
            const maxChunk = 100;
            for (let i = 0; i < uint8Array.length; i += maxChunk) {
                const chunk = uint8Array.slice(i, i + maxChunk);
                await this.characteristic.writeValue(chunk);
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            return true;
        } catch (error) {
            console.error('Print Error:', error);
            app.showToast('Gagal mengirim data ke printer', 'error');
            this.onDisconnected();
            return false;
        }
    },

    testPrint: async function() {
        if (!this.isConnected()) {
            app.showToast('Hubungkan printer Bluetooth terlebih dahulu.', 'warning');
            return false;
        }
        app.showToast('Mengirim tes cetak ke printer...', 'info');
        const lines = [
            new Uint8Array(ESCPOS.INIT),
            new Uint8Array(ESCPOS.CENTER),
            new Uint8Array(ESCPOS.BOLD_ON),
            ESCPOS.encode(`${app.state.storeName || 'NUSAPOS'}\n`),
            new Uint8Array(ESCPOS.BOLD_OFF),
            ESCPOS.encode('TES CETAK PRINTER THERMAL\n'),
            ESCPOS.encode('--------------------------------\n'),
            ESCPOS.encode(`Status : TERHUBUNG OK\n`),
            ESCPOS.encode(`Cabang : ${app.state.currentBranch || 'Pusat'}\n`),
            ESCPOS.encode(`Waktu  : ${new Date().toLocaleString('id-ID')}\n`),
            ESCPOS.encode('--------------------------------\n\n\n'),
        ];
        const total = lines.reduce((sum, a) => sum + a.length, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        lines.forEach((a) => { merged.set(a, off); off += a.length; });
        const ok = await this.print(merged);
        if (ok) {
            app.showToast('Tes cetak berhasil!', 'success');
        }
        return ok;
    }
};

// Mapping agar kode lama yang memanggil BLE tetap jalan
const BLE = {
    connect: () => app.openBluetoothModal()
};

        // ==========================================
        // 4. LOGIKA APLIKASI (APP) - INDEXEDDB VERSION
        // ==========================================
           const BATCH_SIZE = 20;
       	    const app = {
            chartInstance: null,
            syncInterval: null,
            isOnline: true,
            pendingOperations: [],
            state: {
		html5QrcodeScanner: null,
                // Kasir State
                cart: [], bills: [], transactions: [], allTransactions: [], pendingSync: [], shift: null, 
                currentBranch: "Pusat", searchTimeout: null, adminAction: null, currentFilter: "Semua",
                splitMode: false, splitSelection: [], paymentMethod: 'cash', tempCashInput: '0',
                customerName: '', orderType: 'dine-in', editingCartIndex: null, isProcessing: false,
                vouchers: [], customers: [], editingCustomerIndex: null, selectedCustomerIndexForDetail: null,
                confirmCallback: null, tempSplitItemIndex: null, tempVoucherIds: [],
                storeName: 'NUSAPOS', bankAccount: 'BCA 1234567890 a.n Owner', qrisImage: null, 
                receiptConfig: { header: 'Selamat Datang', footer: 'Terima Kasih, Datang Kembali' },
                products: [], categories: ["Semua"], customCategories: [], editingProductId: null, editingCategoryName: null,
                
                // Admin State
                stores: [],
                adminSidebarMinimized: false,
                dashboardStoreFilter: 'all',
                dashboardDateStart: new Date(new Date().setDate(new Date().getDate() - 30)).toISOString().split('T')[0],
                dashboardDateEnd: new Date().toISOString().split('T')[0],
                lowStockPage: 1,
                lowStockFilterMode: 'all',
                lowStockSearch: '',
                veloLowStockPage: 1,
                veloLowStockFilterMode: 'all',
                veloLowStockSearch: '',
                veloFlowIngredients: [],
                reportFilter: { startDate: '', endDate: '', storeId: 'all' },
                historyPage: 1,
                reportPage: 1,
                productsPage: 1,
                productsPageSize: 10,
                productsSearch: '',
                productsBranchFilter: 'all',
                approvalPage: 1,
                restoredSessionMode: null,
                restoredAdminTab: null,
                editingStoreId: null,
                currentReportData: [],
                currentMenuAnalysis: [],
                currentLowStockItems: [],
                appLogo: null,
                defaultTax: 0,
                defaultService: 0,
                storeAddress: 'Online Store Address',
                
                // App Mode
                currentMode: 'login', // 'login' | 'kasir' | 'admin'
                isKasirAuthenticated: false,
                kasirSession: null,
                selectedReceiptBranchId: '__global__',

                // Multi-Kasir & Anti-Race State
                terminalId: 'K01',
                cashierName: 'Kasir',
                processedOpIds: [],
                cameraScanMode: 'pos', // 'pos' | 'inventory' | 'fill_barcode'
                cameraFacingMode: 'environment', // 'environment' | 'user'
                quickStockProductId: null,
                quickStockMode: 'add', // 'add' | 'set' | 'unlimited'
                
                // LASTUPDATE IMPLEMENTATION - NEW PROPERTIES
                lastSyncTimestamps: {
                    products: 0,
                    customers: 0,
                    vouchers: 0,
                    stores: 0,
                    settings: 0,
                    transactions: 0
                },
                isInitialSyncComplete: false,
                pendingUploads: [] // Untuk data yang dibuat offline
            },
            
            // ==========================================
            // DATABASE METHODS
            // ==========================================
            
            // Migrate from localStorage to IndexedDB
            async migrateFromLocalStorage() {
                try {
                    // Check if IndexedDB is empty
                    const productsCount = await db.count('products');
                    const transactionsCount = await db.count('transactions');
                    
                    // If IndexedDB has data, no migration needed
                    if (productsCount > 0 || transactionsCount > 0) {
                        console.log('IndexedDB already has data, skipping migration');
                        return;
                    }
                    
                    // Check if localStorage has data
                    const hasLocalStorageData = localStorage.getItem('nusapos_app_settings') !== null;
                    if (!hasLocalStorageData) {
                        console.log('No localStorage data to migrate');
                        return;
                    }
                    
                    this.setLoading(true, "Migrating data from localStorage...");
                    
                    // Migrate app settings
                    const appSettings = JSON.parse(localStorage.getItem('nusapos_app_settings') || '{}');
                    if (appSettings) {
                        await db.put('settings', { key: 'app_settings', value: appSettings });
                    }
                    
                    // Migrate per-branch data
                    const branches = ['pusat'];
                    for (const branch of branches) {
                        const prefix = `nusapos_${branch}_`;
                        
                        // Products
                        const products = JSON.parse(localStorage.getItem(`${prefix}products`) || '[]');
                        for (const product of products) {
                            await db.put('products', { ...product, branch });
                        }
                        
                        // Customers
                        const customers = JSON.parse(localStorage.getItem(`${prefix}customers`) || '[]');
                        for (const customer of customers) {
                            await db.put('customers', { ...customer, branch });
                        }
                        
                        // Transactions
                        const transactions = JSON.parse(localStorage.getItem(`${prefix}transactions`) || '[]');
                        for (const transaction of transactions) {
                            await db.put('transactions', { ...transaction, branch });
                        }
                        
                        // Vouchers
                        const vouchers = JSON.parse(localStorage.getItem(`${prefix}vouchers`) || '[]');
                        for (const voucher of vouchers) {
                            await db.put('vouchers', { ...voucher, branch });
                        }
                        
                        // Bills
                        const bills = JSON.parse(localStorage.getItem(`${prefix}bills`) || '[]');
                        for (const bill of bills) {
                            await db.put('bills', { ...bill, branch });
                        }
                        
                        // Shift
                        const shift = JSON.parse(localStorage.getItem(`${prefix}shift`) || 'null');
                        if (shift) {
                            await db.put('shift', { ...shift, branch });
                        }
                        
                        // Cart
                        const cart = JSON.parse(localStorage.getItem(`${prefix}cart`) || '[]');
                        if (cart.length > 0) {
                            await db.put('cart', { branch, items: cart });
                        }
                        
                        // Pending uploads
                        const pendingUploads = JSON.parse(localStorage.getItem(`${prefix}pending_uploads`) || '[]');
                        for (const upload of pendingUploads) {
                            await db.add('pending_uploads', { ...upload, branch });
                        }
                    }
                    
                    // Migrate admin data
                    const adminData = JSON.parse(localStorage.getItem('nusapos_admin_data') || '{}');
                    if (adminData.stores) {
                        for (const store of adminData.stores) {
                            await db.put('stores', store);
                        }
                    }
                    
                    // Preserve persisted API URL config across migration clear
                    const persistedApiUrl = localStorage.getItem('nusapos_api_url');
                    localStorage.clear();
                    if (persistedApiUrl !== null) {
                        localStorage.setItem('nusapos_api_url', persistedApiUrl);
                    }
                    
                    this.showToast('Data migrated successfully from localStorage', 'success');
                    console.log('Migration completed successfully');
                    
                } catch (error) {
                    console.error('Migration error:', error);
                    this.showToast('Migration failed, using localStorage as fallback', 'error');
                } finally {
                    this.setLoading(false);
                }
            },
            
            // Phase 2.7.1: Strict registered permanent branch_id resolver (NEVER defaults silently to 'store_pusat')
            getActiveBranchId(preferredStoreId = null) {
                const isValidId = (v) => (
                    typeof branchIdentity.isValidPermanentBranchId === 'function'
                        ? branchIdentity.isValidPermanentBranchId(v)
                        : Boolean(v && String(v).trim() && String(v).trim().toLowerCase() !== 'all')
                );
                const stores = Array.isArray(this.state.stores) ? this.state.stores : [];
                const findRegistered = (candidate) => {
                    if (!isValidId(candidate)) return null;
                    const clean = String(candidate).trim();
                    const hit = stores.find(s => s && (String(s.branch_id || '').trim() === clean || String(s.id || '').trim() === clean));
                    if (!hit) return null;
                    return String(hit.branch_id || hit.id).trim();
                };

                const preferredHit = findRegistered(preferredStoreId);
                if (preferredHit) return preferredHit;

                const sessionHit = findRegistered(this.state.kasirSession?.storeId);
                if (sessionHit) return sessionHit;

                const currentNameLower = String(this.state.currentBranch || '').trim().toLowerCase();
                if (currentNameLower) {
                    const nameMatches = stores.filter(s => s && String(s.name || '').trim().toLowerCase() === currentNameLower);
                    if (nameMatches.length === 1 && isValidId(nameMatches[0].branch_id || nameMatches[0].id)) {
                        return String(nameMatches[0].branch_id || nameMatches[0].id).trim();
                    }
                }

                if (stores.length === 1 && isValidId(stores[0].branch_id || stores[0].id)) {
                    return String(stores[0].branch_id || stores[0].id).trim();
                }

                return null;
            },

            applyBranchInventoryOverlay(products, branchInventory, branchId) {
                const invMap = new Map();
                for (const row of (branchInventory || [])) {
                    if (row && branchId && String(row.branch_id) === String(branchId)) {
                        invMap.set(String(row.product_id), row);
                    }
                }
                return (products || []).map(p => {
                    if (!p) return p;
                    const inv = invMap.get(String(p.id));
                    if (!inv) {
                        // Phase 2.7.1: Never expose global p.stock or false unlimited (null) when branch_inventory is missing
                        return {
                            ...p,
                            stock: 0,
                            branch_id: branchId || undefined,
                            inventoryInitialized: false
                        };
                    }
                    return {
                        ...p,
                        stock: inv.quantity,
                        version: inv.version ?? p.version,
                        branch_id: branchId,
                        inventoryInitialized: true
                    };
                });
            },

            getProductsForAdminScope(branchFilter = 'all') {
                const filterId = String(branchFilter || 'all');
                const products = this.state.products || [];
                const branchInventory = this.state.branchInventory || [];
                if (filterId !== 'all') {
                    return this.applyBranchInventoryOverlay(products, branchInventory, filterId);
                }
                const activeBranchId = this.getActiveBranchId();
                const invByKey = new Map();
                const anyInvByProd = new Map();
                for (const row of branchInventory) {
                    if (!row || !row.product_id || !row.branch_id) continue;
                    const pid = String(row.product_id);
                    const bid = String(row.branch_id);
                    invByKey.set(`${bid}::${pid}`, row);
                    if (!anyInvByProd.has(pid)) {
                        anyInvByProd.set(pid, row);
                    }
                }
                return products.map(p => {
                    if (!p) return p;
                    const pid = String(p.id);
                    const scopedBranch = (p.storeId && p.storeId !== 'all') ? String(p.storeId) : activeBranchId;
                    const inv = (scopedBranch ? invByKey.get(`${scopedBranch}::${pid}`) : null) || anyInvByProd.get(pid);
                    if (!inv) {
                        return { ...p, stock: 0, inventoryInitialized: false };
                    }
                    return {
                        ...p,
                        stock: inv.quantity,
                        version: inv.version ?? p.version,
                        branch_id: inv.branch_id,
                        inventoryInitialized: true
                    };
                });
            },

            // Load data from IndexedDB
            async loadFromIndexedDB() {
                try {
                    // Load persisted Backend API URL override (honoring empty string if explicitly cleared)
                    const apiConfigRow = await db.get('settings', 'api_config');
                    const savedApiLs = localStorage.getItem('nusapos_api_url');
                    const envApiUrl = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env.VITE_API_URL : undefined;
                    if (typeof posLogic.resolvePersistedApiUrl === 'function') {
                        API_URL = posLogic.resolvePersistedApiUrl(savedApiLs, apiConfigRow?.value, envApiUrl, DEFAULT_API_URL);
                    } else if (savedApiLs !== null) {
                        API_URL = savedApiLs;
                    } else if (apiConfigRow?.value?.configured) {
                        API_URL = String(apiConfigRow.value.url || '');
                    }
                    if (savedApiLs === null && apiConfigRow?.value?.configured) {
                        localStorage.setItem('nusapos_api_url', API_URL);
                    }

                    // Load app settings
                    const appSettings = await db.get('settings', 'app_settings');
                    if (appSettings && appSettings.value) {
                        const settings = appSettings.value;
                        this.state.currentBranch = settings.currentBranch || "Pusat";
                        this.state.storeName = settings.storeName || 'NUSAPOS';
                        this.state.bankAccount = settings.bankAccount ?? '';
                        this.state.qrisImage = settings.qrisImage || null;
                        this.state.receiptConfig = settings.receiptConfig || { header: 'Selamat Datang', footer: 'Terima Kasih, Datang Kembali' };
                        this.state.appLogo = settings.appLogo || null;
                        this.state.storeAddress = settings.storeAddress ?? '';
                        this.state.defaultTax = settings.defaultTax || 0;
                        this.state.defaultService = settings.defaultService || 0;
                        this.state.appSettingsUpdatedAt = Number(settings.updatedAt || 0);
                        if (Array.isArray(settings.customCategories)) {
                            this.state.customCategories = typeof posLogic.parseStoredCategories === 'function'
                                ? posLogic.parseStoredCategories(settings.customCategories)
                                : settings.customCategories;
                        } else {
                            this.state.customCategories = [];
                        }
                    } else {
                        const storeNameRow = await db.get('settings', 'storeName');
                        if (storeNameRow && typeof storeNameRow.value === 'string' && storeNameRow.value.trim()) {
                            this.state.storeName = storeNameRow.value.trim();
                        }
                    }
                    
                    // Load sync state & idempotency ledger
                    const syncState = await db.get('sync_state', 'sync_state');
                    if (syncState && syncState.value) {
                        this.state.lastSyncTimestamps = syncState.value.lastSyncTimestamps || this.state.lastSyncTimestamps;
                        this.state.isInitialSyncComplete = syncState.value.isInitialSyncComplete || false;
                        if (Array.isArray(syncState.value.processedOpIds)) {
                            this.state.processedOpIds = syncState.value.processedOpIds.slice(-2000);
                        }
                    }
                    const driveBackupPendingRec = await db.get('sync_state', 'drive_full_backup_pending').catch(() => null);
                    this._driveFullBackupPending = Boolean(
                        driveBackupPendingRec &&
                        driveBackupPendingRec.value &&
                        driveBackupPendingRec.value.pending
                    );

                    // Hapus 1x sisa data mock bawaan versi lama jika pernah tersimpan di browser ini (bukan dari Spreadsheet)
                    const cleanedMockFlag = await db.get('sync_state', 'cleaned_mock_seed_v1');
                    if (!cleanedMockFlag) {
                        const pendingList = await db.getAll('pending_uploads');
                        const pendingIds = new Set();
                        for (const op of pendingList) {
                            if (op && op.id) pendingIds.add(String(op.id));
                            if (op && op.data && op.data.id) pendingIds.add(String(op.data.id));
                        }
                        const legacyMockProducts = ['PRD-1001', 'PRD-1002', 'PRD-1003', 'PRD-1004', 'PRD-1005', 'PRD-1006', 'PRD-1007', 'PRD-1008'];
                        for (const pid of legacyMockProducts) {
                            if (!pendingIds.has(pid)) await db.delete('products', pid);
                        }
                        for (const vid of ['v_hemat10', 'v_pot5000']) {
                            if (!pendingIds.has(vid)) await db.delete('vouchers', vid);
                        }
                        for (const cid of ['cust_1', 'cust_2']) {
                            if (!pendingIds.has(cid)) await db.delete('customers', cid);
                        }
                        if (!pendingIds.has('store_cabang_2')) {
                            await db.delete('stores', 'store_cabang_2');
                        }
                        await db.put('sync_state', { key: 'cleaned_mock_seed_v1', value: true });
                    }

                    // Load & normalize stores + starter branch password hashes BEFORE branch session validation
                    let loadedStores = await db.getAll('stores');
                    if (loadedStores.length === 0) {
                        const defaultStore = {
                            id: 'store_pusat',
                            branch_id: 'store_pusat',
                            name: 'Pusat',
                            address: this.state.storeAddress || '',
                            tax: null,
                            service: null,
                            username: 'pusat',
                            terminalId: 'K01',
                            cashierName: 'Kasir Pusat',
                            active: true,
                            receiptConfig: null
                        };
                        loadedStores = [defaultStore];
                        await db.put('stores', defaultStore);
                    }

                    for (let idx = 0; idx < loadedStores.length; idx++) {
                        const rawSt = loadedStores[idx];
                        const st = typeof branchIdentity.ensureStorePermanentBranchId === 'function'
                            ? { ...branchIdentity.ensureStorePermanentBranchId(rawSt) }
                            : { ...rawSt, branch_id: rawSt.branch_id || rawSt.id };
                        let changed = st.branch_id !== rawSt.branch_id || st.id !== rawSt.id;
                        if (!st.username) {
                            const slug = String(st.name || `cabang${idx + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `cabang${idx + 1}`;
                            st.username = slug;
                            changed = true;
                        }
                        if (!st.terminalId) {
                            st.terminalId = `K${String(idx + 1).padStart(2, '0')}`;
                            changed = true;
                        }
                        if (!st.cashierName) {
                            st.cashierName = `Kasir ${st.name || 'Cabang'}`;
                            changed = true;
                        }
                        if (st.active === undefined) {
                            st.active = true;
                            changed = true;
                        }
                        if (st.receiptConfig === undefined) {
                            st.receiptConfig = null;
                            changed = true;
                        }
                        loadedStores[idx] = st;
                        if (changed) await db.put('stores', st);
                    }

                    // Phase 2.7: Run non-destructive, idempotent branch_id & branch_inventory migration
                    if (typeof db.runBranchInventoryMigration === 'function') {
                        try {
                            await db.runBranchInventoryMigration();
                            loadedStores = await db.getAll('stores');
                        } catch (migErr) {
                            console.warn('Branch inventory migration warning:', migErr);
                        }
                    }

                    loadedStores.sort((a, b) => {
                        const aPusat = a.id === 'store_pusat' || String(a.name || '').toLowerCase() === 'pusat';
                        const bPusat = b.id === 'store_pusat' || String(b.name || '').toLowerCase() === 'pusat';
                        if (aPusat && !bPusat) return -1;
                        if (!aPusat && bPusat) return 1;
                        return String(a.id || '').localeCompare(String(b.id || ''));
                    });
                    this.state.stores = loadedStores;

                    // Validate persistent session across app restarts (SQLite/IndexedDB + localStorage + sessionStorage)
                    let activeSession = null;
                    let restoredMode = null;
                    let restoredTab = null;
                    try {
                        const persisted = await this.readPersistedActiveSession();
                        if (persisted) {
                            const normLower = (v) => String(v || '').trim().toLowerCase();
                            const persistedStoreId = String(persisted.storeId || '').trim();
                            const persistedUser = normLower(persisted.username);
                            const matchedStore =
                                (persistedStoreId
                                    ? this.state.stores.find(
                                          s =>
                                              s.active !== false &&
                                              (s.id === persistedStoreId || s.branch_id === persistedStoreId)
                                      )
                                    : null) ||
                                (persistedUser
                                    ? this.state.stores.find(
                                          s => s.active !== false && normLower(s.username) === persistedUser
                                      )
                                    : null);
                            if (matchedStore) {
                                restoredMode = persisted.mode === 'admin' ? 'admin' : 'kasir';
                                restoredTab = typeof persisted.adminTab === 'string' ? persisted.adminTab : null;
                                activeSession = {
                                    storeId: matchedStore.branch_id || matchedStore.id,
                                    branch: matchedStore.name,
                                    username: matchedStore.username,
                                    terminalId: (matchedStore.terminalId || 'K01').toUpperCase(),
                                    cashierName: matchedStore.cashierName || matchedStore.name,
                                    mode: restoredMode,
                                    adminTab: restoredTab || undefined,
                                    loggedInAt: persisted.loggedInAt || new Date().toISOString()
                                };
                            }
                        }
                    } catch (sessErr) {
                        console.warn('Invalid kasir session:', sessErr);
                    }

                    if (activeSession) {
                        this.state.isKasirAuthenticated = true;
                        this.state.kasirSession = activeSession;
                        this.state.currentBranch = activeSession.branch;
                        this.state.terminalId = activeSession.terminalId;
                        this.state.cashierName = activeSession.cashierName;
                        this.state.restoredSessionMode = restoredMode;
                        this.state.restoredAdminTab = restoredTab;
                        await this.persistActiveSession(activeSession, restoredMode, { skipDbWrite: false });
                    } else {
                        await this.clearPersistedActiveSession();
                        this.state.isKasirAuthenticated = false;
                        this.state.kasirSession = null;
                        this.state.restoredSessionMode = null;
                        this.state.restoredAdminTab = null;
                        const activeStore = this.state.stores.find(s => s.name === this.state.currentBranch) || this.state.stores[0];
                        this.state.terminalId = (activeStore?.terminalId || 'K01').toUpperCase();
                        this.state.cashierName = activeStore?.cashierName || 'Kasir';
                    }
                    this.updateTerminalUI();
                    
                    // Load branch-specific data using permanent branch_id (safe across branch renames!)
                    const normBranch = (val) => String(val || 'pusat').toLowerCase().replace(/\s+/g, '_');
                    const currentBranchKey = normBranch(this.state.currentBranch);
                    const activeBranchId = this.getActiveBranchId();
                    const matchesActiveBranch = (rec) => {
                        if (typeof branchIdentity.matchesBranchIdentity === 'function') {
                            return branchIdentity.matchesBranchIdentity(rec, activeBranchId, this.state.currentBranch);
                        }
                        return normBranch(rec?.branch) === currentBranchKey;
                    };
                    
                    // Load ALL master products + overlay active branch's isolated branch_inventory stock
                    const allProducts = await db.getAll('products');
                    const allBranchInventory = typeof db.getBranchInventory === 'function'
                        ? await db.getBranchInventory()
                        : [];
                    this.state.branchInventory = allBranchInventory;
                    this.state.products = this.applyBranchInventoryOverlay(allProducts, allBranchInventory, activeBranchId);
                    if (activeBranchId && typeof googleDriveBridge.syncLanIdentity === 'function') {
                        googleDriveBridge.syncLanIdentity(activeBranchId);
                    }
                    
                    // Load customers for current branch
                    const allCustomers = await db.getAll('customers');
                    this.state.customers = allCustomers.filter(c => matchesActiveBranch(c));
                    
                    // Load transactions (all branches for Admin + current branch for Kasir)
                    const allTransactions = await db.getAll('transactions');
                    this.state.allTransactions = allTransactions;
                    this.state.transactions = allTransactions.filter(t => matchesActiveBranch(t));
                    
                    // Load vouchers for current branch
                    const allVouchers = await db.getAll('vouchers');
                    this.state.vouchers = allVouchers.filter(v => matchesActiveBranch(v));
                    
                    // Load bills for current branch
                    const allBills = await db.getAll('bills');
                    this.state.bills = allBills.filter(b => matchesActiveBranch(b));
                    
                    // Load shift scoped by permanent branch_id + terminalId for Multi-Kasir safety
                    const allShifts = await db.getAll('shift');
                    this.state.shift = allShifts.find(s =>
                        matchesActiveBranch(s) &&
                        !s.endTime &&
                        (!s.terminalId || s.terminalId === this.state.terminalId)
                    ) || null;
                    
                    // Load cart for current branch (fallback by branch_id if branch was renamed)
                    let cartData = await db.get('cart', currentBranchKey);
                    if (!cartData) {
                        const allCarts = await db.getAll('cart');
                        cartData = allCarts.find(c => c && c.branch_id === activeBranchId) || null;
                    }
                    this.state.cart = cartData ? cartData.items : [];
                    
                    // Load pending uploads
                    this.state.pendingUploads = await db.getAll('pending_uploads');

                    // Load offline WebP menu image cache
                    this.state.menuImageCache = await loadMenuImageCacheMap(db);
                    
                    // Auto-fix duplicate IDs
                    const seenIds = new Set();
                    let fixedCount = 0;
                    this.state.products.forEach((p, index) => {
                        if (seenIds.has(p.id) || !p.id) {
                            p.id = `FIX-${Date.now()}-${index}`;
                            fixedCount++;
                        }
                        seenIds.add(p.id);
                    });
                    if (fixedCount > 0) {
                        await this.saveToIndexedDB();
                    }
                    
                    // Update categories
                    this.refreshCategoriesState(false);
                    
                    this.updatePendingCount();
                    
                } catch (error) {
                    console.error('IndexedDB load error:', error);
                    this.showToast('Failed to load data from database', 'error');
                }
            },
            
            // Save data to IndexedDB
            async saveToIndexedDB() {
                try {
                    // Save app settings
                    const appSettings = {
                        currentBranch: this.state.currentBranch,
                        storeName: this.state.storeName,
                        bankAccount: this.state.bankAccount,
                        qrisImage: this.state.qrisImage,
                        receiptConfig: this.state.receiptConfig,
                        appLogo: this.state.appLogo,
                        storeAddress: this.state.storeAddress,
                        defaultTax: this.state.defaultTax,
                        defaultService: this.state.defaultService,
                        customCategories: this.state.customCategories || [],
                        updatedAt: this.state.appSettingsUpdatedAt || 0
                    };
                    await db.put('settings', { key: 'app_settings', value: appSettings });
                    
                    // Save sync state & idempotency history
                    const syncState = {
                        lastSyncTimestamps: this.state.lastSyncTimestamps,
                        isInitialSyncComplete: this.state.isInitialSyncComplete,
                        processedOpIds: (this.state.processedOpIds || []).slice(-2000)
                    };
                    await db.put('sync_state', { key: 'sync_state', value: syncState });
                    
                    // Save branch-specific data
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    
                    // Save cart
                    if (this.state.cart.length > 0) {
                        await db.put('cart', { branch: currentBranchKey, branch_id: this.getActiveBranchId(), items: this.state.cart });
                    } else {
                        await db.delete('cart', currentBranchKey);
                    }
                    
                    // Save other data will be handled by individual save methods
                    
                } catch (error) {
                    console.error('IndexedDB save error:', error);
                    this.showToast('Failed to save data to database', 'error');
                }
            },
            
            // Save cart to IndexedDB
            async saveCartToDB() {
                try {
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    if (this.state.cart.length > 0) {
                        await db.put('cart', { branch: currentBranchKey, items: this.state.cart });
                    } else {
                        await db.delete('cart', currentBranchKey);
                    }
                } catch (error) {
                    console.error('Failed to save cart:', error);
                }
            },
            
            // Save transaction to IndexedDB
            async saveTransactionToDB(transaction) {
                try {
                    await db.put('transactions', transaction);
                    if (!Array.isArray(this.state.allTransactions)) this.state.allTransactions = [];
                    const idx = this.state.allTransactions.findIndex(t => t.id === transaction.id);
                    if (idx > -1) {
                        this.state.allTransactions[idx] = transaction;
                    } else {
                        this.state.allTransactions.unshift(transaction);
                    }
                } catch (error) {
                    console.error('Failed to save transaction:', error);
                }
            },

            getAdminTransactions() {
                const map = new Map();
                const pushTx = (t) => {
                    if (!t || !t.id) return;
                    map.set(t.id, t);
                };
                (this.state.allTransactions || []).forEach(pushTx);
                (this.state.transactions || []).forEach(pushTx);
                return Array.from(map.values()).sort((a, b) => new Date(b.date) - new Date(a.date));
            },
            
            // Save product to IndexedDB
            async saveProductToDB(product) {
                try {
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    await db.put('products', { ...product, branch: currentBranchKey });
                } catch (error) {
                    console.error('Failed to save product:', error);
                }
            },
            
            // Save customer to IndexedDB
            async saveCustomerToDB(customer) {
                try {
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    await db.put('customers', { ...customer, branch: currentBranchKey });
                } catch (error) {
                    console.error('Failed to save customer:', error);
                }
            },
            
            // Save voucher to IndexedDB
            async saveVoucherToDB(voucher) {
                try {
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    await db.put('vouchers', { ...voucher, branch: currentBranchKey });
                } catch (error) {
                    console.error('Failed to save voucher:', error);
                }
            },
            
            // Save bill to IndexedDB
            async saveBillToDB(bill) {
                try {
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    await db.put('bills', { ...bill, branch: currentBranchKey });
                } catch (error) {
                    console.error('Failed to save bill:', error);
                }
            },
            
            // Save shift to IndexedDB
            async saveShiftToDB(shift) {
                try {
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    await db.put('shift', { ...shift, branch: currentBranchKey });
                } catch (error) {
                    console.error('Failed to save shift:', error);
                }
            },
            
            // Save store to IndexedDB
            async saveStoreToDB(store) {
                try {
                    await db.put('stores', store);
                } catch (error) {
                    console.error('Failed to save store:', error);
                }
            },
            
            // Save pending upload to IndexedDB
            async savePendingUploadToDB(upload) {
                try {
                    await db.add('pending_uploads', upload);
                } catch (error) {
                    console.error('Failed to save pending upload:', error);
                }
            },
            
            // Delete pending upload from IndexedDB
            async deletePendingUploadFromDB(id) {
                try {
                    await db.delete('pending_uploads', id);
                } catch (error) {
                    console.error('Failed to delete pending upload:', error);
                }
            },
            
            // Clear pending uploads from IndexedDB
            async clearPendingUploadsFromDB() {
                try {
                    await db.clear('pending_uploads');
                } catch (error) {
                    console.error('Failed to clear pending uploads:', error);
                }
            },
            
            // Delete product from IndexedDB
            async deleteProductFromDB(id) {
                try {
                    await db.delete('products', id);
                } catch (error) {
                    console.error('Failed to delete product:', error);
                }
            },
            
            // Delete customer from IndexedDB
            async deleteCustomerFromDB(id) {
                try {
                    await db.delete('customers', id);
                } catch (error) {
                    console.error('Failed to delete customer:', error);
                }
            },
            
            // Delete voucher from IndexedDB
            async deleteVoucherFromDB(id) {
                try {
                    await db.delete('vouchers', id);
                } catch (error) {
                    console.error('Failed to delete voucher:', error);
                }
            },
            
            // Delete bill from IndexedDB
            async deleteBillFromDB(id) {
                try {
                    await db.delete('bills', id);
                } catch (error) {
                    console.error('Failed to delete bill:', error);
                }
            },
            
            // Delete store from IndexedDB
            async deleteStoreFromDB(id) {
                try {
                    await db.delete('stores', id);
                } catch (error) {
                    console.error('Failed to delete store:', error);
                }
            },
            
            // ==========================================
            // EXISTING METHODS (UPDATED FOR INDEXEDDB)
            // ==========================================
            
            calculateCurrentTotal() {
                let subtotal = 0;
                
                // Hitung Subtotal (Support Split Bill)
                if(this.state.splitMode) { 
                    subtotal = this.state.cart.reduce((sum, item) => { 
                        if (!item.splitSelected) return sum; 
                        const lineTotal = (item.price * item.qty) - (item.voucher || 0); 
                        const finalLineTotal = lineTotal > 0 ? lineTotal : 0; 
                        const unitPrice = finalLineTotal / item.qty; 
                        return sum + (unitPrice * (item.splitCount || item.qty)); 
                    }, 0); 
                } else { 
                    subtotal = this.state.cart.reduce((sum, item) => { 
                        const lineTotal = (item.price * item.qty) - (item.voucher || 0); 
                        return sum + (lineTotal > 0 ? lineTotal : 0); 
                    }, 0); 
                }

                // Hitung Pajak & Service (prioritaskan setting cabang bila diisi, fallback ke default global)
                const activeStore = this.state.stores.find(s => s.name === this.state.currentBranch);
                const rawTax = activeStore && activeStore.tax !== null && activeStore.tax !== undefined && activeStore.tax !== ''
                    ? activeStore.tax
                    : this.state.defaultTax;
                const rawSvc = activeStore && activeStore.service !== null && activeStore.service !== undefined && activeStore.service !== ''
                    ? activeStore.service
                    : this.state.defaultService;
                const taxRate = parseFloat(rawTax) || 0;
                const serviceRate = parseFloat(rawSvc) || 0;
                
                const tax = subtotal * (taxRate / 100);
                const service = subtotal * (serviceRate / 100);
                const total = subtotal + tax + service;

                return { subtotal, tax, service, total, taxRate, serviceRate };
            },
            
            // GANTI FUNGSI processImageForPrinter DENGAN INI:
async processImageForPrinter(base64, targetWidth = 384) { // Default 384 untuk Inventory
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onerror = () => reject(new Error('Gagal memuat gambar untuk dicetak'));
        img.onload = () => {
            const canvas = document.createElement('canvas');
            
            // Gunakan targetWidth yang dikirim, atau default 384 (Full Lebar Kertas)
            const width = targetWidth; 
            
            const scale = width / img.width;
            const height = Math.floor(img.height * scale);
            
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, width, height);
            ctx.imageSmoothingEnabled = false; // Agar tajam
            ctx.drawImage(img, 0, 0, width, height);
            
            const imgData = ctx.getImageData(0, 0, width, height);
            const pixels = imgData.data;
            // Hitung bytes per baris
            const widthBytes = Math.ceil(width / 8); 
            const data = new Uint8Array(widthBytes * height);
            
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const idx = (y * width + x) * 4;
                    // Thresholding hitam putih
                    const avg = (pixels[idx] + pixels[idx+1] + pixels[idx+2]) / 3;
                    if (avg < 160) { 
                        const byteIdx = y * widthBytes + Math.floor(x / 8);
                        data[byteIdx] |= (1 << (7 - (x % 8)));
                    }
                }
            }
            
            // Perintah ESC/POS: GS v 0 dipecah per strip 16 baris agar buffer & daya printer thermal 58mm tidak drop
            const stripHeight = 16;
            const chunks = [];
            let totalLen = 0;
            for (let yStart = 0; yStart < height; yStart += stripHeight) {
                const curH = Math.min(stripHeight, height - yStart);
                const header = new Uint8Array([
                    0x1D, 0x76, 0x30, 0,
                    widthBytes & 0xFF, (widthBytes >> 8) & 0xFF,
                    curH & 0xFF, (curH >> 8) & 0xFF
                ]);
                const slice = data.subarray(yStart * widthBytes, (yStart + curH) * widthBytes);
                const stripCmd = new Uint8Array(header.length + slice.length);
                stripCmd.set(header, 0);
                stripCmd.set(slice, header.length);
                chunks.push(stripCmd);
                totalLen += stripCmd.length;
            }
            const result = new Uint8Array(totalLen);
            let offset = 0;
            for (const c of chunks) {
                result.set(c, offset);
                offset += c.length;
            }
            result._escposStrips = chunks;
            resolve(result);
        };
        img.src = base64;
    });
},

		// Tambahkan method ini ke dalam objek 'app'
    handleResize() {
                const paymentWindow = document.getElementById('payment-window');
                const infoSide = document.getElementById('payment-info-side');
                
                // Hapus style hardcoded agar CSS @media mengambil alih saat rotasi
                if (paymentWindow) paymentWindow.style.width = '';
                if (infoSide) {
                    infoSide.style.width = '';
                    infoSide.style.height = '';
                    infoSide.classList.remove('opacity-0', '-translate-x-full', 'opacity-100', 'translate-x-0');
                    infoSide.classList.add('opacity-0', '-translate-x-full');
                }

                // Tutup popup mobile jika orientasi berubah, agar layout ter-refresh
                if (this.closeMobilePaymentDetail) this.closeMobilePaymentDetail();

                // Sinkronkan sidebar admin saat rotasi antara HP (<768px) & Tablet/Desktop (>=768px)
                const sb = document.getElementById('admin-sidebar');
                const backdrop = document.getElementById('admin-sidebar-backdrop');
                if (sb) {
                    if (window.innerWidth >= 768) {
                        sb.classList.remove('-translate-x-full');
                        if (backdrop) backdrop.classList.add('hidden');
                    } else {
                        sb.classList.add('-translate-x-full');
                        sb.classList.remove('w-20', 'sidebar-minimized');
                        sb.classList.add('w-64');
                        this.state.adminSidebarMinimized = false;
                        if (backdrop) backdrop.classList.add('hidden');
                    }
                }

                // Resize chart dashboard jika sedang aktif
                if (this.chartInstance && typeof this.chartInstance.resize === 'function') {
                    this.chartInstance.resize();
                }

                // Jika sedang buka pembayaran, refresh tampilannya agar tombol aktif benar
                const modal = document.getElementById('modal-payment');
                if (modal && !modal.classList.contains('hidden')) {
                    this.selectPaymentMethod(this.state.paymentMethod);
                }
            },

            async init() {
                this.setupOfflineDetection();
                window.addEventListener('resize', () => {
                    clearTimeout(this.resizeTimeout);
                    this.resizeTimeout = setTimeout(() => this.handleResize(), 200);
                });

                // Migrate from localStorage if needed
                await this.migrateFromLocalStorage();
                
                // Load data from IndexedDB
                await this.loadFromIndexedDB();
                
                this.checkNetwork();
                this.renderShiftUI();
                
                // 1. LOGIKA GANTI CABANG & INISIALISASI UI SEGERA (tanpa menunggu network selesai)
                if (this.state.stores.length > 0) {
                    const isBranchValid = this.state.stores.some(s => s.name === this.state.currentBranch);
                    if (!isBranchValid) {
                        this.state.currentBranch = this.state.stores[0].name;
                        await this.saveToIndexedDB();
                    }
                }

                // 2. EVENT LISTENER & TAMPILAN AWAL
                const btnConfirm = document.getElementById('btn-confirm-yes');
                if(btnConfirm) {
                    btnConfirm.addEventListener('click', () => {
                        if (this.state.confirmCallback) { this.state.confirmCallback(); this.state.confirmCallback = null; }
                        this.closeConfirm();
                    });
                }

                this.updatePwaButtonState();
                this.updateAppIdentity();
                if (this.state.isKasirAuthenticated) {
                    if (this.state.restoredSessionMode === 'admin') {
                        this.showAdminMode();
                        if (this.state.restoredAdminTab && this.state.restoredAdminTab !== 'dashboard') {
                            this.switchAdminTab(this.state.restoredAdminTab, { fromBack: true });
                        }
                    } else {
                        this.showKasirMode();
                    }
                } else {
                    this.showLoginMode();
                }
                this.filterProducts();

                // 3. AUTO SYNC MULTI-DEVICE (Apps Script / Standalone Google Drive)
                this.syncInterval = setInterval(() => {
                    if (!this.isDeviceOnline() || this.state.isUploading || this._isDriveSyncing) return;
                    if (API_URL && this.state.isInitialSyncComplete) {
                        this.performIncrementalSync(true);
                    } else if (!API_URL) {
                        if (this.hasUnsyncedDriveData() && Date.now() >= (this._nextAutoSyncAt || 0)) {
                            void this.uploadPendingData({ silent: true });
                        } else if (!this.hasUnsyncedDriveData()) {
                            void this.pullLatestBranchStockFromDrive({ reloadUi: true, timeoutMs: 4000 });
                        }
                    }
                }, 5000);

                this._lastFocusSyncAt = Date.now();
                this._handleVisibilitySync = () => {
                    if (document.visibilityState === 'visible' && this.isDeviceOnline()) {
                        const now = Date.now();
                        if (now - (this._lastFocusSyncAt || 0) > 5000) {
                            this._lastFocusSyncAt = now;
                            if (API_URL && this.state.isInitialSyncComplete) {
                                this.performIncrementalSync(true);
                            } else if (!API_URL) {
                                if (this.hasUnsyncedDriveData()) {
                                    void this.uploadPendingData({ silent: true });
                                } else {
                                    void this.pullLatestBranchStockFromDrive({ reloadUi: true, timeoutMs: 8000 });
                                }
                            }
                        }
                    }
                };
                document.addEventListener('visibilitychange', this._handleVisibilitySync);

                // 4. SINKRONISASI LATAR BELAKANG (Spreadsheet Apps Script atau Standalone Google Drive)
                if (API_URL && this.state.isInitialSyncComplete) {
                    console.log("App initialized: Mode Lanjutan (Sync Perubahan)");
                    void this.performIncrementalSync(true);
                } else if (API_URL) {
                    console.log("App initialized: Mode Awal (Full Download)");
                    void this.performInitialSync(!this.state.isKasirAuthenticated);
                } else {
                    console.log("App initialized: Mode Standalone Google Drive");
                    if (this.isDeviceOnline() && this.hasUnsyncedDriveData()) {
                        setTimeout(() => {
                            if (this.isDeviceOnline() && this.hasUnsyncedDriveData()) {
                                void this.uploadPendingData({ silent: true });
                            }
                        }, 1500);
                    }
                }
            },
            
            async performInitialSync(silent = false) {
    // 1. CEK URL (Wajib ada paling atas)
    if (!API_URL) {
        if (!silent) this.showToast('URL Google Apps Script belum diisi di Admin > Storage & API.', 'warning');
        return;
    }

    // 2. CEK KONEKSI
    if (!this.isOnline) {
        if (!silent) this.showToast('Mode offline, menggunakan data lokal', 'info');
        return;
    }
    
    // 3. SAFETY CHECK (Mencegah data pending tertimpa)
    if (this.state.pendingUploads && this.state.pendingUploads.length > 0) {
        console.warn("Safety Trigger: Beralih ke Incremental Sync karena ada data pending.");
        await this.performIncrementalSync(silent);
        return; 
    }

    if (this._isInitialSyncing) return;
    const preferredRole = this.state.currentMode === 'admin' ? 'admin' : 'cashier';
    const authMeta = getSessionAuthMeta(preferredRole);
    if (!authMeta.sessionToken) {
        if (!silent) this.showToast('Login ulang diperlukan untuk sinkronisasi dengan server', 'info');
        return;
    }

    this._isInitialSyncing = true;
    let syncFailed = false;
                
                if (!silent) this.setLoading(true, "Sinkronisasi data pertama...");
                this.updateStatus('syncing');
                
                try {
                    const response = await fetchWithTimeout(API_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                        body: JSON.stringify({ 
                            action: 'getAllData',
                            sessionToken: authMeta.sessionToken,
                            payload: { 
                                branch: this.state.currentBranch,
                                storeId: this.state.kasirSession?.storeId || undefined,
                                terminalId: this.state.terminalId,
                                cashier: this.state.cashierName,
                                deviceId: authMeta.deviceId,
                                sessionToken: authMeta.sessionToken,
                                initial: true 
                            } 
                        })
                    });
                    
                    const result = await parseAppsScriptResponse(response);
                    
                    if (!result || !result.success) {
                        if (isAuthRejection(result?.code)) {
                            handleAuthFailureResult(result, authMeta.role);
                        }
                        const err = new Error((result && result.message) || 'Gagal sinkronisasi awal');
                        err.isTransient = Boolean(result && result.isNetworkOrGatewayError);
                        err.authCode = result && result.code;
                        throw err;
                    }

                    if (result.success && result.data) {
                        this._syncFailureCount = 0;
                        this._nextAutoSyncAt = 0;
                        // Spreadsheet sebagai data mutlak: sinkronisasi penuh ke IndexedDB
                        const serverProducts = (result.data.products || []).filter(p => !p.deleted);
                        this.state.products = typeof posLogic.reconcileAuthoritativeProducts === 'function'
                            ? posLogic.reconcileAuthoritativeProducts([], serverProducts, { fullSnapshot: true, pendingOps: [] })
                            : serverProducts;
                        this.state.customers = (result.data.customers || []).filter(c => !c.deleted);
                        this.state.vouchers = (result.data.vouchers || []).filter(v => !v.deleted);
                        const rawServerStores = (result.data.stores || []).filter(s => !s.deleted);
                        const serverStores = typeof authClient.mergeSanitizedStoresPreservingVerifier === 'function'
                            ? authClient.mergeSanitizedStoresPreservingVerifier(this.state.stores, rawServerStores, this.state.kasirSession?.storeId)
                            : rawServerStores;
                        serverStores.sort((a, b) => {
                            const aPusat = a.id === 'store_pusat' || String(a.name || '').toLowerCase() === 'pusat';
                            const bPusat = b.id === 'store_pusat' || String(b.name || '').toLowerCase() === 'pusat';
                            if (aPusat && !bPusat) return -1;
                            if (!aPusat && bPusat) return 1;
                            return String(a.id || '').localeCompare(String(b.id || ''));
                        });
                        if (serverStores.length > 0) {
                            this.state.stores = serverStores;
                        }
                        
                        // Pertahankan cabang yang sedang login jika valid
                        if (this.state.stores.length > 0) {
                            const isCurrentValid = this.state.stores.some(s => s.name === this.state.currentBranch);
                            if (!isCurrentValid) {
                                this.state.currentBranch = this.state.stores[0].name;
                            }
                            const activeStore = this.state.stores.find(s => s.name === this.state.currentBranch);
                            if (activeStore) {
                                this.state.terminalId = (activeStore.terminalId || this.state.terminalId || 'K01').toUpperCase();
                                this.state.cashierName = activeStore.cashierName || this.state.cashierName || activeStore.name;
                            }
                            const branchDisplay = document.getElementById('current-branch-name');
                            if (branchDisplay) branchDisplay.innerText = this.state.currentBranch;
                        }
                        
                        this.state.allTransactions = result.data.transactions || [];
                        this.state.transactions = result.data.transactions || [];
                        
                        // --- SETTINGS & GAMBAR ---
                        if (result.data.settings) {
                            const s = result.data.settings;
                            if (s.store_name || s.storeName) this.state.storeName = s.store_name || s.storeName;
                            if (s.store_address || s.storeAddress) this.state.storeAddress = s.store_address || s.storeAddress;
                            if (s.bank_account || s.bankAccount) this.state.bankAccount = s.bank_account || s.bankAccount;
                            if (s.default_tax !== undefined || s.defaultTax !== undefined) this.state.defaultTax = parseFloat(s.default_tax ?? s.defaultTax) || 0;
                            if (s.default_service !== undefined || s.defaultService !== undefined) this.state.defaultService = parseFloat(s.default_service ?? s.defaultService) || 0;
                            
                            const sLogo = s.app_logo || s.appLogo;
                            if (sLogo) {
                                this.state.appLogo = sLogo;
                                localStorage.setItem('appLogo', sLogo);
                            }

                            const sQris = s.qris_image || s.qrisImage;
                            if (sQris) {
                                this.state.qrisImage = sQris;
                                localStorage.setItem('qrisImage', sQris);
                            }

                            const sRcpt = s.receipt_config || s.receiptConfig;
                            if (sRcpt) {
                                try {
                                    const parsedConf = typeof sRcpt === 'string' ? JSON.parse(sRcpt) : sRcpt;
                                    this.state.receiptConfig = parsedConf;
                                    localStorage.setItem('receiptConfig', JSON.stringify(parsedConf));
                                } catch (err) {
                                    console.warn("Gagal parse config struk:", err);
                                }
                            }
                            const sCats = s.product_categories || s.productCategories;
                            if (sCats !== undefined && sCats !== null && sCats !== '') {
                                const parsedCats = typeof posLogic.parseStoredCategories === 'function'
                                    ? posLogic.parseStoredCategories(sCats)
                                    : [];
                                if (parsedCats.length > 0) {
                                    this.state.customCategories = parsedCats;
                                }
                            }
                        }
                        
                        this.refreshCategoriesState(false);
                        
                        const now = Date.now();
                        for (let key in this.state.lastSyncTimestamps) {
                            this.state.lastSyncTimestamps[key] = now;
                        }
                        this.state.isInitialSyncComplete = true;
                        
                        await db.clear('products');
                        await db.clear('customers');
                        await db.clear('vouchers');
                        await db.clear('stores');
                        await db.clear('transactions');
                        await this.saveToIndexedDB();
                        
                        for (const st of this.state.stores) await db.put('stores', st);
                        for (const p of this.state.products) await this.saveProductToDB(p);
                        for (const c of this.state.customers) await this.saveCustomerToDB(c);
                        for (const v of this.state.vouchers) await this.saveVoucherToDB(v);
                        for (const t of this.state.transactions) await this.saveTransactionToDB({ ...t, synced: true });

                        // Phase 2.7.1: Ensure branch_inventory migration & projection stay active after initial sync
                        if (typeof db.runBranchInventoryMigration === 'function') {
                            try {
                                await db.runBranchInventoryMigration();
                            } catch (migErr) {
                                console.warn('Post-initial-sync branch migration warning:', migErr?.message || migErr);
                            }
                        }
                        if (typeof db.getBranchInventory === 'function') {
                            const activeBranchId = this.getActiveBranchId();
                            const syncedInv = await db.getBranchInventory();
                            this.state.branchInventory = syncedInv;
                            this.state.products = this.applyBranchInventoryOverlay(this.state.products, syncedInv, activeBranchId);
                        }
                        
                        this.updateAppIdentity();
                        this.updateTerminalUI();
                        if (!silent) this.showToast('Data Spreadsheet berhasil disinkronisasi', 'success');
                        this.filterProducts();
                        this.renderCategories();
                        this.renderHistory();
                        if (this.state.currentMode === 'admin') {
                            const active = document.querySelector('.admin-nav-item.active');
                            if (active) {
                                this.switchAdminTab(active.id.replace('tab-btn-', ''));
                            }
                        }
                    }
                } catch (e) {
                    syncFailed = true;
                    console.warn("Initial sync deferred:", e?.message || e);
                    if (!silent) {
                        this.showToast(
                            isTransientSyncError(e) ? 'Gagal terhubung ke server, menggunakan data lokal' : 'Gagal sinkronisasi awal',
                            'error'
                        );
                    }
                } finally {
                    this._isInitialSyncing = false;
                    if (!silent) this.setLoading(false);
                    this.updateStatus(syncFailed ? 'error' : (this.isOnline ? 'online' : 'offline'));
                }
            },
            
            async selectBranch(branchIdentifier, branchNameOpt) {
                const targetKey = String(branchIdentifier || '').trim();
                const targetStore = this.state.stores.find(s =>
                    s.id === targetKey ||
                    s.branch_id === targetKey ||
                    String(s.name || '').trim() === targetKey ||
                    (branchNameOpt && String(s.name || '').trim() === String(branchNameOpt).trim())
                );
                const resolvedBranchName = targetStore ? targetStore.name : (branchNameOpt || branchIdentifier);
                const resolvedStoreId = targetStore ? (targetStore.branch_id || targetStore.id) : (this.getActiveBranchId(targetKey) || null);

                document.getElementById('modal-branch')?.classList.add('hidden');
                this.setLoading(true, `Menyimpan data cabang sebelumnya...`);

                let syncedLatestCount = 0;
                let syncTimedOut = false;

                try {
                    // 1. Simpan data cabang lama sebelum pindah
                    await this.saveToIndexedDB();

                    // 2. Ganti Cabang & Sinkronkan Sesi Cabang secara persisten (agar loadFromIndexedDB tidak menimpa kembali ke cabang lama)
                    this.state.currentBranch = resolvedBranchName;
                    this.state.historyPage = 1;

                    if (targetStore) {
                        this.state.terminalId = (targetStore.terminalId || 'K01').toUpperCase();
                        this.state.cashierName = targetStore.cashierName || targetStore.name;
                        if (this.state.isKasirAuthenticated) {
                            const activeMode = this.state.currentMode === 'admin' ? 'admin' : 'kasir';
                            const updatedSession = {
                                storeId: resolvedStoreId,
                                branch: targetStore.name,
                                username: targetStore.username || 'pusat',
                                terminalId: this.state.terminalId,
                                cashierName: this.state.cashierName,
                                mode: activeMode,
                                loggedInAt: this.state.kasirSession?.loggedInAt || new Date().toISOString()
                            };
                            this.state.kasirSession = updatedSession;
                            await this.persistActiveSession(updatedSession, activeMode);
                        }
                    }
                    await this.saveToIndexedDB();

                    // 3. Jika online, beri waktu sinkronisasi menarik transaksi & stok berjalan cabang tujuan sebelum tampil
                    const pullTimeoutMs = 8000;
                    const runWithTimeout = async (promise) => {
                        let timerId = null;
                        try {
                            return await Promise.race([
                                promise,
                                new Promise((resolve) => {
                                    timerId = setTimeout(() => {
                                        syncTimedOut = true;
                                        resolve({ ok: false, timedOut: true });
                                    }, pullTimeoutMs);
                                })
                            ]);
                        } finally {
                            if (timerId !== null) clearTimeout(timerId);
                        }
                    };

                    if (this.isDeviceOnline()) {
                        this.setLoading(true, `Mengambil transaksi & stok terbaru cabang ${resolvedBranchName}...`);
                        if (API_URL) {
                            if (this.state.isInitialSyncComplete) {
                                await runWithTimeout(this.performIncrementalSync(true));
                            } else {
                                await runWithTimeout(this.performInitialSync(true));
                            }
                        } else if (typeof googleDriveBridge.pullLatestForBranch === 'function') {
                            const pullRole = (this.state.currentMode === 'admin' || this._hasVerifiedAdminPin) ? 'admin' : 'cashier';
                            const pullRes = await runWithTimeout(
                                googleDriveBridge.pullLatestForBranch({
                                    branchId: resolvedStoreId,
                                    role: pullRole
                                })
                            );
                            if (pullRes && pullRes.merged) {
                                syncedLatestCount = Number(pullRes.mergedTransactions || 0);
                            }
                        }
                    }

                    // 4. Muat data cabang baru yang sudah tersinkron & perbarui UI
                    this.setLoading(true, `Memuat data cabang ${resolvedBranchName}...`);
                    await this.loadFromIndexedDB();

                    this.updateTerminalUI();
                    this.updateCartUI();
                    this.filterProducts();
                    this.renderCategories();
                    this.renderShiftUI();
                    this.renderHistory();
                    if (this.state.currentMode === 'admin') {
                        const active = document.querySelector('.admin-nav-item.active');
                        if (active) {
                            this.switchAdminTab(active.id.replace('tab-btn-', ''), { fromBack: true });
                        }
                    }
                    broadcastStateChange('branch_switched', { branchId: resolvedStoreId, branch: resolvedBranchName });

                    if (syncedLatestCount > 0) {
                        this.showToast(`Cabang diubah ke: ${resolvedBranchName} (+${syncedLatestCount} transaksi terbaru dimuat)`, 'success');
                    } else if (syncTimedOut) {
                        this.showToast(`Cabang diubah ke: ${resolvedBranchName} (memakai data lokal terbaru)`, 'info');
                    } else {
                        this.showToast(`Cabang diubah ke: ${resolvedBranchName}`, 'success');
                    }
                } finally {
                    this._hasVerifiedAdminPin = false;
                    this.setLoading(false);
                }
            },
            
          async performIncrementalSync(silent = false) {
    // 1. CEK URL (Prioritas Utama)
    if (!API_URL) {
        // Tampilkan warning hanya jika user menekan tombol (tidak silent) 
        // DAN sync awal belum pernah berhasil.
        if (!silent && !this.state.isInitialSyncComplete) { 
            this.showToast('Backend belum dikonfigurasi. Silakan ke menu Admin > Storage.', 'warning');
        }
        return;
    }

    // 2. CEK KONEKSI & STATUS SYNC AWAL
    if (!this.isOnline || !this.state.isInitialSyncComplete) {
        if (!silent) this.showToast('Sedang offline atau sync awal belum selesai', 'info');
        return;
    }

    if (this._isIncrementalSyncing) {
        return;
    }

    if (silent && this._nextAutoSyncAt && Date.now() < this._nextAutoSyncAt) {
        return;
    }
    if (!silent) {
        this._nextAutoSyncAt = 0;
    }

    const preferredRole = this.state.currentMode === 'admin' ? 'admin' : 'cashier';
    const authMeta = getSessionAuthMeta(preferredRole);
    if (!authMeta.sessionToken) {
        if (!silent) this.showToast('Sesi server belum aktif. Login ulang saat online untuk sinkronisasi.', 'info');
        return;
    }

    this._isIncrementalSyncing = true;
    let syncFailed = false;
    
    // 3. MULAI PROSES SYNC (Jika kondisi di atas aman)
    if (!silent) {
        this.setLoading(true, "Sinkronisasi perubahan...");
        this.updateStatus('syncing');
    }
                
                try {
                    // 1. Kirim data yang dibuat offline
                    const uploadOutcome = await this.uploadPendingData({ silent });
                    if (uploadOutcome && (uploadOutcome.networkError || uploadOutcome.authError)) {
                        syncFailed = true;
                        this._syncFailureCount = (this._syncFailureCount || 0) + 1;
                        const backoffMs = typeof posLogic.computeSyncBackoffMs === 'function'
                            ? posLogic.computeSyncBackoffMs(this._syncFailureCount)
                            : 30000;
                        this._nextAutoSyncAt = Date.now() + backoffMs;
                        if (!silent && uploadOutcome.networkError) {
                            this.showToast('Gagal terhubung ke server, mencoba lagi nanti', 'error');
                        }
                        return;
                    }
                    
                    // 2. Download perubahan dari server
                    const response = await fetchWithTimeout(API_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                        body: JSON.stringify({ 
                            action: 'getChanges',
                            sessionToken: authMeta.sessionToken,
                            payload: { 
                                branch: this.state.currentBranch,
                                storeId: this.state.kasirSession?.storeId || undefined,
                                terminalId: this.state.terminalId,
                                cashier: this.state.cashierName,
                                deviceId: authMeta.deviceId,
                                sessionToken: authMeta.sessionToken,
                                timestamps: this.state.lastSyncTimestamps
                            } 
                        })
                    });
                    
                    const result = await parseAppsScriptResponse(response);
                    if (!result || !result.success) {
                        if (isAuthRejection(result?.code)) {
                            handleAuthFailureResult(result, authMeta.role);
                        }
                        const err = new Error((result && result.message) || 'Gagal sinkronisasi perubahan');
                        err.isTransient = Boolean(result && result.isNetworkOrGatewayError);
                        err.authCode = result && result.code;
                        throw err;
                    }

                    this._syncFailureCount = 0;
                    this._nextAutoSyncAt = 0;
                    
                    if (result.success && result.data) {
                        let updateCount = 0;
                        const isFullSnapshot = result.data.fullSnapshot === true;
                        
                        // --- FUNGSI PROSES DATA YANG SUDAH DIPERBAIKI ---
                        const processChanges = async (type, dataKey, mergeFn) => {
                            let changesToProcess = [];
                            let newTimestamp = Date.now(); // Default timestamp

                            // KASUS A: Format Delta (Ada properti .changes)
                            if (result.data[type] && result.data[type].changes) {
                                changesToProcess = result.data[type].changes;
                                newTimestamp = result.data[type].lastUpdate;
                            } 
                            // KASUS B: Format Array Polos (Snapshot dari Spreadsheet)
                            else if (Array.isArray(result.data[type])) {
                                changesToProcess = result.data[type].map(item => ({
                                    action: item.deleted ? 'delete' : 'update',
                                    id: item.id,
                                    data: item
                                }));
                            }

                            if (changesToProcess.length > 0 || (isFullSnapshot && Array.isArray(result.data[type]))) {
                                updateCount += changesToProcess.length;
                                await mergeFn(changesToProcess, result.data[type]);
                                this.state.lastSyncTimestamps[dataKey] = newTimestamp;
                            }
                        };
                        
                        // Merge products (Spreadsheet sebagai data mutlak, tetap menghormati antrian lokal belum terkirim & mencegah double cancel restore)
                        const rawServerTxs = Array.isArray(result.data.transactions)
                            ? result.data.transactions
                            : (result.data.transactions && Array.isArray(result.data.transactions.changes)
                                ? result.data.transactions.changes.map(c => c && c.data).filter(Boolean)
                                : []);
                        await processChanges('products', 'products', async (changes, rawList) => {
                            if (isFullSnapshot && Array.isArray(rawList) && typeof posLogic.reconcileAuthoritativeProducts === 'function') {
                                const pendingOps = await db.getAll('pending_uploads');
                                const nextProducts = posLogic.reconcileAuthoritativeProducts(this.state.products, rawList, {
                                    fullSnapshot: true,
                                    pendingOps,
                                    serverTransactions: rawServerTxs
                                });
                                const nextIds = new Set(nextProducts.map(p => String(p.id)));
                                for (const oldP of this.state.products) {
                                    if (!nextIds.has(String(oldP.id))) {
                                        await this.deleteProductFromDB(oldP.id);
                                    }
                                }
                                this.state.products = nextProducts;
                                for (const p of this.state.products) {
                                    await this.saveProductToDB(p);
                                }
                                // Phase 2.7: Reconcile branch_inventory strictly for the active branch (never mutates other branches)
                                if (typeof posLogic.reconcileBranchInventory === 'function' && typeof db.getBranchInventory === 'function') {
                                    const activeBranchId = this.getActiveBranchId();
                                    const currentInv = await db.getBranchInventory();
                                    const reconciledInv = posLogic.reconcileBranchInventory(currentInv, rawList, activeBranchId, {
                                        pendingOps,
                                        serverTransactions: rawServerTxs
                                    });
                                    for (const row of reconciledInv) {
                                        if (String(row.branch_id) === String(activeBranchId)) {
                                            await db.put('branch_inventory', row);
                                        }
                                    }
                                    this.state.branchInventory = reconciledInv;
                                    this.state.products = this.applyBranchInventoryOverlay(this.state.products, reconciledInv, activeBranchId);
                                }
                            } else {
                                for (const change of changes) {
                                    if (change.action === 'delete') {
                                        const idx = this.state.products.findIndex(p => p.id === change.id);
                                        if (idx > -1) {
                                            this.state.products.splice(idx, 1);
                                            await this.deleteProductFromDB(change.id);
                                        }
                                    } else {
                                        const idx = this.state.products.findIndex(p => p.id === change.id);
                                        if (idx > -1) {
                                            this.state.products[idx] = change.data;
                                        } else {
                                            this.state.products.push(change.data);
                                        }
                                        await this.saveProductToDB(change.data);
                                    }
                                }
                            }
                        });
                        
                        // Merge customers
                        await processChanges('customers', 'customers', async (changes) => {
                            for (const change of changes) {
                                if (change.action === 'delete') {
                                    const idx = this.state.customers.findIndex(c => c.id === change.id);
                                    if (idx > -1) {
                                        this.state.customers.splice(idx, 1);
                                        await this.deleteCustomerFromDB(change.id);
                                    }
                                } else {
                                    const idx = this.state.customers.findIndex(c => c.id === change.id);
                                    if (idx > -1) {
                                        this.state.customers[idx] = change.data;
                                    } else {
                                        this.state.customers.push(change.data);
                                    }
                                    await this.saveCustomerToDB(change.data);
                                }
                            }
                        });
                        
                        // Merge vouchers
                        await processChanges('vouchers', 'vouchers', async (changes) => {
                            for (const change of changes) {
                                if (change.action === 'delete') {
                                    const idx = this.state.vouchers.findIndex(v => v.id === change.id);
                                    if (idx > -1) {
                                        this.state.vouchers.splice(idx, 1);
                                        await this.deleteVoucherFromDB(change.id);
                                    }
                                } else {
                                    const idx = this.state.vouchers.findIndex(v => v.id === change.id);
                                    if (idx > -1) {
                                        this.state.vouchers[idx] = change.data;
                                    } else {
                                        this.state.vouchers.push(change.data);
                                    }
                                    await this.saveVoucherToDB(change.data);
                                }
                            }
                        });
                        
                        // Merge stores (pertahankan verifier offline lokal hanya untuk cabang aktif)
                        await processChanges('stores', 'stores', async (changes, rawList) => {
                            const authStoreId = this.state.kasirSession?.storeId || null;
                            if (isFullSnapshot && Array.isArray(rawList)) {
                                const rawActive = rawList.filter(s => s && s.id && !s.deleted);
                                const activeStores = typeof authClient.mergeSanitizedStoresPreservingVerifier === 'function'
                                    ? authClient.mergeSanitizedStoresPreservingVerifier(this.state.stores, rawActive, authStoreId)
                                    : rawActive;
                                if (activeStores.length > 0) {
                                    const activeIds = new Set(activeStores.map(s => s.id));
                                    for (const oldS of this.state.stores) {
                                        if (!activeIds.has(oldS.id)) {
                                            await this.deleteStoreFromDB(oldS.id);
                                        }
                                    }
                                    activeStores.sort((a, b) => {
                                        const aPusat = a.id === 'store_pusat' || String(a.name || '').toLowerCase() === 'pusat';
                                        const bPusat = b.id === 'store_pusat' || String(b.name || '').toLowerCase() === 'pusat';
                                        if (aPusat && !bPusat) return -1;
                                        if (!aPusat && bPusat) return 1;
                                        return String(a.id || '').localeCompare(String(b.id || ''));
                                    });
                                    this.state.stores = activeStores;
                                    for (const s of activeStores) await this.saveStoreToDB(s);
                                }
                            } else {
                                for (const change of changes) {
                                    if (change.action === 'delete') {
                                        const idx = this.state.stores.findIndex(s => s.id === change.id);
                                        if (idx > -1) {
                                            this.state.stores.splice(idx, 1);
                                            await this.deleteStoreFromDB(change.id);
                                        }
                                    } else {
                                        const mergedList = typeof authClient.mergeSanitizedStoresPreservingVerifier === 'function'
                                            ? authClient.mergeSanitizedStoresPreservingVerifier(this.state.stores, [change.data], authStoreId)
                                            : [change.data];
                                        const safeStore = mergedList[0] || change.data;
                                        const idx = this.state.stores.findIndex(s => s.id === change.id);
                                        if (idx > -1) {
                                            this.state.stores[idx] = safeStore;
                                        } else {
                                            this.state.stores.push(safeStore);
                                        }
                                        await this.saveStoreToDB(safeStore);
                                    }
                                }
                            }
                            if (this.state.isKasirAuthenticated && this.state.kasirSession) {
                                const myStore = this.state.stores.find(s => s.id === this.state.kasirSession.storeId || s.username === this.state.kasirSession.username);
                                if (myStore) {
                                    this.state.currentBranch = myStore.name;
                                    this.state.terminalId = (myStore.terminalId || this.state.terminalId || 'K01').toUpperCase();
                                    this.state.cashierName = myStore.cashierName || myStore.name;
                                    this.updateTerminalUI();
                                }
                            }
                        });
                        
                        // Merge transactions (jangan menimpa transaksi lokal yang masih punya operasi batal/update belum terkirim)
                        await processChanges('transactions', 'transactions', async (changes) => {
                            const pendingNow = await db.getAll('pending_uploads');
                            const pendingTxIds = new Set(
                                pendingNow
                                    .filter(op => op && op.type === 'transaction' && (op.data?.id || op.id))
                                    .map(op => String(op.data?.id || op.id))
                            );
                            for (const change of changes) {
                                if (pendingTxIds.has(String(change.id))) continue;
                                const idx = this.state.transactions.findIndex(t => t.id === change.id);
                                const syncedTx = { ...change.data, synced: true };
                                if (idx > -1) {
                                    this.state.transactions[idx] = syncedTx;
                                } else {
                                    this.state.transactions.push(syncedTx);
                                }
                                await this.saveTransactionToDB(syncedTx);
                            }
                        });
                        
                        // Update settings lengkap (snake_case & camelCase)
                        if (result.data.settings) {
                            let s = result.data.settings;
                            if (s.data) s = s.data;

                            if (s.store_name || s.storeName) this.state.storeName = s.store_name || s.storeName;
                            if (s.store_address || s.storeAddress) this.state.storeAddress = s.store_address || s.storeAddress;
                            if (s.bank_account || s.bankAccount) this.state.bankAccount = s.bank_account || s.bankAccount;
                            
                            if (s.defaultTax !== undefined) this.state.defaultTax = parseFloat(s.defaultTax) || 0;
                            if (s.default_tax !== undefined) this.state.defaultTax = parseFloat(s.default_tax) || 0;
                            if (s.tax_rate !== undefined) this.state.defaultTax = parseFloat(s.tax_rate) || 0;
                            if (s.defaultService !== undefined) this.state.defaultService = parseFloat(s.defaultService) || 0;
                            if (s.default_service !== undefined) this.state.defaultService = parseFloat(s.default_service) || 0;
                            if (s.service_rate !== undefined) this.state.defaultService = parseFloat(s.service_rate) || 0;

                            if (s.app_logo || s.appLogo) {
                                this.state.appLogo = s.app_logo || s.appLogo;
                                localStorage.setItem('appLogo', this.state.appLogo);
                            }
                            if (s.qris_image || s.qrisImage) {
                                this.state.qrisImage = s.qris_image || s.qrisImage;
                                localStorage.setItem('qrisImage', this.state.qrisImage);
                            }
                            
                            const rawRcpt = s.receipt_config || s.receiptConfig;
                            if (rawRcpt) {
                                try {
                                    const config = typeof rawRcpt === 'string' ? JSON.parse(rawRcpt) : rawRcpt;
                                    this.state.receiptConfig = {
                                        ...this.state.receiptConfig,
                                        ...config
                                    };
                                } catch (e) {
                                    console.warn("Gagal parse receipt_config", e);
                                }
                            }

                            // Phase 2.6: Jangan pernah menyimpan admin_pin plaintext di localStorage
                            purgeLegacyPlaintext();

                            const rawCats = s.product_categories || s.productCategories;
                            if (rawCats !== undefined && rawCats !== null && rawCats !== '') {
                                const parsedCats = typeof posLogic.parseStoredCategories === 'function'
                                    ? posLogic.parseStoredCategories(rawCats)
                                    : [];
                                if (parsedCats.length > 0) {
                                    this.state.customCategories = parsedCats;
                                }
                            }

                            this.state.lastSyncTimestamps.settings = Date.now();
                            await this.saveToIndexedDB();
                            this.updateAppIdentity();
                        }
                        
                        // Update categories
                        this.refreshCategoriesState(false);
                        
                        await this.saveToIndexedDB();
                        
                        if (!silent) {
                            if (updateCount > 0) {
                                this.showToast(`${updateCount} data diperbarui`);
                            } else {
                                this.showToast('Data sudah terbarui');
                            }
                        }
                        
                        // Refresh UI
                        this.filterProducts();
                        this.renderCategories();
                        if (this.state.currentMode === 'admin') {
                            const active = document.querySelector('.admin-nav-item.active');
                            if(active) {
                                const tab = active.id.replace('tab-btn-', '');
                                this.switchAdminTab(tab);
                            }
                        }
                    }
                } catch (e) {
                    syncFailed = true;
                    this._syncFailureCount = (this._syncFailureCount || 0) + 1;
                    const backoffMs = typeof posLogic.computeSyncBackoffMs === 'function'
                        ? posLogic.computeSyncBackoffMs(this._syncFailureCount)
                        : 30000;
                    this._nextAutoSyncAt = Date.now() + backoffMs;
                    console.warn("Incremental sync deferred:", e?.message || e);
                    if (!silent) {
                        this.showToast(
                            isTransientSyncError(e)
                                ? 'Koneksi ke server terputus, mencoba lagi nanti'
                                : ('Gagal sinkronisasi: ' + (e?.message || 'Error')),
                            'error'
                        );
                    }
                } finally {
                    this._isIncrementalSyncing = false;
                    if (!silent) {
                        this.setLoading(false);
                    }
                    this.updateStatus(syncFailed ? 'error' : (this.isOnline ? 'online' : 'offline'));
                }
            },
            
async uploadPendingData(options = {}) {
    const silent = Boolean(options && options.silent);
    if (!this.isOnline || this.state.isUploading) return { ok: true, skipped: true };
    if (!API_URL) {
        return await this.syncWithGoogleDrive({ silent });
    }

    return await withExclusiveLock(async () => {
        if (!this.isOnline || !API_URL || this.state.isUploading) return { ok: true, skipped: true };

        const allPending = await db.getAll('pending_uploads');
        allPending.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        if (allPending.length === 0) {
            this.state.pendingUploads = [];
            this.updatePendingCount();
            return { ok: true };
        }

        const preferredRole = this.state.currentMode === 'admin' ? 'admin' : 'cashier';
        const authMeta = getSessionAuthMeta(preferredRole);
        if (!authMeta.sessionToken) {
            if (!silent) {
                this.showToast('Data antrian aman di lokal. Login ulang saat online untuk mengirim ke server.', 'warning');
            }
            return { ok: false, authError: true };
        }

        this.state.isUploading = true;
        this.updateStatus('syncing');

        const chunk = allPending.slice(0, BATCH_SIZE);

        try {
            const response = await fetchWithTimeout(API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({
                    action: 'uploadPending',
                    sessionToken: authMeta.sessionToken,
                    payload: {
                        branch: this.state.currentBranch,
                        storeId: this.state.kasirSession?.storeId || undefined,
                        terminalId: this.state.terminalId,
                        cashier: this.state.cashierName,
                        deviceId: authMeta.deviceId,
                        sessionToken: authMeta.sessionToken,
                        operations: chunk,
                        data: chunk
                    }
                })
            }, 12000);

            const result = await parseAppsScriptResponse(response);

            if (result.success) {
                const processedSet = new Set(
                    (result.data && result.data.processedOpIds) ||
                    chunk.map(item => item.opId || item.id)
                );

                for (const item of chunk) {
                    if (item.id && (processedSet.has(item.opId) || processedSet.has(item.id) || !result.data?.processedOpIds)) {
                        await db.delete('pending_uploads', item.id);
                    }
                }

                this.state.pendingUploads = await db.getAll('pending_uploads');
                const remaining = this.state.pendingUploads.length;

                // Spreadsheet sebagai data mutlak: rekonsiliasi stok & produk langsung dari respon server
                if (result.data && Array.isArray(result.data.products) && typeof posLogic.reconcileAuthoritativeProducts === 'function') {
                    this.state.products = posLogic.reconcileAuthoritativeProducts(this.state.products, result.data.products, {
                        fullSnapshot: result.data.fullSnapshot !== false,
                        pendingOps: this.state.pendingUploads
                    });
                    for (const p of this.state.products) {
                        await this.saveProductToDB(p);
                    }
                    if (typeof posLogic.reconcileBranchInventory === 'function' && typeof db.getBranchInventory === 'function') {
                        const activeBranchId = this.getActiveBranchId();
                        const currentInv = await db.getBranchInventory();
                        const reconciledInv = posLogic.reconcileBranchInventory(currentInv, result.data.products, activeBranchId, {
                            pendingOps: this.state.pendingUploads
                        });
                        for (const row of reconciledInv) {
                            if (String(row.branch_id) === String(activeBranchId)) {
                                await db.put('branch_inventory', row);
                            }
                        }
                        this.state.branchInventory = reconciledInv;
                        this.state.products = this.applyBranchInventoryOverlay(this.state.products, reconciledInv, activeBranchId);
                    }
                    this.filterProducts();
                }

                const serverConflicts = (result.data && result.data.conflicts) || result.conflicts || [];
                if (Array.isArray(serverConflicts) && serverConflicts.length > 0) {
                    const c = serverConflicts[0];
                    this.showToast(`Stok "${c.productName}" disesuaikan mengikuti data Spreadsheet (sisa ${c.availableStock})`, 'warning');
                }

                this.state.isUploading = false;

                if (remaining > 0) {
                    this.updatePendingCount();
                    setTimeout(() => this.uploadPendingData({ silent }), 400);
                } else {
                    this.state.transactions.forEach(t => {
                        if (!t.synced) t.synced = true;
                    });
                    for (const t of this.state.transactions) {
                        await db.put('transactions', t);
                    }
                    this.renderHistory();
                    this.updatePendingCount();
                    this.updateStatus('online');
                    broadcastStateChange('pending_uploaded');
                    if (!serverConflicts || serverConflicts.length === 0) {
                        this.showToast('Semua data berhasil disinkronkan!', 'success');
                    }
                }
                return { ok: true };
            } else {
                const isNetErr = Boolean(result && result.isNetworkOrGatewayError);
                const isAuthErr = isAuthRejection(result?.code);
                if (isAuthErr) {
                    handleAuthFailureResult(result, authMeta.role);
                }
                console.warn("Server menolak / gagal batch:", result.message);
                if (!silent) {
                    this.showToast(
                        isAuthErr
                            ? (result.message || 'Sesi kedaluwarsa. Data tetap aman di lokal, silakan login ulang.')
                            : ('Gagal upload sebagian: ' + (result.message || 'Unknown')),
                        'warning'
                    );
                }
                this.state.isUploading = false;
                if (isNetErr) this.updateStatus('error');
                return { ok: false, networkError: isNetErr, authError: isAuthErr };
            }
        } catch (error) {
            this.state.isUploading = false;
            const isTransient = isTransientSyncError(error);
            if (error && error.name === 'AbortError') {
                console.warn("Upload timeout");
                this.updateStatus('error');
            } else {
                console.warn("Pending batch upload deferred:", error?.message || error);
                if (!silent && !document.querySelector('.toast-glass-dark')) {
                    this.showToast('Gagal terhubung ke server', 'error');
                }
                this.updateStatus('error');
            }
            return { ok: false, networkError: isTransient };
        }
    });
},
            
            isDeviceOnline() {
                const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
                this.isOnline = online;
                return online;
            },

            async pullLatestBranchStockFromDrive({ reloadUi = true, timeoutMs = 4500 } = {}) {
                if (API_URL || !this.isDeviceOnline() || this._isDrivePulling || this._isDriveSyncing) {
                    return { ok: false, merged: false };
                }
                if (typeof googleDriveBridge.pullLatestForBranch !== 'function') {
                    return { ok: false, merged: false };
                }
                const branchId = this.getActiveBranchId();
                if (!branchId) {
                    return { ok: false, merged: false };
                }
                this._isDrivePulling = true;
                try {
                    const pullPromise = googleDriveBridge.pullLatestForBranch({
                        branchId,
                        role: this.state.currentMode === 'admin' ? 'admin' : 'cashier'
                    });
                    const res = await Promise.race([
                        pullPromise,
                        new Promise((resolve) => setTimeout(() => resolve({ ok: false, merged: false, skippedReason: 'TIMEOUT' }), timeoutMs))
                    ]);
                    if (res?.ok && res?.merged) {
                        await this.onDriveSyncCompleted({
                            ok: true,
                            mergedRemote: true,
                            pulledTransactions: Number(res.mergedTransactions || 0),
                            pulledInventory: Number(res.mergedInventory || 0),
                        });
                        if (reloadUi && this.state.currentMode === 'admin' && this.state.adminTab === 'products') {
                            this.renderProductsAdmin();
                        }
                    }
                    return res;
                } catch {
                    return { ok: false, merged: false };
                } finally {
                    this._isDrivePulling = false;
                }
            },

            hasUnsyncedDriveData() {
                const pendingCount = Array.isArray(this.state.pendingUploads) ? this.state.pendingUploads.length : 0;
                const unsyncedTxCount = Array.isArray(this.state.transactions)
                    ? this.state.transactions.filter(t => t && !t.synced).length
                    : 0;
                const unsyncedAllTxCount = Array.isArray(this.state.allTransactions)
                    ? this.state.allTransactions.filter(t => t && !t.synced).length
                    : 0;
                return pendingCount > 0 || unsyncedTxCount > 0 || unsyncedAllTxCount > 0 || Boolean(this._driveFullBackupPending);
            },

            paginateArray(items, requestedPage = 1, pageSize = 20) {
                const list = Array.isArray(items) ? items : [];
                if (typeof posLogic.paginateItems === 'function') {
                    return posLogic.paginateItems(list, requestedPage, pageSize);
                }
                const safeSize = Math.max(1, Math.floor(pageSize));
                const totalItems = list.length;
                const totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
                const page = Math.min(totalPages, Math.max(1, Math.floor(requestedPage || 1)));
                const start = (page - 1) * safeSize;
                const slice = list.slice(start, start + safeSize);
                return {
                    items: slice,
                    page,
                    pageSize: safeSize,
                    totalItems,
                    totalPages,
                    startIndex: totalItems === 0 ? 0 : start + 1,
                    endIndex: Math.min(totalItems, start + slice.length)
                };
            },

            renderPaginationBar(meta, onPageExpr) {
                if (!meta || meta.totalItems === 0) return '';
                if (meta.totalPages <= 1) {
                    return `<div class="px-4 py-3 border-t border-gray-100 bg-gray-50/70 flex items-center justify-between text-xs text-gray-500"><span>Menampilkan ${meta.startIndex}-${meta.endIndex} dari ${meta.totalItems} data</span></div>`;
                }
                const prevPage = Math.max(1, meta.page - 1);
                const nextPage = Math.min(meta.totalPages, meta.page + 1);
                return `
                    <div class="px-4 py-3 border-t border-gray-100 bg-gray-50/70 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span class="text-gray-500 font-medium">Menampilkan ${meta.startIndex}-${meta.endIndex} dari ${meta.totalItems} data</span>
                        <div class="flex items-center gap-1.5">
                            <button type="button" onclick="${onPageExpr}(${prevPage})" ${meta.page <= 1 ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition">Sebelumnya</button>
                            <span class="px-2.5 py-1.5 font-bold text-gray-700">Hal ${meta.page} / ${meta.totalPages}</span>
                            <button type="button" onclick="${onPageExpr}(${nextPage})" ${meta.page >= meta.totalPages ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition">Berikutnya</button>
                        </div>
                    </div>`;
            },

            async readPersistedActiveSession() {
                const sources = [];
                try {
                    const row = await db.get('settings', 'nusapos_active_session_v1');
                    if (row && row.value && typeof row.value === 'object') {
                        sources.push(row.value);
                    }
                } catch {}
                try {
                    const rawLocal = localStorage.getItem('nusapos_kasir_session_v1');
                    if (rawLocal) sources.push(JSON.parse(rawLocal));
                } catch {}
                try {
                    const rawSess = sessionStorage.getItem('nusapos_kasir_session');
                    if (rawSess) sources.push(JSON.parse(rawSess));
                } catch {}
                return sources.find(s => s && (s.storeId || s.username)) || null;
            },

            async persistActiveSession(sessionObj, modeOverride, options = {}) {
                if (!sessionObj) return;
                const safePayload = {
                    storeId: sessionObj.storeId,
                    branch: sessionObj.branch,
                    username: sessionObj.username,
                    terminalId: sessionObj.terminalId,
                    cashierName: sessionObj.cashierName,
                    mode: modeOverride || (this.state.currentMode === 'admin' ? 'admin' : 'kasir'),
                    adminTab: (this.state.activeAdminTab || sessionObj.adminTab || 'dashboard'),
                    loggedInAt: sessionObj.loggedInAt || new Date().toISOString()
                };
                try {
                    sessionStorage.setItem('nusapos_kasir_session', JSON.stringify(safePayload));
                } catch {}
                try {
                    localStorage.setItem('nusapos_kasir_session_v1', JSON.stringify(safePayload));
                } catch {}
                if (!options.skipDbWrite) {
                    try {
                        await db.put('settings', { key: 'nusapos_active_session_v1', value: safePayload });
                    } catch {}
                }
            },

            async clearPersistedActiveSession() {
                try {
                    sessionStorage.removeItem('nusapos_kasir_session');
                } catch {}
                try {
                    localStorage.removeItem('nusapos_kasir_session_v1');
                } catch {}
                try {
                    await db.delete('settings', 'nusapos_active_session_v1');
                } catch {}
            },

            async addToPendingUploads(data, options = {}) {
                const safeData = typeof authClient.sanitizePendingOperation === 'function'
                    ? authClient.sanitizePendingOperation(data)
                    : { ...data };
                const opId = safeData.opId || this.generateId('OP');
                if (!safeData.id) {
                    safeData.id = opId;
                }
                safeData.opId = opId;
                safeData.idempotencyKey = opId;
                safeData.terminalId = safeData.terminalId || this.state.terminalId || 'K01';
                safeData.cashier = safeData.cashier || this.state.cashierName || 'Kasir';
                safeData.createdAt = safeData.createdAt || Date.now();
                const resolvedBranchId = this.getActiveBranchId(
                    safeData.branch_id || safeData.storeId || safeData.data?.branch_id || safeData.data?.storeId
                );
                if (!safeData.branch_id && safeData.type !== 'setting' && safeData.type !== 'settings') {
                    safeData.branch_id = resolvedBranchId;
                }
                if (!safeData.storeId && safeData.branch_id) {
                    safeData.storeId = safeData.branch_id;
                }
                if (!safeData.branch) {
                    safeData.branch = this.state.currentBranch || 'Pusat';
                }

                try {
                    await db.put('pending_uploads', safeData);
                    this.state.pendingUploads = await db.getAll('pending_uploads');
                    this.updatePendingCount();
                    
                    if (!options.deferUpload && this.isDeviceOnline()) {
                        if (API_URL) {
                            this.uploadPendingData();
                        } else if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                            googleDriveBridge.scheduleDriveSync();
                        }
                    }
                    return true;
                } catch (error) {
                    console.error("Gagal simpan pending upload:", error);
                    return false;
                }
            }, 
            
            // ==========================================
            // EXISTING METHODS (MINOR UPDATES)
            // ==========================================
            
            setupOfflineDetection() {
                window.addEventListener('online', async () => {
                    this.isOnline = true;
                    this._syncFailureCount = 0;
                    this._nextAutoSyncAt = 0;
                    document.getElementById('offline-indicator').style.display = 'none';
                    this.updateNetworkStatus(true);
                    this.updateStatus('online');
                    
                    // Beri jeda singkat agar stack jaringan HP/WebView stabil sebelum sync
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    if (!this.isDeviceOnline()) return;

                    if (API_URL) {
                        if (this.state.isInitialSyncComplete) {
                            await this.performIncrementalSync(true);
                            await this.uploadPendingData({ silent: true });
                        } else {
                            await this.performInitialSync(true);
                        }
                    } else if (this.hasUnsyncedDriveData()) {
                        await this.uploadPendingData({ silent: true });
                    }
                });

                window.addEventListener('offline', () => {
                    this.isOnline = false;
                    document.getElementById('offline-indicator').style.display = 'block';
                    this.updateNetworkStatus(false);
                    this.updateStatus('error');
                });

                // Initial check
                this.isOnline = navigator.onLine !== false;
                if (!this.isOnline) {
                    document.getElementById('offline-indicator').style.display = 'block';
                    this.updateStatus('error');
                    this.updateNetworkStatus(false);
                } else {
                    this.updateStatus('online');
                    this.updateNetworkStatus(true);
                }
            },

            updateStatus(status) {
                const ind = document.getElementById('status-indicator');
                const txt = document.getElementById('status-text');
                const syncTxt = document.getElementById('sync-text');
                const syncInd = document.getElementById('sync-indicator');
                
                if (status === 'syncing') {
                    if (ind) ind.className = "w-2.5 h-2.5 rounded-full bg-green-500 status-pulse";
                    if (txt) txt.innerText = "Syncing...";
                    if (syncTxt) syncTxt.innerText = "Sedang Sinkronisasi...";
                    if (syncInd) syncInd.className = "w-2 h-2 rounded-full bg-green-500 animate-ping";
                } else if (status === 'online') {
                    if (ind) ind.className = "w-2.5 h-2.5 rounded-full bg-green-500";
                    if (txt) txt.innerText = "Online";
                    if (syncTxt) syncTxt.innerText = this.isOnline ? "Auto Sync On" : "Sync Offline";
                    if (syncInd) syncInd.className = "w-2 h-2 rounded-full bg-green-500";
                } else {
                    if (ind) ind.className = "w-2.5 h-2.5 rounded-full bg-red-500";
                    if (txt) txt.innerText = "Offline";
                    if (syncTxt) syncTxt.innerText = "Gagal Sync";
                    if (syncInd) syncInd.className = "w-2 h-2 rounded-full bg-red-500";
                }
            },

            ensureBackNavState() {
                if (!this.state.backNavState) {
                    this.state.backNavState = typeof backNavigation.createInitialBackNavigationState === 'function'
                        ? backNavigation.createInitialBackNavigationState()
                        : { kasirStack: ['pos'], adminStack: ['dashboard'], lastExitAttemptMs: 0 };
                }
                return this.state.backNavState;
            },

            handleBackNavigation() {
                // 1. Close mobile admin sidebar drawer if open
                const adminSidebar = document.getElementById('admin-sidebar');
                if (window.innerWidth < 768 && adminSidebar && !adminSidebar.classList.contains('-translate-x-full')) {
                    this.closeAdminSidebar();
                    return 'handled';
                }

                // 2. Close topmost visible legacy modal (highest z-index first)
                const modalIds = [
                    'modal-label-preview',
                    'modal-scan-camera',
                    'modal-confirm',
                    'modal-bluetooth',
                    'maintenance-modal',
                    'modal-admin',
                    'modal-branch',
                    'modal-detail',
                    'modal-payment-detail-mobile',
                    'modal-split-qty',
                    'modal-quick-stock',
                    'modal-category-manager',
                    'modal-product-form',
                    'modal-store-form',
                    'modal-start-shift',
                    'modal-end-shift',
                    'modal-customer-form',
                    'modal-customer-detail',
                    'modal-customer-list',
                    'modal-cart-item',
                    'modal-save-bill',
                    'modal-payment',
                    'modal-billing'
                ];
                for (const id of modalIds) {
                    const el = document.getElementById(id);
                    if (el && !el.classList.contains('hidden')) {
                        if (id === 'modal-scan-camera' && typeof this.closeCameraScan === 'function') {
                            this.closeCameraScan();
                        } else if (id === 'modal-payment' && typeof this.closePaymentModal === 'function') {
                            this.closePaymentModal();
                        } else if (id === 'maintenance-modal' && typeof this.closeMaintenanceModal === 'function') {
                            this.closeMaintenanceModal();
                        } else {
                            el.classList.add('hidden');
                        }
                        return 'handled';
                    }
                }

                // 3. Navigate back to previous tab in history stack or double-back guard at root
                const navState = this.ensureBackNavState();
                const currentMode = this.state.currentMode === 'admin'
                    ? 'admin'
                    : (this.state.currentMode === 'kasir' ? 'kasir' : 'login');

                if (typeof backNavigation.resolveTabBackAction === 'function') {
                    const res = backNavigation.resolveTabBackAction(navState, {
                        mode: currentMode,
                        isKasirAuthenticated: Boolean(this.state.isKasirAuthenticated),
                        nowMs: Date.now(),
                        exitWindowMs: 2000
                    });
                    this.state.backNavState = res.nextState;

                    if (res.action === 'switch_tab') {
                        if (res.mode === 'admin') {
                            this.switchAdminTab(res.targetTab, { fromBack: true });
                        } else {
                            this.nav(res.targetTab, { fromBack: true });
                        }
                        return 'handled';
                    }
                    if (res.action === 'return_to_kasir') {
                        this.switchToKasirMode();
                        this.showToast('Kembali ke Mode Kasir', 'info');
                        return 'handled';
                    }
                    if (res.action === 'warn_exit_again') {
                        this.showToast('Tekan kembali sekali lagi untuk keluar', 'info');
                        return 'handled';
                    }
                    return 'exit';
                }

                return 'handled';
            },

            nav(viewName, options = {}) {
                if (!options.fromBack && typeof backNavigation.pushNavigationTab === 'function') {
                    this.state.backNavState = backNavigation.pushNavigationTab(this.ensureBackNavState(), 'kasir', viewName);
                }
                this.state.activeKasirTab = viewName;
                // 1. Sembunyikan semua halaman
                document.querySelectorAll('.view-section').forEach(el => el.classList.add('hidden'));
                
                // 2. Tampilkan halaman yang dipilih
                const viewEl = document.getElementById(`view-${viewName}`); 
                if (viewEl) viewEl.classList.remove('hidden');
                
                // 3. Reset warna tombol navigasi (jadi abu-abu)
                document.querySelectorAll('.nav-btn').forEach(btn => { 
                    btn.classList.remove('bg-blue-50', 'text-blue-600'); 
                    btn.classList.add('text-gray-400'); 
                });
                
                // 4. Highlight tombol yang aktif (jadi biru)
                const activeBtn = document.getElementById(`nav-${viewName}`); 
                if(activeBtn) { 
                    activeBtn.classList.add('bg-blue-50', 'text-blue-600'); 
                    activeBtn.classList.remove('text-gray-400'); 
                }
                
                // 5. Refresh data khusus halaman tertentu
                if(viewName === 'history') this.renderHistory();
                if(viewName === 'shift') this.renderShiftUI();
                if(viewName === 'settings') {
                    this.updateTerminalUI();
                    this.updatePwaButtonState();
                }
            },

            // --- BRANCH AUTH & MULTI-KASIR TERMINAL METHODS ---
            updateTerminalUI() {
                const badge = document.getElementById('sidebar-terminal-badge');
                if (badge) badge.innerText = this.state.terminalId || 'K01';
                const accBranch = document.getElementById('kasir-acc-branch');
                if (accBranch) accBranch.innerText = this.state.currentBranch || 'Pusat';
                const accUser = document.getElementById('kasir-acc-username');
                if (accUser) accUser.innerText = this.state.kasirSession?.username || '-';
                const accTerm = document.getElementById('kasir-acc-terminal');
                if (accTerm) accTerm.innerText = `${this.state.terminalId || 'K01'} • ${this.state.cashierName || 'Kasir'}`;
                const blackoutEl = document.getElementById('kasir-blackout-status');
                const blackoutBtn = document.getElementById('btn-set-primary-blackout');
                if (blackoutEl) {
                    const activeBranchId = this.getActiveBranchId ? this.getActiveBranchId() : null;
                    const activeStore = (this.state.stores || []).find((s) => (s.branch_id || s.id) === activeBranchId);
                    const localDevId = getDeviceId();
                    const primaryId = activeStore?.primaryBlackoutDeviceId;
                    const isPrimary = !primaryId || primaryId === localDevId;
                    blackoutEl.innerText = isPrimary
                        ? 'Kasir Utama (Aktif Offline)'
                        : `Kasir Pendamping (${activeStore?.primaryBlackoutDeviceLabel || 'Utama: Perangkat Lain'})`;
                    blackoutEl.className = isPrimary ? 'font-bold text-emerald-600' : 'font-bold text-amber-600';
                    if (blackoutBtn) {
                        blackoutBtn.classList.toggle('hidden', isPrimary);
                    }
                }
            },

            async setThisDeviceAsPrimaryBlackoutCashier() {
                const activeBranchId = this.getActiveBranchId();
                const idx = (this.state.stores || []).findIndex((s) => (s.branch_id || s.id) === activeBranchId);
                if (idx < 0) return;
                const localDevId = getDeviceId();
                const label = `${this.state.terminalId || 'K01'} (${this.state.cashierName || 'Kasir'})`;
                const updated = {
                    ...this.state.stores[idx],
                    primaryBlackoutDeviceId: localDevId,
                    primaryBlackoutDeviceLabel: label,
                    updatedAt: Date.now()
                };
                this.state.stores[idx] = updated;
                await this.saveStoreToDB(updated);
                this.updateTerminalUI();
                if (this.isDeviceOnline() && !API_URL && typeof googleDriveBridge.scheduleDriveSync === 'function') {
                    googleDriveBridge.scheduleDriveSync();
                }
                this.showToast(`Perangkat ini ditetapkan sebagai Kasir Utama (Mode Blackout) cabang ${updated.name}`, 'success');
            },

            showLoginMode() {
                const loginView = document.getElementById('view-login-kasir');
                const kasirEl = document.getElementById('app-kasir');
                const adminEl = document.getElementById('app-admin');
                if (loginView) loginView.classList.remove('hidden');
                if (kasirEl) kasirEl.classList.add('hidden');
                if (adminEl) adminEl.classList.add('hidden');
                this.state.currentMode = 'login';
                this.updateAppIdentity();
                this.updatePwaButtonState();
                const errEl = document.getElementById('login-error-msg');
                if (errEl) {
                    errEl.classList.add('hidden');
                    errEl.innerText = '';
                }
                setTimeout(() => document.getElementById('login-username')?.focus(), 80);
            },

            toggleLoginPassword() {
                const inp = document.getElementById('login-password');
                const icon = document.getElementById('login-pass-icon');
                if (!inp) return;
                const isPass = inp.type === 'password';
                inp.type = isPass ? 'text' : 'password';
                if (icon) {
                    icon.className = isPass ? 'fa-solid fa-eye-slash text-sm' : 'fa-solid fa-eye text-sm';
                }
            },

            async submitKasirLogin() {
                const userEl = document.getElementById('login-username');
                const passEl = document.getElementById('login-password');
                const errEl = document.getElementById('login-error-msg');
                const btn = document.getElementById('btn-kasir-login');
                const username = (userEl?.value || '').trim().toLowerCase();
                const password = passEl?.value || '';

                const showLoginError = (msg) => {
                    if (errEl) {
                        errEl.innerText = msg;
                        errEl.classList.remove('hidden');
                    }
                    this.showToast(msg, 'error');
                };

                if (!username || !password) {
                    return showLoginError('Username dan password cabang wajib diisi');
                }

                if (errEl) {
                    errEl.classList.add('hidden');
                    errEl.innerText = '';
                }
                if (btn) btn.disabled = true;

                try {
                    let matchedStore = null;
                    const deviceId = getDeviceId();

                    if (API_URL && navigator.onLine) {
                        try {
                            const res = await fetchWithTimeout(API_URL, {
                                method: 'POST',
                                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                                body: JSON.stringify({
                                    action: 'verifyBranchLogin',
                                    payload: { username, password, deviceId }
                                })
                            }, 8000);
                            const result = await parseAppsScriptResponse(res);
                            if (result?.success && result.data) {
                                const remoteStore = result.data.store || result.data;
                                const offlineVerifier = result.data.offlineVerifier || null;
                                matchedStore = {
                                    ...remoteStore,
                                    username: (remoteStore.username || username).toLowerCase(),
                                    active: remoteStore.active !== false
                                };
                                // Pastikan hash primer server tidak pernah disimpan pada record cabang lokal
                                delete matchedStore.passwordHash;
                                delete matchedStore.passwordSalt;
                                if (offlineVerifier && typeof authClient.isValidOfflineVerifierRecord === 'function' && authClient.isValidOfflineVerifierRecord(offlineVerifier)) {
                                    matchedStore.offlineVerifier = { ...offlineVerifier };
                                }
                                if (result.data.sessionToken) {
                                    tokenStore.setToken('cashier', {
                                        token: result.data.sessionToken,
                                        expiresAt: Number(result.data.expiresAt || (Date.now() + 12 * 60 * 60 * 1000)),
                                        storeId: matchedStore.id,
                                        branch: matchedStore.name,
                                        deviceId
                                    });
                                }
                                await clearOfflineLockStatus(`cashier:${username}`);
                                const idx = this.state.stores.findIndex(
                                    s => s.id === matchedStore.id || (s.username && s.username.toLowerCase() === username)
                                );
                                if (idx > -1) {
                                    const updated = { ...this.state.stores[idx], ...matchedStore };
                                    delete updated.passwordHash;
                                    delete updated.passwordSalt;
                                    this.state.stores[idx] = updated;
                                    matchedStore = updated;
                                } else if (matchedStore.id) {
                                    this.state.stores.push(matchedStore);
                                }
                                if (matchedStore.id) await this.saveStoreToDB(matchedStore);
                            } else if (
                                result?.success === false &&
                                !result.isNetworkOrGatewayError &&
                                ['INVALID_CREDENTIALS', 'RATE_LIMITED', 'CREDENTIALS_MIGRATION_REQUIRED', 'BRANCH_INACTIVE'].includes(String(result?.code || ''))
                            ) {
                                return showLoginError(result.message || 'Username atau password cabang salah');
                            }
                        } catch (netErr) {
                            console.warn('Remote branch login fallback to local IndexedDB:', netErr);
                        }
                    }

                    if (!matchedStore) {
                        const offlineScope = `cashier:${username}`;
                        const lockStatus = await checkOfflineLockStatus(offlineScope);
                        if (lockStatus.blocked) {
                            return showLoginError(`Terlalu banyak percobaan login offline. Coba lagi dalam ${lockStatus.retryAfterSec} detik.`);
                        }
                        try {
                            const freshStores = await db.getAll('stores');
                            if (Array.isArray(freshStores) && freshStores.length > 0) {
                                this.state.stores = freshStores;
                            }
                        } catch {}
                        const candidate = this.state.stores.find(
                            s => s.active !== false && String(s.username || '').trim().toLowerCase() === username
                        );
                        if (!candidate) {
                            await recordOfflineLockFailure(offlineScope);
                            return showLoginError('Akun cabang tidak ditemukan atau belum pernah login online di perangkat ini');
                        }
                        const candidateBranchId = candidate.branch_id || candidate.id;
                        const expectedDomain = typeof authClient.buildCashierOfflineDomain === 'function'
                            ? authClient.buildCashierOfflineDomain(candidate.id, deviceId)
                            : `offline:cashier:${candidate.id}:${deviceId}`;
                        const altDomain = candidateBranchId !== candidate.id
                            ? (typeof authClient.buildCashierOfflineDomain === 'function'
                                ? authClient.buildCashierOfflineDomain(candidateBranchId, deviceId)
                                : `offline:cashier:${candidateBranchId}:${deviceId}`)
                            : null;
                        let check = (candidate.offlineVerifier && typeof authClient.verifyOfflineVerifier === 'function')
                            ? await authClient.verifyOfflineVerifier(password, candidate.offlineVerifier, expectedDomain)
                            : { ok: false, reason: 'MISSING' };
                        if (!check.ok && check.reason === 'DOMAIN_MISMATCH' && altDomain && typeof authClient.verifyOfflineVerifier === 'function') {
                            check = await authClient.verifyOfflineVerifier(password, candidate.offlineVerifier, altDomain);
                        }

                        // Jika verifier lokal belum ada / mismatch (misal baru restore Google Drive di perangkat baru),
                        // verifikasi memakai portable workspaceVerifier yang terikat email owner, lalu buat verifier lokal perangkat ini.
                        if (
                            !check.ok &&
                            (check.reason === 'MISSING' || check.reason === 'DOMAIN_MISMATCH') &&
                            candidate.workspaceVerifier &&
                            typeof candidate.workspaceVerifier.domain === 'string' &&
                            candidate.workspaceVerifier.domain.startsWith('workspace:cashier:') &&
                            typeof authClient.verifyOfflineVerifier === 'function'
                        ) {
                            const wsCheck = await authClient.verifyOfflineVerifier(
                                password,
                                candidate.workspaceVerifier,
                                candidate.workspaceVerifier.domain
                            );
                            if (wsCheck.ok) {
                                if (typeof authClient.deriveOfflineVerifier === 'function') {
                                    const nowMs = Date.now();
                                    const ttlMs = !API_URL
                                        ? (365 * 24 * 60 * 60 * 1000)
                                        : (authClient.OFFLINE_CASHIER_VERIFIER_TTL_MS || 7 * 24 * 60 * 60 * 1000);
                                    const localDerived = await authClient.deriveOfflineVerifier(
                                        password,
                                        expectedDomain,
                                        ttlMs,
                                        nowMs
                                    );
                                    localDerived.storeId = candidate.id;
                                    localDerived.username = username;
                                    candidate.offlineVerifier = localDerived;
                                    await this.saveStoreToDB(candidate);
                                }
                                check = { ok: true };
                            } else {
                                check = wsCheck;
                            }
                        }

                        if (!check.ok) {
                            if (check.reason === 'MISSING') {
                                return showLoginError('Perangkat belum terverifikasi online dengan keamanan terbaru. Hubungkan internet untuk login pertama kali.');
                            }
                            if (check.reason === 'EXPIRED') {
                                return showLoginError('Verifikasi kasir offline sudah kedaluwarsa (maks 7 hari). Hubungkan internet untuk login ulang.');
                            }
                            if (check.reason === 'DOMAIN_MISMATCH' || check.reason === 'INVALID_FORMAT') {
                                return showLoginError('Verifier offline tidak cocok dengan perangkat ini. Hubungkan internet untuk login ulang.');
                            }
                            await recordOfflineLockFailure(offlineScope);
                            return showLoginError('Username atau password cabang salah');
                        }
                        await clearOfflineLockStatus(offlineScope);
                        matchedStore = candidate;
                    }

                    if (!matchedStore.primaryBlackoutDeviceId) {
                        matchedStore.primaryBlackoutDeviceId = deviceId;
                        matchedStore.primaryBlackoutDeviceLabel = `${(matchedStore.terminalId || 'K01').toUpperCase()} (${matchedStore.cashierName || matchedStore.name})`;
                        matchedStore.updatedAt = Date.now();
                        await this.saveStoreToDB(matchedStore);
                    }

                    const session = {
                        storeId: matchedStore.id,
                        branch: matchedStore.name,
                        username: (matchedStore.username || username).toLowerCase(),
                        terminalId: (matchedStore.terminalId || 'K01').toUpperCase(),
                        cashierName: matchedStore.cashierName || matchedStore.name,
                        mode: 'kasir',
                        loggedInAt: new Date().toISOString()
                    };
                    await this.persistActiveSession(session, 'kasir');

                    this.state.isKasirAuthenticated = true;
                    this.state.kasirSession = session;
                    this.state.currentBranch = session.branch;
                    this.state.terminalId = session.terminalId;
                    this.state.cashierName = session.cashierName;

                    await this.saveToIndexedDB();
                    await this.loadFromIndexedDB();

                    if (passEl) passEl.value = '';
                    this.showKasirMode();
                    this.nav('pos');
                    this.renderShiftUI();
                    this.showToast(`Masuk sebagai ${session.branch} (${session.terminalId})`, 'success');

                    if (API_URL && navigator.onLine && tokenStore.getToken('cashier')) {
                        if (!this.state.isInitialSyncComplete) {
                            this.performInitialSync();
                        } else {
                            this.performIncrementalSync(true);
                        }
                    }
                } finally {
                    if (btn) btn.disabled = false;
                }
            },

            logoutKasir() {
                this.showConfirm('Keluar dari akun kasir cabang ini?', async () => {
                    const activeToken = tokenStore.getToken('cashier');
                    if (activeToken && API_URL && navigator.onLine) {
                        fetchWithTimeout(API_URL, {
                            method: 'POST',
                            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                            body: JSON.stringify({
                                action: 'logoutSession',
                                sessionToken: activeToken,
                                payload: { sessionToken: activeToken, deviceId: getDeviceId() }
                            })
                        }, 4000).catch(() => {});
                    }
                    tokenStore.clearToken('cashier');
                    await this.clearPersistedActiveSession();
                    this.state.isKasirAuthenticated = false;
                    this.state.kasirSession = null;
                    this.state.restoredSessionMode = null;
                    this.state.restoredAdminTab = null;
                    const passEl = document.getElementById('login-password');
                    if (passEl) passEl.value = '';
                    this.showLoginMode();
                    this.showToast('Sesi kasir ditutup', 'info');
                });
            },

            updatePwaButtonState() {
                // Native Android APK build: PWA install prompts are intentionally disabled
            },

            async triggerPwaInstall() {
                // Native Android APK build: PWA install prompts are intentionally disabled
            },

            getActiveGoogleSessionContext(roleOverride) {
                const isAdmin = roleOverride === 'admin' || this.state.currentMode === 'admin';
                const branchId = this.getActiveBranchId ? this.getActiveBranchId() : (this.state.currentStoreId || null);
                const matchedStore = (this.state.stores || []).find((s) => (s.branch_id || s.id) === branchId);
                return {
                    role: isAdmin ? 'admin' : 'cashier',
                    branchId: branchId || null,
                    branchName: matchedStore?.name || this.state.currentBranch || 'Pusat'
                };
            },

            openGoogleDriveCenter(roleOverride, initialTab = 'backup') {
                if (typeof googleDriveBridge.openCenter === 'function') {
                    googleDriveBridge.openCenter({
                        ...this.getActiveGoogleSessionContext(roleOverride),
                        initialTab
                    });
                }
            },

            resetInMemoryWorkspaceState() {
                this.state.cart = [];
                this.state.bills = [];
                this.state.transactions = [];
                this.state.allTransactions = [];
                this.state.pendingSync = [];
                this.state.pendingUploads = [];
                this.state.shift = null;
                this.state.products = [];
                this.state.branchInventory = [];
                this.state.vouchers = [];
                this.state.customers = [];
                this.state.stores = [];
                this.state.categories = ["Semua"];
                this.state.customCategories = [];
                this.state.storeName = 'NUSAPOS';
                this.state.currentBranch = 'Pusat';
                this.state.bankAccount = '';
                this.state.qrisImage = null;
                this.state.appLogo = null;
                this.state.storeAddress = '';
                this.state.defaultTax = 0;
                this.state.defaultService = 0;
                this.state.receiptConfig = { header: 'Selamat Datang', footer: 'Terima Kasih, Datang Kembali' };
                this.state.terminalId = 'K01';
                this.state.cashierName = 'Kasir';
                this.state.isKasirAuthenticated = false;
                this.state.kasirSession = null;
                this.state.processedOpIds = [];
                this.state.isInitialSyncComplete = false;
                this.state.lastSyncTimestamps = {
                    products: 0,
                    customers: 0,
                    vouchers: 0,
                    stores: 0,
                    settings: 0,
                    transactions: 0
                };
            },

            async completeOnboardingSession(summary) {
                if (!summary || !summary.store) return;
                purgeLegacyPlaintext();
                this.resetInMemoryWorkspaceState();
                API_URL = '';
                try {
                    localStorage.setItem('nusapos_api_url', '');
                } catch {}

                const s = summary.store;
                const branchId = s.branch_id || s.id || 'store_pusat';
                const session = {
                    storeId: branchId,
                    branch: s.name || 'Pusat',
                    username: (s.username || 'pusat').toLowerCase(),
                    terminalId: (s.terminalId || 'K01').toUpperCase(),
                    cashierName: s.cashierName || summary.ownerName || 'Kasir',
                    mode: 'admin',
                    adminTab: 'settings_store',
                    loggedInAt: new Date().toISOString()
                };
                await this.persistActiveSession(session, 'admin');

                this.state.storeName = summary.storeName || this.state.storeName;
                this.state.currentBranch = session.branch;
                this.state.terminalId = session.terminalId;
                this.state.cashierName = session.cashierName;
                this.state.isKasirAuthenticated = true;
                this.state.kasirSession = session;

                await this.loadFromIndexedDB();
                this.updateAppIdentity();
                this.updateTerminalUI();
                this.renderShiftUI();
                this.showAdminMode();
                this.switchAdminTab('settings_store');
                if (summary.driveLinkState) {
                    this.updateGoogleDriveSummaryUI(summary.driveLinkState);
                }
                this.showToast(`Selamat datang di ${this.state.storeName}! Atur cabang & kasir terlebih dahulu sebelum masuk POS.`, 'success');
            },

            async enterPosBranchFromGoogle(branch, driveLinkState) {
                if (!branch) return;
                this.resetInMemoryWorkspaceState();
                const branchId = branch.branch_id || branch.id || 'store_pusat';
                const session = {
                    storeId: branchId,
                    branch: branch.name || 'Pusat',
                    username: (branch.username || 'pusat').toLowerCase(),
                    terminalId: (branch.terminalId || 'K01').toUpperCase(),
                    cashierName: branch.cashierName || branch.name || 'Kasir',
                    mode: 'admin',
                    adminTab: 'dashboard',
                    loggedInAt: new Date().toISOString()
                };
                await this.persistActiveSession(session, 'admin');

                this.state.currentBranch = session.branch;
                this.state.terminalId = session.terminalId;
                this.state.cashierName = session.cashierName;
                this.state.isKasirAuthenticated = true;
                this.state.kasirSession = session;

                await this.loadFromIndexedDB();
                this.updateAppIdentity();
                this.updateTerminalUI();
                this.filterProducts();
                this.renderCategories();
                this.renderHistory();
                this.renderShiftUI();
                this.showAdminMode();
                if (driveLinkState) {
                    this.updateGoogleDriveSummaryUI(driveLinkState);
                }
                this.showToast(`Selamat datang di Dashboard Admin (${session.branch})`, 'success');
            },

            async onLanSyncReceived() {
                const activeBranchId = this.getActiveBranchId();
                try {
                    const [allProds, allInv, allTxs] = await Promise.all([
                        db.getAll('products'),
                        typeof db.getBranchInventory === 'function' ? db.getBranchInventory() : [],
                        db.getAll('transactions'),
                    ]);
                    const matchesActiveBranch = (rec) =>
                        typeof branchIdentity.matchesBranchIdentity === 'function'
                            ? branchIdentity.matchesBranchIdentity(rec, activeBranchId, this.state.currentBranch)
                            : true;
                    this.state.branchInventory = allInv;
                    this.state.products = this.applyBranchInventoryOverlay(allProds, allInv, activeBranchId);
                    this.state.allTransactions = allTxs;
                    this.state.transactions = allTxs.filter(matchesActiveBranch);
                    this.filterProducts();
                    this.renderHistory();
                    if (this.state.currentMode === 'admin' && this.state.adminTab === 'products') {
                        this.renderProductsAdminTableOnly();
                    }
                } catch {}
            },

            async onDriveSyncCompleted(result) {
                if (!result || !result.ok) return;
                const syncedIds = new Set(Array.isArray(result.syncedTransactionIds) ? result.syncedTransactionIds : []);
                const activeBranchId = this.getActiveBranchId();
                const markSynced = (tx) => {
                    if (!tx || tx.synced) return tx;
                    const txBranch = tx.branch_id || tx.storeId;
                    if (syncedIds.size > 0 ? syncedIds.has(tx.id) : (!activeBranchId || txBranch === activeBranchId)) {
                        return { ...tx, synced: true };
                    }
                    return tx;
                };
                if (Array.isArray(this.state.transactions)) {
                    this.state.transactions = this.state.transactions.map(markSynced);
                }
                if (Array.isArray(this.state.allTransactions)) {
                    this.state.allTransactions = this.state.allTransactions.map(markSynced);
                }

                // Refresh operational lists & workspace settings whenever remote data was merged
                if (
                    result.mergedRemote ||
                    Number(result.pulledTransactions || 0) > 0 ||
                    Number(result.pulledInventory || 0) > 0
                ) {
                    try {
                        const [allProds, allInv, allTxs, allCusts, allVouchs, allStores, appSettingsRow] = await Promise.all([
                            db.getAll('products'),
                            typeof db.getBranchInventory === 'function' ? db.getBranchInventory() : [],
                            db.getAll('transactions'),
                            db.getAll('customers'),
                            db.getAll('vouchers'),
                            db.getAll('stores'),
                            db.get('settings', 'app_settings'),
                        ]);
                        const matchesActiveBranch = (rec) =>
                            typeof branchIdentity.matchesBranchIdentity === 'function'
                                ? branchIdentity.matchesBranchIdentity(rec, activeBranchId, this.state.currentBranch)
                                : true;
                        if (Array.isArray(allStores) && allStores.length > 0) {
                            this.state.stores = allStores;
                        }
                        if (appSettingsRow && appSettingsRow.value) {
                            const s = appSettingsRow.value;
                            if (s.storeName) this.state.storeName = s.storeName;
                            if (s.storeAddress !== undefined) this.state.storeAddress = s.storeAddress;
                            if (s.bankAccount !== undefined) this.state.bankAccount = s.bankAccount;
                            if (s.appLogo !== undefined) this.state.appLogo = s.appLogo;
                            if (s.qrisImage !== undefined) this.state.qrisImage = s.qrisImage;
                            if (s.receiptConfig) this.state.receiptConfig = s.receiptConfig;
                            if (s.defaultTax !== undefined) this.state.defaultTax = s.defaultTax;
                            if (s.defaultService !== undefined) this.state.defaultService = s.defaultService;
                            if (Array.isArray(s.customCategories)) this.state.customCategories = s.customCategories;
                            if (s.updatedAt !== undefined) this.state.appSettingsUpdatedAt = Number(s.updatedAt || 0);
                        }
                        this.state.branchInventory = allInv;
                        this.state.products = this.applyBranchInventoryOverlay(allProds, allInv, activeBranchId);
                        this.state.allTransactions = allTxs;
                        this.state.transactions = allTxs.filter(matchesActiveBranch);
                        this.state.customers = allCusts.filter(matchesActiveBranch);
                        this.state.vouchers = allVouchs.filter(matchesActiveBranch);
                        this.state.menuImageCache = await loadMenuImageCacheMap(db);
                        this.updateAppIdentity();
                        this.filterProducts();
                        this.renderCategories();
                        this.renderShiftUI();
                    } catch {}
                } else {
                    try {
                        this.state.menuImageCache = await loadMenuImageCacheMap(db);
                        this.filterProducts();
                        if (this.state.currentMode === 'admin' && this.state.adminTab === 'products') {
                            this.renderProductsAdminTableOnly();
                        }
                    } catch {}
                }

                try {
                    this.state.pendingUploads = await db.getAll('pending_uploads');
                } catch {}
                this._driveFullBackupPending = false;
                this._nextAutoSyncAt = 0;
                this.updatePendingCount();
                this.renderHistory();
                this.updateStatus(this.isDeviceOnline() ? 'online' : 'offline');
                if (this.state.currentMode === 'admin') {
                    const active = document.querySelector('.admin-nav-item.active');
                    if (active && active.id === 'tab-btn-dashboard') {
                        this.switchAdminTab('dashboard');
                    }
                }
            },

            async syncWithGoogleDrive(options = {}) {
                const silent = Boolean(options && options.silent);
                if (!this.isDeviceOnline()) {
                    if (!silent) {
                        this.showToast('Perangkat sedang offline. Data aman di lokal dan akan disinkronkan saat online.', 'info');
                    }
                    return { ok: false, skipped: true, skippedReason: 'OFFLINE' };
                }
                if (typeof googleDriveBridge.syncNow !== 'function') {
                    if (!silent) {
                        this.showToast('Layanan sinkronisasi Google Drive belum tersedia.', 'warning');
                    }
                    return { ok: false };
                }
                if (this._isDriveSyncing) {
                    return { ok: true, skipped: true };
                }
                this._isDriveSyncing = true;
                this.updateStatus('syncing');
                if (!silent) {
                    this.setLoading(true, 'Menyinkronkan ke Google Drive & Spreadsheet...');
                }
                try {
                    const res = await googleDriveBridge.syncNow({
                        silent,
                        allowInteractiveAuth: !silent,
                        skipSpreadsheet: silent && !options?.includeSpreadsheet,
                        fast: silent && !options?.includeSpreadsheet
                    });
                    if (res && res.ok) {
                        await this.onDriveSyncCompleted(res);
                        if (!silent) {
                            this.showToast('Semua data & Spreadsheet berhasil disinkronkan ke Google Drive!', 'success');
                        }
                        return res;
                    }
                    if (res && res.skippedReason === 'NO_TOKEN') {
                        this._nextAutoSyncAt = Date.now() + 60000;
                        this.updateStatus(this.isDeviceOnline() ? 'online' : 'error');
                    } else if (res && res.errorCode === 'NETWORK') {
                        this._nextAutoSyncAt = Date.now() + 15000;
                        this.updateStatus('error');
                    } else {
                        this.updateStatus(this.isDeviceOnline() ? 'online' : 'error');
                    }
                    if (!silent) {
                        this.showToast(
                            (res && res.errorMessage) || 'Hubungkan Google Drive terlebih dahulu untuk menyinkronkan data.',
                            'warning'
                        );
                    }
                    return res || { ok: false };
                } catch (err) {
                    console.warn('Google Drive sync error:', err);
                    this._nextAutoSyncAt = Date.now() + 15000;
                    this.updateStatus('error');
                    if (!silent) {
                        this.showToast('Gagal sinkronisasi Google Drive: ' + (err?.message || 'Error'), 'error');
                    }
                    return { ok: false };
                } finally {
                    this._isDriveSyncing = false;
                    if (!silent) {
                        this.setLoading(false);
                    }
                }
            },

            openRegisterFromLogin() {
                if (typeof googleDriveBridge.openRegister === 'function') {
                    googleDriveBridge.openRegister();
                }
            },

            async openGoogleSignInFromLogin() {
                if (typeof googleDriveBridge.signInFromLogin === 'function') {
                    const res = await googleDriveBridge.signInFromLogin(this.getActiveGoogleSessionContext('cashier'));
                    if (res?.ok && !res?.handedOffToModal) {
                        this.showToast(`Google terhubung (${res.email}). Silakan pilih cabang POS.`, 'success');
                    } else if (res?.error) {
                        this.showToast(res.error, 'error');
                    }
                }
            },

            updateGoogleDriveSummaryUI(linkState) {
                if (!linkState) return;
                this.state.lastDriveLinkState = linkState;
                const emailEl = document.getElementById('admin-gdrive-email');
                const statusEl = document.getElementById('admin-gdrive-status');
                const kasirStatusText = document.getElementById('kasir-gdrive-status-text');
                if (emailEl) {
                    emailEl.textContent = linkState.googleEmail
                        ? `Terhubung: ${linkState.googleEmail}`
                        : 'Backup otomatis saat online • Offline di perangkat';
                }
                if (statusEl) {
                    const labels = {
                        connected: 'Terhubung & Aktif',
                        expired: 'Izin Kedaluwarsa',
                        revoked: 'Izin Dicabut',
                        disconnected: 'Siap Backup'
                    };
                    statusEl.textContent = labels[linkState.status] || 'Siap Backup';
                }
                if (kasirStatusText) {
                    kasirStatusText.textContent = linkState.googleEmail
                        ? `Terhubung: ${linkState.googleEmail} • Kirim transaksi & laporan Spreadsheet`
                        : 'Hubungkan Google Drive agar transaksi & Spreadsheet tersinkron otomatis';
                }
            },

            async reloadLocalDataAfterRestore() {
                try {
                    this.resetInMemoryWorkspaceState();
                    await this.loadFromIndexedDB();
                    if (typeof this.updateAppIdentity === 'function') {
                        this.updateAppIdentity();
                    }
                    if (typeof this.updateTerminalUI === 'function') {
                        this.updateTerminalUI();
                    }
                    if (this.state.isKasirAuthenticated) {
                        this.filterProducts();
                        if (typeof this.renderCategories === 'function') this.renderCategories();
                        this.renderHistory();
                        if (typeof this.renderShiftUI === 'function') this.renderShiftUI();
                        if (typeof this.updateCartUI === 'function') this.updateCartUI();
                        if (this.state.currentMode === 'admin') {
                            this.switchAdminTab('dashboard');
                        }
                    }
                    this.showToast('Data lokal berhasil dimuat ulang pasca restore.', 'success');
                } catch (e) {
                    console.error('Reload after restore failed:', e);
                }
            },
            
            // --- MODE SWITCHING ---
            showKasirMode() {
                if (!this.state.isKasirAuthenticated) {
                    return this.showLoginMode();
                }
                const loginView = document.getElementById('view-login-kasir');
                if (loginView) loginView.classList.add('hidden');
                document.getElementById('app-kasir').classList.remove('hidden');
                document.getElementById('app-admin').classList.add('hidden');
                this.state.currentMode = 'kasir';
                if (this.state.kasirSession) {
                    void this.persistActiveSession(this.state.kasirSession, 'kasir');
                }
                this.updateTerminalUI();
                this.updateCartUI();
                this.filterProducts();
                this.renderCategories();
                this.renderHistory();
            },
            
            showAdminMode() {
                const loginView = document.getElementById('view-login-kasir');
                if (loginView) loginView.classList.add('hidden');
                document.getElementById('app-kasir').classList.add('hidden');
                document.getElementById('app-admin').classList.remove('hidden');
                this.state.currentMode = 'admin';
                if (this.state.kasirSession) {
                    void this.persistActiveSession(this.state.kasirSession, 'admin');
                }
                if (typeof backNavigation.resetNavigationStack === 'function') {
                    this.state.backNavState = backNavigation.resetNavigationStack(this.ensureBackNavState(), 'admin', 'dashboard');
                }
                this.switchAdminTab('dashboard', { fromBack: true });
                this.updateAppIdentity();
                void this.refreshAdminFromDriveInBackground();
            },

            async refreshAdminFromDriveInBackground() {
                if (
                    this._adminDrivePullInFlight ||
                    !this.isDeviceOnline() ||
                    API_URL ||
                    typeof googleDriveBridge.pullLatestForBranch !== 'function'
                ) {
                    return;
                }
                this._adminDrivePullInFlight = true;
                this._lastAdminDrivePullAt = Date.now();
                try {
                    const pullRes = await googleDriveBridge.pullLatestForBranch({
                        branchId: this.getActiveBranchId(),
                        role: 'admin',
                    });
                    if (pullRes && pullRes.ok) {
                        const activeBranchId = this.getActiveBranchId();
                        const [allProds, allInv, allTxs, allStores] = await Promise.all([
                            db.getAll('products'),
                            typeof db.getBranchInventory === 'function' ? db.getBranchInventory() : [],
                            db.getAll('transactions'),
                            db.getAll('stores'),
                        ]);
                        if (Array.isArray(allStores) && allStores.length > 0) {
                            this.state.stores = allStores;
                        }
                        this.state.branchInventory = allInv;
                        this.state.products = this.applyBranchInventoryOverlay(allProds, allInv, activeBranchId);
                        this.state.allTransactions = allTxs;
                        const normBranch = (val) => String(val || 'pusat').toLowerCase().replace(/\s+/g, '_');
                        const currentBranchKey = normBranch(this.state.currentBranch);
                        this.state.transactions = allTxs.filter(t =>
                            typeof branchIdentity.matchesBranchIdentity === 'function'
                                ? branchIdentity.matchesBranchIdentity(t, activeBranchId, this.state.currentBranch)
                                : normBranch(t?.branch) === currentBranchKey
                        );
                        this.filterProducts();
                        try {
                            window.dispatchEvent(new CustomEvent('nusapos:velo-flow-updated'));
                        } catch (_) {}
                        if (this.state.currentMode === 'admin') {
                            if (this.state.adminTab === 'dashboard') {
                                this.switchAdminTab('dashboard', { fromBack: true });
                            } else if (this.state.adminTab === 'products') {
                                this.renderProductsAdminTableOnly();
                            }
                        }
                    }
                } catch (err) {
                    console.warn('[AdminDrivePull] Gagal menarik data cabang dari Drive:', err);
                } finally {
                    this._adminDrivePullInFlight = false;
                }
            },
            
            switchToAdminMode() {
                this.state.adminAction = 'admin_access'; 
                document.getElementById('modal-admin').classList.remove('hidden'); 
                document.getElementById('admin-pin').value = '';
            },
            
            switchToKasirMode() {
                // Phase 2.6.1: Pemisahan hak akses ketat — hapus token Admin dari memori saat kembali ke mode Kasir
                tokenStore.clearToken('admin');
                this.state.isAdminOfflineMode = false;
                if (!this.state.isKasirAuthenticated) {
                    return this.showLoginMode();
                }
                this.showKasirMode();
                this.nav('pos');
            },
            
            // --- KASIR FUNCTIONS ---
            generateId(prefix = 'TRX') { 
                if (typeof posLogic.generateCollisionFreeId === 'function') {
                    return posLogic.generateCollisionFreeId(prefix, this.state.terminalId || 'K01');
                }
                const now = new Date();
                const dateStr = now.getFullYear().toString() + 
                                (now.getMonth() + 1).toString().padStart(2, '0') + 
                                now.getDate().toString().padStart(2, '0');
                const timeStr = now.getHours().toString().padStart(2, '0') + 
                                now.getMinutes().toString().padStart(2, '0');
                const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
                const term = (this.state.terminalId || 'K01').toUpperCase();
                return `${prefix}-${term}-${dateStr}-${timeStr}-${random}`; 
            },

            syncOrderTypeButtonsUI(type) {
                const btnDine = document.getElementById('btn-dine-in');
                const btnTake = document.getElementById('btn-take-away');
                if (btnDine && btnTake) {
                    btnDine.className = type === 'dine-in'
                        ? 'flex-1 py-1.5 text-xs font-bold rounded-md bg-white text-blue-600 shadow-sm transition-all whitespace-nowrap cursor-pointer'
                        : 'flex-1 py-1.5 text-xs font-bold rounded-md text-gray-500 hover:text-gray-700 transition-all hover:bg-gray-200 whitespace-nowrap cursor-pointer';
                    btnTake.className = type === 'take-away'
                        ? 'flex-1 py-1.5 text-xs font-bold rounded-md bg-white text-blue-600 shadow-sm transition-all whitespace-nowrap cursor-pointer'
                        : 'flex-1 py-1.5 text-xs font-bold rounded-md text-gray-500 hover:text-gray-700 transition-all hover:bg-gray-200 whitespace-nowrap cursor-pointer';
                }
            },

            async setOrderType(type) {
                const nextType = type === 'take-away' ? 'take-away' : 'dine-in';
                this.state.orderType = nextType;
                this.syncOrderTypeButtonsUI(nextType);

                if (Array.isArray(this.state.cart) && this.state.cart.length > 0) {
                    const mergedCart = [];
                    for (const item of this.state.cart) {
                        const updatedItem = { ...item, orderType: nextType };
                        const hasVouchers = Array.isArray(updatedItem.voucherIds) && updatedItem.voucherIds.length > 0;
                        const matchIdx = !updatedItem.notes && !hasVouchers && !this.state.splitMode
                            ? mergedCart.findIndex(m =>
                                m.id == updatedItem.id &&
                                !m.notes &&
                                m.orderType === nextType &&
                                (!Array.isArray(m.voucherIds) || m.voucherIds.length === 0)
                            )
                            : -1;
                        if (matchIdx > -1) {
                            mergedCart[matchIdx].qty += updatedItem.qty;
                        } else {
                            mergedCart.push(updatedItem);
                        }
                    }
                    this.state.cart = mergedCart;
                    if (this.saveCartToDB) {
                        await this.saveCartToDB();
                    }
                    this.updateCartUI();
                }
            },

            // Update Cart UI
            updateCartUI() {
                const container = document.getElementById('cart-items');
                if (Array.isArray(this.state.cart) && this.state.cart.length > 0) {
                    const allTakeAway = this.state.cart.every(i => i.orderType === 'take-away');
                    const allDineIn = this.state.cart.every(i => (i.orderType || 'dine-in') === 'dine-in');
                    if (allTakeAway && this.state.orderType !== 'take-away') {
                        this.state.orderType = 'take-away';
                    } else if (allDineIn && this.state.orderType !== 'dine-in') {
                        this.state.orderType = 'dine-in';
                    }
                }
                this.syncOrderTypeButtonsUI(this.state.orderType || 'dine-in');
                const custBar = document.getElementById('customer-name-bar');
                if(this.state.customerName) { custBar.classList.remove('hidden'); document.getElementById('cust-name-val').innerText = this.state.customerName; } else { custBar.classList.add('hidden'); }
                if (this.state.cart.length === 0) {
                    container.innerHTML = `<div class="flex flex-col items-center justify-center h-full text-gray-400 opacity-50"><p class="text-sm">Keranjang Kosong</p></div>`;
                    document.getElementById('total-price-display').innerText = "Rp 0"; return;
                }
                
                // Render List
                container.innerHTML = this.state.cart.map((item, index) => {
                    const lineTotal = (item.price * item.qty) - (item.voucher || 0);
                    const finalLineTotal = lineTotal > 0 ? lineTotal : 0;
                    
                    const typeBadge = item.orderType === 'take-away'
                        ? '<span class="text-[10px] bg-amber-100 text-amber-800 font-bold px-1.5 py-0.5 rounded">Take Away</span>'
                        : '<span class="text-[10px] bg-blue-50 text-blue-700 font-semibold px-1.5 py-0.5 rounded">Dine In</span>';
                    const noteBadge = item.notes ? '<i class="fa-solid fa-note-sticky text-yellow-400 text-xs ml-1"></i>' : '';
                    const voucherBadge = item.voucher ? '<span class="text-[10px] bg-red-100 text-red-600 px-1 rounded ml-1">-Rp ' + item.voucher.toLocaleString() + '</span>' : '';
                    const splitBadge = (this.state.splitMode && item.splitCount > 0) ? `<div class="mt-1"><span class="text-[10px] bg-purple-600 text-white px-2 py-0.5 rounded-full font-bold">${item.splitCount}/${item.qty} Dipilih</span></div>` : '';
                    
                    return `
                        <div class="flex items-center justify-between gap-2 p-2.5 md:p-3 rounded-xl border border-gray-100 shadow-sm ${this.state.splitMode?(item.splitSelected?'bg-purple-50 border-purple-200':'opacity-50'):'bg-white'} transition-all cursor-pointer hover:bg-blue-50" onclick="app.handleCartItemClick(${index})">
                            <div class="flex items-center gap-2.5 flex-1 min-w-0">
                                <div class="w-8 h-8 rounded-lg bg-gray-100 flex items-center justify-center text-xs font-bold text-gray-600 flex-shrink-0">${item.qty}x</div>
                                <div class="flex-1 min-w-0"><div class="flex justify-between items-start"><h4 class="text-xs md:text-sm font-semibold text-gray-800 truncate">${item.name} ${noteBadge}</h4></div><div class="flex items-center gap-1 mt-0.5 flex-wrap">${typeBadge}${voucherBadge}</div><p class="text-[11px] md:text-xs text-gray-500 mt-0.5 truncate">@ Rp ${item.price.toLocaleString()}</p>${splitBadge}</div>
                            </div>
                            <div class="flex items-center gap-2 ml-1 shrink-0"><span class="text-xs md:text-sm font-bold text-gray-700 whitespace-nowrap">Rp ${finalLineTotal.toLocaleString()}</span>${this.state.splitMode && item.splitSelected && item.splitCount === 0 ? '<i class="fa-solid fa-check-circle text-purple-600"></i>' : ''}</div>
                        </div>`;
                }).join('');

                // Update Total Button dengan HELPER (Termasuk Pajak)
                const calc = this.calculateCurrentTotal();
                document.getElementById('total-price-display').innerText = `Rp ${Math.round(calc.total).toLocaleString()}`;
            },

		clearCart() {
    if (this.state.cart.length === 0) {
        // Hapus notifikasi ini juga agar tidak berisik saat tidak sengaja klik
        // return this.showToast('Keranjang sudah kosong', 'info'); 
        return; 
    }

    this.showConfirm('Yakin ingin mengosongkan keranjang?', async () => {
        this.state.cart = [];
        this.state.customerName = ''; 
        this.state.splitMode = false;
        this.state.voucherIds = [];
        this.state.voucher = 0;
        
        if (this.saveCartToDB) {
            await this.saveCartToDB();
        }
        
        this.updateCartUI();
        // HAPUS BARIS INI:
        // this.showToast('Keranjang berhasil dikosongkan', 'success');
    });
},

            // Cari fungsi addToCart dan GANTI TOTAL dengan ini:
async addToCart(productId) {
    const product = this.state.products.find(p => p.id == productId);
    
    if (!product) {
        this.showToast('Produk tidak ditemukan atau sudah dihapus', 'error');
        return;
    }

    // --- LOGIKA BARU: VALIDASI KETAT ---
    if (product.stock !== null && product.stock !== undefined && product.stock !== '') {
        const stockAvailable = parseInt(product.stock);
        
        // 1. Cek Dasar: Apakah stok di database sudah 0 atau minus?
        if (stockAvailable <= 0) {
            this.playBeep(true); // Suara Error
            return this.showToast(`Stok Habis! Barang tidak bisa ditambahkan.`, 'error');
        }

        // 2. Cek Keranjang: Apakah (Qty di Keranjang + 1) melebihi stok?
        const currentTotalQty = this.state.cart
            .filter(item => item.id == productId)
            .reduce((sum, item) => sum + item.qty, 0);

        if ((currentTotalQty + 1) > stockAvailable) {
            this.playBeep(true); 
            return this.showToast(`Stok tidak cukup! Sisa: ${stockAvailable}`, 'error');
        }
    }
    // -----------------------------------

    const existingIndex = this.state.cart.findIndex(item => 
        item.id == productId && 
        !item.notes && 
        item.orderType === this.state.orderType && 
        (!item.voucherIds || item.voucherIds.length === 0)
    );
    
    if (existingIndex > -1) { 
        this.state.cart[existingIndex].qty++; 
    } else { 
        this.state.cart.push({ 
            ...product, 
            qty: 1, 
            splitSelected: false, 
            splitCount: 0, 
            orderType: this.state.orderType || 'dine-in', 
            notes: '', 
            voucher: 0, 
            voucherIds: [] 
        }); 
    }
    
    this.playBeep(); // Suara sukses
    
    if (this.saveCartToDB) {
        await this.saveCartToDB();
    }
    
    this.updateCartUI();
},
            
            openCustomerListModal() { this.renderCustomerList(); document.getElementById('modal-customer-list').classList.remove('hidden'); },
            
            renderCustomerList() {
                const container = document.getElementById('customer-list-container');
                if (this.state.customers.length === 0) { container.innerHTML = '<p class="text-center text-gray-400 text-sm mt-4">Belum ada pelanggan.</p>'; return; }
                container.innerHTML = this.state.customers.map((c, index) => `<div class="flex items-center justify-between p-3 bg-gray-50 rounded-lg hover:bg-blue-50 transition-colors cursor-pointer group"><div class="flex-1" onclick="app.viewCustomerDetail(${index})"><p class="font-bold text-gray-800 text-sm">${this.escapeHtml(c.name)}</p><p class="text-xs text-gray-500">${this.escapeHtml(c.phone)}</p></div><div class="flex gap-2"><button onclick="app.openEditCustomerModal(${index})" class="text-gray-400 hover:text-blue-600 p-1"><i class="fa-solid fa-pen-to-square"></i></button><button onclick="app.deleteCustomer(${index})" class="text-gray-400 hover:text-red-600 p-1"><i class="fa-solid fa-trash"></i></button></div></div>`).join('');
            },
            
            viewCustomerDetail(index) {
                const c = this.state.customers[index]; 
                this.state.selectedCustomerIndexForDetail = index;
                document.getElementById('detail-cust-name').innerText = c.name; 
                document.getElementById('detail-cust-phone').innerText = c.phone || '-'; 
                document.getElementById('detail-cust-email').innerText = c.email || '-'; 
                document.getElementById('detail-cust-address').innerText = c.address || '-';
                document.getElementById('modal-customer-list').classList.add('hidden'); 
                document.getElementById('modal-customer-detail').classList.remove('hidden');
            },
            
            selectCustomerFromDetail() {
                const index = this.state.selectedCustomerIndexForDetail;
                if (index !== null) { 
                    this.state.customerName = this.state.customers[index].name; 
                    document.getElementById('modal-customer-detail').classList.add('hidden'); 
                    this.updateCartUI(); 
                }
            },
            
            openAddCustomerModal() { 
                this.state.editingCustomerIndex = null; 
                document.getElementById('cust-form-title').innerText = "Tambah Pelanggan"; 
                document.getElementById('input-customer-name').value = ''; 
                document.getElementById('input-customer-phone').value = ''; 
                document.getElementById('input-customer-email').value = ''; 
                document.getElementById('input-customer-address').value = ''; 
                document.getElementById('modal-customer-list').classList.add('hidden'); 
                document.getElementById('modal-customer-form').classList.remove('hidden'); 
                document.getElementById('input-customer-name').focus(); 
            },
            
            openEditCustomerModal(index) { 
                this.state.editingCustomerIndex = index; 
                const c = this.state.customers[index]; 
                document.getElementById('cust-form-title').innerText = "Edit Pelanggan"; 
                document.getElementById('input-customer-name').value = c.name; 
                document.getElementById('input-customer-phone').value = c.phone || ''; 
                document.getElementById('input-customer-email').value = c.email || ''; 
                document.getElementById('input-customer-address').value = c.address || ''; 
                document.getElementById('modal-customer-list').classList.add('hidden'); 
                document.getElementById('modal-customer-form').classList.remove('hidden'); 
                document.getElementById('input-customer-name').focus(); 
            },
            
            async saveCustomer() {
                const name = document.getElementById('input-customer-name').value.trim(); 
                const phone = document.getElementById('input-customer-phone').value.trim(); 
                const email = document.getElementById('input-customer-email').value.trim(); 
                const address = document.getElementById('input-customer-address').value.trim();
                
                if (!name || !phone) { 
                    return this.showToast("Nama dan Telepon wajib diisi", "error"); 
                }
                
                const isEditing = this.state.editingCustomerIndex !== null;
                const existingCustomer = isEditing ? this.state.customers[this.state.editingCustomerIndex] : null;
                const existingId = existingCustomer ? existingCustomer.id : null;
                const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');

                const saveRes = await db.commitCustomerSaveAtomic({
                    opId: this.generateId('OP'),
                    action: isEditing && existingId !== null && existingId !== undefined ? 'update' : 'create',
                    existingId,
                    customer: {
                        id: existingId ?? Date.now(),
                        name,
                        phone,
                        email,
                        address
                    },
                    branchId: this.getActiveBranchId(),
                    branchKey: currentBranchKey,
                    branchName: this.state.currentBranch,
                    cashier: this.state.cashierName || 'Kasir',
                    terminalId: this.state.terminalId || 'K01'
                });

                if (!saveRes.ok || !saveRes.customer) {
                    return this.showToast(saveRes.errorMessage || 'Gagal menyimpan pelanggan: Branch ID cabang tidak valid', 'error');
                }
                const customerData = saveRes.customer;
                if (isEditing && this.state.editingCustomerIndex !== null) { 
                    this.state.customers[this.state.editingCustomerIndex] = customerData; 
                } else { 
                    this.state.customers.push(customerData); 
                }
                
                this.state.pendingUploads = await db.getAll('pending_uploads');
                this.updatePendingCount();
                if (this.isDeviceOnline()) {
                    if (API_URL) {
                        this.uploadPendingData();
                    } else {
                        if (typeof googleDriveBridge.syncNow === 'function') {
                            void googleDriveBridge.syncNow({
                                silent: true,
                                allowInteractiveAuth: false,
                                skipSpreadsheet: true,
                                fast: true,
                            }).catch(() => {});
                        }
                        if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                            googleDriveBridge.scheduleDriveSync();
                        }
                    }
                }
                
                document.getElementById('modal-customer-form').classList.add('hidden'); 
                this.openCustomerListModal();
            },
            
            async deleteCustomer(index) { 
                this.showConfirm('Hapus pelanggan ini?', async () => { 
                    const customer = this.state.customers[index];
                    this.state.customers.splice(index, 1); 
                    
                    // Delete from IndexedDB
                    await this.deleteCustomerFromDB(customer.id);
                    
                    // Tambahkan ke pending uploads
                    await this.addToPendingUploads({
                        type: 'customer',
                        action: 'delete',
                        id: customer.id
                    });
                    
                    this.renderCustomerList(); 
                }); 
            },
            
            removeCustomer() { 
                this.state.customerName = ''; 
                this.updateCartUI(); 
            },
            
            openPaymentModal() {
                if(!this.state.shift || this.state.shift.endTime) { 
                    this.nav('shift'); 
                    this.showToast('Mulai shift terlebih dahulu!', 'error'); 
                    return; 
                }
                if (this.state.cart.length === 0) return;
                
                if (this.state.splitMode) { 
                    const hasSelection = this.state.cart.some(i => i.splitSelected); 
                    if(!hasSelection) return this.showToast('Pilih item untuk di split', 'error'); 
                }
                
                const calc = this.calculateCurrentTotal();
                const totalFinal = Math.round(calc.total);
                
                this.state.tempCashInput = '0'; 
                this.state._cashAmountBeforeSwitch = '0';
                document.getElementById('payment-total-display').innerText = `Rp ${totalFinal.toLocaleString()}`; 
                document.getElementById('modal-payment').classList.remove('hidden'); 
                this.selectPaymentMethod('cash', { force: true }); 
            },
            
            closePaymentModal() { 
                this.state._cashAmountBeforeSwitch = '0';
                document.getElementById('modal-payment').classList.add('hidden'); 
            },

            getPaymentMethodLabel(method) {
                const labels = {
                    cash: 'Tunai',
                    qris: 'QRIS',
                    transfer: 'Transfer',
                    edc: 'EDC',
                    gofood: 'GoFood',
                    grab: 'GrabFood'
                };
                return labels[method] || String(method || 'Tunai').toUpperCase();
            },

            // Fungsi untuk menutup modal mobile (tetap di metode non-tunai yang dipilih)
            closeMobilePaymentDetail() {
                const modal = document.getElementById('modal-payment-detail-mobile');
                if (modal) modal.classList.add('hidden');
            },

            // Batal dari popup QRIS/Transfer mobile -> kembalikan otomatis ke Tunai
            cancelMobilePaymentDetail() {
                this.closeMobilePaymentDetail();
                const restoredCash = this.state._cashAmountBeforeSwitch || '0';
                this.state._cashAmountBeforeSwitch = '0';
                this.selectPaymentMethod('cash', { force: true });
                if (parseInt(restoredCash, 10) > 0) {
                    this.state.tempCashInput = String(restoredCash);
                    this.updateCashDisplay();
                }
            },

            // Fungsi Pilih Metode Pembayaran (UPDATE V3: Cegah salah tekan Tunai -> QRIS)
            selectPaymentMethod(method, options = {}) {
                const prevMethod = this.state.paymentMethod;
                const currentCashAmount = parseInt(String(this.state.tempCashInput || '0').replace(/\D/g, ''), 10) || 0;
                const targetLabel = this.getPaymentMethodLabel(method);

                // Jika kasir sudah input uang tunai (mis. Uang Pas / 20.000) lalu tak sengaja menekan QRIS/non-tunai,
                // minta konfirmasi terlebih dahulu agar tidak diam-diam tercatat sebagai QRIS.
                if (!options.force && prevMethod === 'cash' && method !== 'cash' && currentCashAmount > 0) {
                    this.showConfirm(
                        `Uang tunai Rp ${currentCashAmount.toLocaleString()} sudah diinput. Yakin pindah metode pembayaran ke ${targetLabel}?`,
                        () => {
                            this.selectPaymentMethod(method, {
                                force: true,
                                previousCashInput: String(currentCashAmount)
                            });
                        }
                    );
                    return;
                }

                if (method !== 'cash') {
                    this.state._cashAmountBeforeSwitch = options.previousCashInput || (prevMethod === 'cash' ? String(currentCashAmount) : '0');
                } else {
                    this.state._cashAmountBeforeSwitch = '0';
                }

                // 1. Update State
                this.state.paymentMethod = method;
                
                // --- DETEKSI MOBILE/LANDSCAPE ---
                // Layar dianggap mobile jika lebar < 1024px ATAU tinggi < 600px (HP Miring)
                const isMobile = window.innerWidth < 1024 || window.innerHeight < 600;
                
                // 2. Update UI Tombol (Visual Feedback)
                document.querySelectorAll('.pay-method-btn').forEach(btn => {
                    btn.className = 'pay-method-btn p-2 rounded-lg border border-gray-200 bg-white text-gray-600 font-bold text-[10px] text-center transition-all';
                    // Cek onclick attribute untuk highlight tombol aktif
                    if (btn.getAttribute('onclick').includes(`'${method}'`)) {
                        btn.className = 'pay-method-btn active p-2 rounded-lg border border-blue-600 bg-blue-50 text-blue-700 font-bold text-[10px] text-center shadow-sm transition-all';
                    }
                });
            
                // 3. Siapkan Elemen UI
                const infoSide = document.getElementById('payment-info-side');
                const infoContent = document.getElementById('payment-info-content');
                const paymentWindow = document.getElementById('payment-window');
                
                // Reset Style Mobile agar rapi
                if (isMobile) {
                    if (paymentWindow) paymentWindow.style.width = '';
                    if (infoSide) {
                        infoSide.style.height = "0px"; 
                        infoSide.style.width = "0px"; 
                        infoSide.classList.add('hidden'); // Sembunyikan panel samping di mobile
                    }
                } else if (infoSide) {
                    infoSide.classList.remove('hidden');
                }
            
                // A. JIKA METODE NON-TUNAI (QRIS / TRANSFER)
                if (method === 'qris' || method === 'transfer') {
                    let contentHtml = '';
                    const totalVal = Math.round(this.calculateCurrentTotal().total).toLocaleString();
                    
                    // Generate Konten HTML
                    if (method === 'qris') {
                        let qrContent = this.state.qrisImage ? 
                            `<img src="${this.state.qrisImage}" class="w-48 h-48 object-contain mb-2 border-2 border-gray-100 rounded-xl shadow-sm mx-auto bg-white p-2">` : 
                            `<div class="flex flex-col items-center justify-center bg-gray-50 h-48 w-48 rounded-xl border-2 border-dashed border-gray-300 mb-2 w-full"><i class="fa-solid fa-qrcode text-4xl text-gray-300 mb-2"></i><span class="text-[10px] text-gray-400 font-bold">QRIS Kosong</span></div>`;
                        
                        contentHtml = `
                            <h3 class="font-bold text-lg text-gray-800 mb-1">${this.state.storeName}</h3>
                            <p class="text-[10px] text-gray-400 mb-4">Scan QRIS untuk membayar</p>
                            ${qrContent}
                            <div class="mt-2">
                                <p class="text-[10px] text-gray-400 font-bold uppercase tracking-widest mb-1">Total Tagihan</p>
                                <p class="text-2xl font-black text-gray-800">Rp ${totalVal}</p>
                            </div>
                        `;
                    } else {
                        contentHtml = `
                            <div class="w-16 h-16 bg-blue-50 rounded-full flex items-center justify-center mb-4 text-blue-600 shadow-sm mx-auto">
                                <i class="fa-solid fa-building-columns text-2xl"></i>
                            </div>
                            <h3 class="font-bold text-lg text-gray-800 mb-1">Transfer Bank</h3>
                            <p class="text-[10px] text-gray-400 mb-4">Silakan transfer ke rekening berikut</p>
                            <div class="bg-gray-50 p-4 rounded-xl border border-gray-100 w-full mb-4 text-center">
                                <p class="text-[10px] text-gray-400 uppercase font-bold mb-1 tracking-widest">Nomor Rekening</p>
                                <p class="text-lg font-bold text-gray-800 font-mono select-all break-all leading-relaxed">${this.state.bankAccount || '-'}</p>
                            </div>
                            <div>
                                <p class="text-[10px] text-gray-400 font-bold uppercase tracking-widest mb-1">Total Tagihan</p>
                                <p class="text-2xl font-black text-blue-600">Rp ${totalVal}</p>
                            </div>
                        `;
                    }
            
                    // --- LOGIKA UTAMA: Mobile vs Desktop ---
                    if (isMobile) {
                        // TAMPILKAN POPUP TENGAH (Mobile Landscape/Portrait)
                        const mobileContent = document.getElementById('mobile-payment-content');
                        const mobileModal = document.getElementById('modal-payment-detail-mobile');
                        const confirmBtn = document.getElementById('btn-confirm-mobile-pay-method');
                        if (mobileContent) mobileContent.innerHTML = contentHtml;
                        if (confirmBtn) confirmBtn.innerText = `Lanjut ${targetLabel}`;
                        if (mobileModal) mobileModal.classList.remove('hidden');
                    } else if (infoContent && infoSide && paymentWindow) {
                        // TAMPILKAN PANEL SAMPING (Desktop/Tablet Besar)
                        infoContent.innerHTML = contentHtml;
                        requestAnimationFrame(() => {
                            paymentWindow.style.width = "750px"; 
                            infoSide.style.width = "35%";
                            infoSide.classList.remove('opacity-0', '-translate-x-full');
                            infoSide.classList.add('opacity-100', 'translate-x-0');
                        });
                    }
            
                } else { // B. TUNAI (CASH) atau NON-TUNAI TANPA POPUP (EDC/GoFood/GrabFood)
                    // Tutup semua panel info tambahan
                    this.closeMobilePaymentDetail();
                    
                    if (!isMobile && paymentWindow && infoSide) {
                        requestAnimationFrame(() => {
                            paymentWindow.style.width = "500px";
                            infoSide.style.width = "0px";
                            infoSide.classList.add('opacity-0', '-translate-x-full');
                        });
                    }
                }
            
                // Reset input uang
                this.state.tempCashInput = '0'; 
                this.updateCashDisplay();
            },

            setQuickCash(amount) {
                // Menekan nominal cepat / Uang Pas selalu berarti pembayaran Tunai
                if (this.state.paymentMethod !== 'cash') {
                    this.selectPaymentMethod('cash', { force: true });
                }
                const calc = this.calculateCurrentTotal(); 
                const totalWithTax = Math.round(calc.total);
                
                if (amount === 'exact') { 
                    this.state.tempCashInput = totalWithTax.toString(); 
                } else { 
                    this.state.tempCashInput = amount.toString(); 
                }
                
                this.updateCashDisplay();
            },
            
            numpad(val) { 
                // Menekan tombol angka tunai selalu berarti pembayaran Tunai
                if (this.state.paymentMethod !== 'cash') {
                    this.selectPaymentMethod('cash', { force: true });
                }
                if(val === 'clear') { 
                    this.state.tempCashInput = '0'; 
                } else { 
                    if(this.state.tempCashInput === '0') this.state.tempCashInput = ''; 
                    this.state.tempCashInput += val; 
                } 
                this.updateCashDisplay(); 
            },
            
            updateCashDisplay() {
                const rawInput = this.state.tempCashInput.toString().replace(/\D/g, '');
                const amount = parseInt(rawInput) || 0;
                const cashPaidEl = document.getElementById('cash-paid');
                if (cashPaidEl) cashPaidEl.value = amount.toLocaleString();
                
                const calc = this.calculateCurrentTotal();
                const totalWithTax = Math.round(calc.total);
                const change = amount - totalWithTax; 
                const changeArea = document.getElementById('change-display-area'); 
                const btnProcess = document.getElementById('btn-process-pay');
                const inputLabel = document.getElementById('payment-input-label');
                const quickCashContainer = document.getElementById('quick-cash-container');
                const numpadGrid = document.getElementById('payment-numpad-grid');
                const method = this.state.paymentMethod || 'cash';
                const methodLabel = this.getPaymentMethodLabel(method).toUpperCase();

                const methodBtnClassMap = {
                    cash: 'bg-gray-900 text-white',
                    qris: 'bg-purple-600 text-white',
                    transfer: 'bg-blue-600 text-white',
                    edc: 'bg-indigo-600 text-white',
                    gofood: 'bg-emerald-600 text-white',
                    grab: 'bg-green-600 text-white'
                };
                const activeBtnColor = methodBtnClassMap[method] || 'bg-gray-900 text-white';

                if (btnProcess && !this.state.isProcessing) {
                    btnProcess.innerText = `BAYAR ${methodLabel}`;
                    btnProcess.className = `w-full ${activeBtnColor} py-2 rounded-lg font-bold text-xs shadow-lg mt-2 transition-all disabled:opacity-50 disabled:cursor-not-allowed`;
                }

                if (method !== 'cash') { 
                    if (changeArea) changeArea.classList.add('hidden'); 
                    if (btnProcess) btnProcess.disabled = false; 
                    if (inputLabel) {
                        inputLabel.innerText = `Mode ${methodLabel} (Non-Tunai)`;
                        inputLabel.className = 'absolute top-1 left-2 text-[8px] font-bold text-purple-600 uppercase';
                    }
                    if (quickCashContainer) quickCashContainer.classList.add('opacity-60');
                    if (numpadGrid) numpadGrid.classList.add('opacity-60');
                } else { 
                    if (inputLabel) {
                        inputLabel.innerText = 'Input Tunai';
                        inputLabel.className = 'absolute top-1 left-2 text-[8px] font-bold text-blue-600 uppercase';
                    }
                    if (quickCashContainer) quickCashContainer.classList.remove('opacity-60');
                    if (numpadGrid) numpadGrid.classList.remove('opacity-60');
                    if(change >= 0) { 
                        if (changeArea) changeArea.classList.remove('hidden'); 
                        const changeAmountEl = document.getElementById('change-amount');
                        if (changeAmountEl) changeAmountEl.innerText = `Rp ${change.toLocaleString()}`; 
                        if (btnProcess) btnProcess.disabled = false; 
                    } else { 
                        if (changeArea) changeArea.classList.add('hidden'); 
                        if (btnProcess) btnProcess.disabled = true;
                    } 
                }
            },
            
           async processPayment() {
                if (this.state.isProcessing) return; 
                this.state.isProcessing = true;
                const btn = document.getElementById('btn-process-pay'); 
                const originalText = btn.innerText; 
                btn.innerText = "MEMPROSES..."; 
                btn.disabled = true; 
                btn.classList.add('opacity-75', 'cursor-not-allowed');
                
                await new Promise(r => setTimeout(r, 250));
                
                try {
                    await withExclusiveLock(async () => {
                        const calc = this.calculateCurrentTotal();
                        const finalTotalRounded = Math.round(calc.total);

                        let itemsPaid = [], remainingItems = [];
                        if (this.state.splitMode) {
                            this.state.cart.forEach(item => {
                                if (item.splitSelected) {
                                    const count = item.splitCount || item.qty;
                                    const paidItem = JSON.parse(JSON.stringify(item)); 
                                    paidItem.qty = count; 
                                    itemsPaid.push(paidItem);
                                    if (count < item.qty) { 
                                        remainingItems.push({ ...item, qty: item.qty - count }); 
                                    }
                                } else { 
                                    remainingItems.push(item); 
                                }
                            });
                        } else {
                            itemsPaid = [...this.state.cart];
                        }
                        
                        let payAmount = 0; 
                        if (this.state.paymentMethod === 'cash') { 
                            const rawInput = this.state.tempCashInput.toString().replace(/\D/g, '');
                            payAmount = parseInt(rawInput) || 0; 
                            
                            if (payAmount < finalTotalRounded) { 
                                this.showToast('Uang tunai kurang!', 'error'); 
                                return; 
                            } 
                        } else { 
                            payAmount = finalTotalRounded; 
                        }
                        
                        const change = payAmount - finalTotalRounded;
                        const opId = this.generateId('OP');
                        const currentStore = this.state.stores.find(s => s.name === this.state.currentBranch);
                        const currentStoreId = currentStore ? currentStore.id : (this.state.stores.length > 0 ? this.state.stores[0].id : 'store_default');
                        if (typeof posLogic.evaluateBlackoutCheckoutGuard === 'function') {
                            const blackoutGuard = posLogic.evaluateBlackoutCheckoutGuard({
                                isOnline: this.isDeviceOnline(),
                                localDeviceId: getDeviceId(),
                                primaryBlackoutDeviceId: currentStore?.primaryBlackoutDeviceId,
                                primaryBlackoutDeviceLabel: currentStore?.primaryBlackoutDeviceLabel
                            });
                            if (!blackoutGuard.allowed) {
                                this.showToast(blackoutGuard.reason || 'Mode Blackout: hanya Kasir Utama yang dapat bertransaksi saat offline.', 'error');
                                return;
                            }
                        }
                        const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                        const nextRemainingCart = this.state.splitMode ? remainingItems : [];

                        const itemsPaidWithCost = itemsPaid.map((it) => {
                            const existingCost = Number(it.costPrice ?? it.buyPrice ?? 0);
                            if (existingCost > 0) return { ...it, costPrice: existingCost };
                            const matchedProd = (this.state.products || []).find(
                                (p) => String(p.id) === String(it.id || it.productId)
                            );
                            const prodCost = Number(matchedProd?.costPrice ?? matchedProd?.buyPrice ?? 0);
                            return prodCost > 0 ? { ...it, costPrice: prodCost } : it;
                        });

                        const transaction = {
                            id: this.generateId('TRX'),
                            opId,
                            idempotencyKey: opId,
                            terminalId: this.state.terminalId || 'K01',
                            date: new Date().toISOString(), 
                            items: itemsPaidWithCost, 
                            subtotal: calc.subtotal,
                            tax: calc.tax,
                            service: calc.service,
                            taxRate: calc.taxRate,
                            serviceRate: calc.serviceRate,
                            total: finalTotalRounded, 
                            payAmount: payAmount, 
                            change: change,
                            method: this.state.paymentMethod, 
                            customer: this.state.customerName || 'Guest', 
                            cashier: this.state.cashierName || 'Kasir', 
                            shiftId: this.state.shift ? this.state.shift.startTime : null, 
                            branch: this.state.currentBranch,
                            storeId: currentStoreId,
                            branch_id: currentStoreId,
                            status: 'completed', 
                            synced: false 
                        };

                        // Pre-checkout pull in standalone Drive mode so stock sold out on another device blocks overselling
                        if (!API_URL && this.isDeviceOnline() && typeof this.pullLatestBranchStockFromDrive === 'function') {
                            await this.pullLatestBranchStockFromDrive({ reloadUi: true, timeoutMs: 4000 });
                        }

                        // Satu transaksi IndexedDB atomik: transactions + branch_inventory + products + stock_ledger + pending_uploads + sync_state + cart
                        const checkoutRes = await db.commitCheckoutAtomic({
                            opId,
                            transaction,
                            itemsPaid: itemsPaid.map(i => ({
                                id: String(i.id || i.productId),
                                productId: String(i.id || i.productId),
                                name: i.name,
                                qty: i.qty
                            })),
                            remainingCart: nextRemainingCart,
                            branchId: currentStoreId,
                            branchKey: currentBranchKey,
                            branchName: this.state.currentBranch,
                            cashier: this.state.cashierName || 'Kasir',
                            terminalId: this.state.terminalId || 'K01',
                            note: `Penjualan #${transaction.id}`
                        });

                        if (!checkoutRes.ok && checkoutRes.conflicts && checkoutRes.conflicts.length > 0) {
                            const first = checkoutRes.conflicts[0];
                            this.filterProducts();
                            this.showToast(`Stok tidak cukup: ${first.productName} (sisa ${first.availableStock})`, 'error');
                            return;
                        }
                        if (!checkoutRes.ok) {
                            this.showToast(checkoutRes.errorMessage || 'Transaksi dibatalkan: inventori atau identitas cabang tidak valid', 'error');
                            return;
                        }
                        if (checkoutRes.duplicate) {
                            this.showToast('Transaksi sudah diproses sebelumnya', 'info');
                            return;
                        }

                        // Sinkronkan state memori setelah transaksi DB benar-benar commit
                        const updatedById = new Map(
                            (checkoutRes.updatedProducts || []).map(p => [String(p.id), p])
                        );
                        if (updatedById.size > 0) {
                            this.state.products = this.state.products.map(p =>
                                updatedById.has(String(p.id)) ? updatedById.get(String(p.id)) : p
                            );
                        }
                        this.state.processedOpIds = checkoutRes.processedOpIds || this.state.processedOpIds;
                        this.state.transactions.unshift(checkoutRes.transaction || transaction);
                        if (!Array.isArray(this.state.allTransactions)) this.state.allTransactions = [];
                        this.state.allTransactions.unshift(checkoutRes.transaction || transaction);
                        this.state.pendingUploads = await db.getAll('pending_uploads');
                        this.updatePendingCount();

                        if (this.isDeviceOnline()) {
                            if (API_URL) {
                                this.uploadPendingData();
                            } else if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                googleDriveBridge.scheduleDriveSync();
                            }
                        }
                        if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                            googleDriveBridge.broadcastLanUpdate({
                                opId,
                                branchId: currentStoreId,
                                scope: 'branch',
                                kind: 'checkout',
                                branchInventory: checkoutRes.updatedInventories || (checkoutRes.updatedProducts || []).map(p => ({
                                    id: `${currentStoreId}::${p.id}`,
                                    branch_id: currentStoreId,
                                    product_id: String(p.id),
                                    quantity: p.stock ?? null,
                                    updated_at: Date.now(),
                                    version: Number(p.version || 1),
                                })),
                                transaction: checkoutRes.transaction || transaction,
                                ledgerEntries: checkoutRes.ledgerEntries,
                            });
                        }
                        
                        if(this.state.splitMode) { 
                            this.state.cart = remainingItems; 
                            if(this.state.cart.length === 0) { 
                                this.state.customerName = ''; 
                                this.state.splitMode = false; 
                            } 
                        } else { 
                            this.state.cart = []; 
                            this.state.customerName = ''; 
                        }
                        
                        broadcastStateChange('checkout_completed', { txId: transaction.id, terminalId: transaction.terminalId });
                        
                        this.closePaymentModal(); 
                        this.updateCartUI();
                        this.filterProducts(); 

                        // Deteksi otomatis printer Bluetooth: hanya cetak jika printer terhubung; tanpa pratinjau print browser
                        this.printReceipt(transaction, { skipBrowserPrint: true }); 
                        this.showToast('Pembayaran Berhasil & Stok Diupdate', 'success');
                    });

                } catch(e) { 
                    console.error(e); 
                    this.showToast('Terjadi kesalahan proses', 'error'); 
                } finally { 
                    this.state.isProcessing = false; 
                    btn.innerText = originalText; 
                    btn.disabled = false; 
                    btn.classList.remove('opacity-75', 'cursor-not-allowed'); 
                    this.updateCashDisplay();
                }
            },
                    
            async openSaveBillModal() { 
                if(this.state.cart.length === 0) return this.showToast('Keranjang kosong', 'error'); 
                document.getElementById('save-bill-name').value = this.state.customerName || ''; 
                document.getElementById('modal-save-bill').classList.remove('hidden'); 
            },
            
            async confirmSaveBill() {
                const name = document.getElementById('save-bill-name').value; 
                const billId = this.generateId('BILL');
                
                // 1. Buat Data Bill
                const bill = { 
                    id: billId, 
                    cart: JSON.parse(JSON.stringify(this.state.cart)), 
                    customer: name || 'Guest', 
                    total: this.state.cart.reduce((a, b) => a + (b.price * b.qty), 0), 
                    date: new Date().toISOString() 
                };
                
                // 2. Simpan ke Daftar Bill
                this.state.bills.push(bill);
                
                // 3. Kosongkan Data Keranjang
                this.state.cart = [];
                this.state.customerName = '';
                this.state.splitMode = false; // Matikan split mode jika aktif
                
                // 4. Simpan Perubahan ke Database
                await this.saveBillToDB(bill);
                await this.saveCartToDB(); // Menyimpan keranjang yang sudah kosong
                
                // 5. Tutup Modal & Tampilkan Pesan
                document.getElementById('modal-save-bill').classList.add('hidden'); 
                this.showToast('Bill disimpan', 'success');
                
                // 6. UPDATE TAMPILAN (Bagian ini yang sebelumnya kurang)
                this.updateCartUI(); 
            },
            
            setHistoryPage(page) {
                this.state.historyPage = Math.max(1, Number(page) || 1);
                this.renderHistory();
            },

            renderHistory() {
                const container = document.getElementById('history-list');
                const pagContainer = document.getElementById('history-pagination');
                if (!container) return;
                const currentShiftID = this.state.shift ? this.state.shift.startTime : null;
                
                if (!currentShiftID) {
                     container.innerHTML = '<tr><td colspan="6" class="text-center py-6 text-gray-400">Silakan mulai shift terlebih dahulu.</td></tr>';
                     if (pagContainer) pagContainer.innerHTML = '';
                     return;
                }

                const shiftTransactions = this.state.transactions
                    .filter(t => t.shiftId === currentShiftID)
                    .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
              
                if(shiftTransactions.length === 0) { 
                    container.innerHTML = '<tr><td colspan="6" class="text-center py-6 text-gray-400">Belum ada transaksi di shift ini.</td></tr>';
                    if (pagContainer) pagContainer.innerHTML = '';
                    return; 
                }
                
                const paged = this.paginateArray(shiftTransactions, this.state.historyPage || 1, 15);
                this.state.historyPage = paged.page;

                container.innerHTML = paged.items.map(trx => `<tr class="hover:bg-gray-50 cursor-pointer transition-colors" onclick="app.openTransactionDetail('${this.escapeHtml(trx.id)}')"><td class="px-6 py-4 font-medium text-gray-900 flex items-center gap-2">${trx.synced ? '<i class="fa-solid fa-cloud-check text-green-500 text-xs" title="Tersinkronisasi"></i>' : '<i class="fa-solid fa-cloud-arrow-up text-orange-400 text-xs animate-pulse" title="Menunggu Sync"></i>'}${this.escapeHtml(trx.id)}</td><td class="px-6 py-4">${new Date(trx.date).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</td><td class="px-6 py-4 uppercase text-xs font-bold text-gray-500">${this.escapeHtml(trx.method)}</td><td class="px-6 py-4 text-right font-bold text-gray-800">Rp ${Number(trx.total || 0).toLocaleString()}</td><td class="px-6 py-4 text-center"><span class="px-2 py-1 rounded text-[10px] font-bold ${trx.status === 'cancelled' ? 'bg-red-100 text-red-600' : (trx.status === 'pending_cancel' ? 'bg-orange-100 text-orange-600' : 'bg-green-100 text-green-600')}">${trx.status === 'pending_cancel' ? 'REQ. BATAL' : this.escapeHtml(String(trx.status || '').toUpperCase())}</span></td><td class="px-6 py-4 text-center"><i class="fa-solid fa-chevron-right text-gray-300"></i></td></tr>`).join('');
                if (pagContainer) {
                    pagContainer.innerHTML = this.renderPaginationBar(paged, 'app.setHistoryPage');
                }
            },
            
            openTransactionDetail(trxOrId, options = {}) {
                const trx = typeof trxOrId === 'object' && trxOrId !== null
                    ? trxOrId
                    : (this.state.transactions.find(t => t.id === trxOrId) ||
                       (typeof this.getAdminTransactions === 'function' ? this.getAdminTransactions().find(t => t.id === trxOrId) : null));
                if (!trx) return;

                const isAdminOrReadOnly = Boolean(options.fromAdmin || options.readOnly || this.state.currentMode === 'admin');
                const items = Array.isArray(trx.items) ? trx.items : [];
                const branchLabel = trx.branch || this.state.stores.find(x => x.id === trx.storeId || x.branch_id === trx.branch_id)?.name || 'Pusat';
                const statusStr = String(trx.status || 'completed');
                const statusBadge = statusStr === 'cancelled'
                    ? '<span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-red-100 text-red-700">DIBATALKAN</span>'
                    : (statusStr === 'pending_cancel'
                        ? '<span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-orange-100 text-orange-700">REQ. BATAL</span>'
                        : '<span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700">SELESAI</span>');
                const methodLabel = String(trx.method || trx.paymentMethod || 'cash').toUpperCase();
                const subtotalVal = Number(trx.subtotal ?? items.reduce((s, it) => s + Math.max(0, (Number(it.price || 0) * Number(it.qty || 1)) - Number(it.voucher || 0)), 0));
                const taxVal = Number(trx.tax || 0);
                const serviceVal = Number(trx.service || 0);
                const totalVal = Number(trx.total || 0);
                const payAmountVal = Number(trx.payAmount ?? trx.paid ?? trx.cash ?? totalVal);
                const changeVal = Number(trx.change ?? Math.max(0, payAmountVal - totalVal));
                const totalItemVoucher = items.reduce((s, it) => s + Number(it.voucher || 0), 0);
                const trxDiscount = Number(trx.discount ?? trx.discountAmount ?? 0);
                const totalDiscountVal = trxDiscount > 0 ? trxDiscount : totalItemVoucher;
                const voucherCodeLabel = trx.voucherCode ? ` (${this.escapeHtml(String(trx.voucherCode))})` : '';
                const trxNoteText = String(trx.note || trx.notes || '').trim();

                const subtitleEl = document.getElementById('detail-subtitle');
                if (subtitleEl) {
                    subtitleEl.textContent = `${trx.id || '-'} • ${new Date(trx.date).toLocaleString('id-ID')}`;
                }

                const detailContainer = document.getElementById('detail-content');
                detailContainer.innerHTML = `
                    <div class="text-center mb-5 pb-4 border-b border-gray-100">
                        <div class="flex items-center justify-center gap-2 mb-1.5">
                            ${statusBadge}
                            <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-100">${this.escapeHtml(methodLabel)}</span>
                        </div>
                        <h2 class="text-2xl font-extrabold text-gray-900">Rp ${totalVal.toLocaleString('id-ID')}</h2>
                        <p class="text-xs text-gray-400 mt-1">${new Date(trx.date).toLocaleString('id-ID')}</p>
                    </div>

                    <div class="grid grid-cols-2 gap-2.5 bg-gray-50 rounded-xl p-3.5 border border-gray-100 text-xs mb-5">
                        <div>
                            <span class="text-gray-400 block text-[10px] uppercase font-bold">ID Transaksi</span>
                            <span class="font-mono font-bold text-gray-800 break-all">${this.escapeHtml(trx.id || '-')}</span>
                        </div>
                        <div>
                            <span class="text-gray-400 block text-[10px] uppercase font-bold">Cabang</span>
                            <span class="font-bold text-gray-800">${this.escapeHtml(branchLabel)}</span>
                        </div>
                        <div>
                            <span class="text-gray-400 block text-[10px] uppercase font-bold">Pelanggan</span>
                            <span class="font-semibold text-gray-700">${this.escapeHtml(trx.customer || 'Guest')}</span>
                        </div>
                        <div>
                            <span class="text-gray-400 block text-[10px] uppercase font-bold">Kasir / Terminal</span>
                            <span class="font-semibold text-gray-700">${this.escapeHtml(trx.cashier || 'Kasir')} (${this.escapeHtml(trx.terminalId || 'K01')})</span>
                        </div>
                    </div>

                    <div class="mb-4">
                        <div class="text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-2">Daftar Pesanan (${items.reduce((s, it) => s + Number(it.qty || 1), 0)} item)</div>
                        <div class="divide-y divide-gray-100 border border-gray-100 rounded-xl overflow-hidden bg-white">
                            ${items.length === 0
                                ? '<div class="p-4 text-center text-xs text-gray-400">Rincian item tidak tersedia pada transaksi ini.</div>'
                                : items.map(item => {
                                    const qty = Number(item.qty || 1);
                                    const price = Number(item.price || 0);
                                    const disc = Number(item.voucher || 0);
                                    const lineTotal = Math.max(0, (price * qty) - disc);
                                    const notesHtml = (item.notes || item.note) ? `<div class="text-[11px] text-gray-400 italic mt-0.5">"${this.escapeHtml(item.notes || item.note)}"</div>` : '';
                                    const rawOrderType = String(item.orderType || trx.orderType || 'dine-in').toLowerCase();
                                    const isTakeAway = rawOrderType.includes('take');
                                    const typeHtml = isTakeAway
                                        ? `<span class="text-[10px] bg-amber-100 text-amber-800 font-bold px-1.5 py-0.5 rounded ml-1.5">Take Away</span>`
                                        : `<span class="text-[10px] bg-gray-100 text-gray-600 font-semibold px-1.5 py-0.5 rounded ml-1.5">Dine In</span>`;
                                    const discHtml = disc > 0 ? `<div class="text-[11px] text-emerald-600 font-medium">Diskon/Voucher: -Rp ${disc.toLocaleString('id-ID')}</div>` : '';
                                    return `<div class="flex justify-between items-start gap-3 p-3 text-sm">
                                        <div class="min-w-0 flex-1">
                                            <div class="font-bold text-gray-800">${this.escapeHtml(item.name || 'Produk')}${typeHtml}</div>
                                            <div class="text-xs text-gray-500 mt-0.5">${qty} × Rp ${price.toLocaleString('id-ID')}</div>
                                            ${discHtml}
                                            ${notesHtml}
                                        </div>
                                        <div class="font-bold text-gray-900 whitespace-nowrap">Rp ${lineTotal.toLocaleString('id-ID')}</div>
                                    </div>`;
                                }).join('')}
                        </div>
                        ${trxNoteText ? `<div class="mt-2.5 px-3 py-2 rounded-lg bg-amber-50 border border-amber-100 text-xs text-amber-900"><span class="font-bold">Catatan:</span> ${this.escapeHtml(trxNoteText)}</div>` : ''}
                    </div>

                    <div class="pt-3 border-t border-gray-100 space-y-1.5 text-xs">
                        <div class="flex justify-between text-gray-600"><span>Subtotal</span><span class="font-semibold">Rp ${subtotalVal.toLocaleString('id-ID')}</span></div>
                        ${totalDiscountVal > 0 ? `<div class="flex justify-between text-emerald-600"><span>Diskon / Voucher${voucherCodeLabel}</span><span class="font-semibold">-Rp ${totalDiscountVal.toLocaleString('id-ID')}</span></div>` : ''}
                        ${taxVal > 0 ? `<div class="flex justify-between text-gray-600"><span>Pajak${trx.taxRate ? ` (${trx.taxRate}%)` : ''}</span><span class="font-semibold">Rp ${taxVal.toLocaleString('id-ID')}</span></div>` : ''}
                        ${serviceVal > 0 ? `<div class="flex justify-between text-gray-600"><span>Service${trx.serviceRate ? ` (${trx.serviceRate}%)` : ''}</span><span class="font-semibold">Rp ${serviceVal.toLocaleString('id-ID')}</span></div>` : ''}
                        <div class="flex justify-between text-sm font-extrabold text-gray-900 pt-2 border-t border-gray-100"><span>Total Bayar</span><span>Rp ${totalVal.toLocaleString('id-ID')}</span></div>
                        <div class="flex justify-between text-gray-500 pt-1"><span>Metode Pembayaran</span><span class="font-bold text-gray-800">${this.escapeHtml(methodLabel)}</span></div>
                        <div class="flex justify-between text-gray-500"><span>Jumlah Dibayar</span><span class="font-semibold text-gray-700">Rp ${payAmountVal.toLocaleString('id-ID')}</span></div>
                        <div class="flex justify-between text-gray-500"><span>Kembalian</span><span class="font-semibold text-gray-700">Rp ${changeVal.toLocaleString('id-ID')}</span></div>
                    </div>
                `;

                const reprintBtn = document.getElementById('btn-reprint-detail');
                if (reprintBtn) {
                    reprintBtn.onclick = () => app.printReceipt(trx);
                }
                const cancelBtn = document.getElementById('btn-request-cancel');
                const closeBtn = document.getElementById('btn-close-detail');
                if (cancelBtn) {
                    cancelBtn.onclick = function() { app.requestCancelAuth(trx.id); };
                    if (isAdminOrReadOnly || statusStr === 'cancelled' || statusStr === 'pending_cancel') {
                        cancelBtn.classList.add('hidden');
                        if (closeBtn) closeBtn.classList.remove('hidden');
                    } else {
                        cancelBtn.classList.remove('hidden');
                        if (closeBtn) closeBtn.classList.add('hidden');
                    }
                }

                document.getElementById('modal-detail').classList.remove('hidden');
            },
            
            reprint(trxId) {},
            
            async requestCancelAuth(trxId) {
                this.showConfirm("Ajukan permintaan pembatalan untuk transaksi ini?", async () => {
                    const t = this.state.transactions.find(x => x.id === trxId);
                    if(t) { 
                        t.status = 'pending_cancel'; 
                        
                        // Update in IndexedDB
                        await this.saveTransactionToDB(t);
                        
                        // Tambahkan ke pending uploads
                        await this.addToPendingUploads({
                            type: 'transaction',
                            action: 'update',
                            id: t.id,
                            data: t
                        });
                        
                        this.renderHistory(); 
                        document.getElementById('modal-detail').classList.add('hidden'); 
                        this.showToast('Request batal terkirim', 'info'); 
                    }
                });
            },
            
            toggleBillingList() { 
                const modal = document.getElementById('modal-billing'); 
                modal.classList.toggle('hidden'); 
                if(!modal.classList.contains('hidden')) this.renderBillingList(); 
            },
            
            renderBillingList() {
                const container = document.getElementById('billing-list-container'); 
                if(this.state.bills.length === 0) { 
                    container.innerHTML = '<p class="text-center text-gray-400 mt-4">Belum ada bill tersimpan.</p>'; 
                    return; 
                }
                
                container.innerHTML = this.state.bills.map((bill, index) => `<div class="bg-white border border-gray-200 rounded-xl p-3 shadow-sm"><div class="flex justify-between items-start mb-2"><div><h4 class="font-bold text-gray-800">${this.escapeHtml(bill.customer)}</h4><span class="text-xs text-gray-500">${this.escapeHtml(bill.id)}</span></div><span class="text-sm font-bold text-blue-600">Rp ${Number(bill.total || 0).toLocaleString()}</span></div><p class="text-xs text-gray-400 mb-3">${new Date(bill.date).toLocaleString()}</p><div class="flex gap-2"><button onclick="app.loadBill(${index})" class="flex-1 py-1.5 bg-blue-50 text-blue-600 rounded text-xs font-bold hover:bg-blue-100">Load</button><button onclick="app.deleteBill(${index})" class="py-1.5 px-3 bg-red-50 text-red-500 rounded text-xs hover:bg-red-100"><i class="fa-solid fa-trash"></i></button></div></div>`).join('');
            },
            
            async loadBill(index) { 
                if(this.state.cart.length > 0) { 
                    this.showConfirm('Timpa keranjang saat ini?', () => { this._performLoadBill(index); }); 
                } else { 
                    this._performLoadBill(index); 
                } 
            },
            
            async _performLoadBill(index) { 
                const bill = this.state.bills[index]; 
                this.state.cart = bill.cart; 
                this.state.customerName = bill.customer; 
                this.state.bills.splice(index, 1); 
                
                // Save cart to IndexedDB
                await this.saveCartToDB();
                
                // Delete bill from IndexedDB
                await this.deleteBillFromDB(bill.id);
                
                this.updateCartUI(); 
                this.toggleBillingList(); 
            },
            
            async deleteBill(index) { 
                this.showConfirm('Hapus bill ini?', async () => { 
                    const bill = this.state.bills[index];
                    this.state.bills.splice(index, 1); 
                    
                    // Delete from IndexedDB
                    await this.deleteBillFromDB(bill.id);
                    
                    this.renderBillingList(); 
                }); 
            },
            
            toggleSplitMode() {
                if(this.state.cart.length === 0) return; 
                this.state.splitMode = !this.state.splitMode; 
                this.state.cart.forEach(item => { 
                    item.splitSelected = false; 
                    item.splitCount = 0; 
                });
                
                const btn = document.getElementById('btn-split'); 
                if(this.state.splitMode) { 
                    btn.classList.add('bg-purple-600', 'text-white'); 
                    btn.classList.remove('bg-purple-50', 'text-purple-600'); 
                    this.showToast('Mode Split Aktif. Pilih item.', 'info'); 
                } else { 
                    btn.classList.remove('bg-purple-600', 'text-white'); 
                    btn.classList.add('bg-purple-50', 'text-purple-600'); 
                }
                
                this.updateCartUI();
            },
            
            handleCartItemClick(index) { 
                if (this.state.splitMode) { 
                    const item = this.state.cart[index]; 
                    if (item.qty > 1) { 
                        this.openSplitQtyModal(index); 
                    } else { 
                        item.splitSelected = !item.splitSelected; 
                        item.splitCount = item.splitSelected ? 1 : 0; 
                        this.updateCartUI(); 
                    } 
                } else { 
                    this.openCartItemModal(index); 
                } 
            },
            
            openSplitQtyModal(index) { 
                this.state.tempSplitItemIndex = index; 
                const item = this.state.cart[index]; 
                document.getElementById('split-qty-val').innerText = item.splitCount > 0 ? item.splitCount : 1; 
                document.getElementById('modal-split-qty').classList.remove('hidden'); 
            },
            
            increaseSplitQty() { 
                const index = this.state.tempSplitItemIndex; 
                const maxQty = this.state.cart[index].qty; 
                const el = document.getElementById('split-qty-val'); 
                let val = parseInt(el.innerText); 
                if (val < maxQty) { 
                    el.innerText = val + 1; 
                } 
            },
            
            decreaseSplitQty() { 
                const el = document.getElementById('split-qty-val'); 
                let val = parseInt(el.innerText); 
                if (val > 1) { 
                    el.innerText = val - 1; 
                } 
            },
            
            confirmSplitQty() { 
                const index = this.state.tempSplitItemIndex; 
                const val = parseInt(document.getElementById('split-qty-val').innerText); 
                this.state.cart[index].splitCount = val; 
                this.state.cart[index].splitSelected = true; 
                document.getElementById('modal-split-qty').classList.add('hidden'); 
                this.updateCartUI(); 
            },

// --- FUNGSI MODAL EDIT ITEM (YANG HILANG) ---
            
            openCartItemModal(index) { 
                this.state.editingCartIndex = index; 
                const item = this.state.cart[index]; 
                
                // Isi data ke elemen HTML
                document.getElementById('item-detail-name').innerText = item.name; 
                document.getElementById('item-detail-qty').innerText = item.qty; 
                document.getElementById('item-detail-note').value = item.notes || ''; 
                
                // Siapkan voucher sementara
                if(!item.voucherIds) item.voucherIds = []; 
                this.state.tempVoucherIds = [...item.voucherIds]; 
                
                // Set tipe pesanan (Dine In / Take Away)
                const currentType = item.orderType || this.state.orderType;
                this.setItemType(currentType); 
                
                this.renderVoucherSelection(); 
                document.getElementById('modal-cart-item').classList.remove('hidden'); 
            },

            decreaseItemQty() { 
                const qtyEl = document.getElementById('item-detail-qty'); 
                let qty = parseInt(qtyEl.innerText); 
                if (qty > 1) { 
                    qty--; 
                    qtyEl.innerText = qty; 
                } 
            },

            setItemType(type) { 
                this.updateModalTypeUI(type); 
                document.getElementById('modal-cart-item').dataset.tempType = type; 
            },

            updateModalTypeUI(type) {
                const btnDine = document.getElementById('item-btn-dine-in'); 
                const btnTake = document.getElementById('item-btn-take-away');
                
                if (type === 'dine-in') { 
                    btnDine.className = 'flex-1 py-2 text-xs font-bold rounded-lg bg-white text-blue-600 shadow-sm border border-gray-200 transition-all'; 
                    btnTake.className = 'flex-1 py-2 text-xs font-bold rounded-lg text-gray-500 hover:bg-gray-200 transition-all'; 
                } else { 
                    btnDine.className = 'flex-1 py-2 text-xs font-bold rounded-lg text-gray-500 hover:bg-gray-200 transition-all'; 
                    btnTake.className = 'flex-1 py-2 text-xs font-bold rounded-lg bg-white text-blue-600 shadow-sm border border-gray-200 transition-all'; 
                }
            },
            
            // ---------------------------------------------
            
            renderVoucherSelection() {
                const container = document.getElementById('voucher-selection-list'); 
                const selectedIds = this.state.tempVoucherIds || [];
                
                if(this.state.vouchers.length === 0) { 
                    container.innerHTML = '<p class="text-xs text-gray-400 italic text-center mt-4">Tidak ada voucher tersedia.</p>'; 
                    return; 
                }
                
                container.innerHTML = this.state.vouchers.map(v => { 
                    const isSelected = selectedIds.includes(v.id); 
                    
                    // --- LOGIKA BARU: Tentukan Simbol (%) atau (Rp) ---
                    let displayAmount = '';
                    if (v.type === 'percent') {
                        displayAmount = `${v.amount}%`; // Tampilkan % jika tipe persen
                    } else {
                        displayAmount = `Rp ${v.amount.toLocaleString()}`; // Tampilkan Rp jika tipe nominal
                    }
                    // --------------------------------------------------

                    return `
                        <div onclick="app.toggleVoucherInModal('${v.id}')" class="border rounded-lg p-3 cursor-pointer transition-all ${isSelected ? 'bg-blue-600 text-white border-blue-600 ring-2 ring-blue-200' : 'bg-white text-gray-600 border-gray-200 hover:bg-blue-50'}">
                            <div class="flex justify-between items-center">
                                <div>
                                    <p class="font-bold text-xs">${v.code}</p>
                                    <p class="text-[9px] opacity-80">${v.desc || v.description || ''}</p>
                                </div>
                                <span class="text-xs font-mono font-bold">${displayAmount}</span>
                            </div>
                        </div>`
                }).join('');
            },
            
            toggleVoucherInModal(id) { 
                const idx = this.state.tempVoucherIds.indexOf(id); 
                if (idx > -1) { 
                    this.state.tempVoucherIds.splice(idx, 1); 
                } else { 
                    this.state.tempVoucherIds.push(id); 
                } 
                this.renderVoucherSelection(); 
            },
            
            closeCartItemModal() { 
                document.getElementById('modal-cart-item').classList.add('hidden'); 
                this.state.editingCartIndex = null; 
            },
            
          increaseItemQty() { 
    const index = this.state.editingCartIndex;
    if (index === null) return;

    // Ambil data item dari keranjang & cek stok produk aslinya
    const cartItem = this.state.cart[index];
    const product = this.state.products.find(p => p.id === cartItem.id);
    const qtyEl = document.getElementById('item-detail-qty'); 
    let currentQty = parseInt(qtyEl.innerText); 

    // VALIDASI STOK (Hanya jika produk ditemukan & stok terbatas)
    if (product && product.stock !== null && product.stock !== undefined && product.stock !== '') {
        const maxStock = parseInt(product.stock);
        if (currentQty >= maxStock) {
            this.playBeep(true); // Suara error
            return this.showToast(`Maksimal stok tersedia: ${maxStock}`, 'error');
        }
    }

    // Jika aman, tambah qty
    currentQty++; 
    qtyEl.innerText = currentQty; 
},

            async saveCartItem() {
    const index = this.state.editingCartIndex; 
    if (index === null) return;
    
    const qty = parseInt(document.getElementById('item-detail-qty').innerText); 
    const notes = document.getElementById('item-detail-note').value; 
    const type = document.getElementById('modal-cart-item').dataset.tempType;
    
    // --- VALIDASI TAMBAHAN: CEK STOK SEBELUM SIMPAN ---
    const cartItem = this.state.cart[index];
    const product = this.state.products.find(p => p.id === cartItem.id);
    
    if (product && product.stock !== null && product.stock !== undefined && product.stock !== '') {
        const maxStock = parseInt(product.stock);
        if (qty > maxStock) {
            return this.showToast(`Gagal! Jumlah melebihi stok (${maxStock})`, 'error');
        }
    }
    // --------------------------------------------------

    const selectedIds = this.state.tempVoucherIds || []; 
    const itemPrice = this.state.cart[index].price;
    const voucherTotal = typeof posLogic.computeVoucherDiscount === 'function'
        ? posLogic.computeVoucherDiscount(itemPrice, qty, selectedIds, this.state.vouchers || [])
        : (() => {
            const lineGross = Math.max(0, itemPrice * qty);
            let sum = 0;
            selectedIds.forEach(id => {
                const v = this.state.vouchers.find(x => x.id === id);
                if (v) {
                    sum += v.type === 'percent' ? (lineGross * (v.amount / 100)) : v.amount;
                }
            });
            return Math.min(lineGross, Math.max(0, Math.round(sum)));
        })();
    
    this.state.cart[index].qty = qty;
    this.state.cart[index].notes = notes;
    this.state.cart[index].orderType = type;
    this.state.cart[index].voucherIds = selectedIds;
    this.state.cart[index].voucher = voucherTotal; 
    
   // Save cart to IndexedDB
    await this.saveCartToDB();
    
    this.updateCartUI(); 
    this.closeCartItemModal();
    
    // HAPUS BARIS INI:
    // this.showToast('Item diperbarui', 'success');
},

            deleteCartItemFromModal() { 
                this.showConfirm("Hapus item ini dari keranjang?", async () => { 
                    const index = this.state.editingCartIndex; 
                    if (index !== null) { 
                        this.state.cart.splice(index, 1); 
                        
                        // Save cart to IndexedDB
                        await this.saveCartToDB();
                        
                        this.updateCartUI(); 
                        this.closeCartItemModal(); 
                    } 
                }); 
            },

            checkNetwork() { 
                this.updateNetworkStatus(navigator.onLine); 
            },
            
            updateNetworkStatus(isOnline) {
                const el = document.getElementById('network-indicator'); 
                const txt = document.getElementById('network-text');
                
                if(isOnline) { 
                    el.className = "w-3 h-3 rounded-full bg-green-500 shadow-sm"; 
                    txt.innerText = "Online"; 
                    txt.className = "text-[10px] text-green-600 mt-1 font-bold"; 
                } else { 
                    el.className = "w-3 h-3 rounded-full bg-red-500 shadow-sm animate-pulse"; 
                    txt.innerText = "Offline"; 
                    txt.className = "text-[10px] text-red-500 mt-1 font-bold"; 
                }
                
                this.updatePendingCount();
            },
            
            updatePendingCount() {
                const pendingQueue = this.state.pendingUploads ? this.state.pendingUploads.length : 0;
                const unsyncedTx = Array.isArray(this.state.transactions)
                    ? this.state.transactions.filter(t => !t.synced).length
                    : 0;
                const count = Math.max(pendingQueue, unsyncedTx);

                const el = document.getElementById('pending-count');
                if (el) {
                    if (count > 0) {
                        el.innerText = `(${count})`;
                        el.classList.remove('hidden');
                    } else {
                        el.classList.add('hidden');
                    }
                }

                const histBadge = document.getElementById('history-pending-badge');
                if (histBadge) {
                    if (count > 0) {
                        histBadge.innerText = `${count} data menunggu sinkronisasi Google Drive`;
                        histBadge.classList.remove('hidden');
                    } else {
                        histBadge.classList.add('hidden');
                    }
                }

                const kasirBadge = document.getElementById('kasir-sync-pending-badge');
                if (kasirBadge) {
                    if (count > 0) {
                        kasirBadge.innerText = `${count} Menunggu Sync`;
                        kasirBadge.className = 'px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 text-xs font-bold border border-amber-200';
                    } else {
                        kasirBadge.innerText = 'Tersinkron';
                        kasirBadge.className = 'px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 text-xs font-bold border border-emerald-200';
                    }
                }
            },
            
            // --- ADMIN FUNCTIONS ---
            openBluetoothModal() {
                document.getElementById('modal-bluetooth').classList.remove('hidden');
            },
            
            setupMobileUI() {
                if (window.innerWidth < 768) {
                    document.getElementById('admin-sidebar').classList.add('-translate-x-full');
                }
            },
            
            escapeHtml(text) {
                if (text === null || text === undefined) return '';
                return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
            },

            updateAppIdentity() {
                const img = document.getElementById('sidebar-logo-img');
                const txt = document.getElementById('sidebar-logo-text');
                if (img && txt) {
                    if (this.state.appLogo) {
                        img.src = this.state.appLogo; 
                        img.classList.remove('hidden'); 
                        txt.classList.add('hidden');
                    } else {
                        img.classList.add('hidden'); 
                        txt.innerText = 'N';
                        txt.classList.remove('hidden');
                    }
                }
                const kasirImg = document.getElementById('kasir-logo-img');
                const kasirTxt = document.getElementById('kasir-logo-text');
                if (kasirImg && kasirTxt) {
                    if (this.state.appLogo) {
                        kasirImg.src = this.state.appLogo;
                        kasirImg.classList.remove('hidden');
                        kasirTxt.classList.add('hidden');
                    } else {
                        kasirImg.classList.add('hidden');
                        kasirTxt.innerText = 'N';
                        kasirTxt.classList.remove('hidden');
                    }
                }
                const loginImg = document.getElementById('login-logo-img');
                const loginTxt = document.getElementById('login-logo-text');
                const loginTitle = document.getElementById('login-store-title');
                if (loginTitle) {
                    loginTitle.innerText = this.state.storeName || 'NUSAPOS';
                }
                if (loginImg && loginTxt) {
                    if (this.state.appLogo) {
                        loginImg.src = this.state.appLogo;
                        loginImg.classList.remove('hidden');
                        loginTxt.classList.add('hidden');
                    } else {
                        loginImg.classList.add('hidden');
                        loginTxt.innerText = 'N';
                        loginTxt.classList.remove('hidden');
                    }
                }
            },

            toggleAdminSidebar() {
                const sb = document.getElementById('admin-sidebar');
                const backdrop = document.getElementById('admin-sidebar-backdrop');
                if (!sb) return;
                if (window.innerWidth < 768) {
                    const isOpen = !sb.classList.contains('-translate-x-full');
                    if (isOpen) {
                        sb.classList.add('-translate-x-full');
                        if (backdrop) backdrop.classList.add('hidden');
                    } else {
                        sb.classList.remove('-translate-x-full');
                        if (backdrop) backdrop.classList.remove('hidden');
                    }
                } else {
                    this.state.adminSidebarMinimized = !this.state.adminSidebarMinimized;
                    sb.classList.toggle('w-64'); 
                    sb.classList.toggle('w-20'); 
                    sb.classList.toggle('sidebar-minimized');
                }
            },

            closeAdminSidebar() {
                const sb = document.getElementById('admin-sidebar');
                const backdrop = document.getElementById('admin-sidebar-backdrop');
                if (window.innerWidth < 768 && sb) {
                    sb.classList.add('-translate-x-full');
                }
                if (backdrop) backdrop.classList.add('hidden');
            },

            destroyDashboardCharts() {
                if (this.chartInstance) {
                    this.chartInstance.destroy();
                    this.chartInstance = null;
                }
                if (this.trendChartInstance) {
                    this.trendChartInstance.destroy();
                    this.trendChartInstance = null;
                }
                if (this.categoryChartInstance) {
                    this.categoryChartInstance.destroy();
                    this.categoryChartInstance = null;
                }
            },

            toggleVeloDropdown(forceOpen) {
                const sb = document.getElementById('admin-sidebar');
                if (sb && sb.classList.contains('sidebar-minimized') && window.innerWidth >= 768) {
                    this.state.adminSidebarMinimized = false;
                    sb.classList.remove('w-20', 'sidebar-minimized');
                    sb.classList.add('w-64');
                }
                const menu = document.getElementById('velo-dropdown-menu');
                const chevron = document.getElementById('velo-dropdown-chevron');
                const btn = document.getElementById('btn-velo-dropdown');
                if (!menu) return;
                const willOpen = typeof forceOpen === 'boolean' ? forceOpen : menu.classList.contains('hidden');
                if (willOpen) {
                    menu.classList.remove('hidden');
                    if (chevron) chevron.classList.add('rotate-180');
                    if (btn) btn.setAttribute('aria-expanded', 'true');
                } else {
                    menu.classList.add('hidden');
                    if (chevron) chevron.classList.remove('rotate-180');
                    if (btn) btn.setAttribute('aria-expanded', 'false');
                }
            },

            switchAdminTab(tab, options = {}) {
                // UI Clean up
                this.destroyDashboardCharts();
                this.closeAdminSidebar();

                const veloTabs = ['velo_ingredients', 'velo_recipes', 'velo_forecast', 'velo_valuation', 'velo_profit'];
                const isVeloTab = veloTabs.includes(tab);

                if (!options.fromBack && typeof backNavigation.pushNavigationTab === 'function') {
                    this.state.backNavState = backNavigation.pushNavigationTab(this.ensureBackNavState(), 'admin', tab);
                }
                this.state.activeAdminTab = tab;
                if (this.state.currentMode === 'admin' && this.state.kasirSession) {
                    void this.persistActiveSession(this.state.kasirSession, 'admin');
                }
                
                document.querySelectorAll('.admin-nav-item').forEach(e => e.classList.remove('active', 'text-blue-600', 'bg-blue-50/80'));
                const btn = document.getElementById('tab-btn-' + tab);
                if(btn) btn.classList.add('active', 'text-blue-600');
                const veloParentBtn = document.getElementById('btn-velo-dropdown');
                if (veloParentBtn) {
                    if (isVeloTab) {
                        this.toggleVeloDropdown(true);
                        veloParentBtn.classList.add('text-blue-600', 'font-bold', 'bg-blue-50/60');
                        if (btn) btn.classList.add('bg-blue-50/80');
                    } else {
                        veloParentBtn.classList.remove('text-blue-600', 'font-bold', 'bg-blue-50/60');
                    }
                }
                
                // Badge Logic
                const allTx = this.getAdminTransactions();
                const pending = allTx.filter(t => t.status === 'pending_cancel').length;
                const badge = document.getElementById('badge-approval');
                if(badge) {
                    if(pending > 0) { 
                        badge.classList.remove('hidden'); 
                        badge.innerText = pending; 
                    } else { 
                        badge.classList.add('hidden'); 
                    }
                }

                // Content
                const container = document.getElementById('admin-content-area');
                const toggleBtn = `<button onclick="app.toggleAdminSidebar()" aria-label="Buka Menu Admin" class="md:hidden fixed top-4 left-4 z-10 w-10 h-10 bg-white rounded-full shadow-lg flex items-center justify-center text-gray-600 border border-gray-200"><i class="fa-solid fa-bars"></i></button>`;
                container.innerHTML = toggleBtn;

                switch(tab) {
                    case 'dashboard': this.renderDashboard(container); break;
                    case 'products': this.renderProductsAdmin(container); break;
                    case 'vouchers': this.renderVouchers(container); break;
                    case 'approval': this.renderApproval(container); break;
                    case 'customers': this.renderCustomers(container); break;
                    case 'reports': this.renderReports(container); break;
                    case 'branch_monitor':
                        container.innerHTML += '<div id="admin-branch-monitor-root"></div>';
                        break;
                    case 'velo_ingredients':
                    case 'velo_recipes':
                    case 'velo_forecast':
                    case 'velo_valuation':
                    case 'velo_profit':
                        container.innerHTML += '<div id="admin-velo-flow-root"></div>';
                        break;
                    case 'settings_store': this.renderSettingsStore(container); break;
                    case 'settings_receipt': this.renderSettingsReceipt(container); break;
                    case 'storage': this.renderStorageSettings(container); break;
                    case 'guide': this.renderAdminGuide(container); break;
                }
                if (typeof googleDriveBridge.onAdminTabChanged === 'function') {
                    const mountNode = tab === 'branch_monitor'
                        ? document.getElementById('admin-branch-monitor-root')
                        : isVeloTab
                            ? document.getElementById('admin-velo-flow-root')
                            : null;
                    googleDriveBridge.onAdminTabChanged(tab, mountNode);
                }
                if (
                    (tab === 'dashboard' || tab === 'products' || isVeloTab) &&
                    !options.fromBack &&
                    Date.now() - (this._lastAdminDrivePullAt || 0) > 4000
                ) {
                    void this.refreshAdminFromDriveInBackground();
                }
            },

            setDashboardPreset(preset) {
                const now = new Date();
                const toIsoDate = (d) => {
                    const y = d.getFullYear();
                    const m = String(d.getMonth() + 1).padStart(2, '0');
                    const day = String(d.getDate()).padStart(2, '0');
                    return `${y}-${m}-${day}`;
                };
                const end = toIsoDate(now);
                let start = end;

                if (preset === 'today') {
                    start = end;
                } else if (preset === '7d') {
                    const d = new Date(now);
                    d.setDate(d.getDate() - 6);
                    start = toIsoDate(d);
                } else if (preset === '30d') {
                    const d = new Date(now);
                    d.setDate(d.getDate() - 29);
                    start = toIsoDate(d);
                } else if (preset === 'month') {
                    start = toIsoDate(new Date(now.getFullYear(), now.getMonth(), 1));
                }

                this.state.dashboardPreset = preset;
                this.state.dashboardSelectedDate = null;
                this.state.dashboardDateStart = start;
                this.state.dashboardDateEnd = end;
                this.switchAdminTab('dashboard', { fromBack: true });
            },

            selectDashboardBarDate(isoDate) {
                this.state.dashboardSelectedDate =
                    this.state.dashboardSelectedDate === isoDate ? null : (isoDate || null);
                this.switchAdminTab('dashboard', { fromBack: true });
            },

            setDashboardCategoryTab(mode) {
                this.state.dashboardCategoryTab = mode === 'products' ? 'products' : 'categories';
                this.switchAdminTab('dashboard', { fromBack: true });
            },

            setLowStockPage(page) {
                this.state.lowStockPage = Math.max(1, page);
                this.renderLowStockSection();
            },

            setLowStockFilterMode(mode) {
                this.state.lowStockFilterMode = mode || 'all';
                this.state.lowStockPage = 1;
                this.renderLowStockSection();
            },

            setLowStockSearch(query) {
                this.state.lowStockSearch = query || '';
                this.state.lowStockPage = 1;
                this.renderLowStockSection();
            },

            setVeloLowStockPage(page) {
                this.state.veloLowStockPage = Math.max(1, page);
                this.renderVeloLowStockSection();
            },

            setVeloLowStockFilterMode(mode) {
                this.state.veloLowStockFilterMode = mode || 'all';
                this.state.veloLowStockPage = 1;
                this.renderVeloLowStockSection();
            },

            setVeloLowStockSearch(query) {
                this.state.veloLowStockSearch = query || '';
                this.state.veloLowStockPage = 1;
                this.renderVeloLowStockSection();
            },

            openVeloIngredientSource(ingredientId) {
                const targetId = String(ingredientId || '').trim();
                if (targetId) {
                    window.__veloFocusIngredientId = targetId;
                    try {
                        window.dispatchEvent(new CustomEvent('nusapos:focus-velo-ingredient', {
                            detail: { ingredientId: targetId }
                        }));
                    } catch (_) {}
                }
                this.switchAdminTab('velo_ingredients');
            },

            async loadAndRenderVeloLowStockSection() {
                try {
                    const row = await db.get('settings', 'nusapos_velo_flow_v1');
                    const rawIngredients = row && row.value && Array.isArray(row.value.ingredients)
                        ? row.value.ingredients
                        : [];
                    this.state.veloFlowIngredients = rawIngredients;
                } catch (_) {
                    this.state.veloFlowIngredients = [];
                }
                this.renderVeloLowStockSection();
            },

            renderVeloLowStockSection() {
                const container = document.getElementById('dashboard-velo-low-stock-body');
                if (!container) return;

                const allIngredients = Array.isArray(this.state.veloFlowIngredients)
                    ? this.state.veloFlowIngredients
                    : [];
                const mode = this.state.veloLowStockFilterMode || 'all';
                const search = (this.state.veloLowStockSearch || '').trim().toLowerCase();

                const lowItems = allIngredients
                    .map(ing => {
                        const stok = Number(ing?.stok || 0);
                        const konversi = Math.max(0, Number(ing?.konversi || 0));
                        const threshold = konversi > 0 ? konversi : 1;
                        const status = stok <= 0 ? 'empty' : (stok <= threshold ? 'critical' : 'safe');
                        return {
                            id: String(ing?.id || ''),
                            kode: String(ing?.kode || ''),
                            nama: String(ing?.nama || 'Bahan Tanpa Nama'),
                            kategori: String(ing?.kategori || 'Umum'),
                            satuan_pakai: String(ing?.satuan_pakai || 'unit'),
                            satuan_beli: String(ing?.satuan_beli || 'kemasan'),
                            konversi,
                            stok,
                            status,
                        };
                    })
                    .filter(item => item.status !== 'safe')
                    .sort((a, b) => {
                        if (a.status !== b.status) return a.status === 'empty' ? -1 : 1;
                        return a.stok - b.stok;
                    });

                const outCount = lowItems.filter(i => i.status === 'empty').length;
                const criticalCount = lowItems.filter(i => i.status === 'critical').length;

                const modeFiltered = mode === 'empty'
                    ? lowItems.filter(i => i.status === 'empty')
                    : mode === 'critical'
                        ? lowItems.filter(i => i.status === 'critical')
                        : lowItems;

                const filtered = search
                    ? modeFiltered.filter(i =>
                        i.nama.toLowerCase().includes(search) ||
                        i.kode.toLowerCase().includes(search) ||
                        i.kategori.toLowerCase().includes(search)
                    )
                    : modeFiltered;

                const paginated = typeof posLogic.paginateItems === 'function'
                    ? posLogic.paginateItems(filtered, this.state.veloLowStockPage || 1, 5)
                    : { items: filtered.slice(0, 5), page: 1, totalPages: 1, totalItems: filtered.length, startIndex: filtered.length ? 1 : 0, endIndex: Math.min(5, filtered.length) };
                this.state.veloLowStockPage = paginated.page;

                const badgesEl = document.getElementById('velo-low-stock-summary-badges');
                if (badgesEl) {
                    badgesEl.innerHTML = `
                        <button type="button" onclick="app.setVeloLowStockFilterMode('all')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${mode === 'all' ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}">Semua (${lowItems.length})</button>
                        <button type="button" onclick="app.setVeloLowStockFilterMode('empty')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${mode === 'empty' ? 'bg-red-600 text-white border-red-600' : 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'}">Habis (${outCount})</button>
                        <button type="button" onclick="app.setVeloLowStockFilterMode('critical')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${mode === 'critical' ? 'bg-amber-500 text-white border-amber-500' : 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100'}">Menipis (${criticalCount})</button>
                    `;
                }

                if (paginated.items.length === 0) {
                    container.innerHTML = `
                        <div class="py-10 text-center text-gray-400">
                            <i class="fa-solid fa-seedling text-2xl mb-2 text-emerald-400"></i>
                            <p class="text-sm font-medium text-gray-600">${lowItems.length === 0 ? 'Semua stok bahan baku dalam kondisi aman.' : 'Tidak ada bahan baku sesuai filter pencarian.'}</p>
                        </div>
                    `;
                    return;
                }

                const rowsHtml = paginated.items.map((item, idx) => {
                    const rowNum = paginated.startIndex + idx;
                    const stockBadge = item.status === 'empty'
                        ? `<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-red-100 text-red-700">Habis (0 ${this.escapeHtml(item.satuan_pakai)})</span>`
                        : `<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-700">${item.stok.toLocaleString('id-ID')} ${this.escapeHtml(item.satuan_pakai)}</span>`;
                    const safeId = this.escapeHtml(item.id).replace(/'/g, "\\'");
                    return `
                        <tr onclick="app.openVeloIngredientSource('${safeId}')" class="hover:bg-blue-50/50 cursor-pointer transition-colors">
                            <td class="px-4 py-3 text-xs text-gray-400 font-mono">${rowNum}</td>
                            <td class="px-4 py-3">
                                <div class="font-bold text-gray-800 text-sm">${this.escapeHtml(item.nama)}</div>
                                <div class="text-[11px] text-gray-400 font-mono">${this.escapeHtml(item.kode || '-')} • ${this.escapeHtml(item.kategori)}</div>
                            </td>
                            <td class="px-4 py-3 text-center">${stockBadge}</td>
                            <td class="px-4 py-3 text-xs text-gray-500 text-right font-mono">${item.konversi > 0 ? `<= ${item.konversi.toLocaleString('id-ID')} ${this.escapeHtml(item.satuan_pakai)}` : '-'}</td>
                            <td class="px-4 py-3 text-center">
                                <span class="px-2.5 py-1 bg-blue-50 text-blue-600 border border-blue-200 rounded-lg text-xs font-bold inline-flex items-center gap-1">
                                    <i class="fa-solid fa-arrow-up-right-from-square"></i> Sumber
                                </span>
                            </td>
                        </tr>
                    `;
                }).join('');

                container.innerHTML = `
                    <div class="overflow-x-auto">
                        <table class="w-full text-left text-sm text-gray-600 min-w-[580px]">
                            <thead class="bg-gray-50 border-y border-gray-100 text-[11px] uppercase font-bold text-gray-500">
                                <tr>
                                    <th class="px-4 py-2.5 w-10">No</th>
                                    <th class="px-4 py-2.5">Nama Bahan Baku</th>
                                    <th class="px-4 py-2.5 text-center">Sisa Stok</th>
                                    <th class="px-4 py-2.5 text-right">Batas Min</th>
                                    <th class="px-4 py-2.5 text-center">Aksi</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-gray-100">
                                ${rowsHtml}
                            </tbody>
                        </table>
                    </div>
                    <div class="px-4 py-3 border-t border-gray-100 bg-gray-50/70 flex flex-col sm:flex-row justify-between items-center gap-2 text-xs">
                        <span class="text-gray-500 font-medium">Menampilkan ${paginated.startIndex}-${paginated.endIndex} dari ${paginated.totalItems} bahan menipis/habis</span>
                        <div class="flex items-center gap-1.5">
                            <button type="button" aria-label="Halaman sebelumnya" onclick="app.setVeloLowStockPage(${paginated.page - 1})" ${paginated.page <= 1 ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition">
                                <i class="fa-solid fa-chevron-left mr-1"></i> Sebelumnya
                            </button>
                            <span class="px-3 py-1.5 font-bold text-gray-700 bg-white border border-gray-200 rounded-lg">Hal ${paginated.page} / ${paginated.totalPages}</span>
                            <button type="button" aria-label="Halaman berikutnya" onclick="app.setVeloLowStockPage(${paginated.page + 1})" ${paginated.page >= paginated.totalPages ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition">
                                Berikutnya <i class="fa-solid fa-chevron-right ml-1"></i>
                            </button>
                        </div>
                    </div>
                `;
            },

            renderLowStockSection() {
                const container = document.getElementById('dashboard-low-stock-body');
                if (!container) return;

                const storeIdFilter = this.state.dashboardStoreFilter || 'all';
                const mode = this.state.lowStockFilterMode || 'all';
                const search = (this.state.lowStockSearch || '').trim().toLowerCase();

                const scopedProducts = typeof this.getProductsForAdminScope === 'function'
                    ? this.getProductsForAdminScope(storeIdFilter)
                    : (this.state.products || []);

                const lowData = typeof posLogic.getLowStockProducts === 'function'
                    ? posLogic.getLowStockProducts(scopedProducts, this.state.stores || [], storeIdFilter, 5, mode)
                    : { items: [], outOfStockCount: 0, criticalCount: 0, totalLowCount: 0 };

                const filteredItems = search
                    ? lowData.items.filter(item =>
                        item.name.toLowerCase().includes(search) ||
                        item.barcode.toLowerCase().includes(search) ||
                        item.category.toLowerCase().includes(search)
                    )
                    : lowData.items;

                this.state.currentLowStockItems = filteredItems;

                const paginated = typeof posLogic.paginateItems === 'function'
                    ? posLogic.paginateItems(filteredItems, this.state.lowStockPage || 1, 5)
                    : { items: filteredItems.slice(0, 5), page: 1, totalPages: 1, totalItems: filteredItems.length, startIndex: filteredItems.length ? 1 : 0, endIndex: Math.min(5, filteredItems.length) };
                this.state.lowStockPage = paginated.page;

                const badgeCountsEl = document.getElementById('low-stock-summary-badges');
                if (badgeCountsEl) {
                    badgeCountsEl.innerHTML = `
                        <button type="button" onclick="app.setLowStockFilterMode('all')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${mode === 'all' ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}">Semua (${lowData.totalLowCount})</button>
                        <button type="button" onclick="app.setLowStockFilterMode('empty')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${mode === 'empty' ? 'bg-red-600 text-white border-red-600' : 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'}">Habis (${lowData.outOfStockCount})</button>
                        <button type="button" onclick="app.setLowStockFilterMode('critical')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${mode === 'critical' ? 'bg-amber-500 text-white border-amber-500' : 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100'}">Menipis 1-4 (${lowData.criticalCount})</button>
                    `;
                }

                if (paginated.items.length === 0) {
                    container.innerHTML = `
                        <div class="py-10 text-center text-gray-400">
                            <i class="fa-solid fa-box-open text-2xl mb-2 text-emerald-400"></i>
                            <p class="text-sm font-medium text-gray-600">${lowData.totalLowCount === 0 ? 'Semua stok produk dalam kondisi aman.' : 'Tidak ada item sesuai filter pencarian.'}</p>
                        </div>
                    `;
                    return;
                }

                const rowsHtml = paginated.items.map((item, idx) => {
                    const rowNum = paginated.startIndex + idx;
                    const stockBadge = item.stock <= 0
                        ? '<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-red-100 text-red-700">Habis (0)</span>'
                        : `<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-700">${item.stock} pcs</span>`;
                    return `
                        <tr class="hover:bg-gray-50 transition-colors">
                            <td class="px-4 py-3 text-xs text-gray-400 font-mono">${rowNum}</td>
                            <td class="px-4 py-3">
                                <div class="font-bold text-gray-800 text-sm">${this.escapeHtml(item.name)}</div>
                                <div class="text-[11px] text-gray-400 font-mono">${this.escapeHtml(item.barcode || '-')} • ${this.escapeHtml(item.category)}</div>
                            </td>
                            <td class="px-4 py-3 text-xs text-gray-600">${this.escapeHtml(item.branchName)}</td>
                            <td class="px-4 py-3 text-center">${stockBadge}</td>
                            <td class="px-4 py-3 text-right text-xs font-mono text-gray-700">Rp ${Number(item.price || 0).toLocaleString()}</td>
                            <td class="px-4 py-3 text-center">
                                <button type="button" onclick="app.openQuickStockModal('${item.id}')" class="px-3 py-1.5 bg-blue-50 text-blue-600 border border-blue-200 rounded-lg text-xs font-bold hover:bg-blue-600 hover:text-white transition inline-flex items-center gap-1">
                                    <i class="fa-solid fa-plus"></i> Stok
                                </button>
                            </td>
                        </tr>
                    `;
                }).join('');

                container.innerHTML = `
                    <div class="overflow-x-auto">
                        <table class="w-full text-left text-sm text-gray-600 min-w-[620px]">
                            <thead class="bg-gray-50 border-y border-gray-100 text-[11px] uppercase font-bold text-gray-500">
                                <tr>
                                    <th class="px-4 py-2.5 w-10">No</th>
                                    <th class="px-4 py-2.5">Nama Item</th>
                                    <th class="px-4 py-2.5">Cabang</th>
                                    <th class="px-4 py-2.5 text-center">Sisa Stok</th>
                                    <th class="px-4 py-2.5 text-right">Harga</th>
                                    <th class="px-4 py-2.5 text-center">Aksi</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-gray-100">
                                ${rowsHtml}
                            </tbody>
                        </table>
                    </div>
                    <div class="px-4 py-3 border-t border-gray-100 bg-gray-50/70 flex flex-col sm:flex-row justify-between items-center gap-2 text-xs">
                        <span class="text-gray-500 font-medium">Menampilkan ${paginated.startIndex}-${paginated.endIndex} dari ${paginated.totalItems} item menipis</span>
                        <div class="flex items-center gap-1.5">
                            <button type="button" aria-label="Halaman sebelumnya" onclick="app.setLowStockPage(${paginated.page - 1})" ${paginated.page <= 1 ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition">
                                <i class="fa-solid fa-chevron-left mr-1"></i> Sebelumnya
                            </button>
                            <span class="px-3 py-1.5 font-bold text-gray-700 bg-white border border-gray-200 rounded-lg">Hal ${paginated.page} / ${paginated.totalPages}</span>
                            <button type="button" aria-label="Halaman berikutnya" onclick="app.setLowStockPage(${paginated.page + 1})" ${paginated.page >= paginated.totalPages ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition">
                                Berikutnya <i class="fa-solid fa-chevron-right ml-1"></i>
                            </button>
                        </div>
                    </div>
                `;
            },

            // --- 1. DASHBOARD ---
renderDashboard(container) {
    try {
        const toLocalIso = (d) => {
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        };
        const todayIso = toLocalIso(new Date());
        if (!this.state.dashboardDateStart) {
            const weekAgo = new Date();
            weekAgo.setDate(weekAgo.getDate() - 6);
            this.state.dashboardDateStart = toLocalIso(weekAgo);
            this.state.dashboardPreset = this.state.dashboardPreset || '7d';
        }
        if (!this.state.dashboardDateEnd) this.state.dashboardDateEnd = todayIso;

        const storeIdFilter = this.state.dashboardStoreFilter || 'all';
        const activePreset = this.state.dashboardPreset || 'custom';
        const activeCatTab = this.state.dashboardCategoryTab || 'categories';
        const selectedIsoDate = this.state.dashboardSelectedDate || null;
        const allTransactions = this.getAdminTransactions();

        const scopedProducts = this.getProductsForAdminScope(storeIdFilter);
        const snap = typeof adminDashboardMetrics.buildAdminDashboardSnapshot === 'function'
            ? adminDashboardMetrics.buildAdminDashboardSnapshot({
                transactions: allTransactions,
                products: scopedProducts,
                stores: this.state.stores || [],
                customers: this.state.customers || [],
                dateStart: this.state.dashboardDateStart,
                dateEnd: this.state.dashboardDateEnd,
                storeIdFilter,
                selectedIsoDate,
            })
            : {
                revenue: 0, prevRevenue: 0, revenueDeltaPct: null,
                txCount: 0, prevTxCount: 0, txDeltaPct: null,
                avgOrderValue: 0, itemsSold: 0, estimatedProfit: 0, profitMarginPct: 0,
                completedRatePct: 100, pendingCancelCount: 0, nonCashPct: 0, stockHealthPct: 100,
                totalProducts: (this.state.products || []).length,
                totalCustomers: (this.state.customers || []).length,
                lowStock: { items: [], outOfStockCount: 0, criticalCount: 0, totalLowCount: 0 },
                daySeries: [], rankedProducts: [], paymentBreakdown: [], categoryBreakdown: [],
                recentTransactions: [], filteredTransactions: []
            };

        this.state.currentMenuAnalysis = snap.rankedProducts;

        const storeOptions = (this.state.stores || []).map(s =>
            `<option value="${s.id}" ${storeIdFilter === s.id ? 'selected' : ''}>${this.escapeHtml(s.name)}</option>`
        ).join('');

        const selectedStore = (this.state.stores || []).find(s => s.id === storeIdFilter);
        const branchSubtitle = storeIdFilter === 'all'
            ? `Semua Cabang (${(this.state.stores || []).length || 1})`
            : (selectedStore?.name || 'Cabang');

        const formatDelta = (delta, fallbackLabel) => {
            if (delta === null || delta === undefined) {
                return `<span class="text-xs font-medium text-slate-400">${fallbackLabel}</span>`;
            }
            const up = delta >= 0;
            const cls = up ? 'text-emerald-600' : 'text-red-500';
            const arrow = up ? '▲' : '▼';
            return `<span class="text-xs font-semibold ${cls} tabular-nums">${arrow} ${up ? '+' : ''}${delta}%</span> <span class="text-[11px] text-slate-400">vs periode lalu</span>`;
        };

        const selectedDayObj = selectedIsoDate
            ? snap.daySeries.find(d => d.isoDate === selectedIsoDate) || null
            : null;

        const presetBtnClass = (key) =>
            activePreset === key
                ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#105BFF] text-white shadow-xs transition cursor-pointer whitespace-nowrap'
                : 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition cursor-pointer whitespace-nowrap';

        // --- RENDER INTERACTIVE BENTO DASHBOARD ---
        container.innerHTML += `
            <div class="max-w-[1380px] mx-auto space-y-5 pb-6">
                <!-- HEADER BAR -->
                <div class="flex flex-col xl:flex-row justify-between items-start xl:items-center gap-4 pt-1 pl-12 md:pl-0">
                    <div>
                        <h2 class="text-2xl sm:text-[26px] font-bold tracking-tight text-slate-900">Selamat datang kembali, Admin</h2>
                        <div class="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-1">
                            <span class="font-semibold text-slate-700">${this.escapeHtml(this.state.storeName || 'NUSAPOS')}</span>
                            <span aria-hidden="true">·</span>
                            <span>${this.escapeHtml(branchSubtitle)}</span>
                            <span aria-hidden="true">·</span>
                            <span class="tabular-nums">${this.state.dashboardDateStart} s/d ${this.state.dashboardDateEnd}</span>
                        </div>
                    </div>

                    <div class="flex flex-wrap items-center gap-2 w-full xl:w-auto">
                        <div class="inline-flex items-center bg-white border border-slate-200 rounded-xl p-1 gap-1">
                            <button type="button" onclick="app.setDashboardPreset('today')" class="${presetBtnClass('today')}">Hari Ini</button>
                            <button type="button" onclick="app.setDashboardPreset('7d')" class="${presetBtnClass('7d')}">7 Hari</button>
                            <button type="button" onclick="app.setDashboardPreset('30d')" class="${presetBtnClass('30d')}">30 Hari</button>
                            <button type="button" onclick="app.setDashboardPreset('month')" class="${presetBtnClass('month')}">Bulan Ini</button>
                        </div>

                        <div class="flex items-center bg-white border border-slate-200 rounded-xl overflow-hidden h-9">
                            <input type="date" aria-label="Tanggal mulai dashboard" value="${this.state.dashboardDateStart}" onchange="app.state.dashboardPreset='custom'; app.state.dashboardSelectedDate=null; app.state.dashboardDateStart=this.value; app.switchAdminTab('dashboard', { fromBack: true })" class="px-2.5 text-xs border-r border-slate-100 outline-none text-slate-600 h-full bg-transparent">
                            <input type="date" aria-label="Tanggal akhir dashboard" value="${this.state.dashboardDateEnd}" onchange="app.state.dashboardPreset='custom'; app.state.dashboardSelectedDate=null; app.state.dashboardDateEnd=this.value; app.switchAdminTab('dashboard', { fromBack: true })" class="px-2.5 text-xs outline-none text-slate-600 h-full bg-transparent">
                        </div>

                        <select aria-label="Filter cabang dashboard" onchange="app.state.dashboardStoreFilter=this.value; app.state.dashboardSelectedDate=null; app.state.lowStockPage=1; app.switchAdminTab('dashboard', { fromBack: true })" class="h-9 bg-white border border-slate-200 text-xs font-medium text-slate-700 rounded-xl px-3 outline-none cursor-pointer">
                            <option value="all" ${storeIdFilter === 'all' ? 'selected' : ''}>Semua Cabang</option>
                            ${storeOptions}
                        </select>

                        <button type="button" onclick="app.openProdModalAdmin()" class="h-9 px-3.5 bg-[#105BFF] hover:bg-blue-700 text-white rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shadow-xs">
                            <i class="fa-solid fa-plus text-[11px]"></i>
                            <span>Produk</span>
                        </button>

                        <div class="inline-flex items-center gap-1">
                            <button type="button" onclick="app.exportDashboard('excel')" class="h-9 px-3 bg-white hover:bg-emerald-50 text-emerald-700 border border-slate-200 rounded-xl inline-flex items-center gap-1.5 transition text-xs font-semibold cursor-pointer whitespace-nowrap" title="Download Excel CSV">
                                <i class="fa-solid fa-file-excel"></i>
                                <span class="hidden sm:inline">Excel</span>
                            </button>
                            <button type="button" onclick="app.exportDashboard('pdf')" class="h-9 px-3 bg-white hover:bg-red-50 text-red-600 border border-slate-200 rounded-xl inline-flex items-center gap-1.5 transition text-xs font-semibold cursor-pointer whitespace-nowrap" title="Download PDF">
                                <i class="fa-solid fa-file-pdf"></i>
                                <span class="hidden sm:inline">PDF</span>
                            </button>
                        </div>
                    </div>
                </div>

                <!-- TOP BENTO GRID: 2x2 KPI CARDS + REVENUE PERFORMANCE BAR CHART -->
                <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                    <!-- 2x2 Interactive KPI Cards -->
                    <div class="lg:col-span-5 grid grid-cols-2 gap-4">
                        <button type="button" onclick="app.switchAdminTab('reports')" class="text-left bg-white p-5 rounded-2xl border border-slate-200/80 hover:border-[#105BFF]/40 hover:shadow-md transition-all flex flex-col justify-between group cursor-pointer min-h-[146px]">
                            <div class="flex items-start justify-between gap-2 w-full">
                                <span class="text-xs font-semibold text-slate-500">Total Pendapatan</span>
                                <span class="w-8 h-8 rounded-full bg-[#105BFF] text-white flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[11px]"></i>
                                </span>
                            </div>
                            <div class="my-2">
                                <div class="text-xl sm:text-2xl font-bold text-slate-900 tabular-nums tracking-tight truncate">Rp ${snap.revenue.toLocaleString('id-ID')}</div>
                            </div>
                            <div class="flex items-center gap-1 flex-wrap">
                                ${formatDelta(snap.revenueDeltaPct, `Rata-rata Rp ${snap.avgOrderValue.toLocaleString('id-ID')}/trx`)}
                            </div>
                        </button>

                        <button type="button" onclick="app.switchAdminTab('reports')" class="text-left bg-white p-5 rounded-2xl border border-slate-200/80 hover:border-[#105BFF]/40 hover:shadow-md transition-all flex flex-col justify-between group cursor-pointer min-h-[146px]">
                            <div class="flex items-start justify-between gap-2 w-full">
                                <span class="text-xs font-semibold text-slate-500">Total Transaksi</span>
                                <span class="w-8 h-8 rounded-full bg-[#105BFF] text-white flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[11px]"></i>
                                </span>
                            </div>
                            <div class="my-2">
                                <div class="text-xl sm:text-2xl font-bold text-slate-900 tabular-nums tracking-tight">${snap.txCount.toLocaleString('id-ID')} <span class="text-xs font-medium text-slate-400">trx</span></div>
                            </div>
                            <div class="flex items-center gap-1 flex-wrap">
                                ${formatDelta(snap.txDeltaPct, `${snap.itemsSold.toLocaleString('id-ID')} item terjual`)}
                            </div>
                        </button>

                        <button type="button" onclick="app.switchAdminTab('reports')" class="text-left bg-white p-5 rounded-2xl border border-slate-200/80 hover:border-[#105BFF]/40 hover:shadow-md transition-all flex flex-col justify-between group cursor-pointer min-h-[146px]">
                            <div class="flex items-start justify-between gap-2 w-full">
                                <span class="text-xs font-semibold text-slate-500">Estimasi Laba</span>
                                <span class="w-8 h-8 rounded-full bg-[#105BFF] text-white flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[11px]"></i>
                                </span>
                            </div>
                            <div class="my-2">
                                <div class="text-xl sm:text-2xl font-bold ${snap.estimatedProfit < 0 ? 'text-rose-600' : 'text-slate-900'} tabular-nums tracking-tight truncate">${snap.estimatedProfit < 0 ? '-Rp ' : 'Rp '}${Math.abs(snap.estimatedProfit).toLocaleString('id-ID')}</div>
                            </div>
                            <div class="text-xs text-slate-500 tabular-nums">
                                <span class="font-semibold ${snap.profitMarginPct < 0 ? 'text-rose-600' : 'text-emerald-600'}">Margin ${snap.profitMarginPct}%</span> · ${snap.itemsSold.toLocaleString('id-ID')} pcs
                            </div>
                        </button>

                        <button type="button" onclick="${snap.lowStock.totalLowCount > 0 ? "document.getElementById('dashboard-low-stock-section')?.scrollIntoView({behavior:'smooth'})" : "app.switchAdminTab('products')"}" class="text-left bg-white p-5 rounded-2xl border ${snap.lowStock.totalLowCount > 0 ? 'border-red-200 hover:border-red-400' : 'border-slate-200/80 hover:border-[#105BFF]/40'} hover:shadow-md transition-all flex flex-col justify-between group cursor-pointer min-h-[146px]">
                            <div class="flex items-start justify-between gap-2 w-full">
                                <span class="text-xs font-semibold ${snap.lowStock.totalLowCount > 0 ? 'text-red-500' : 'text-slate-500'}">Stok Kritis</span>
                                <span class="w-8 h-8 rounded-full ${snap.lowStock.totalLowCount > 0 ? 'bg-red-500' : 'bg-[#105BFF]'} text-white flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[11px]"></i>
                                </span>
                            </div>
                            <div class="my-2">
                                <div class="text-xl sm:text-2xl font-bold ${snap.lowStock.totalLowCount > 0 ? 'text-red-600' : 'text-slate-900'} tabular-nums tracking-tight">${snap.lowStock.totalLowCount} <span class="text-xs font-medium text-slate-400">item</span></div>
                            </div>
                            <div class="text-xs text-slate-500 tabular-nums">
                                ${snap.lowStock.outOfStockCount} habis · ${snap.lowStock.criticalCount} menipis (&lt;5)
                            </div>
                        </button>
                    </div>

                    <!-- Revenue Performance Interactive Bar Chart -->
                    <div class="lg:col-span-7 bg-white p-5 rounded-2xl border border-slate-200/80 flex flex-col justify-between min-h-[308px]">
                        <div class="flex items-start justify-between gap-3 mb-3">
                            <div>
                                <h3 class="text-base font-bold text-slate-900">Performa Pendapatan</h3>
                                <p class="text-xs text-slate-400 mt-0.5">
                                    ${selectedDayObj
                                        ? `Terpilih <strong class="text-slate-700">${selectedDayObj.label}</strong> · Rp ${selectedDayObj.revenue.toLocaleString('id-ID')} · ${selectedDayObj.txCount} transaksi`
                                        : 'Klik batang grafik untuk menyaring transaksi di hari tersebut'}
                                </p>
                            </div>
                            <div class="flex items-center gap-2 shrink-0">
                                ${selectedDayObj ? `<button type="button" onclick="app.selectDashboardBarDate(null)" class="px-2.5 py-1 text-xs font-semibold text-[#105BFF] hover:bg-blue-50 rounded-lg transition cursor-pointer">Reset Hari</button>` : ''}
                                <button type="button" onclick="app.switchAdminTab('reports')" aria-label="Buka Laporan Lengkap" class="w-8 h-8 rounded-full bg-[#105BFF] hover:bg-blue-700 text-white flex items-center justify-center transition cursor-pointer">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[11px]"></i>
                                </button>
                            </div>
                        </div>
                        <div class="flex-1 relative w-full min-h-[220px]">
                            <canvas id="salesChart"></canvas>
                        </div>
                    </div>
                </div>

                <!-- BOTTOM BENTO GRID: TREND + RECENT TRX | PAYMENT ACTIVITY | CATEGORY DONUT & TOP PRODUCTS -->
                <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                    <!-- Left: Transaction Trend & Clickable Recent Transactions -->
                    <div class="lg:col-span-5 bg-white p-5 rounded-2xl border border-slate-200/80 flex flex-col">
                        <div class="flex items-center justify-between gap-2 mb-4">
                            <div>
                                <h3 class="text-base font-bold text-slate-900">Transaksi &amp; Tren</h3>
                                <p class="text-xs text-slate-400">${selectedDayObj ? `Transaksi ${selectedDayObj.label}` : 'Klik ID transaksi untuk lihat struk detail'}</p>
                            </div>
                            <button type="button" onclick="app.switchAdminTab('reports')" aria-label="Lihat Semua Transaksi" class="w-8 h-8 rounded-full bg-[#105BFF] hover:bg-blue-700 text-white flex items-center justify-center transition cursor-pointer shrink-0">
                                <i class="fa-solid fa-arrow-up-right-from-square text-[11px]"></i>
                            </button>
                        </div>

                        <div class="grid grid-cols-1 sm:grid-cols-12 gap-4 flex-1 items-center">
                            <div class="sm:col-span-6 flex flex-col justify-between h-full gap-3">
                                <div class="space-y-1.5">
                                    <div class="flex items-baseline justify-between">
                                        <span class="text-lg font-bold text-slate-900 tabular-nums">Rp ${snap.avgOrderValue.toLocaleString('id-ID')}</span>
                                        <span class="text-[11px] text-slate-400">Rata-rata</span>
                                    </div>
                                    <div class="flex items-baseline justify-between text-xs text-slate-500">
                                        <span class="font-semibold text-slate-700 tabular-nums">${snap.completedRatePct}%</span>
                                        <span>Transaksi selesai</span>
                                    </div>
                                </div>
                                <div class="relative w-full h-[140px]">
                                    <canvas id="dashboardTrendChart"></canvas>
                                </div>
                            </div>

                            <div class="sm:col-span-6 flex flex-col justify-between h-full border-t sm:border-t-0 sm:border-l border-slate-100 pt-3 sm:pt-0 sm:pl-3.5">
                                <div class="space-y-1.5 max-h-[210px] overflow-y-auto">
                                    ${snap.recentTransactions.length > 0 ? snap.recentTransactions.map(tx => {
                                        const safeId = this.escapeHtml(tx.id).replace(/'/g, '&#39;');
                                        const timeStr = new Date(tx.date).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
                                        return `
                                            <button type="button" onclick="app.openTransactionDetail('${safeId}', { fromAdmin: true })" class="w-full text-left px-2.5 py-2 rounded-xl hover:bg-blue-50/70 transition flex items-center justify-between gap-2 group cursor-pointer">
                                                <div class="min-w-0">
                                                    <div class="text-xs font-bold text-slate-800 group-hover:text-[#105BFF] truncate font-mono">#${this.escapeHtml(tx.id.slice(-10))}</div>
                                                    <div class="text-[11px] text-slate-400 truncate">${timeStr} · ${this.escapeHtml(tx.method)}</div>
                                                </div>
                                                <div class="text-right shrink-0">
                                                    <div class="text-xs font-bold text-slate-900 tabular-nums">Rp ${tx.total.toLocaleString('id-ID')}</div>
                                                    <div class="text-[10px] text-slate-400">${tx.itemCount} item</div>
                                                </div>
                                            </button>
                                        `;
                                    }).join('') : `
                                        <div class="py-8 text-center text-xs text-slate-400">
                                            Belum ada transaksi pada periode ini.
                                        </div>
                                    `}
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Middle: Non-Cash Rate + Payment Method Activity -->
                    <div class="lg:col-span-3 flex flex-col gap-4">
                        <button type="button" onclick="app.switchAdminTab('${snap.pendingCancelCount > 0 ? 'approval' : 'reports'}')" class="text-left bg-white p-4 rounded-2xl border border-slate-200/80 hover:border-[#105BFF]/40 transition flex items-center gap-3.5 cursor-pointer">
                            <div class="w-11 h-11 rounded-full bg-blue-50 text-[#105BFF] flex items-center justify-center shrink-0 text-lg">
                                <i class="fa-solid ${snap.pendingCancelCount > 0 ? 'fa-bell' : 'fa-chart-pie'}"></i>
                            </div>
                            <div class="min-w-0">
                                <div class="text-xl font-bold text-slate-900 tabular-nums leading-tight">${snap.pendingCancelCount > 0 ? `${snap.pendingCancelCount} Pending` : `${snap.nonCashPct}%`}</div>
                                <div class="text-xs text-slate-500 truncate">${snap.pendingCancelCount > 0 ? 'Menunggu Persetujuan Batal' : 'Transaksi Non-Tunai'}</div>
                            </div>
                        </button>

                        <div class="bg-white p-5 rounded-2xl border border-slate-200/80 flex-1 flex flex-col">
                            <div class="flex items-center justify-between gap-2 mb-3.5">
                                <h3 class="text-sm font-bold text-slate-900">Metode Pembayaran</h3>
                                <button type="button" onclick="app.switchAdminTab('reports')" aria-label="Buka Laporan Pembayaran" class="w-7 h-7 rounded-full bg-[#105BFF] hover:bg-blue-700 text-white flex items-center justify-center transition cursor-pointer shrink-0">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[10px]"></i>
                                </button>
                            </div>
                            <div class="space-y-3 flex-1 flex flex-col justify-center">
                                ${snap.paymentBreakdown.slice(0, 5).map(m => `
                                    <button type="button" onclick="app.switchAdminTab('reports')" class="w-full text-left group cursor-pointer">
                                        <div class="flex justify-between items-center text-xs mb-1">
                                            <span class="font-medium text-slate-600 group-hover:text-[#105BFF] transition">${m.label}</span>
                                            <span class="font-bold text-slate-800 tabular-nums">Rp ${m.amount.toLocaleString('id-ID')} <span class="text-slate-400 font-normal">(${m.pct}%)</span></span>
                                        </div>
                                        <div class="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                                            <div class="h-full ${m.barClass} rounded-full transition-all" style="width:${Math.max(m.pct, m.amount > 0 ? 4 : 0)}%"></div>
                                        </div>
                                    </button>
                                `).join('')}
                            </div>
                        </div>
                    </div>

                    <!-- Right: Category Donut / Top Products + Operational Health -->
                    <div class="lg:col-span-4 flex flex-col gap-4">
                        <div id="dashboard-sales-card" class="bg-white p-5 rounded-2xl border border-slate-200/80 flex-1 flex flex-col">
                            <div class="flex items-center justify-between gap-2 mb-3">
                                <div class="inline-flex items-center bg-slate-100 p-0.5 rounded-lg">
                                    <button type="button" onclick="app.setDashboardCategoryTab('categories')" class="px-2.5 py-1 text-xs font-semibold rounded-md transition cursor-pointer ${activeCatTab === 'categories' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'}">Kategori</button>
                                    <button type="button" onclick="app.setDashboardCategoryTab('products')" class="px-2.5 py-1 text-xs font-semibold rounded-md transition cursor-pointer ${activeCatTab === 'products' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'}">Terlaris</button>
                                </div>
                                <button type="button" onclick="app.switchAdminTab('products')" aria-label="Buka Produk & Stok" class="w-7 h-7 rounded-full bg-[#105BFF] hover:bg-blue-700 text-white flex items-center justify-center transition cursor-pointer shrink-0">
                                    <i class="fa-solid fa-arrow-up-right-from-square text-[10px]"></i>
                                </button>
                            </div>

                            ${activeCatTab === 'categories' ? `
                                <div class="mb-2">
                                    <div class="text-xl font-bold text-slate-900 tabular-nums">${snap.itemsSold.toLocaleString('id-ID')} <span class="text-xs font-medium text-slate-400">Item Terjual</span></div>
                                </div>
                                <div class="grid grid-cols-12 gap-3 items-center flex-1">
                                    <div class="col-span-5 relative h-[126px] flex items-center justify-center">
                                        <canvas id="dashboardCategoryChart"></canvas>
                                    </div>
                                    <div class="col-span-7 space-y-2">
                                        ${snap.categoryBreakdown.length > 0 ? snap.categoryBreakdown.map(c => `
                                            <button type="button" onclick="app.switchAdminTab('products')" class="w-full text-left flex items-center justify-between gap-2 text-xs hover:text-[#105BFF] transition cursor-pointer">
                                                <span class="flex items-center gap-2 min-w-0">
                                                    <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${c.colorHex}"></span>
                                                    <span class="truncate text-slate-600 font-medium">${this.escapeHtml(c.category)}</span>
                                                </span>
                                                <span class="font-bold text-slate-800 tabular-nums shrink-0">${c.pct}%</span>
                                            </button>
                                        `).join('') : `<p class="text-xs text-slate-400">Belum ada penjualan kategori pada periode ini.</p>`}
                                    </div>
                                </div>
                            ` : `
                                <div class="flex-1 overflow-y-auto max-h-[168px] space-y-2 pr-1">
                                    ${snap.rankedProducts.length > 0 ? snap.rankedProducts.slice(0, 8).map((m, i) => `
                                        <button type="button" onclick="app.switchAdminTab('products')" class="w-full text-left flex items-center justify-between text-xs py-1.5 border-b border-slate-100 last:border-b-0 hover:text-[#105BFF] transition cursor-pointer">
                                            <div class="flex items-center gap-2 min-w-0">
                                                <span class="w-5 h-5 shrink-0 rounded-md bg-blue-50 text-[#105BFF] flex items-center justify-center font-bold text-[10px]">${i + 1}</span>
                                                <div class="min-w-0">
                                                    <p class="truncate font-semibold text-slate-800">${this.escapeHtml(m.name)}</p>
                                                    <p class="text-[11px] text-slate-400 truncate">${this.escapeHtml(m.category)} · Rp ${m.revenue.toLocaleString('id-ID')}</p>
                                                </div>
                                            </div>
                                            <span class="font-bold text-slate-900 tabular-nums shrink-0 ml-2">${m.qty} pcs</span>
                                        </button>
                                    `).join('') : '<p class="text-xs text-slate-400 text-center py-6">Belum ada produk terjual pada periode ini.</p>'}
                                </div>
                            `}
                        </div>

                        <button type="button" onclick="app.switchAdminTab('customers')" class="text-left bg-white p-4 rounded-2xl border border-slate-200/80 hover:border-[#105BFF]/40 transition flex items-center justify-between gap-3 cursor-pointer">
                            <div class="flex items-center gap-3.5 min-w-0">
                                <div class="w-11 h-11 rounded-full bg-[#105BFF] text-white flex items-center justify-center shrink-0 text-base">
                                    <i class="fa-solid fa-layer-group"></i>
                                </div>
                                <div class="min-w-0">
                                    <div class="text-xl font-bold text-slate-900 tabular-nums leading-tight">${snap.stockHealthPct}% <span class="text-xs font-medium text-slate-400">Stok Sehat</span></div>
                                    <div class="text-xs text-slate-500 truncate">${snap.totalProducts} Produk · ${snap.totalCustomers} Pelanggan</div>
                                </div>
                            </div>
                            <i class="fa-solid fa-chevron-right text-xs text-slate-300"></i>
                        </button>
                    </div>
                </div>

                <!-- DETAIL STOK ITEM MENIPIS (INTERACTIVE RESTOCK TABLE) -->
                <div id="dashboard-low-stock-section" class="bg-white rounded-2xl border border-slate-200/80 overflow-hidden">
                    <div class="p-4 sm:p-5 border-b border-slate-100 flex flex-col lg:flex-row justify-between items-start lg:items-center gap-3">
                        <div>
                            <h4 class="font-bold text-slate-900 text-base">Pantauan Stok Menipis (&lt; 5 pcs)</h4>
                            <p class="text-xs text-slate-500 mt-0.5">Klik "+ Stok" pada item untuk isi ulang stok langsung dari dashboard.</p>
                        </div>
                        <div class="flex flex-wrap items-center gap-2 w-full lg:w-auto">
                            <div id="low-stock-summary-badges" class="flex flex-wrap gap-1.5"></div>
                            <input type="text" id="low-stock-search-input" value="${this.escapeHtml(this.state.lowStockSearch || '')}" oninput="app.setLowStockSearch(this.value)" placeholder="Cari item menipis..." class="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs outline-none focus:ring-2 focus:ring-[#105BFF] focus:bg-white w-full sm:w-48">
                        </div>
                    </div>
                    <div id="dashboard-low-stock-body"></div>
                </div>

                <!-- DETAIL STOK BAHAN BAKU MENIPIS / HABIS (VELO FLOW) -->
                <div id="dashboard-velo-low-stock-section" class="bg-white rounded-2xl border border-slate-200/80 overflow-hidden mt-6">
                    <div class="p-4 sm:p-5 border-b border-slate-100 flex flex-col lg:flex-row justify-between items-start lg:items-center gap-3">
                        <div>
                            <h4 class="font-bold text-slate-900 text-base">Stok Bahan Baku Menipis / Habis</h4>
                            <p class="text-xs text-slate-500 mt-0.5">Klik baris bahan untuk langsung membuka data spesifik di Database Bahan Baku.</p>
                        </div>
                        <div class="flex flex-wrap items-center gap-2 w-full lg:w-auto">
                            <div id="velo-low-stock-summary-badges" class="flex flex-wrap gap-1.5"></div>
                            <input type="text" id="velo-low-stock-search-input" value="${this.escapeHtml(this.state.veloLowStockSearch || '')}" oninput="app.setVeloLowStockSearch(this.value)" placeholder="Cari bahan menipis..." class="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs outline-none focus:ring-2 focus:ring-[#105BFF] focus:bg-white w-full sm:w-48">
                        </div>
                    </div>
                    <div id="dashboard-velo-low-stock-body"></div>
                </div>
            </div>
        `;

        this.renderLowStockSection();
        void this.loadAndRenderVeloLowStockSection();

        // --- RENDER INTERACTIVE CHARTS (CHART.JS) ---
        requestAnimationFrame(() => {
            this.destroyDashboardCharts();

            const barCanvas = document.getElementById('salesChart');
            if (barCanvas) {
                const labels = snap.daySeries.map(d => d.shortLabel);
                const revenues = snap.daySeries.map(d => d.revenue);
                const bgColors = snap.daySeries.map(d => {
                    if (selectedIsoDate) {
                        return d.isoDate === selectedIsoDate ? '#105BFF' : 'rgba(16, 91, 255, 0.22)';
                    }
                    return '#105BFF';
                });

                this.chartInstance = new Chart(barCanvas, {
                    type: 'bar',
                    data: {
                        labels,
                        datasets: [{
                            label: 'Pendapatan (Rp)',
                            data: revenues,
                            backgroundColor: bgColors,
                            hoverBackgroundColor: '#0B46CC',
                            borderRadius: 10,
                            borderSkipped: false,
                            maxBarThickness: 44,
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        onClick: (_evt, elements) => {
                            if (elements && elements.length > 0) {
                                const idx = elements[0].index;
                                const pt = snap.daySeries[idx];
                                if (pt && pt.isoDate) {
                                    this.selectDashboardBarDate(pt.isoDate);
                                }
                            }
                        },
                        plugins: {
                            legend: { display: false },
                            tooltip: {
                                backgroundColor: '#0F172A',
                                padding: 10,
                                cornerRadius: 10,
                                callbacks: {
                                    title: (items) => {
                                        const pt = snap.daySeries[items[0]?.dataIndex ?? 0];
                                        return pt ? pt.label : '';
                                    },
                                    label: (ctx) => {
                                        const pt = snap.daySeries[ctx.dataIndex];
                                        const rev = Number(ctx.raw || 0).toLocaleString('id-ID');
                                        return `Rp ${rev} (${pt ? pt.txCount : 0} trx)`;
                                    }
                                }
                            }
                        },
                        scales: {
                            x: {
                                grid: { display: false },
                                border: { display: false },
                                ticks: { color: '#64748B', font: { size: 11, weight: '600' } }
                            },
                            y: {
                                beginAtZero: true,
                                border: { display: false },
                                grid: { color: '#F1F5F9' },
                                ticks: {
                                    color: '#94A3B8',
                                    font: { size: 11 },
                                    callback: (val) => {
                                        const n = Number(val);
                                        if (n >= 1000000) return `Rp ${(n / 1000000).toFixed(1)}jt`;
                                        if (n >= 1000) return `Rp ${Math.round(n / 1000)}rb`;
                                        return `Rp ${n}`;
                                    }
                                }
                            }
                        }
                    }
                });
            }

            const trendCanvas = document.getElementById('dashboardTrendChart');
            if (trendCanvas) {
                const trendLabels = snap.daySeries.map(d => d.shortLabel);
                const trendCounts = snap.daySeries.map(d => d.txCount);
                this.trendChartInstance = new Chart(trendCanvas, {
                    type: 'line',
                    data: {
                        labels: trendLabels,
                        datasets: [{
                            label: 'Transaksi',
                            data: trendCounts,
                            borderColor: '#105BFF',
                            backgroundColor: 'rgba(16, 91, 255, 0.12)',
                            fill: true,
                            tension: 0.42,
                            pointRadius: 3,
                            pointHoverRadius: 5,
                            pointBackgroundColor: '#105BFF',
                            borderWidth: 2,
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        onClick: (_evt, elements) => {
                            if (elements && elements.length > 0) {
                                const pt = snap.daySeries[elements[0].index];
                                if (pt?.isoDate) this.selectDashboardBarDate(pt.isoDate);
                            }
                        },
                        plugins: { legend: { display: false } },
                        scales: {
                            x: { grid: { display: false }, border: { display: false }, ticks: { color: '#94A3B8', font: { size: 10 } } },
                            y: { display: false, beginAtZero: true }
                        }
                    }
                });
            }

            const catCanvas = document.getElementById('dashboardCategoryChart');
            if (catCanvas) {
                const hasCatData = snap.categoryBreakdown.length > 0;
                this.categoryChartInstance = new Chart(catCanvas, {
                    type: 'doughnut',
                    data: {
                        labels: hasCatData ? snap.categoryBreakdown.map(c => c.category) : ['Belum ada data'],
                        datasets: [{
                            data: hasCatData ? snap.categoryBreakdown.map(c => c.revenue || c.qty || 1) : [1],
                            backgroundColor: hasCatData ? snap.categoryBreakdown.map(c => c.colorHex) : ['#E2E8F0'],
                            borderWidth: 0,
                            hoverOffset: 4,
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        cutout: '66%',
                        plugins: {
                            legend: { display: false },
                            tooltip: {
                                enabled: hasCatData,
                                callbacks: {
                                    label: (ctx) => `${ctx.label}: Rp ${Number(ctx.raw || 0).toLocaleString('id-ID')}`
                                }
                            }
                        }
                    }
                });
            }
        });

    } catch (err) {
        console.error("Dashboard Error:", err);
        container.innerHTML += `<div class="p-4 text-center text-red-500">Gagal memuat dashboard: ${err.message}</div>`;
    }
},

exportDashboard(type) {
    const sDate = this.state.dashboardDateStart;
    const eDate = this.state.dashboardDateEnd;
    const storeIdFilter = this.state.dashboardStoreFilter || 'all';
    const selectedStore = (this.state.stores || []).find(s => s.id === storeIdFilter);
    const branchLabel = storeIdFilter === 'all' ? 'Semua Cabang' : (selectedStore?.name || 'Cabang');
    const filename = `Laporan_Dashboard_${sDate}_${eDate}`;

    const snap = typeof adminDashboardMetrics.buildAdminDashboardSnapshot === 'function'
        ? adminDashboardMetrics.buildAdminDashboardSnapshot({
            transactions: this.getAdminTransactions(),
            products: this.state.products || [],
            stores: this.state.stores || [],
            customers: this.state.customers || [],
            dateStart: sDate,
            dateEnd: eDate,
            storeIdFilter,
        })
        : {
            revenue: 0,
            txCount: 0,
            avgOrderValue: 0,
            itemsSold: 0,
            estimatedProfit: 0,
            profitMarginPct: 0,
            stockHealthPct: 100,
            lowStock: { totalLowCount: 0, items: [] },
            rankedProducts: this.state.currentMenuAnalysis || [],
            paymentBreakdown: [],
        };

    const dataToExport = [...(snap.rankedProducts || this.state.currentMenuAnalysis || [])].sort(
        (a, b) => (b.qty || 0) - (a.qty || 0) || (b.revenue || 0) - (a.revenue || 0)
    );
    const totalQty = dataToExport.reduce((sum, m) => sum + (m.qty || 0), 0);
    const totalRev = dataToExport.reduce((sum, m) => sum + (m.revenue || 0), 0);

    const resolveStockMeta = (prod) => {
        if (!prod || prod.stock === null || prod.stock === undefined || prod.stock === '') {
            return { qtyLabel: 'Unlimited', qtyRaw: 'Unlimited', status: 'UNLIMITED', rank: 3 };
        }
        const n = Number(prod.stock);
        if (!Number.isFinite(n)) {
            return { qtyLabel: 'Unlimited', qtyRaw: 'Unlimited', status: 'UNLIMITED', rank: 3 };
        }
        if (n <= 0) {
            return { qtyLabel: '0 pcs', qtyRaw: 0, status: 'HABIS', rank: 0 };
        }
        if (n <= 5) {
            return { qtyLabel: `${n} pcs`, qtyRaw: n, status: 'MENIPIS', rank: 1 };
        }
        return { qtyLabel: `${n} pcs`, qtyRaw: n, status: 'AMAN', rank: 2 };
    };

    const storeNameById = new Map((this.state.stores || []).map(s => [String(s.id), s.name]));
    const prodByName = new Map((this.state.products || []).map(p => [String(p.name || '').toLowerCase(), p]));

    // Build complete stock list for selected branch/all branches, sorted HABIS -> MENIPIS -> AMAN -> UNLIMITED
    const allStockRows = (this.state.products || [])
        .filter(p => storeIdFilter === 'all' || !p.storeId || p.storeId === 'all' || p.storeId === storeIdFilter)
        .map(p => {
            const meta = resolveStockMeta(p);
            const bName = (!p.storeId || p.storeId === 'all')
                ? 'Semua Cabang'
                : (storeNameById.get(String(p.storeId)) || branchLabel);
            return {
                name: p.name || '-',
                barcode: p.barcode || '-',
                category: p.category || 'Umum',
                branchName: bName,
                price: Number(p.price || 0),
                ...meta,
            };
        })
        .sort((a, b) => a.rank - b.rank || (Number(a.qtyRaw) || 0) - (Number(b.qtyRaw) || 0) || a.name.localeCompare(b.name));

    const formatRp = (val) => {
        const n = Number(val || 0);
        return n < 0 ? `-Rp ${Math.abs(n).toLocaleString('id-ID')}` : `Rp ${n.toLocaleString('id-ID')}`;
    };

    const safeCsv = (val) => {
        const s = String(val ?? '').replace(/"/g, '""');
        return /^[=+\-@]/.test(s) ? `"'${s}"` : `"${s}"`;
    };

    if (type === 'excel') {
        let csvContent = "\uFEFF";
        csvContent += `LAPORAN RINGKASAN DASHBOARD - ${safeCsv(this.state.storeName || 'NUSAPOS')}\n`;
        csvContent += `Periode,${safeCsv(`${sDate} s/d ${eDate}`)}\n`;
        csvContent += `Cabang,${safeCsv(branchLabel)}\n`;
        csvContent += `Dicetak,${safeCsv(new Date().toLocaleString('id-ID'))}\n\n`;

        csvContent += `RINGKASAN KEUANGAN & OPERASIONAL\n`;
        csvContent += `Metrik,Nilai\n`;
        csvContent += `Total Pendapatan (Rp),${snap.revenue}\n`;
        csvContent += `Total Transaksi,${snap.txCount}\n`;
        csvContent += `Rata-rata per Transaksi (Rp),${snap.avgOrderValue}\n`;
        csvContent += `Total Item Terjual (Qty),${snap.itemsSold}\n`;
        csvContent += `Estimasi Laba (Rp),${snap.estimatedProfit}\n`;
        csvContent += `Margin Laba (%),${snap.profitMarginPct}%\n`;
        csvContent += `Kesehatan Stok (%),${snap.stockHealthPct}%\n`;
        csvContent += `Jumlah Item Stok Menipis/Habis,${snap.lowStock?.totalLowCount ?? 0}\n\n`;

        csvContent += `RINGKASAN JENIS TRANSAKSI (METODE PEMBAYARAN)\n`;
        csvContent += `Jenis Transaksi,Jumlah Transaksi,Total (Rp),Persentase (%)\n`;
        (snap.paymentBreakdown || []).forEach((pm) => {
            csvContent += `${safeCsv(pm.label)},${pm.txCount},${pm.amount},${pm.pct}%\n`;
        });
        csvContent += `\n`;

        csvContent += `LAPORAN PENJUALAN PRODUK (TERBANYAK KE TERSEDIKIT)\n`;
        csvContent += `No,Nama Produk,Kategori,Total Terjual (Qty),Rata-rata per Hari,Sisa Stok,Status Stok,Total Penjualan (Rp)\n`;
        dataToExport.forEach((m, idx) => {
            const matchedProd = prodByName.get(String(m.name || '').toLowerCase());
            const sMeta = resolveStockMeta(matchedProd);
            csvContent += `${idx + 1},${safeCsv(m.name)},${safeCsv(m.category)},${m.qty},${m.avgQty},${safeCsv(sMeta.qtyRaw)},${safeCsv(sMeta.status)},${m.revenue}\n`;
        });
        csvContent += `,,TOTAL,${totalQty},,,,${totalRev}\n\n`;

        csvContent += `DAFTAR STOK & STATUS PRODUK\n`;
        csvContent += `No,Nama Produk,Barcode,Kategori,Cabang,Sisa Stok,Status Stok,Harga Jual (Rp)\n`;
        allStockRows.forEach((item, idx) => {
            csvContent += `${idx + 1},${safeCsv(item.name)},${safeCsv(item.barcode)},${safeCsv(item.category)},${safeCsv(item.branchName)},${safeCsv(item.qtyRaw)},${safeCsv(item.status)},${item.price}\n`;
        });

        exportDeviceFile({
            filename: `${filename}.csv`,
            mimeType: 'text/csv;charset=utf-8;',
            textContent: csvContent,
            dialogTitle: 'Simpan / Bagikan Laporan Dashboard (Excel CSV)',
        }).then((res) => {
            this.showToast(res?.message || 'Excel dashboard tersimpan', 'success');
        }).catch((err) => {
            this.showToast(err?.message || 'Gagal menyimpan Excel dashboard', 'error');
        });
    } else if (type === 'pdf') {
        if (!window.jspdf) return this.showToast('Library PDF belum dimuat. Cek koneksi internet.', 'error');
        const { jsPDF } = window.jspdf;
        const doc = new jsPDF();

        doc.setFontSize(14);
        doc.text(`Laporan Dashboard — ${this.state.storeName || 'NUSAPOS'}`, 14, 15);
        doc.setFontSize(9.5);
        doc.text(`Periode: ${sDate} s/d ${eDate}  |  Cabang: ${branchLabel}`, 14, 21);
        doc.text(`Dicetak: ${new Date().toLocaleString('id-ID')}`, 14, 26);

        // 1. Ringkasan KPI
        doc.autoTable({
            head: [['Ringkasan Dashboard', 'Nilai', 'Ringkasan Stok & Laba', 'Nilai']],
            body: [
                ['Total Pendapatan', formatRp(snap.revenue), 'Estimasi Laba', `${formatRp(snap.estimatedProfit)} (${snap.profitMarginPct}%)`],
                ['Total Transaksi', `${snap.txCount} transaksi`, 'Kesehatan Stok', `${snap.stockHealthPct}% aman`],
                ['Rata-rata Order', formatRp(snap.avgOrderValue), 'Stok Menipis / Habis', `${snap.lowStock?.totalLowCount ?? 0} item`],
                ['Total Item Terjual', `${snap.itemsSold} pcs`, 'Total Produk', `${allStockRows.length} item`],
            ],
            startY: 31,
            theme: 'grid',
            styles: { fontSize: 8.5 },
            headStyles: { fillColor: [16, 91, 255] },
        });

        // 2. Jenis Transaksi (Metode Pembayaran)
        const afterKpiY = (doc.lastAutoTable?.finalY || 62) + 8;
        doc.setFontSize(11);
        doc.text('Ringkasan Jenis Transaksi (Metode Pembayaran)', 14, afterKpiY);
        const payRows = (snap.paymentBreakdown || []).map((pm) => [
            pm.label,
            `${pm.txCount} trx`,
            formatRp(pm.amount),
            `${pm.pct}%`,
        ]);
        doc.autoTable({
            head: [['Jenis Transaksi', 'Jumlah Transaksi', 'Total Pendapatan', 'Porsi']],
            body: payRows.length > 0 ? payRows : [['-', '0 trx', 'Rp 0', '0%']],
            startY: afterKpiY + 3,
            theme: 'grid',
            styles: { fontSize: 8.5 },
            headStyles: { fillColor: [16, 185, 129] },
        });

        // 3. Penjualan Produk
        const afterPayY = (doc.lastAutoTable?.finalY || 110) + 8;
        doc.setFontSize(11);
        doc.text('Laporan Penjualan Produk (Terbanyak ke Tersedikit)', 14, afterPayY);
        const rows = dataToExport.map((m, idx) => {
            const matchedProd = prodByName.get(String(m.name || '').toLowerCase());
            const sMeta = resolveStockMeta(matchedProd);
            return [
                String(idx + 1),
                m.name,
                m.category,
                `${m.qty} pcs`,
                String(m.avgQty),
                sMeta.qtyLabel,
                sMeta.status,
                formatRp(m.revenue),
            ];
        });
        if (rows.length > 0) {
            rows.push(['', 'TOTAL PENJUALAN', '', `${totalQty} pcs`, '', '', '', formatRp(totalRev)]);
        }

        doc.autoTable({
            head: [['No', 'Nama Produk', 'Kategori', 'Terjual', 'Rata2/Hr', 'Sisa Stok', 'Status', 'Omset']],
            body: rows.length > 0 ? rows : [['-', 'Belum ada penjualan pada periode ini', '-', '-', '-', '-', '-', '-']],
            startY: afterPayY + 3,
            theme: 'grid',
            styles: { fontSize: 7.5 },
            headStyles: { fillColor: [37, 99, 235] },
            didParseCell: (hookData) => {
                if (hookData.section === 'body' && hookData.column.index === 6) {
                    const txt = String(hookData.cell.raw || '');
                    if (txt === 'HABIS') {
                        hookData.cell.styles.textColor = [220, 38, 38];
                        hookData.cell.styles.fontStyle = 'bold';
                    } else if (txt === 'MENIPIS') {
                        hookData.cell.styles.textColor = [217, 119, 6];
                        hookData.cell.styles.fontStyle = 'bold';
                    }
                }
            },
        });

        // 4. Daftar Stok & Status Produk
        const afterSalesY = (doc.lastAutoTable?.finalY || 160) + 8;
        doc.setFontSize(11);
        doc.text('Daftar Stok & Status Produk (Habis / Menipis / Aman)', 14, afterSalesY);
        doc.autoTable({
            head: [['No', 'Nama Produk', 'Kategori', 'Cabang', 'Sisa Stok', 'Status Stok', 'Harga']],
            body: allStockRows.length > 0
                ? allStockRows.map((item, idx) => [
                    String(idx + 1),
                    item.name,
                    item.category,
                    item.branchName,
                    item.qtyLabel,
                    item.status,
                    formatRp(item.price),
                ])
                : [['-', 'Belum ada data produk', '-', '-', '-', '-', '-']],
            startY: afterSalesY + 3,
            theme: 'grid',
            styles: { fontSize: 7.5 },
            headStyles: { fillColor: [220, 38, 38] },
            didParseCell: (hookData) => {
                if (hookData.section === 'body' && hookData.column.index === 5) {
                    const txt = String(hookData.cell.raw || '');
                    if (txt === 'HABIS') {
                        hookData.cell.styles.textColor = [220, 38, 38];
                        hookData.cell.styles.fontStyle = 'bold';
                    } else if (txt === 'MENIPIS') {
                        hookData.cell.styles.textColor = [217, 119, 6];
                        hookData.cell.styles.fontStyle = 'bold';
                    } else if (txt === 'AMAN') {
                        hookData.cell.styles.textColor = [22, 163, 74];
                        hookData.cell.styles.fontStyle = 'bold';
                    }
                }
            },
        });

        saveJsPdfDocument(doc, `${filename}.pdf`, 'Simpan / Bagikan Laporan Dashboard (PDF)')
            .then((res) => {
                this.showToast(res?.message || 'PDF dashboard tersimpan', 'success');
            })
            .catch((err) => {
                this.showToast(err?.message || 'Gagal menyimpan PDF dashboard', 'error');
            });
    }
},

            // --- 2. PRODUCTS ADMIN (DENGAN SCAN KAMERA STOK & BARANG BARU) ---
            renderProductsAdmin(container) {
                const branchOpts = [
                    `<option value="all" ${this.state.productsBranchFilter === 'all' ? 'selected' : ''}>Semua Cabang (${(this.state.products || []).length})</option>`,
                    ...this.state.stores.map(s => `<option value="${s.id}" ${this.state.productsBranchFilter === s.id ? 'selected' : ''}>${this.escapeHtml(s.name)}</option>`)
                ].join('');

                container.innerHTML += `
                    <div class="flex flex-col md:flex-row justify-between items-start md:items-center mb-4 gap-4 mt-8 md:mt-0">
                        <h3 class="text-xl md:text-2xl font-bold text-gray-800">Produk</h3>
                        <div class="flex flex-wrap gap-2 w-full md:w-auto">
                            <div class="flex rounded-lg shadow-sm" role="group">
                                <button onclick="app.downloadTemplate()" class="px-3 py-2 text-xs font-medium text-gray-700 bg-white border border-gray-200 rounded-l-lg hover:bg-gray-50 focus:z-10 focus:ring-2 focus:ring-blue-500">
                                    <i class="fa-solid fa-download mr-1"></i> Template
                                </button>
                                <label class="px-3 py-2 text-xs font-medium text-gray-700 bg-white border-t border-b border-r border-gray-200 rounded-r-lg hover:bg-gray-50 focus:z-10 focus:ring-2 focus:ring-blue-500 cursor-pointer flex items-center">
                                    <i class="fa-solid fa-file-import mr-1"></i> Import
                                    <input type="file" id="import-excel" accept=".xlsx" class="hidden" onchange="app.handleProductImport(this)">
                                </label>
                            </div>
                            <button type="button" onclick="app.openCategoryManager()" class="px-3 py-2 bg-white border border-gray-200 text-gray-700 rounded-lg shadow-sm font-bold text-xs md:text-sm flex items-center gap-2 hover:bg-blue-50 hover:text-blue-600 hover:border-blue-200 transition">
                                <i class="fa-solid fa-tags text-blue-600"></i> Kategori
                            </button>
                            <button onclick="app.openCameraScan('inventory')" class="px-3 py-2 bg-emerald-600 text-white rounded-lg shadow-sm font-bold text-xs md:text-sm flex items-center gap-2 hover:bg-emerald-700 transition">
                                <i class="fa-solid fa-barcode"></i> Scan Kamera
                            </button>
                            <button onclick="app.openProdModalAdmin()" class="ml-auto md:ml-0 px-4 py-2 bg-blue-600 text-white rounded-lg shadow-sm font-bold text-sm flex items-center gap-2 hover:bg-blue-700 transition">
                                <i class="fa-solid fa-plus"></i> Tambah
                            </button>
                        </div>
                    </div>
                    <div class="bg-white p-3 rounded-xl border border-gray-200 shadow-sm mb-4 flex flex-col sm:flex-row gap-3">
                        <div class="relative flex-1">
                            <i class="fa-solid fa-magnifying-glass absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs"></i>
                            <input type="search" id="prod-admin-search" oninput="app.setProductsSearch(this.value)" value="${this.escapeHtml(this.state.productsSearch || '')}" placeholder="Cari nama produk, barcode, atau kategori..." class="w-full pl-9 pr-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-500">
                        </div>
                        <select id="prod-admin-branch-filter" onchange="app.setProductsBranchFilter(this.value)" class="sm:w-56 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-500">${branchOpts}</select>
                    </div>
                    <div id="admin-products-table-wrap" class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden"></div>`;

                this.renderProductsAdminTableOnly();
            },

            setProductsPage(page) {
                this.state.productsPage = Math.max(1, Number(page) || 1);
                this.renderProductsAdminTableOnly();
            },

            setProductsSearch(query) {
                this.state.productsSearch = String(query || '');
                this.state.productsPage = 1;
                this.renderProductsAdminTableOnly();
            },

            setProductsBranchFilter(branchId) {
                this.state.productsBranchFilter = String(branchId || 'all');
                this.state.productsPage = 1;
                this.renderProductsAdminTableOnly();
            },

            setProductsPageSize(size) {
                const parsed = parseInt(size, 10);
                this.state.productsPageSize = [10, 20, 50].includes(parsed) ? parsed : 10;
                this.state.productsPage = 1;
                this.renderProductsAdminTableOnly();
            },

            renderProductsAdminTableOnly() {
                const wrap = document.getElementById('admin-products-table-wrap');
                if (!wrap) return;

                const search = String(this.state.productsSearch || '').trim().toLowerCase();
                const branchFilter = String(this.state.productsBranchFilter || 'all');
                const scopedProducts = this.getProductsForAdminScope(branchFilter);
                const filtered = scopedProducts.filter(p => {
                    const branchOk = branchFilter === 'all' || String(p.storeId || 'all') === branchFilter || String(p.storeId || 'all') === 'all';
                    if (!branchOk) return false;
                    if (!search) return true;
                    return (
                        String(p.name || '').toLowerCase().includes(search) ||
                        String(p.barcode || '').toLowerCase().includes(search) ||
                        String(p.category || '').toLowerCase().includes(search)
                    );
                });

                const pageSize = [10, 20, 50].includes(Number(this.state.productsPageSize))
                    ? Number(this.state.productsPageSize)
                    : 10;
                const paged = this.paginateArray(filtered, this.state.productsPage || 1, pageSize);
                this.state.productsPage = paged.page;

                const rowsHtml = paged.items.length === 0
                    ? `<tr><td colspan="6" class="px-6 py-10 text-center text-gray-400">Tidak ada produk yang cocok</td></tr>`
                    : paged.items.map(p => {
                        const isAllBranches = !p.storeId || p.storeId === 'all';
                        const branchName = isAllBranches
                            ? 'Semua Cabang'
                            : (this.state.stores.find(x => x.id === p.storeId)?.name || 'Cabang Terhapus');
                        const hasFiniteStock = p.stock !== null && p.stock !== undefined && p.stock !== '';
                        const stockVal = hasFiniteStock ? parseInt(p.stock) : null;
                        const stockDisplay = hasFiniteStock
                            ? `<button onclick="app.openQuickStockModal('${p.id}')" class="px-2.5 py-1 rounded-lg text-xs font-bold ${stockVal <= 0 ? 'bg-red-100 text-red-700' : (stockVal < 5 ? 'bg-amber-100 text-amber-700' : 'bg-emerald-50 text-emerald-700')} hover:opacity-80 transition" title="Input Stok Cepat">${stockVal} <i class="fa-solid fa-plus-minus ml-1 text-[10px]"></i></button>`
                            : `<button onclick="app.openQuickStockModal('${p.id}')" class="px-2.5 py-1 rounded-lg text-xs font-bold bg-gray-100 text-gray-600 hover:bg-gray-200 transition" title="Atur Stok Terbatas">∞</button>`;
                        const cachedMenuImg = (this.state.menuImageCache || {})[p.id]?.dataUrl || '';
                        const adminThumbHtml = cachedMenuImg
                            ? `<img src="${cachedMenuImg}" alt="${this.escapeHtml(p.name)}" class="w-9 h-9 rounded-lg object-cover border border-gray-200 shrink-0">`
                            : `<div class="w-9 h-9 rounded-lg bg-blue-50 text-blue-600 font-bold text-xs flex items-center justify-center shrink-0">${this.getInitials(p.name)}</div>`;
                        return `<tr>
                            <td class="px-6 py-4">
                                <div class="flex items-center gap-3">
                                    ${adminThumbHtml}
                                    <div class="min-w-0">
                                        <div class="font-bold text-gray-800">${this.escapeHtml(p.name)}</div>
                                        ${p.description ? `<div class="text-[11px] text-gray-500 truncate max-w-[220px]">${this.escapeHtml(p.description)}</div>` : ''}
                                        <div class="text-xs text-gray-500 font-mono">${this.escapeHtml(p.barcode || '-')}</div>
                                    </div>
                                </div>
                            </td>
                            <td class="px-6 py-4"><span class="bg-blue-50 text-blue-600 px-2 py-1 rounded text-xs font-bold">${this.escapeHtml(p.category)}</span></td>
                            <td class="px-6 py-4"><span class="px-2 py-1 rounded text-xs font-bold ${isAllBranches ? 'bg-gray-100 text-gray-600' : 'bg-indigo-50 text-indigo-700'}">${this.escapeHtml(branchName)}</span></td>
                            <td class="px-6 py-4 text-center">${stockDisplay}</td>
                            <td class="px-6 py-4 text-right font-mono">Rp ${parseInt(p.price || 0).toLocaleString()}</td>
                            <td class="px-6 py-4 text-center">
                                <div class="flex justify-center gap-2">
                                    <button onclick="app.toggleProductUnlimitedStock('${p.id}')" class="w-8 h-8 rounded-lg ${!hasFiniteStock ? 'bg-blue-600 text-white shadow-sm' : 'bg-gray-100 text-gray-600 hover:bg-blue-50 hover:text-blue-600'} flex items-center justify-center transition" title="${!hasFiniteStock ? 'Stok Unlimited Aktif (klik untuk stok terbatas)' : 'Aktifkan Stok Unlimited (∞)'}">
                                        <i class="fa-solid fa-infinity text-xs"></i>
                                    </button>
                                    <button onclick="app.openQuickStockModal('${p.id}')" class="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-600 hover:bg-emerald-200 flex items-center justify-center" title="Input Stok Cepat">
                                        <i class="fa-solid fa-boxes-stacked"></i>
                                    </button>
                                    <button onclick="app.printLabel('${p.id}')" class="w-8 h-8 rounded-lg bg-purple-100 text-purple-600 hover:bg-purple-200 flex items-center justify-center" title="Cetak Barcode">
                                        <i class="fa-solid fa-print"></i>
                                    </button>
                                    <button onclick="app.openProdModalAdmin('${p.id}')" class="w-8 h-8 rounded-lg bg-blue-100 text-blue-600 hover:bg-blue-200 flex items-center justify-center" title="Edit Produk">
                                        <i class="fa-solid fa-pen-to-square"></i>
                                    </button>
                                    <button onclick="app.delProdAdmin('${p.id}')" class="w-8 h-8 rounded-lg bg-red-100 text-red-600 hover:bg-red-200 flex items-center justify-center" title="Hapus Produk">
                                        <i class="fa-solid fa-trash"></i>
                                    </button>
                                </div>
                            </td>
                        </tr>`;
                    }).join('');

                const sizeSelectorHtml = `
                    <div class="px-6 py-3 bg-gray-50/70 border-t border-gray-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-gray-500">
                        <div class="flex items-center gap-1.5">
                            <span>Tampil</span>
                            <select aria-label="Jumlah item per halaman" onchange="app.setProductsPageSize(this.value)" class="px-2 py-1 border border-gray-200 rounded-lg bg-white text-gray-700 font-semibold outline-none focus:ring-2 focus:ring-blue-500">
                                <option value="10" ${pageSize === 10 ? 'selected' : ''}>10</option>
                                <option value="20" ${pageSize === 20 ? 'selected' : ''}>20</option>
                                <option value="50" ${pageSize === 50 ? 'selected' : ''}>50</option>
                            </select>
                            <span>produk / halaman</span>
                        </div>
                        <span class="font-medium">Total ${paged.totalItems} produk</span>
                    </div>
                `;
                wrap.innerHTML = `
                    <div class="overflow-x-auto">
                        <table class="w-full text-left text-sm text-gray-600 min-w-[650px]">
                            <thead class="bg-gray-50 border-b border-gray-100"><tr><th class="px-6 py-4">Nama</th><th class="px-6 py-4">Kategori</th><th class="px-6 py-4">Cabang</th><th class="px-6 py-4 text-center">Stok</th><th class="px-6 py-4 text-right">Harga</th><th class="px-6 py-4 text-center">Aksi</th></tr></thead>
                            <tbody class="divide-y divide-gray-100">${rowsHtml}</tbody>
                        </table>
                    </div>
                    ${sizeSelectorHtml}
                    ${this.renderPaginationBar(paged, 'app.setProductsPage')}`;
            },

            async toggleProductUnlimitedStock(productId) {
                await withExclusiveLock(async () => {
                    const idx = this.state.products.findIndex(p => String(p.id) === String(productId));
                    if (idx === -1) return;

                    const prod = this.state.products[idx];
                    const isCurrentlyInfinite = prod.stock === null || prod.stock === undefined || prod.stock === '';
                    const opId = this.generateId('OP');
                    const mode = isCurrentlyInfinite ? 'set' : 'unlimited';
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');

                    const targetStoreHint =
                        this.state.currentMode === 'admin' &&
                        this.state.productsBranchFilter &&
                        this.state.productsBranchFilter !== 'all'
                            ? this.state.productsBranchFilter
                            : prod.storeId;
                    const mutRes = await db.commitStockMutationAtomic({
                        opId,
                        productId: String(prod.id),
                        mode,
                        qty: 0,
                        note: isCurrentlyInfinite ? 'Nonaktifkan Stok Unlimited' : 'Aktifkan Stok Unlimited',
                        branchId: this.getActiveBranchId(targetStoreHint),
                        branchName: this.state.currentBranch,
                        branchKey: currentBranchKey,
                        cashier: this.state.cashierName || 'Admin',
                        terminalId: this.state.terminalId || 'K01'
                    });

                    if (!mutRes.ok) {
                        this.showToast(mutRes.errorMessage || 'Gagal mengubah status stok cabang', 'error');
                        return;
                    }
                    if (mutRes.duplicate || !mutRes.product) return;

                    if (mutRes.inventory) {
                        const invList = Array.isArray(this.state.branchInventory) ? [...this.state.branchInventory] : [];
                        const invIdx = invList.findIndex(r => r && r.id === mutRes.inventory.id);
                        if (invIdx > -1) invList[invIdx] = mutRes.inventory;
                        else invList.push(mutRes.inventory);
                        this.state.branchInventory = invList;
                    }
                    if (!targetStoreHint || targetStoreHint === 'all' || String(targetStoreHint) === String(this.getActiveBranchId())) {
                        this.state.products[idx] = mutRes.product;
                    }
                    this.state.processedOpIds = mutRes.processedOpIds || this.state.processedOpIds;
                    this.state.pendingUploads = await db.getAll('pending_uploads');
                    this.updatePendingCount();
                    if (this.isDeviceOnline()) {
                        if (API_URL) {
                            this.uploadPendingData();
                        } else {
                            if (typeof googleDriveBridge.syncNow === 'function') {
                                void googleDriveBridge.syncNow({
                                    silent: true,
                                    allowInteractiveAuth: false,
                                    skipSpreadsheet: true,
                                    fast: true,
                                }).catch(() => {});
                            }
                            if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                googleDriveBridge.scheduleDriveSync();
                            }
                        }
                    }
                    if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                        const mutBranchId = this.getActiveBranchId(prod.storeId);
                        googleDriveBridge.broadcastLanUpdate({
                            opId,
                            branchId: mutBranchId,
                            scope: 'branch',
                            kind: 'stock',
                            branchInventory: mutRes.inventory ? [mutRes.inventory] : [{
                                id: `${mutBranchId}::${mutRes.product.id}`,
                                branch_id: mutBranchId,
                                product_id: String(mutRes.product.id),
                                quantity: mutRes.product.stock ?? null,
                                updated_at: Date.now(),
                                version: Number(mutRes.product.version || 1),
                            }],
                            ledgerEntries: mutRes.ledgerEntry ? [mutRes.ledgerEntry] : undefined,
                        });
                    }

                    broadcastStateChange('stock_adjusted', { productId: mutRes.product.id, newStock: mutRes.product.stock });
                    this.showToast(
                        mutRes.product.stock === null
                            ? `${mutRes.product.name}: Stok Unlimited (∞)`
                            : `${mutRes.product.name}: Stok Terbatas (${mutRes.product.stock} pcs)`,
                        'success'
                    );
                });

                this.filterProducts();
                if (this.state.currentMode === 'admin') {
                    this.switchAdminTab('products');
                }
            },

// FITUR BARU: CETAK LABEL BARCODE
          // Variable untuk menyimpan data gambar sementara
            currentLabelImgData: null,
            currentLabelProduct: null,

            // 1. FUNGSI UTAMA: GENERATE GAMBAR & BUKA MODAL
            printLabel(productId) {
                const product = (this.state.products || []).find(p => String(p.id) === String(productId));
                if (!product) return;

                const rawBarcode = String(product.barcode || '').trim();
                if (!rawBarcode) {
                    return this.showToast("Produk ini belum punya kode barcode!", "error");
                }

                this.state.currentLabelProduct = product;
                const descInput = document.getElementById('label-desc-input');
                if (descInput) descInput.value = String(product.description || '');
                const saveBadge = document.getElementById('label-desc-save-badge');
                if (saveBadge) saveBadge.textContent = 'Tersimpan otomatis';

                const ok = this.renderLabelCanvas(product);
                if (ok) {
                    document.getElementById('modal-label-preview').classList.remove('hidden');
                }
            },

            renderLabelCanvas(product) {
                if (!product) return false;
                const rawBarcode = String(product.barcode || '').trim();
                if (!rawBarcode) return false;

                // --- GENERATE GAMBAR LABEL (CANVAS 58mm = 384px, urutan: Nama Toko -> Nama Menu -> Deskripsi -> Harga -> Barcode) ---
                const descText = String(product.description || '').trim();
                const canvas = document.createElement('canvas');
                canvas.width = 384;
                canvas.height = descText ? 344 : 308;
                const ctx = canvas.getContext('2d');

                // A. Background Putih
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.fillStyle = '#000000';
                ctx.textAlign = 'center';

                // 1. Nama Toko
                ctx.font = 'bold 24px Arial';
                ctx.fillText((this.state.storeName || 'NusaPOS').toUpperCase(), canvas.width / 2, 32, canvas.width - 12);

                // 2. Nama Menu / Item
                ctx.font = 'bold 21px Arial';
                let pName = String(product.name || '');
                if (pName.length > 26) pName = pName.substring(0, 26) + '...';
                ctx.fillText(pName, canvas.width / 2, 62, canvas.width - 12);

                // 3. Deskripsi (jika ada)
                let priceY = 96;
                if (descText) {
                    ctx.font = '16px Arial';
                    ctx.fillStyle = '#334155';
                    const trimmedDesc = descText.length > 36 ? descText.substring(0, 36) + '...' : descText;
                    ctx.fillText(trimmedDesc, canvas.width / 2, 88, canvas.width - 16);
                    ctx.fillStyle = '#000000';
                    priceY = 124;
                }

                // 4. Harga
                ctx.font = 'bold 28px Arial';
                ctx.fillText(`Rp ${parseInt(product.price || 0, 10).toLocaleString('id-ID')}`, canvas.width / 2, priceY, canvas.width - 12);

                // 5. Barcode
                const imgBarcode = document.createElement('img');
                const barWidth = rawBarcode.length <= 8 ? 3 : 2;
                try {
                    JsBarcode(imgBarcode, rawBarcode, {
                        format: "CODE128",
                        width: barWidth,
                        height: 112,
                        displayValue: true,
                        fontSize: 24,
                        margin: 4
                    });
                } catch (err) {
                    console.error('JsBarcode error:', err);
                    this.showToast("Format kode barcode tidak valid untuk CODE128.", "error");
                    return false;
                }

                const barcodeTop = priceY + 14;
                const barcodeImage = new Image();
                barcodeImage.onerror = () => {
                    this.showToast("Gagal merender gambar barcode.", "error");
                };
                barcodeImage.onload = () => {
                    const maxW = canvas.width - 8;
                    const maxH = canvas.height - barcodeTop - 8;
                    let drawW = barcodeImage.width;
                    let drawH = barcodeImage.height;
                    const scale = Math.min(maxW / drawW, maxH / drawH);
                    drawW = Math.round(drawW * scale);
                    drawH = Math.round(drawH * scale);
                    const drawX = Math.round((canvas.width - drawW) / 2);
                    const drawY = barcodeTop + Math.round((maxH - drawH) / 2);
                    ctx.imageSmoothingEnabled = false;
                    ctx.drawImage(barcodeImage, drawX, drawY, drawW, drawH);

                    const dataUrl = canvas.toDataURL('image/png');
                    this.state.currentLabelImgData = dataUrl;

                    const previewImg = document.getElementById('label-preview-img');
                    if (previewImg) previewImg.src = dataUrl;
                };
                barcodeImage.src = imgBarcode.src;
                return true;
            },

            updateCurrentLabelDescription(value) {
                const product = this.state.currentLabelProduct;
                if (!product) return;
                const nextDesc = String(value || '').slice(0, 160);
                product.description = nextDesc;
                this.renderLabelCanvas(product);

                const badge = document.getElementById('label-desc-save-badge');
                if (badge) badge.textContent = 'Menyimpan...';

                if (this._labelDescSaveTimer) clearTimeout(this._labelDescSaveTimer);
                this._labelDescSaveTimer = setTimeout(async () => {
                    try {
                        const existing = await db.get('products', product.id);
                        const updated = {
                            ...(existing || product),
                            description: nextDesc,
                            updatedAt: Date.now(),
                            version: ((existing?.version ?? product.version ?? 0) + 1),
                        };
                        await db.put('products', updated);
                        this.state.currentLabelProduct = updated;
                        this.state.products = (this.state.products || []).map(item =>
                            item.id === updated.id ? updated : item
                        );
                        if (this.state.activeAdminTab === 'products') {
                            this.renderProductsAdminTableOnly();
                        }
                        if (typeof googleDriveBridge?.scheduleAutoSync === 'function') {
                            googleDriveBridge.scheduleAutoSync();
                        }
                        if (badge) badge.textContent = 'Tersimpan otomatis';
                    } catch (err) {
                        console.error('Gagal menyimpan deskripsi label:', err);
                        if (badge) badge.textContent = 'Gagal menyimpan';
                    }
                }, 300);
            },

            // 2. PROCESS ACTION (PILIHAN USER)
            async processLabelAction(type) {
                const base64 = this.state.currentLabelImgData;
                const product = this.state.currentLabelProduct;
                if(!base64 || !product) return;

                // --- OPSI A: DOWNLOAD GAMBAR ---
                if (type === 'download') {
                    const cleanBase64 = base64.includes(',') ? base64.split(',')[1] : base64;
                    const safeName = String(product.name || 'Produk')
                        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
                        .trim()
                        .replace(/\s+/g, '_') || 'Produk';
                    const isPng = base64.startsWith('data:image/png');
                    try {
                        const res = await exportDeviceFile({
                            filename: `Barcode_${safeName}.${isPng ? 'png' : 'jpg'}`,
                            mimeType: isPng ? 'image/png' : 'image/jpeg',
                            base64Data: cleanBase64,
                            dialogTitle: 'Simpan / Bagikan Label Barcode',
                        });
                        this.showToast(res?.message || 'Gambar berhasil didownload', 'success');
                    } catch (err) {
                        this.showToast(err?.message || 'Gagal menyimpan gambar barcode', 'error');
                    }
                } 
                
                // --- OPSI B: PRINT THERMAL (BLUETOOTH) ---
                else if (type === 'thermal') {
                    if (typeof BluetoothPrinter !== 'undefined' && BluetoothPrinter.isConnected()) {
                        this.showToast('Mengirim label ke printer thermal...', 'info');
                        try {
                            const rawBarcode = String(product.barcode || '').trim();
                            const storeTitle = String(this.state.storeName || 'NusaPOS').toUpperCase().slice(0, 32);
                            const prodTitle = String(product.name || 'Produk').slice(0, 32);
                            const descLine = String(product.description || '').trim().slice(0, 64);
                            const priceLabel = `Rp ${parseInt(product.price || 0, 10).toLocaleString('id-ID')}`;

                            // Render HANYA barcode + angka ke format JPG pada lebar aman 240px (30 byte/baris)
                            // Tinggi batang 68px (~8.5mm) + margin 0 agar tetap lebar & jelas tanpa membebani baterai printer
                            const bCanvas = document.createElement('canvas');
                            bCanvas.width = 240;
                            bCanvas.height = 96;
                            const bCtx = bCanvas.getContext('2d');
                            bCtx.fillStyle = '#ffffff';
                            bCtx.fillRect(0, 0, bCanvas.width, bCanvas.height);

                            const tmpImg = document.createElement('img');
                            const barWidth = rawBarcode.length <= 8 ? 3 : 2;
                            JsBarcode(tmpImg, rawBarcode, {
                                format: 'CODE128',
                                width: barWidth,
                                height: 68,
                                displayValue: true,
                                fontSize: 22,
                                margin: 0,
                            });
                            await new Promise((resolve, reject) => {
                                const loadedImg = new Image();
                                loadedImg.onload = () => {
                                    const maxW = bCanvas.width;
                                    const maxH = bCanvas.height;
                                    const sc = Math.min(maxW / (loadedImg.width || maxW), maxH / (loadedImg.height || maxH));
                                    const dw = Math.max(1, Math.round((loadedImg.width || maxW) * sc));
                                    const dh = Math.max(1, Math.round((loadedImg.height || maxH) * sc));
                                    const dx = Math.round((bCanvas.width - dw) / 2);
                                    const dy = Math.round((bCanvas.height - dh) / 2);
                                    bCtx.imageSmoothingEnabled = false;
                                    bCtx.drawImage(loadedImg, dx, dy, dw, dh);
                                    resolve();
                                };
                                loadedImg.onerror = () => reject(new Error('Gagal merender gambar barcode'));
                                loadedImg.src = tmpImg.src;
                            });

                            const jpgDataUrl = bCanvas.toDataURL('image/jpeg', 0.95);
                            const imageData = await this.processImageForPrinter(jpgDataUrl, 240);
                            const strips = Array.isArray(imageData?._escposStrips) && imageData._escposStrips.length > 0
                                ? imageData._escposStrips
                                : [imageData];

                            const headerCmds = [
                                new Uint8Array(ESCPOS.INIT),
                                new Uint8Array(ESCPOS.CENTER),
                                new Uint8Array(ESCPOS.BOLD_ON),
                                ESCPOS.encode(`${storeTitle}\n`),
                                new Uint8Array(ESCPOS.BOLD_OFF),
                                ESCPOS.encode(`${prodTitle}\n`),
                            ];
                            if (descLine) {
                                headerCmds.push(ESCPOS.encode(`${descLine}\n`));
                            }
                            headerCmds.push(
                                new Uint8Array(ESCPOS.BOLD_ON),
                                ESCPOS.encode(`${priceLabel}\n`),
                                new Uint8Array(ESCPOS.BOLD_OFF),
                            );
                            const headerBytes = new Uint8Array(headerCmds.reduce((s, a) => s + a.length, 0));
                            let hOff = 0;
                            headerCmds.forEach((a) => { headerBytes.set(a, hOff); hOff += a.length; });

                            const footerCmds = [
                                new Uint8Array(ESCPOS.CENTER),
                                ESCPOS.encode('\n\n\n'),
                            ];
                            const footerBytes = new Uint8Array(footerCmds.reduce((s, a) => s + a.length, 0));
                            let fOff = 0;
                            footerCmds.forEach((a) => { footerBytes.set(a, fOff); fOff += a.length; });

                            let ok = await BluetoothPrinter.print(headerBytes);
                            if (ok) {
                                await new Promise(r => setTimeout(r, 150));
                                for (let i = 0; i < strips.length; i++) {
                                    ok = await BluetoothPrinter.print(strips[i]);
                                    if (!ok) break;
                                    if (i < strips.length - 1) {
                                        await new Promise(r => setTimeout(r, 120));
                                    }
                                }
                            }
                            if (ok) {
                                await new Promise(r => setTimeout(r, 150));
                                ok = await BluetoothPrinter.print(footerBytes);
                            }

                            if (ok) {
                                this.showToast('Label barcode selesai dicetak', 'success');
                            } else {
                                this.showToast('Gagal mengirim label ke printer Bluetooth.', 'error');
                            }
                        } catch (e) {
                            console.error(e);
                            this.showToast('Gagal cetak Bluetooth: ' + (e?.message || 'Coba hubungkan ulang printer'), 'error');
                        }
                    } else {
                        this.showToast('Printer Bluetooth belum terhubung. Hubungkan printer terlebih dahulu.', 'warning');
                        if (typeof this.openBluetoothModal === 'function') {
                            this.openBluetoothModal();
                        }
                    }
                } 
                
                // --- OPSI C: PRINT SYSTEM (BROWSER/PDF VIA PRINT AREA) ---
                else if (type === 'system') {
                    const printArea = document.getElementById('print-area');
                    if (printArea) {
                        printArea.innerHTML = `<div style="display:flex;justify-content:center;align-items:center;padding:12px;"><img src="${base64}" style="width:100%;max-width:300px;border:1px dashed #ccc;"></div>`;
                        const cleanupPrintArea = () => {
                            printArea.innerHTML = '';
                            window.removeEventListener('afterprint', cleanupPrintArea);
                        };
                        window.addEventListener('afterprint', cleanupPrintArea);
                        setTimeout(() => window.print(), 250);
                    }
                }
            },
            
           downloadTemplate() {
                downloadProductExcelTemplate().then(() => {
                    this.showToast('Template Excel produk berhasil disimpan', 'success');
                }).catch((err) => {
                    this.showToast(err?.message || 'Gagal menyimpan template Excel produk', 'error');
                });
            },
            
         async handleProductImport(input) {
                const file = input.files[0];
                if (!file) return;

                try {
                    const parsed = await parseProductExcelFile(file, this.state.products);
                    let importedCount = 0;
                    const activeBranchId = this.getActiveBranchId();
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');

                    if (parsed.imported.length > 0 && typeof db.commitProductImportAtomic === 'function') {
                        const importRes = await db.commitProductImportAtomic({
                            opId: this.generateId('OP-IMP'),
                            items: parsed.imported.map(prod => ({
                                product: prod,
                                branchId: this.getActiveBranchId(prod.storeId)
                            })),
                            branchId: activeBranchId,
                            branchName: this.state.currentBranch,
                            branchKey: currentBranchKey,
                            cashier: this.state.cashierName || 'Admin',
                            terminalId: this.state.terminalId || 'K01',
                            note: `Import Excel (${file.name || 'file'})`
                        });

                        if (!importRes.ok) {
                            this.showToast(importRes.errorMessage || 'Import produk gagal: Branch ID tidak valid', 'error');
                            return;
                        }
                        if (!importRes.duplicate) {
                            const allProducts = await db.getAll('products');
                            const allInv = await db.getBranchInventory();
                            this.state.branchInventory = allInv;
                            this.state.products = this.applyBranchInventoryOverlay(allProducts, allInv, activeBranchId);
                            this.state.processedOpIds = importRes.processedOpIds || this.state.processedOpIds;
                            this.state.pendingUploads = await db.getAll('pending_uploads');
                            this.updatePendingCount();
                            importedCount = importRes.importedProducts.length;
                            if (this.isDeviceOnline()) {
                                if (API_URL) {
                                    this.uploadPendingData();
                                } else if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                    googleDriveBridge.scheduleDriveSync();
                                }
                            }
                            if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                                googleDriveBridge.broadcastLanUpdate({
                                    opId: this.generateId('OP-IMP-LAN'),
                                    branchId: activeBranchId,
                                    scope: 'all',
                                    kind: 'product',
                                    products: importRes.importedProducts,
                                    branchInventory: importRes.createdInventory,
                                });
                            }
                        }
                    } else {
                        for (const newProd of parsed.imported) {
                            this.state.products.push(newProd);
                            await this.saveProductToDB(newProd);
                            await this.addToPendingUploads({
                                type: 'product',
                                action: 'create',
                                branch_id: activeBranchId,
                                storeId: activeBranchId,
                                data: newProd
                            });
                            importedCount++;
                        }
                    }

                    this.refreshCategoriesState(true);
                    this.showToast(`Berhasil import ${importedCount} produk dari Excel`, 'success');
                    if (this.state.currentMode === 'admin') this.switchAdminTab('products');
                } catch (err) {
                    this.showToast(err?.message || 'Gagal membaca file Excel (.xlsx)', 'error');
                } finally {
                    input.value = '';
                }
            },

            getSelectableCategories() {
                if (typeof posLogic.mergeAvailableCategories === 'function') {
                    return posLogic.mergeAvailableCategories(this.state.products || [], this.state.customCategories || [], { fallbackDefaults: true });
                }
                const set = new Set([...(this.state.customCategories || []), ...(this.state.products || []).map(p => p.category).filter(Boolean)]);
                if (set.size === 0) return ['Makanan', 'Minuman', 'Cemilan', 'Umum'];
                return Array.from(set);
            },

            refreshCategoriesState(shouldRender = true) {
                const uniqueCats = new Set(["Semua"]);
                (this.state.products || []).forEach(p => {
                    const clean = typeof posLogic.normalizeCategoryName === 'function'
                        ? posLogic.normalizeCategoryName(p && p.category)
                        : String((p && p.category) || '').trim();
                    if (clean && clean.toLowerCase() !== 'semua') uniqueCats.add(clean);
                });
                this.state.categories = Array.from(uniqueCats);
                if (this.state.currentFilter && !this.state.categories.includes(this.state.currentFilter)) {
                    this.state.currentFilter = "Semua";
                }
                if (shouldRender) {
                    this.renderCategories();
                }
            },

            populateProductCategorySelect(selectedCategory = '') {
                const iCat = document.getElementById('input-prod-category');
                if (!iCat) return;
                const cleanSelected = typeof posLogic.normalizeCategoryName === 'function'
                    ? posLogic.normalizeCategoryName(selectedCategory)
                    : String(selectedCategory || '').trim();
                const cats = [...this.getSelectableCategories()];
                if (cleanSelected && !cats.some(c => c.toLowerCase() === cleanSelected.toLowerCase())) {
                    cats.push(cleanSelected);
                }
                iCat.innerHTML = cats.map(c => `<option value="${this.escapeHtml(c)}">${this.escapeHtml(c)}</option>`).join('') +
                    '<option value="__new__">+ Tambah Kategori Baru...</option>';

                const target = cleanSelected
                    ? (cats.find(c => c.toLowerCase() === cleanSelected.toLowerCase()) || cleanSelected)
                    : (cats[0] || 'Umum');
                iCat.value = target;
                this.state.lastSelectedProductCategory = target;
            },

            handleProductCategorySelectChange(val) {
                if (val === '__new__') {
                    this.toggleInlineNewCategory(true);
                    const iCat = document.getElementById('input-prod-category');
                    if (iCat && this.state.lastSelectedProductCategory) {
                        iCat.value = this.state.lastSelectedProductCategory;
                    }
                } else {
                    this.state.lastSelectedProductCategory = val;
                    const box = document.getElementById('inline-new-category-box');
                    if (box) box.classList.add('hidden');
                }
            },

            toggleInlineNewCategory(forceShow) {
                const box = document.getElementById('inline-new-category-box');
                const input = document.getElementById('input-new-category-inline');
                if (!box) return;
                const willShow = typeof forceShow === 'boolean' ? forceShow : box.classList.contains('hidden');
                if (willShow) {
                    box.classList.remove('hidden');
                    if (input) {
                        input.value = '';
                        setTimeout(() => input.focus(), 50);
                    }
                } else {
                    box.classList.add('hidden');
                    if (input) input.value = '';
                }
            },

            async persistCustomCategories(nextList) {
                const cleaned = typeof posLogic.parseStoredCategories === 'function'
                    ? posLogic.parseStoredCategories(nextList)
                    : Array.from(new Set((nextList || []).map(c => String(c || '').trim()).filter(Boolean)));
                this.state.customCategories = cleaned;
                await this.saveToIndexedDB();
                await this.addToPendingUploads({
                    action: 'updateSetting',
                    key: 'productCategories',
                    value: JSON.stringify(cleaned)
                });
                broadcastStateChange('categories_updated', { count: cleaned.length });
            },

            async confirmInlineNewCategory() {
                const input = document.getElementById('input-new-category-inline');
                const rawName = input ? input.value : '';
                const cleanName = typeof posLogic.normalizeCategoryName === 'function'
                    ? posLogic.normalizeCategoryName(rawName)
                    : String(rawName || '').trim();

                if (!cleanName) return this.showToast('Masukkan nama kategori baru', 'warning');
                if (cleanName.toLowerCase() === 'semua') return this.showToast('Nama "Semua" tidak dapat dipakai', 'warning');

                const currentCats = this.getSelectableCategories();
                const existing = currentCats.find(c => c.toLowerCase() === cleanName.toLowerCase());
                const finalCat = existing || cleanName;

                if (!existing) {
                    const nextCustom = [...currentCats, cleanName];
                    await this.persistCustomCategories(nextCustom);
                    this.showToast(`Kategori "${cleanName}" ditambahkan`, 'success');
                } else {
                    this.showToast(`Kategori "${existing}" sudah tersedia`, 'info');
                }

                this.populateProductCategorySelect(finalCat);
                this.toggleInlineNewCategory(false);
            },

            openCategoryManager() {
                this.state.editingCategoryName = null;
                const modal = document.getElementById('modal-category-manager');
                const input = document.getElementById('input-manage-new-category');
                if (input) input.value = '';
                this.renderCategoryManagerList();
                if (modal) modal.classList.remove('hidden');
            },

            closeCategoryManager() {
                const modal = document.getElementById('modal-category-manager');
                if (modal) modal.classList.add('hidden');
                this.state.editingCategoryName = null;
            },

            renderCategoryManagerList() {
                const listEl = document.getElementById('category-manager-list');
                if (!listEl) return;
                const categories = this.getSelectableCategories();
                if (categories.length === 0) {
                    listEl.innerHTML = '<p class="text-center text-xs text-gray-400 py-6">Belum ada kategori produk.</p>';
                    return;
                }

                listEl.innerHTML = categories.map((cat, idx) => {
                    const count = (this.state.products || []).filter(p => String(p.category || '').trim().toLowerCase() === cat.toLowerCase()).length;
                    const isEditing = this.state.editingCategoryName && this.state.editingCategoryName.toLowerCase() === cat.toLowerCase();
                    if (isEditing) {
                        return `
                            <div class="p-3 bg-blue-50/70 border border-blue-200 rounded-xl flex items-center gap-2">
                                <input type="text" id="edit-cat-input-${idx}" value="${this.escapeHtml(cat)}" onkeydown="if(event.key==='Enter'){event.preventDefault();app.saveRenamedCategory(${idx});}else if(event.key==='Escape'){app.cancelRenameCategory();}" class="flex-1 min-w-0 px-2.5 py-1.5 bg-white border border-blue-300 rounded-lg text-xs font-semibold text-gray-800 outline-none focus:ring-2 focus:ring-blue-500">
                                <button type="button" onclick="app.saveRenamedCategory(${idx})" class="px-2.5 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold hover:bg-blue-700 shrink-0">Simpan</button>
                                <button type="button" onclick="app.cancelRenameCategory()" class="px-2 py-1.5 bg-white border border-gray-200 text-gray-600 rounded-lg text-xs font-bold hover:bg-gray-100 shrink-0">Batal</button>
                            </div>
                        `;
                    }
                    return `
                        <div class="p-3 bg-gray-50 border border-gray-100 rounded-xl flex items-center justify-between gap-2 hover:border-blue-100 transition">
                            <div class="min-w-0 flex items-center gap-2.5">
                                <div class="w-8 h-8 rounded-lg bg-blue-100 text-blue-600 flex items-center justify-center text-xs shrink-0">
                                    <i class="fa-solid fa-tag"></i>
                                </div>
                                <div class="min-w-0">
                                    <p class="font-bold text-gray-800 text-sm truncate">${this.escapeHtml(cat)}</p>
                                    <p class="text-[11px] text-gray-400">${count} produk</p>
                                </div>
                            </div>
                            <div class="flex items-center gap-1.5 shrink-0">
                                <button type="button" onclick="app.startRenameCategory(${idx})" aria-label="Ubah kategori ${this.escapeHtml(cat)}" title="Ubah Nama Kategori" class="w-8 h-8 rounded-lg bg-white border border-gray-200 text-blue-600 hover:bg-blue-50 flex items-center justify-center transition">
                                    <i class="fa-solid fa-pen text-xs"></i>
                                </button>
                                <button type="button" onclick="app.confirmDeleteCategory(${idx})" aria-label="Hapus kategori ${this.escapeHtml(cat)}" title="Hapus Kategori" class="w-8 h-8 rounded-lg bg-white border border-gray-200 text-red-500 hover:bg-red-50 flex items-center justify-center transition">
                                    <i class="fa-solid fa-trash text-xs"></i>
                                </button>
                            </div>
                        </div>
                    `;
                }).join('');

                if (this.state.editingCategoryName) {
                    const activeIdx = categories.findIndex(c => c.toLowerCase() === this.state.editingCategoryName.toLowerCase());
                    if (activeIdx > -1) {
                        setTimeout(() => {
                            const inp = document.getElementById(`edit-cat-input-${activeIdx}`);
                            if (inp) { inp.focus(); inp.select(); }
                        }, 30);
                    }
                }
            },

            async addCategoryFromManager() {
                const input = document.getElementById('input-manage-new-category');
                const rawName = input ? input.value : '';
                const cleanName = typeof posLogic.normalizeCategoryName === 'function'
                    ? posLogic.normalizeCategoryName(rawName)
                    : String(rawName || '').trim();
                if (!cleanName) return this.showToast('Masukkan nama kategori', 'warning');
                if (cleanName.toLowerCase() === 'semua') return this.showToast('Nama "Semua" tidak dapat dipakai', 'warning');

                const currentCats = this.getSelectableCategories();
                if (currentCats.some(c => c.toLowerCase() === cleanName.toLowerCase())) {
                    return this.showToast(`Kategori "${cleanName}" sudah ada`, 'info');
                }

                await this.persistCustomCategories([...currentCats, cleanName]);
                if (input) input.value = '';
                this.renderCategoryManagerList();
                this.showToast(`Kategori "${cleanName}" ditambahkan`, 'success');
            },

            startRenameCategory(idx) {
                const categories = this.getSelectableCategories();
                if (!categories[idx]) return;
                this.state.editingCategoryName = categories[idx];
                this.renderCategoryManagerList();
            },

            cancelRenameCategory() {
                this.state.editingCategoryName = null;
                this.renderCategoryManagerList();
            },

            async saveRenamedCategory(idx) {
                const categories = this.getSelectableCategories();
                const oldName = categories[idx];
                const input = document.getElementById(`edit-cat-input-${idx}`);
                const newName = input ? input.value : '';
                if (!oldName) return;

                if (typeof posLogic.renameCategoryInData !== 'function') return;
                const result = posLogic.renameCategoryInData(this.state.products || [], categories, oldName, newName, Date.now());
                if (!result.ok) {
                    return this.showToast(result.reason || 'Nama kategori tidak valid', 'warning');
                }

                this.state.products = result.products;
                this.state.editingCategoryName = null;

                for (const prod of result.updatedProducts) {
                    await this.saveProductToDB(prod);
                    await this.addToPendingUploads({
                        type: 'product',
                        action: 'update',
                        data: prod
                    }, { deferUpload: true });
                }

                await this.persistCustomCategories(result.customCategories);
                this.refreshCategoriesState(true);
                this.filterProducts();
                this.renderCategoryManagerList();
                if (this.isDeviceOnline()) {
                    if (API_URL) {
                        this.uploadPendingData();
                    } else {
                        if (typeof googleDriveBridge.syncNow === 'function') {
                            void googleDriveBridge.syncNow({
                                silent: true,
                                allowInteractiveAuth: false,
                                skipSpreadsheet: true,
                                fast: true,
                            }).catch(() => {});
                        }
                        if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                            googleDriveBridge.scheduleDriveSync();
                        }
                    }
                }
                if (this.state.currentMode === 'admin') {
                    this.switchAdminTab('products');
                }
                this.showToast(
                    result.updatedProducts.length > 0
                        ? `Kategori diubah & ${result.updatedProducts.length} produk diperbarui`
                        : 'Nama kategori berhasil diubah',
                    'success'
                );
            },

            confirmDeleteCategory(idx) {
                const categories = this.getSelectableCategories();
                const targetName = categories[idx];
                if (!targetName) return;
                const count = (this.state.products || []).filter(p => String(p.category || '').trim().toLowerCase() === targetName.toLowerCase()).length;
                const fallbackCat = targetName.toLowerCase() === 'umum' ? 'Lainnya' : 'Umum';
                const confirmText = count > 0
                    ? `Hapus kategori "${targetName}"? ${count} produk di kategori ini akan dipindahkan ke "${fallbackCat}".`
                    : `Hapus kategori "${targetName}"?`;

                this.showConfirm(confirmText, async () => {
                    if (typeof posLogic.deleteCategoryFromData !== 'function') return;
                    const result = posLogic.deleteCategoryFromData(this.state.products || [], categories, targetName, fallbackCat, Date.now());
                    if (!result.ok) return;

                    this.state.products = result.products;
                    for (const prod of result.updatedProducts) {
                        await this.saveProductToDB(prod);
                        await this.addToPendingUploads({
                            type: 'product',
                            action: 'update',
                            data: prod
                        }, { deferUpload: true });
                    }

                    await this.persistCustomCategories(result.customCategories);
                    this.refreshCategoriesState(true);
                    this.filterProducts();
                    this.renderCategoryManagerList();
                    if (this.isDeviceOnline()) {
                        if (API_URL) {
                            this.uploadPendingData();
                        } else {
                            if (typeof googleDriveBridge.syncNow === 'function') {
                                void googleDriveBridge.syncNow({
                                    silent: true,
                                    allowInteractiveAuth: false,
                                    skipSpreadsheet: true,
                                    fast: true,
                                }).catch(() => {});
                            }
                            if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                googleDriveBridge.scheduleDriveSync();
                            }
                        }
                    }
                    if (this.state.currentMode === 'admin') {
                        this.switchAdminTab('products');
                    }
                    this.showToast(`Kategori "${targetName}" dihapus`, 'success');
                });
            },
            
           openProdModalAdmin(id = null, prefillBarcode = '') {
                this.state.editingProductId = id;
                this.state.pendingProductImageAction = null;
                const title = document.getElementById('prod-form-title');
                const iName = document.getElementById('input-prod-name');
                const iDesc = document.getElementById('input-prod-description');
                const iBarcode = document.getElementById('input-prod-barcode'); 
                const iPrice = document.getElementById('input-prod-price');
                const iCostPrice = document.getElementById('input-prod-cost-price');
                const iStore = document.getElementById('input-prod-store');
                const iStock = document.getElementById('input-prod-stock');
                const tStock = document.getElementById('toggle-stock');

                this.toggleInlineNewCategory(false);
                iStore.innerHTML = '<option value="all">Semua Cabang</option>' + this.state.stores.map(s => `<option value="${s.id}">${this.escapeHtml(s.name)}</option>`).join('');
                
                if(id) {
                    const p = this.state.products.find(x => String(x.id) === String(id));
                    if(p) {
                        this.state.editingProductId = p.id;
                        title.innerText = "Edit Produk"; 
                        iName.value = p.name;
                        if (iDesc) iDesc.value = p.description || ''; 
                        iBarcode.value = p.barcode || ''; 
                        this.populateProductCategorySelect(p.category || 'Umum');
                        iPrice.value = p.price; 
                        if (iCostPrice) {
                            const existingCost = Number(p.costPrice ?? p.buyPrice ?? 0);
                            iCostPrice.value = existingCost > 0 ? String(existingCost) : '';
                        }
                        iStore.value = p.storeId || 'all';

                        if (p.stock === null || p.stock === undefined || p.stock === '') {
                            tStock.checked = true;
                            iStock.value = '';
                        } else {
                            tStock.checked = false;
                            iStock.value = p.stock;
                        }
                    }
                } else {
                    title.innerText = prefillBarcode ? "Tambah Produk Baru (Scan)" : "Tambah Produk"; 
                    iName.value = "";
                    if (iDesc) iDesc.value = ""; 
                    iBarcode.value = prefillBarcode || ""; 
                    this.populateProductCategorySelect('');
                    iPrice.value = ""; 
                    if (iCostPrice) iCostPrice.value = "";
                    iStore.value = "all";
                    
                    if (prefillBarcode) {
                        tStock.checked = false; // Saat scan produk baru, langsung tampilkan input stok awal
                        iStock.value = '0';
                    } else {
                        tStock.checked = true;
                        iStock.value = '';
                    }
                }
                
                this.toggleStockInput();
                const existingCachedImg = id ? ((this.state.menuImageCache || {})[id]?.dataUrl || '') : '';
                this.updateProductMenuImagePreview(existingCachedImg, iName.value);
                document.getElementById('modal-product-form').classList.remove('hidden');
                if (prefillBarcode) {
                    setTimeout(() => iName.focus(), 100);
                }
            },

            updateProductMenuImagePreview(dataUrl, fallbackName = '') {
                const previewEl = document.getElementById('prod-menu-image-preview');
                const clearBtn = document.getElementById('btn-clear-prod-image');
                if (previewEl) {
                    if (dataUrl) {
                        previewEl.innerHTML = `<img src="${dataUrl}" alt="Preview" class="w-full h-full object-cover">`;
                    } else if (fallbackName) {
                        previewEl.innerHTML = `<span>${this.getInitials(fallbackName)}</span>`;
                    } else {
                        previewEl.innerHTML = `<i class="fa-solid fa-image text-xl opacity-50"></i>`;
                    }
                }
                if (clearBtn) {
                    clearBtn.classList.toggle('hidden', !dataUrl);
                }
            },

            convertImageDataUrlToWebp(sourceDataUrl, maxWidth = 280, quality = 0.72) {
                return new Promise((resolve, reject) => {
                    const img = new Image();
                    img.onload = () => {
                        let w = img.naturalWidth || img.width || maxWidth;
                        let h = img.naturalHeight || img.height || maxWidth;
                        if (w > maxWidth || h > maxWidth) {
                            const ratio = Math.min(maxWidth / w, maxWidth / h);
                            w = Math.max(1, Math.round(w * ratio));
                            h = Math.max(1, Math.round(h * ratio));
                        }
                        const canvas = document.createElement('canvas');
                        canvas.width = w;
                        canvas.height = h;
                        const ctx = canvas.getContext('2d');
                        if (!ctx) {
                            resolve(sourceDataUrl);
                            return;
                        }
                        ctx.drawImage(img, 0, 0, w, h);
                        const webp = canvas.toDataURL('image/webp', quality);
                        resolve(webp && webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', quality));
                    };
                    img.onerror = () => reject(new Error('Gagal memproses gambar menu'));
                    img.src = sourceDataUrl;
                });
            },

            async pickProductMenuImage(source = 'gallery') {
                const mode = source === 'camera' ? 'camera' : 'gallery';
                const currentName = document.getElementById('input-prod-name')?.value || '';
                const isNative = typeof googleDriveBridge.isNativePlatform === 'function' && googleDriveBridge.isNativePlatform();
                if (typeof googleDriveBridge.nativeImagePicker?.pickImage === 'function') {
                    try {
                        const res = await googleDriveBridge.nativeImagePicker.pickImage({
                            maxWidth: 280,
                            quality: 72,
                            source: mode,
                            format: 'webp',
                        });
                        if (!res || res.cancelled || !res.dataUrl) return;
                        const webpUrl = res.dataUrl.startsWith('data:image/webp')
                            ? res.dataUrl
                            : await this.convertImageDataUrlToWebp(res.dataUrl, 280, 0.72);
                        this.state.pendingProductImageAction = { mode: 'set', dataUrl: webpUrl };
                        this.updateProductMenuImagePreview(webpUrl, currentName);
                        return;
                    } catch (err) {
                        const msg = err?.message || String(err || '');
                        if (msg.toLowerCase().includes('izin kamera')) {
                            this.showToast(msg, 'warning');
                            return;
                        }
                        if (isNative) {
                            this.showToast(msg || 'Gagal mengambil foto dari perangkat.', 'error');
                            return;
                        }
                        console.warn('Native menu image picker fallback to file input:', err);
                    }
                }

                const input = document.getElementById('file-input-product-menu');
                if (!input) return;
                input.value = '';
                if (mode === 'camera') {
                    input.setAttribute('capture', 'environment');
                } else {
                    input.removeAttribute('capture');
                }
                input.onchange = (e) => {
                    const file = e.target?.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = async (ev) => {
                        try {
                            const rawDataUrl = String(ev.target?.result || '');
                            const webpUrl = await this.convertImageDataUrlToWebp(rawDataUrl, 280, 0.72);
                            this.state.pendingProductImageAction = { mode: 'set', dataUrl: webpUrl };
                            this.updateProductMenuImagePreview(webpUrl, currentName);
                        } catch (err) {
                            this.showToast(err?.message || 'Gagal mengonversi foto ke WebP', 'error');
                        }
                    };
                    reader.readAsDataURL(file);
                };
                input.click();
            },

            clearProductMenuImage() {
                this.state.pendingProductImageAction = { mode: 'clear' };
                const currentName = document.getElementById('input-prod-name')?.value || '';
                this.updateProductMenuImagePreview('', currentName);
            },

            // FUNGSI INI SUDAH BENAR
            toggleStockInput() {
                const isInfinite = document.getElementById('toggle-stock').checked;
                const container = document.getElementById('stock-input-container');
                const input = document.getElementById('input-prod-stock');
                
                if (isInfinite) {
                    // Jika Infinite (ON): Sembunyikan input angka
                    container.classList.add('hidden');
                    input.value = ''; 
                } else {
                    // Jika Terbatas (OFF): Munculkan input angka
                    container.classList.remove('hidden');
                    input.focus();
                }
            },

            async saveProduct() {
                this.setLoading(true, "Menyimpan...");
                
                // 1. Ambil Data Dasar
                const name = document.getElementById('input-prod-name').value;
                const description = String(document.getElementById('input-prod-description')?.value || '').trim();
                const barcode = document.getElementById('input-prod-barcode').value.trim();
                const inlineBox = document.getElementById('inline-new-category-box');
                const inlineInput = document.getElementById('input-new-category-inline');
                const rawInlineCat = (inlineBox && !inlineBox.classList.contains('hidden') && inlineInput)
                    ? inlineInput.value
                    : '';
                const normalizedInlineCat = typeof posLogic.normalizeCategoryName === 'function'
                    ? posLogic.normalizeCategoryName(rawInlineCat)
                    : String(rawInlineCat || '').trim();

                let cat = document.getElementById('input-prod-category').value;
                if (normalizedInlineCat && normalizedInlineCat.toLowerCase() !== 'semua') {
                    cat = normalizedInlineCat;
                } else if (!cat || cat === '__new__') {
                    cat = this.state.lastSelectedProductCategory || 'Umum';
                }
                cat = typeof posLogic.normalizeCategoryName === 'function'
                    ? posLogic.normalizeCategoryName(cat)
                    : String(cat || 'Umum').trim();
                if (!cat || cat.toLowerCase() === 'semua') cat = 'Umum';

                const price = parseFloat(document.getElementById('input-prod-price').value);
                const rawCostVal = document.getElementById('input-prod-cost-price')?.value;
                const parsedCost = rawCostVal !== undefined && rawCostVal !== '' ? parseFloat(rawCostVal) : 0;
                const costPrice = !isNaN(parsedCost) && parsedCost > 0 ? Math.round(parsedCost) : 0;
                const storeId = document.getElementById('input-prod-store').value;
                
                // --- 2. PERBAIKAN: LOGIKA AMBIL NILAI STOK ---
                const isInfinite = document.getElementById('toggle-stock').checked;
                const stockInputVal = document.getElementById('input-prod-stock').value;
                
                let finalStock = null; // Default = Null (Infinite)
                
                if (!isInfinite) {
                    // Jika Toggle OFF (Artinya Stok Terbatas)
                    // Ambil nilai dari input angka. Jika kosong, set ke 0.
                    finalStock = stockInputVal === '' ? 0 : parseInt(stockInputVal);
                }
                // ---------------------------------------------

                // 3. Validasi
                if(!name || isNaN(price)) { 
                    this.setLoading(false); 
                    return this.showToast('Data tidak lengkap (Nama & Harga wajib)', 'error'); 
                }
                
                // 4. Cek Duplikat Barcode (Kecuali produk itu sendiri)
                if (barcode) {
                    const exist = this.state.products.find(p => p.barcode === barcode && p.id !== this.state.editingProductId);
                    if (exist) {
                        this.setLoading(false);
                        return this.showToast(`Barcode sudah dipakai: ${exist.name}`, 'error');
                    }
                }

                // 5. Bentuk Objek Produk
                const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                const existingProd = this.state.editingProductId
                    ? this.state.products.find(x => String(x.id) === String(this.state.editingProductId))
                    : null;
                const imgAction = this.state.pendingProductImageAction;
                const imageMeta = imgAction?.mode === 'clear'
                    ? { imageDriveFileId: undefined, imageDriveUrl: undefined, imageUpdatedAt: Date.now() }
                    : imgAction?.mode === 'set'
                        ? {
                            ...(existingProd?.imageDriveFileId ? { imageDriveFileId: existingProd.imageDriveFileId } : {}),
                            ...(existingProd?.imageDriveUrl ? { imageDriveUrl: existingProd.imageDriveUrl } : {}),
                            imageUpdatedAt: Date.now(),
                        }
                        : {
                            ...(existingProd?.imageDriveFileId ? { imageDriveFileId: existingProd.imageDriveFileId } : {}),
                            ...(existingProd?.imageDriveUrl ? { imageDriveUrl: existingProd.imageDriveUrl } : {}),
                            ...(existingProd?.imageUpdatedAt ? { imageUpdatedAt: existingProd.imageUpdatedAt } : {}),
                        };
                const p = {
                    id: this.state.editingProductId || `PRD-${Date.now()}`,
                    name: name.trim(),
                    description,
                    barcode, 
                    category: cat, 
                    price, 
                    costPrice,
                    stock: finalStock,
                    storeId,
                    ...imageMeta,
                    updatedAt: Date.now()
                };
                
                const action = this.state.editingProductId ? 'update' : 'create';
                
                const selectableBeforeSave = this.getSelectableCategories();
                const isNewCustomCat = !selectableBeforeSave.some(c => c.toLowerCase() === cat.toLowerCase()) ||
                    !(this.state.customCategories || []).some(c => c.toLowerCase() === cat.toLowerCase());

                // 6. Simpan atomik ke Database Lokal (products + branch_inventory + stock_ledger + pending_uploads + sync_state)
                const targetBranchId = this.getActiveBranchId(storeId);
                const saveRes = await db.commitProductSaveAtomic({
                    opId: this.generateId('OP'),
                    action,
                    product: p,
                    branchId: targetBranchId,
                    branchName: this.state.currentBranch,
                    branchKey: currentBranchKey,
                    cashier: this.state.cashierName || 'Admin',
                    terminalId: this.state.terminalId || 'K01'
                });
                if (!saveRes.ok || !saveRes.product) {
                    this.showToast(saveRes.errorMessage || 'Gagal menyimpan produk: Branch ID tidak valid', 'error');
                    this.setLoading(false);
                    return;
                }
                const savedProd = saveRes.product;

                // Persist WebP menu image to local offline cache & mark pending Drive upload
                if (!this.state.menuImageCache) this.state.menuImageCache = {};
                if (imgAction?.mode === 'set' && imgAction.dataUrl) {
                    const cacheEntry = {
                        dataUrl: imgAction.dataUrl,
                        updatedAt: savedProd.imageUpdatedAt || Date.now(),
                        pendingUpload: true,
                        driveFileId: savedProd.imageDriveFileId,
                    };
                    await saveMenuImageToLocalCache(db, savedProd.id, cacheEntry);
                    this.state.menuImageCache[savedProd.id] = cacheEntry;
                } else if (imgAction?.mode === 'clear') {
                    await deleteMenuImageFromLocalCache(db, savedProd.id);
                    delete this.state.menuImageCache[savedProd.id];
                }
                this.state.pendingProductImageAction = null;

                // 7. Update State Lokal setelah transaksi DB berhasil
                if (this.state.editingProductId) {
                    const idx = this.state.products.findIndex(x => String(x.id) === String(this.state.editingProductId));
                    if (idx > -1) {
                        this.state.products[idx] = savedProd;
                    }
                } else {
                    this.state.products.push(savedProd);
                }

                this.state.processedOpIds = saveRes.processedOpIds || this.state.processedOpIds;
                this.state.pendingUploads = await db.getAll('pending_uploads');
                this.updatePendingCount();

                if (isNewCustomCat) {
                    await this.persistCustomCategories([...selectableBeforeSave, cat]);
                }

                this.refreshCategoriesState(true);
                this.filterProducts();
                broadcastStateChange('product_saved', { id: savedProd.id });
                if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                    googleDriveBridge.broadcastLanUpdate({
                        opId: saveRes.pendingOp?.opId || this.generateId('OP-PRD'),
                        branchId: targetBranchId,
                        scope: savedProd.storeId === 'all' ? 'all' : 'branch',
                        kind: 'product',
                        products: [savedProd],
                        branchInventory: saveRes.inventory ? [saveRes.inventory] : undefined,
                        ledgerEntries: saveRes.ledgerEntry ? [saveRes.ledgerEntry] : undefined,
                    });
                }
                if (this.isDeviceOnline()) {
                    if (API_URL) {
                        this.uploadPendingData();
                    } else {
                        if (typeof googleDriveBridge.syncNow === 'function') {
                            void googleDriveBridge.syncNow({
                                silent: true,
                                allowInteractiveAuth: false,
                                skipSpreadsheet: true,
                                fast: true,
                            }).catch(() => {});
                        }
                        if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                            googleDriveBridge.scheduleDriveSync();
                        }
                    }
                }
                
                // 9. Tutup Modal & Refresh
                this.toggleInlineNewCategory(false);
                document.getElementById('modal-product-form').classList.add('hidden');
                this.showToast('Produk Disimpan');
                this.setLoading(false);
                this.switchAdminTab('products');
            },
            
            async delProdAdmin(id) {
                this.showConfirm('Hapus produk?', async () => {
                    const idx = this.state.products.findIndex(x => String(x.id) === String(id));
                    if (idx === -1) return;

                    const product = this.state.products[idx];
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                    const activeBranchId = this.getActiveBranchId(product.storeId);

                    try {
                        if (typeof db.commitProductDeleteAtomic === 'function') {
                            const delRes = await db.commitProductDeleteAtomic({
                                opId: this.generateId('OP-DEL'),
                                productId: String(product.id),
                                branchId: activeBranchId,
                                branchName: this.state.currentBranch,
                                branchKey: currentBranchKey,
                                cashier: this.state.cashierName || 'Admin',
                                terminalId: this.state.terminalId || 'K01',
                                note: `Hapus produk ${product.name}`
                            });
                            if (!delRes.ok) {
                                this.showToast(delRes.errorMessage || 'Gagal menghapus produk', 'error');
                                return;
                            }
                            this.state.products.splice(idx, 1);
                            this.state.processedOpIds = delRes.processedOpIds || this.state.processedOpIds;
                            this.state.pendingUploads = await db.getAll('pending_uploads');
                            this.updatePendingCount();
                        } else {
                            this.state.products.splice(idx, 1);
                            await this.deleteProductFromDB(product.id);
                            await this.addToPendingUploads({
                                type: 'product',
                                action: 'delete',
                                branch_id: activeBranchId,
                                storeId: activeBranchId,
                                id: product.id
                            });
                        }

                        await deleteMenuImageFromLocalCache(db, product.id).catch(() => {});
                        if (this.state.menuImageCache) {
                            delete this.state.menuImageCache[product.id];
                        }

                        this.refreshCategoriesState(true);
                        this.filterProducts();
                        this.renderProductsAdminTableOnly();
                        broadcastStateChange('product_deleted', { id: product.id });
                        if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                            googleDriveBridge.broadcastLanUpdate({
                                opId: this.generateId('OP-DEL-LAN'),
                                branchId: activeBranchId,
                                scope: 'all',
                                kind: 'product',
                                deletedProductIds: [String(product.id)],
                            });
                        }
                        this.showToast('Produk dihapus', 'success');

                        // Prioritaskan sinkronisasi hapus produk ke perangkat lain di latar belakang
                        if (this.isDeviceOnline()) {
                            if (API_URL) {
                                this.uploadPendingData();
                            } else {
                                if (typeof googleDriveBridge.syncNow === 'function') {
                                    void googleDriveBridge.syncNow({
                                        silent: true,
                                        allowInteractiveAuth: false,
                                        skipSpreadsheet: true,
                                        fast: true,
                                    }).catch(() => {});
                                }
                                if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                    googleDriveBridge.scheduleDriveSync();
                                }
                            }
                        }
                    } catch (err) {
                        console.error('delProdAdmin error:', err);
                        this.showToast(err?.message || 'Gagal menghapus produk', 'error');
                    }
                });
            },

            // --- 3. VOUCHERS ---
            renderVouchers(container) {
                container.innerHTML += `
                    <div class="flex justify-between items-center mb-6 mt-8 md:mt-0"><h3 class="text-xl md:text-2xl font-bold text-gray-800">Voucher</h3></div>
                    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
                        <div class="bg-white p-6 rounded-xl shadow-sm border border-gray-200 h-fit">
                            <h4 class="font-bold text-gray-700 mb-4 text-sm uppercase">Buat Voucher</h4>
                            <div class="space-y-4">
                                <input type="text" id="v-code" placeholder="KODE (Ex: PROMO10)" class="w-full p-3 bg-gray-50 border border-gray-200 rounded-lg text-sm uppercase font-bold focus:ring-2 focus:ring-blue-500 outline-none">
                                <div class="flex gap-2">
                                    <select id="v-type" class="w-1/3 p-3 bg-gray-50 border border-gray-200 rounded-lg text-sm"><option value="nominal">Rp</option><option value="percent">%</option></select>
                                    <input type="number" id="v-amount" placeholder="Nilai" class="w-2/3 p-3 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none">
                                </div>
                                <button onclick="app.addVoucher()" class="w-full py-3 bg-blue-600 text-white rounded-lg font-bold text-sm hover:bg-blue-700 shadow-sm transition">Simpan</button>
                            </div>
                        </div>
                        <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
                            <div class="p-4 bg-gray-50 border-b border-gray-100"><h4 class="font-bold text-gray-700">Daftar Aktif</h4></div>
                            <div class="divide-y divide-gray-100">
                                ${this.state.vouchers.length === 0 ? '<p class="p-6 text-center text-gray-400">Kosong</p>' : ''}
                                ${this.state.vouchers.map((v) => `
                                    <div class="p-4 flex justify-between items-center hover:bg-gray-50">
                                        <div><p class="font-bold text-blue-600 font-mono">${this.escapeHtml(v.code)}</p><p class="text-xs text-gray-500">${this.escapeHtml(v.description || v.desc || '-')}</p></div>
                                        <button onclick="app.delVoucher('${v.id}')" class="w-8 h-8 rounded-full bg-red-50 text-red-500 hover:bg-red-100 flex items-center justify-center transition"><i class="fa-solid fa-trash text-xs"></i></button>
                                    </div>
                                `).join('')}
                            </div>
                        </div>
                    </div>`;
            },
            
            async addVoucher() {
                const code = document.getElementById('v-code').value.toUpperCase();
                const type = document.getElementById('v-type').value;
                const amt = parseInt(document.getElementById('v-amount').value);
                
                if(code && amt) {
                    this.setLoading(true, "Menyimpan...");
                    const descText = type === 'percent' ? `Disc ${amt}%` : `Potongan Rp ${amt.toLocaleString()}`;
                    
                    // PERBAIKAN DI SINI: Gunakan 'description' bukan 'desc'
                    const v = { 
                        id: 'v'+Date.now(), 
                        code, 
                        type, 
                        amount: amt, 
                        description: descText,
                        updatedAt: Date.now()
                    };
                    
                    this.state.vouchers.push(v);
                    
                    // Save to IndexedDB
                    await this.saveVoucherToDB(v);
                    
                    // Add to pending uploads
                    await this.addToPendingUploads({
                        type: 'voucher',
                        action: 'create',
                        data: v
                    });
                    
                    this.showToast('Voucher dibuat');
                    this.setLoading(false);
                    // Clear form
                    document.getElementById('v-code').value = '';
                    document.getElementById('v-amount').value = '';
                    // Refresh view
                    this.switchAdminTab('vouchers');
                }
            },
            
            async delVoucher(id) {
                this.showConfirm('Hapus voucher?', async () => {
                    this.setLoading(true, "Menghapus...");
                    const idx = this.state.vouchers.findIndex(x => x.id === id);
                    if (idx > -1) {
                        const voucher = this.state.vouchers[idx];
                        this.state.vouchers.splice(idx, 1);
                        
                        // Delete from IndexedDB
                        await this.deleteVoucherFromDB(voucher.id);
                        
                        // Add to pending uploads
                        await this.addToPendingUploads({
                            type: 'voucher',
                            action: 'delete',
                            id: voucher.id
                        });
                        
                        this.showToast('Voucher dihapus'); 
                    }
                    this.setLoading(false);
                    // Refresh view
                    this.switchAdminTab('vouchers');
                });
            },

            // --- 4. APPROVAL ---
            renderApproval(container) {
                const pending = this.getAdminTransactions().filter(t => t.status === 'pending_cancel');
                const paged = this.paginateArray(pending, this.state.approvalPage || 1, 15);
                this.state.approvalPage = paged.page;

                container.innerHTML += `
                    <div class="flex items-center justify-between mb-6 mt-2 md:mt-0">
                        <h3 class="text-xl md:text-2xl font-bold text-gray-800">Approval Batal</h3>
                        ${pending.length > 0 ? `<span class="text-xs font-bold px-2.5 py-1 rounded-lg bg-orange-100 text-orange-700">${pending.length} menunggu</span>` : ''}
                    </div>
                    <div class="space-y-3">
                        ${paged.items.length === 0 ? '<div class="p-12 text-center text-gray-400 bg-white rounded-xl border border-dashed border-gray-200">Tidak ada permintaan</div>' : ''}
                        ${paged.items.map(t => `
                            <div class="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex flex-col md:flex-row justify-between items-center gap-4">
                                <div>
                                    <div class="flex items-center gap-2 mb-1"><span class="font-bold text-gray-800">${this.escapeHtml(t.id)}</span><span class="text-xs bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full">Request</span></div>
                                    <p class="text-sm text-gray-600">Total: Rp ${Number(t.total || 0).toLocaleString()} (${(t.items || []).length} items)</p>
                                </div>
                                <div class="flex gap-2">
                                    <button onclick="app.procAppr('${t.id}', false)" class="px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-lg text-xs font-bold hover:bg-gray-50 transition">Tolak</button>
                                    <button onclick="app.procAppr('${t.id}', true)" class="px-4 py-2 bg-red-600 text-white rounded-lg text-xs font-bold hover:bg-red-700 transition">Setujui</button>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                    ${pending.length > 0 ? `<div class="mt-4 bg-white rounded-xl border border-gray-200 overflow-hidden">${this.renderPaginationBar(paged, 'app.setApprovalPage')}</div>` : ''}`;
            },

            setApprovalPage(page) {
                this.state.approvalPage = Math.max(1, Number(page) || 1);
                if (this.state.currentMode === 'admin') {
                    this.switchAdminTab('approval');
                }
            },
            
            async procAppr(id, approve) {
                this.showConfirm(approve ? 'Setujui pembatalan?' : 'Tolak pembatalan?', async () => {
                    this.setLoading(true, "Memproses...");
                    try {
                        await withExclusiveLock(async () => {
                            const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');
                            const activeBranchId = this.getActiveBranchId();
                            const cancelRes = await db.commitCancelApprovalAtomic({
                                transactionId: String(id),
                                approve: Boolean(approve),
                                branchId: activeBranchId,
                                branchName: this.state.currentBranch,
                                branchKey: currentBranchKey,
                                cashier: this.state.cashierName || 'Admin',
                                terminalId: this.state.terminalId || 'K01'
                            });

                            if (cancelRes.notFound) {
                                this.showToast('Transaksi tidak ditemukan', 'error');
                                return;
                            }
                            if (cancelRes.duplicate) {
                                this.showToast('Pembatalan transaksi sudah diproses sebelumnya', 'info');
                                return;
                            }
                            if (!cancelRes.ok || !cancelRes.transaction) {
                                this.showToast(cancelRes.errorMessage || 'Gagal memproses persetujuan pembatalan', 'error');
                                return;
                            }

                            const updatedTx = cancelRes.transaction;
                            const idx = this.state.transactions.findIndex(t => String(t.id) === String(id));
                            if (idx > -1) this.state.transactions[idx] = updatedTx;

                            if (!Array.isArray(this.state.allTransactions)) this.state.allTransactions = [];
                            const allIdx = this.state.allTransactions.findIndex(t => String(t.id) === String(id));
                            if (allIdx > -1) this.state.allTransactions[allIdx] = updatedTx;
                            else this.state.allTransactions.unshift(updatedTx);

                            // Perbarui stok produk di memori HANYA jika transaksi berasal dari cabang aktif
                            if (typeof db.getBranchInventory === 'function') {
                                this.state.branchInventory = await db.getBranchInventory();
                            }
                            if (!cancelRes.branchId || String(cancelRes.branchId) === String(activeBranchId)) {
                                const restoredById = new Map(
                                    (cancelRes.restoredProducts || []).map(p => [String(p.id), p])
                                );
                                if (restoredById.size > 0) {
                                    this.state.products = this.state.products.map(p =>
                                        restoredById.has(String(p.id)) ? restoredById.get(String(p.id)) : p
                                    );
                                }
                            }

                            this.state.processedOpIds = cancelRes.processedOpIds || this.state.processedOpIds;
                            this.state.pendingUploads = await db.getAll('pending_uploads');
                            this.updatePendingCount();
                            this.filterProducts();
                            broadcastStateChange('transaction_cancel_updated', { txId: id, status: updatedTx.status });
                            if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                                const cancelBranchId = cancelRes.branchId || activeBranchId;
                                googleDriveBridge.broadcastLanUpdate({
                                    opId: cancelRes.opId || this.generateId('OP-CNCL-LAN'),
                                    branchId: cancelBranchId,
                                    scope: 'branch',
                                    kind: 'cancel',
                                    branchInventory: cancelRes.restoredInventories || (cancelRes.restoredProducts || []).map(p => ({
                                        id: `${cancelBranchId}::${p.id}`,
                                        branch_id: cancelBranchId,
                                        product_id: String(p.id),
                                        quantity: p.stock ?? null,
                                        updated_at: Date.now(),
                                        version: Number(p.version || 1),
                                    })),
                                    transaction: updatedTx,
                                    ledgerEntries: cancelRes.ledgerEntries,
                                });
                            }

                            if (this.isDeviceOnline()) {
                                if (API_URL) {
                                    this.uploadPendingData();
                                } else if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                    googleDriveBridge.scheduleDriveSync();
                                }
                            }

                            this.showToast(approve ? 'Transaksi Dibatalkan & Stok Dipulihkan' : 'Ditolak');
                        });
                    } catch (err) {
                        console.error('procAppr atomic error:', err);
                        this.showToast('Gagal memproses pembatalan', 'error');
                    } finally {
                        this.setLoading(false);
                        // Refresh view
                        this.switchAdminTab('approval');
                    }
                });
            },

            // --- 5. CUSTOMERS ---
            renderCustomers(container) {
                container.innerHTML += `
                    <h3 class="text-xl md:text-2xl font-bold text-gray-800 mb-6 mt-2 md:mt-0">Pelanggan</h3>
                    <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-x-auto">
                        <table class="w-full text-left text-sm text-gray-600 min-w-[600px]">
                            <thead class="bg-gray-50 border-b border-gray-100"><tr><th class="px-6 py-4">Nama</th><th class="px-6 py-4">Telepon</th><th class="px-6 py-4">Email</th><th class="px-6 py-4">Alamat</th></tr></thead>
                            <tbody class="divide-y divide-gray-100">
                                ${this.state.customers.length === 0 ? '<tr><td colspan="4" class="p-6 text-center text-gray-400">Belum ada data pelanggan</td></tr>' : ''}
                                ${this.state.customers.map(c => `<tr><td class="px-6 py-4 font-bold text-gray-800">${this.escapeHtml(c.name)}</td><td class="px-6 py-4">${this.escapeHtml(c.phone)}</td><td class="px-6 py-4">${this.escapeHtml(c.email||'-')}</td><td class="px-6 py-4 truncate max-w-xs">${this.escapeHtml(c.address||'-')}</td></tr>`).join('')}
                            </tbody>
                        </table>
                    </div>`;
            },

            // --- 6. REPORTS ---
            renderReports(container) {
                const rf = this.state.reportFilter || { startDate: '', endDate: '', storeId: 'all' };
                const sOpts = `<option value="all" ${rf.storeId === 'all' ? 'selected' : ''}>Semua Cabang</option>` +
                    this.state.stores.map(s => `<option value="${s.id}" ${rf.storeId === s.id ? 'selected' : ''}>${this.escapeHtml(s.name)}</option>`).join('');
                
                container.innerHTML += `
                    <h3 class="text-xl md:text-2xl font-bold text-gray-800 mb-6 mt-2 md:mt-0">Laporan Transaksi</h3>
                    <div class="bg-white p-5 rounded-xl border border-gray-200 shadow-sm mb-6">
                        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
                            <div><label class="block text-xs font-bold text-gray-500 mb-1">Dari (Opsional)</label><input type="date" id="rpt-start" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm" value="${this.escapeHtml(rf.startDate || '')}"></div>
                            <div><label class="block text-xs font-bold text-gray-500 mb-1">Sampai (Opsional)</label><input type="date" id="rpt-end" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm" value="${this.escapeHtml(rf.endDate || '')}"></div>
                            <div><label class="block text-xs font-bold text-gray-500 mb-1">Cabang</label><select id="rpt-store" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm">${sOpts}</select></div>
                            <button type="button" onclick="app.genReport()" class="h-[42px] bg-blue-600 text-white rounded-lg font-bold text-sm hover:bg-blue-700 shadow-sm transition">Filter Data</button>
                            <button type="button" onclick="app.resetReportFilter()" class="h-[42px] bg-gray-100 text-gray-700 border border-gray-200 rounded-lg font-bold text-sm hover:bg-gray-200 transition">Semua Transaksi</button>
                        </div>
                    </div>
                    
                    <div id="rpt-res" class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                        <div class="p-4 border-b border-gray-100 flex flex-col sm:flex-row justify-between items-center bg-gray-50 gap-3">
                             <div class="flex flex-wrap items-center gap-2">
                                <button onclick="app.exportRpt('excel')" class="px-4 py-2 bg-emerald-500 text-white rounded-lg text-xs font-bold hover:bg-emerald-600"><i class="fa-solid fa-file-excel"></i> Excel</button>
                                <button onclick="app.exportRpt('pdf')" class="px-4 py-2 bg-red-500 text-white rounded-lg text-xs font-bold hover:bg-red-600"><i class="fa-solid fa-file-pdf"></i> PDF</button>
                                <span class="text-[11px] text-gray-500 ml-1 hidden md:inline">Klik baris transaksi untuk melihat detail pesanan</span>
                            </div>
                            <span class="font-bold text-gray-700 text-base md:text-lg" id="rpt-total">Total: Rp 0</span>
                        </div>
                        <div class="overflow-x-auto">
                            <table class="w-full text-left text-sm text-gray-600 min-w-[700px]">
                                <thead class="bg-gray-50 border-b border-gray-100 uppercase text-xs"><tr><th class="px-4 py-3">Tanggal</th><th class="px-4 py-3">ID</th><th class="px-4 py-3">Cabang</th><th class="px-4 py-3">Customer</th><th class="px-4 py-3">Metode</th><th class="px-4 py-3 text-right">Total</th><th class="px-4 py-3 text-center">Status</th><th class="px-3 py-3 w-8"></th></tr></thead>
                                <tbody id="rpt-body" class="divide-y divide-gray-100"></tbody>
                            </table>
                        </div>
                        <div id="rpt-pagination"></div>
                    </div>`;

                // Langsung tampilkan semua transaksi begitu tab Laporan dibuka/direfresh
                this.genReport();
            },

            setReportPage(page) {
                this.state.reportPage = Math.max(1, Number(page) || 1);
                this.genReport(true);
            },

            resetReportFilter() {
                this.state.reportFilter = { startDate: '', endDate: '', storeId: 'all' };
                this.state.reportPage = 1;
                const elStart = document.getElementById('rpt-start');
                const elEnd = document.getElementById('rpt-end');
                const elStore = document.getElementById('rpt-store');
                if (elStart) elStart.value = '';
                if (elEnd) elEnd.value = '';
                if (elStore) elStore.value = 'all';
                this.genReport();
            },
            
            genReport(preservePage = false) {
                const s = (document.getElementById('rpt-start')?.value || '').trim(); 
                const e = (document.getElementById('rpt-end')?.value || '').trim(); 
                const st = document.getElementById('rpt-store')?.value || 'all';
                this.state.reportFilter = { startDate: s, endDate: e, storeId: st };
                if (!preservePage) {
                    this.state.reportPage = 1;
                }

                const allTx = this.getAdminTransactions();
                const filtered = typeof posLogic.filterAdminTransactions === 'function'
                    ? posLogic.filterAdminTransactions(allTx, this.state.stores || [], { startDate: s, endDate: e, storeId: st })
                    : allTx.filter(t => {
                        const d = new Date(t.date);
                        const d1 = s ? new Date(s + 'T00:00:00') : null;
                        const d2 = e ? new Date(e + 'T23:59:59') : null;
                        const selectedStore = this.state.stores.find(store => store.id === st);
                        const selectedStoreName = selectedStore ? selectedStore.name : '';
                        const stOk = st === 'all' || t.storeId === st || (!t.storeId && t.branch === selectedStoreName);
                        return (!d1 || d >= d1) && (!d2 || d <= d2) && stOk;
                    }).sort((a, b) => new Date(b.date) - new Date(a.date));
                
                const resBox = document.getElementById('rpt-res');
                if (resBox) resBox.classList.remove('hidden');
                const tbody = document.getElementById('rpt-body');
                if (!tbody) return;
                this.state.currentReportData = filtered;

                let tot = 0;
                for (let i = 0; i < filtered.length; i++) {
                    const row = filtered[i];
                    if (row && row.status === 'completed') tot += Number(row.total || 0);
                }

                const paged = this.paginateArray(filtered, this.state.reportPage || 1, 20);
                this.state.reportPage = paged.page;

                tbody.innerHTML = paged.items.map(t => {
                    const cl = t.status === 'cancelled' ? 'text-red-600 bg-red-50' : (t.status === 'pending_cancel' ? 'text-orange-600 bg-orange-50' : 'text-green-600 bg-green-50');
                    const branchLabel = t.branch || this.state.stores.find(x => x.id === t.storeId)?.name || 'Pusat';
                    const safeIdAttr = this.escapeHtml(String(t.id || '')).replace(/'/g, '&#39;');
                    return `<tr onclick="app.openTransactionDetail('${safeIdAttr}', { fromAdmin: true })" title="Klik untuk melihat detail pesanan" class="hover:bg-blue-50/50 cursor-pointer transition-colors">
                        <td class="px-4 py-3 text-xs whitespace-nowrap">${new Date(t.date).toLocaleString('id-ID')}</td>
                        <td class="px-4 py-3 font-medium font-mono text-xs text-blue-700">${this.escapeHtml(t.id)}</td>
                        <td class="px-4 py-3 text-xs font-medium text-gray-700">${this.escapeHtml(branchLabel)}</td>
                        <td class="px-4 py-3">${this.escapeHtml(t.customer || 'Guest')}</td>
                        <td class="px-4 py-3 uppercase text-xs font-bold">${this.escapeHtml(t.method || 'cash')}</td>
                        <td class="px-4 py-3 text-right font-bold whitespace-nowrap">Rp ${(t.total || 0).toLocaleString()}</td>
                        <td class="px-4 py-3 text-center"><span class="px-2 py-1 rounded text-[10px] font-bold ${cl}">${String(t.status || 'completed').toUpperCase()}</span></td>
                        <td class="px-3 py-3 text-center text-gray-300"><i class="fa-solid fa-chevron-right text-xs"></i></td>
                    </tr>`;
                }).join('');
                const totalEl = document.getElementById('rpt-total');
                if (totalEl) totalEl.innerText = `Total: Rp ${tot.toLocaleString()} (${filtered.length} transaksi)`;
                
                if (filtered.length === 0) tbody.innerHTML = '<tr><td colspan="8" class="text-center p-6 text-gray-400">Belum ada data transaksi</td></tr>';

                const pagEl = document.getElementById('rpt-pagination');
                if (pagEl) {
                    pagEl.innerHTML = this.renderPaginationBar(paged, 'app.setReportPage');
                }
            },
            
            exportRpt(type) {
                if(!this.state.currentReportData.length) return this.showToast('Tidak ada data', 'error');
                const fn = `Laporan_Transaksi_${new Date().toISOString().split('T')[0]}`;
                
                const formatItemsSummary = (tx) =>
                    (Array.isArray(tx.items) ? tx.items : [])
                        .map((it) => `${it.name || 'Item'} x${Number(it.qty || 0)}`)
                        .join('; ');

                if (type === 'excel') {
                    const header = "\uFEFFTanggal,ID,Cabang,Customer,Rincian Item,Metode,Total,Status\n";
                    const rows = this.state.currentReportData.map(t => {
                        const branchLabel = t.branch || this.state.stores.find(x => x.id === t.storeId)?.name || 'Pusat';
                        const itemsText = formatItemsSummary(t).replace(/"/g, '""');
                        return `"${new Date(t.date).toLocaleString('id-ID')}","${t.id}","${branchLabel}","${t.customer || 'Guest'}","${itemsText}","${t.method}",${t.total},"${t.status}"`;
                    }).join("\n");

                    exportDeviceFile({
                        filename: `${fn}.csv`,
                        mimeType: 'text/csv;charset=utf-8;',
                        textContent: header + rows,
                        dialogTitle: 'Simpan / Bagikan Laporan Transaksi (Excel CSV)',
                    }).then((res) => {
                        this.showToast(res?.message || 'Laporan Excel berhasil disimpan', 'success');
                    }).catch((err) => {
                        this.showToast(err?.message || 'Gagal menyimpan laporan Excel', 'error');
                    });

                } else if (type === 'pdf') {
                    if (!window.jspdf) return this.showToast('Library PDF belum dimuat. Cek koneksi internet.', 'error');

                    const { jsPDF } = window.jspdf;
                    const doc = new jsPDF({ orientation: 'l' });

                    doc.text(`Laporan Transaksi`, 14, 15);
                    doc.setFontSize(10);
                    doc.text(`Dicetak: ${new Date().toLocaleString('id-ID')}`, 14, 22);

                    const rows = this.state.currentReportData.map(t => {
                        const branchLabel = t.branch || this.state.stores.find(x => x.id === t.storeId)?.name || 'Pusat';
                        return [
                            new Date(t.date).toLocaleDateString('id-ID'),
                            t.id,
                            branchLabel,
                            t.customer || 'Guest',
                            formatItemsSummary(t) || '-',
                            String(t.method || '').toUpperCase(),
                            `Rp ${(t.total || 0).toLocaleString()}`,
                            String(t.status || '').toUpperCase()
                        ];
                    });

                    doc.autoTable({
                        head: [["Tanggal", "ID", "Cabang", "Customer", "Rincian Item", "Metode", "Total", "Status"]],
                        body: rows,
                        startY: 26,
                        theme: 'grid',
                        styles: { fontSize: 7.5 },
                        headStyles: { fillColor: [41, 128, 185] }
                    });

                    saveJsPdfDocument(doc, `${fn}.pdf`, 'Simpan / Bagikan Laporan Transaksi (PDF)')
                        .then((res) => {
                            this.showToast(res?.message || 'Laporan PDF berhasil disimpan', 'success');
                        })
                        .catch((err) => {
                            this.showToast(err?.message || 'Gagal menyimpan laporan PDF', 'error');
                        });
                }
            },

            // --- 7. SETTINGS STORE ---
            renderSettingsStore(container) {
    container.innerHTML += `
        <h3 class="text-xl md:text-2xl font-bold text-gray-800 mb-6 mt-8 md:mt-0">Pengaturan Toko</h3>
        
        <div class="grid grid-cols-1 lg:grid-cols-2 landscape:grid-cols-2 gap-6">
            
            <div class="bg-white p-6 rounded-xl shadow-sm border border-gray-200">
                <h4 class="font-bold text-gray-700 mb-4 border-b pb-2">Global & Akun</h4>
                <div class="space-y-4">
                    <div><label class="block text-xs font-bold text-gray-500 mb-1">Nama Toko</label><input type="text" id="set-name" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" value="${this.escapeHtml(this.state.storeName)}"></div>
                    <div><label class="block text-xs font-bold text-gray-500 mb-1">Alamat</label><textarea id="set-addr" rows="2" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm resize-none focus:ring-2 focus:ring-blue-500 outline-none">${this.escapeHtml(this.state.storeAddress)}</textarea></div>
                    
                    <div class="grid grid-cols-2 gap-4">
                        <div><label class="block text-xs font-bold text-gray-500 mb-1">Tax (%)</label><input type="number" id="set-tax" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" value="${this.state.defaultTax}"></div>
                        <div><label class="block text-xs font-bold text-gray-500 mb-1">Service (%)</label><input type="number" id="set-svc" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" value="${this.state.defaultService}"></div>
                    </div>
                    
                    <div><label class="block text-xs font-bold text-gray-500 mb-1">Rekening</label><input type="text" id="set-bank" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" value="${this.escapeHtml(this.state.bankAccount)}"></div>
                    
                    <div class="pt-2 border-t mt-2 flex gap-4 items-center">
                        <button type="button" onclick="app.pickImage('logo')" class="relative w-12 h-12 bg-gray-100 hover:bg-blue-50 rounded-lg overflow-hidden flex items-center justify-center border border-gray-200 hover:border-blue-400 shrink-0 transition cursor-pointer" title="Pilih Logo Aplikasi">
                            <img id="logo-prev" src="${this.state.appLogo||''}" class="${this.state.appLogo?'':'hidden'} w-full h-full object-cover" alt="Logo Aplikasi">
                            <i class="fa-solid fa-image text-gray-400 ${this.state.appLogo?'hidden !hidden':''}" style="${this.state.appLogo?'display:none;':''}" id="logo-hold"></i>
                        </button>
                        <div class="flex-1 min-w-0">
                            <label class="text-xs font-bold text-gray-500 block">Logo Aplikasi</label>
                            <div class="flex items-center gap-2 mt-1.5">
                                <button type="button" onclick="app.pickImage('logo')" class="px-3 py-1.5 bg-blue-50 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold hover:bg-blue-100 transition">
                                    <i class="fa-solid fa-upload mr-1"></i> Pilih Logo
                                </button>
                                <button type="button" onclick="app.removeImage('logo')" class="text-xs text-red-500 font-bold hover:underline">Hapus</button>
                            </div>
                            <input type="file" id="file-input-logo" accept="image/*" onchange="app.handleImageUpload(this, 'logo')" class="hidden">
                        </div>
                    </div>

                    <div class="pt-2 border-t mt-2 flex gap-4 items-center">
                        <button type="button" onclick="app.pickImage('qris')" class="relative w-12 h-12 bg-white hover:bg-blue-50 rounded-lg overflow-hidden flex items-center justify-center border border-gray-200 hover:border-blue-400 shrink-0 transition cursor-pointer" title="Pilih Gambar QRIS">
                            <img id="qris-prev" src="${this.state.qrisImage||''}" class="${this.state.qrisImage?'':'hidden'} w-full h-full object-contain p-0.5" alt="Kode QRIS">
                            <i class="fa-solid fa-qrcode text-gray-400 ${this.state.qrisImage?'hidden !hidden':''}" style="${this.state.qrisImage?'display:none;':''}" id="qris-hold"></i>
                        </button>
                        <div class="flex-1 min-w-0">
                            <label class="text-xs font-bold text-gray-500 block">Kode QRIS</label>
                            <div class="flex items-center gap-2 mt-1.5">
                                <button type="button" onclick="app.pickImage('qris')" class="px-3 py-1.5 bg-blue-50 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold hover:bg-blue-100 transition">
                                    <i class="fa-solid fa-upload mr-1"></i> Pilih QRIS
                                </button>
                                <button type="button" onclick="app.removeImage('qris')" class="text-xs text-red-500 font-bold hover:underline">Hapus</button>
                            </div>
                            <input type="file" id="file-input-qris" accept="image/*" onchange="app.handleImageUpload(this, 'qris')" class="hidden">
                        </div>
                    </div>

                    <button onclick="app.saveGlobal()" class="w-full py-2.5 bg-blue-600 text-white rounded-lg font-bold text-sm shadow-sm hover:bg-blue-700 mt-4 transition">Simpan Pengaturan</button>
                </div>
            </div>

            <div class="bg-white p-6 rounded-xl shadow-sm border border-gray-200 flex flex-col h-fit md:sticky md:top-4">
                <h4 class="font-bold text-gray-700 mb-4 border-b pb-2">Cabang &amp; Akun Kasir</h4>
                <div class="flex-1 overflow-y-auto mb-4 border border-gray-100 rounded-lg max-h-[340px] landscape:max-h-[220px]">
                    <div class="divide-y divide-gray-100">
                        ${this.state.stores.map((s, i) => `
                            <div class="p-3 hover:bg-gray-50 flex justify-between items-center group gap-2">
                                <div class="min-w-0 flex-1">
                                    <div class="font-bold text-sm truncate">${this.escapeHtml(s.name)}</div>
                                    <div class="text-xs text-gray-500 truncate">${this.escapeHtml(s.address||'-')}</div>
                                    <div class="flex flex-wrap items-center gap-1.5 mt-1">
                                        <span class="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-mono text-[10px] font-bold">@${this.escapeHtml(s.username || '-')}</span>
                                        <span class="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-mono text-[10px] font-bold">${this.escapeHtml(s.terminalId || 'K01')}</span>
                                        <span class="text-[10px] text-gray-500 truncate">${this.escapeHtml(s.cashierName || 'Kasir')}</span>
                                    </div>
                                </div>
                                <div class="flex gap-2 shrink-0">
                                     <button onclick="app.editStore(${i})" class="w-8 h-8 bg-blue-50 text-blue-600 rounded flex items-center justify-center hover:bg-blue-100" title="Edit Cabang & Akun"><i class="fa-solid fa-pen-to-square text-xs"></i></button>
                                     ${i > 0 ? `<button onclick="app.delStore('${s.id}')" class="w-8 h-8 bg-red-50 text-red-600 rounded flex items-center justify-center hover:bg-red-100" title="Hapus Cabang"><i class="fa-solid fa-trash text-xs"></i></button>` : ''}
                                </div>
                            </div>
                        `).join('')}
                    </div>
                </div>
                <div class="pt-2 border-t border-gray-100 flex gap-2">
                    <input type="text" id="new-st-name" placeholder="Nama Cabang Baru" class="flex-1 p-2 bg-gray-50 border rounded text-sm focus:ring-2 focus:ring-green-500 outline-none">
                    <button onclick="app.addStore()" class="px-3 bg-green-600 text-white rounded font-bold text-xs hover:bg-green-700 transition">Tambah</button>
                </div>
            </div>
        </div>`;
},
            
            async saveGlobal() {
                this.setLoading(true, "Menyimpan...");
                
                try {
                    const elName = document.getElementById('set-name');
                    const elAddr = document.getElementById('set-addr');
                    const elBank = document.getElementById('set-bank');
                    const elTax = document.getElementById('set-tax');
                    const elSvc = document.getElementById('set-svc');
                    
                    const elRcptH = document.getElementById('rcpt-h');
                    const elRcptF = document.getElementById('rcpt-f');

                    let newReceiptConfig = { ...this.state.receiptConfig };
                    
                    if (elRcptH) newReceiptConfig.header = elRcptH.value;
                    if (elRcptF) newReceiptConfig.footer = elRcptF.value;

                    const p = {
                        storeName: elName ? elName.value : this.state.storeName,
                        storeAddress: elAddr ? elAddr.value : this.state.storeAddress,
                        bankAccount: elBank ? elBank.value : this.state.bankAccount,
                        defaultTax: elTax ? elTax.value : this.state.defaultTax,
                        defaultService: elSvc ? elSvc.value : this.state.defaultService,
                        appLogo: this.state.appLogo,
                        qrisImage: this.state.qrisImage,
                        receiptConfig: newReceiptConfig
                    };
                    
                    this.state.storeName = p.storeName;
                    this.state.storeAddress = p.storeAddress;
                    this.state.bankAccount = p.bankAccount;
                    this.state.defaultTax = p.defaultTax;
                    this.state.defaultService = p.defaultService;
                    this.state.receiptConfig = p.receiptConfig;
                    this.state.appSettingsUpdatedAt = Date.now();
                    
                    // Save to IndexedDB
                    await this.saveToIndexedDB();
                    this.updateAppIdentity();
                    
                    // Add to pending uploads (automatically triggers Google Drive sync when online)
                    await this.addToPendingUploads({
                        type: 'settings',
                        action: 'update',
                        data: p
                    });
                    
                    this.showToast('Pengaturan disimpan');
                    
                } catch (error) {
                    console.error("Save Global Error:", error);
                    this.showToast('Gagal menyimpan: ' + error.message, 'error');
                } finally {
                    this.setLoading(false);
                }
            },
		compressImage(file, type = 'logo') {
                return new Promise((resolve, reject) => {
                    const isQris = type === 'qris';
                    const maxWidth = isQris ? 500 : 320;
                    const quality = isQris ? 0.85 : 0.72;
                    const reader = new FileReader();
                    reader.readAsDataURL(file);
                    reader.onload = (event) => {
                        const img = new Image();
                        img.src = event.target.result;
                        img.onload = () => {
                            const canvas = document.createElement('canvas');
                            let width = img.width;
                            let height = img.height;

                            if (width > maxWidth) {
                                height *= maxWidth / width;
                                width = maxWidth;
                            }

                            canvas.width = Math.max(1, Math.round(width));
                            canvas.height = Math.max(1, Math.round(height));
                            const ctx = canvas.getContext('2d');
                            // Fill white background so transparent PNG logos never turn into black boxes in JPEG / thermal print
                            ctx.fillStyle = '#FFFFFF';
                            ctx.fillRect(0, 0, canvas.width, canvas.height);
                            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                            resolve(canvas.toDataURL('image/jpeg', quality));
                        };
                        img.onerror = (err) => reject(err);
                    };
                    reader.onerror = (err) => reject(err);
                });
            },           

            async pickImage(type) {
                const isNative =
                    typeof googleDriveBridge.isNativePlatform === 'function' &&
                    googleDriveBridge.isNativePlatform() &&
                    googleDriveBridge.nativeImagePicker &&
                    typeof googleDriveBridge.nativeImagePicker.pickImage === 'function';

                if (isNative) {
                    try {
                        const isQris = type === 'qris';
                        const res = await googleDriveBridge.nativeImagePicker.pickImage({
                            maxWidth: isQris ? 500 : 320,
                            quality: isQris ? 88 : 75,
                        });
                        if (!res || res.cancelled || !res.dataUrl) {
                            return;
                        }
                        await this.applyUploadedImageDataUrl(res.dataUrl, type);
                    } catch (error) {
                        console.error('Native image pick error:', error);
                        this.showToast(error?.message || 'Gagal memilih gambar dari galeri.', 'error');
                    }
                    return;
                }

                // Desktop / Web browser fallback
                const inputEl = document.getElementById(`file-input-${type}`);
                if (inputEl) {
                    inputEl.click();
                }
            },

            async applyUploadedImageDataUrl(base64, type) {
                let updateData = {};

                // 1. UPDATE STATE & LOCALSTORAGE (safely wrapped so QuotaExceededError never blocks DB save)
                if (type === 'logo') {
                    this.state.appLogo = base64;
                    this.state.appSettingsUpdatedAt = Date.now();
                    try { localStorage.setItem('appLogo', base64); } catch {}
                    const prevEl = document.getElementById('logo-prev');
                    const holdEl = document.getElementById('logo-hold');
                    if (prevEl) { prevEl.src = base64; prevEl.classList.remove('hidden'); }
                    if (holdEl) { holdEl.classList.add('hidden', '!hidden'); holdEl.style.display = 'none'; }
                    this.updateAppIdentity();
                    updateData = { key: 'appLogo', value: base64 };
                }
                else if (type === 'qris') {
                    this.state.qrisImage = base64;
                    this.state.appSettingsUpdatedAt = Date.now();
                    try { localStorage.setItem('qrisImage', base64); } catch {}
                    const prevEl = document.getElementById('qris-prev');
                    const holdEl = document.getElementById('qris-hold');
                    if (prevEl) { prevEl.src = base64; prevEl.classList.remove('hidden'); }
                    if (holdEl) { holdEl.classList.add('hidden', '!hidden'); holdEl.style.display = 'none'; }
                    updateData = { key: 'qrisImage', value: base64 };
                }
                else if (type === 'receipt_logo') {
                    const branchId = this.state.selectedReceiptBranchId || '__global__';
                    const targetStore = branchId !== '__global__' ? this.state.stores.find(s => s.id === branchId) : null;

                    if (targetStore) {
                        const baseCfg = targetStore.receiptConfig || {
                            header: this.state.receiptConfig?.header || '',
                            footer: this.state.receiptConfig?.footer || ''
                        };
                        targetStore.receiptConfig = { ...baseCfg, logo: base64 };
                        targetStore.updatedAt = Date.now();
                        await this.saveStoreToDB(targetStore);
                        await this.addToPendingUploads({
                            type: 'store',
                            action: 'update',
                            data: targetStore
                        });
                    } else {
                        if (!this.state.receiptConfig) this.state.receiptConfig = {};
                        this.state.receiptConfig.logo = base64;
                        this.state.appSettingsUpdatedAt = Date.now();
                        try { localStorage.setItem('receiptConfig', JSON.stringify(this.state.receiptConfig)); } catch {}
                        await this.saveToIndexedDB();
                        updateData = { key: 'receiptConfig', value: JSON.stringify(this.state.receiptConfig) };
                    }

                    const imgPrev = document.getElementById('rcpt-logo-prev');
                    const iconHold = document.getElementById('rcpt-logo-hold');
                    if (imgPrev) { imgPrev.src = base64; imgPrev.classList.remove('hidden'); }
                    if (iconHold) { iconHold.classList.add('hidden', '!hidden'); iconHold.style.display = 'none'; }
                    if (this.state.currentMode === 'admin') {
                        this.switchAdminTab('settings_receipt');
                    }
                }

                await this.saveToIndexedDB();

                if (updateData.key) {
                    await this.addToPendingUploads({
                        type: 'settings',
                        action: 'updateSetting',
                        key: updateData.key,
                        value: updateData.value
                    });
                }

                this.showToast('Gambar berhasil disimpan & disinkronkan', 'success');

                if (this.isDeviceOnline()) {
                    if (API_URL) {
                        await this.uploadPendingData();
                    } else if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                        googleDriveBridge.scheduleDriveSync();
                    }
                }
            },

            async handleImageUpload(input, type) {
                const file = input.files ? input.files[0] : (input.target ? input.target.files[0] : null);

                if (file) {
                    try {
                        this.showToast('Mengompres gambar...', 'info');
                        const base64 = await this.compressImage(file, type);
                        await this.applyUploadedImageDataUrl(base64, type);
                    } catch (error) {
                        console.error('Image upload error:', error);
                        this.showToast('Gagal proses gambar: ' + (error?.message || 'Format gambar tidak didukung'), 'error');
                    } finally {
                        try {
                            if (input && 'value' in input) input.value = '';
                        } catch {}
                    }
                }
            }, 

                                                   
            async removeImage(type) {
                let settingUpdate = null;
                let pendingAdded = false;
                if (type === 'logo') {
                    this.state.appLogo = null;
                    this.state.appSettingsUpdatedAt = Date.now();
                    try { localStorage.removeItem('appLogo'); } catch {}
                    document.getElementById('logo-prev')?.classList.add('hidden'); 
                    const logoHoldEl = document.getElementById('logo-hold');
                    if (logoHoldEl) { logoHoldEl.classList.remove('hidden', '!hidden'); logoHoldEl.style.display = ''; }
                    this.updateAppIdentity();
                    settingUpdate = { key: 'appLogo', value: '' };
                } else if (type === 'qris') {
                    this.state.qrisImage = null;
                    this.state.appSettingsUpdatedAt = Date.now();
                    try { localStorage.removeItem('qrisImage'); } catch {}
                    document.getElementById('qris-prev')?.classList.add('hidden'); 
                    const qrisHoldEl = document.getElementById('qris-hold');
                    if (qrisHoldEl) { qrisHoldEl.classList.remove('hidden', '!hidden'); qrisHoldEl.style.display = ''; }
                    settingUpdate = { key: 'qrisImage', value: '' };
                } else if (type === 'receipt_logo') {
                    const branchId = this.state.selectedReceiptBranchId || '__global__';
                    const targetStore = branchId !== '__global__' ? this.state.stores.find(s => s.id === branchId) : null;
                    if (targetStore) {
                        if (targetStore.receiptConfig) {
                            targetStore.receiptConfig = { ...targetStore.receiptConfig, logo: null };
                        } else {
                            targetStore.receiptConfig = {
                                header: this.state.receiptConfig?.header || '',
                                footer: this.state.receiptConfig?.footer || '',
                                logo: null
                            };
                        }
                        targetStore.updatedAt = Date.now();
                        await this.saveStoreToDB(targetStore);
                        await this.addToPendingUploads({ type: 'store', action: 'update', data: targetStore });
                        pendingAdded = true;
                        if (this.state.currentMode === 'admin') this.switchAdminTab('settings_receipt');
                    } else {
                        if (!this.state.receiptConfig) this.state.receiptConfig = {};
                        this.state.receiptConfig.logo = null;
                        this.state.appSettingsUpdatedAt = Date.now();
                        try { localStorage.setItem('receiptConfig', JSON.stringify(this.state.receiptConfig)); } catch {}
                        document.getElementById('rcpt-logo-prev')?.classList.add('hidden'); 
                        const rcptHoldEl = document.getElementById('rcpt-logo-hold');
                        if (rcptHoldEl) { rcptHoldEl.classList.remove('hidden', '!hidden'); rcptHoldEl.style.display = ''; }
                        settingUpdate = { key: 'receiptConfig', value: JSON.stringify(this.state.receiptConfig) };
                        if (this.state.currentMode === 'admin') this.switchAdminTab('settings_receipt');
                    }
                }
                
                await this.saveToIndexedDB();
                if (settingUpdate && !pendingAdded) {
                    await this.addToPendingUploads({
                        type: 'settings',
                        action: 'updateSetting',
                        key: settingUpdate.key,
                        value: settingUpdate.value
                    });
                }
            },
            
            addStore() {
                const rawName = (document.getElementById('new-st-name')?.value || '').trim();
                const suggestedUser = rawName
                    ? rawName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
                    : '';
                const nextTerm = `K${String(this.state.stores.length + 1).padStart(2, '0')}`;

                this.state.editingStoreId = null;
                const titleEl = document.getElementById('modal-store-title');
                if (titleEl) titleEl.innerText = 'Tambah Cabang & Akun Kasir';
                document.getElementById('edit-store-name').value = rawName;
                document.getElementById('edit-store-address').value = '';
                document.getElementById('edit-store-tax').value = '';
                document.getElementById('edit-store-service').value = '';
                document.getElementById('edit-store-username').value = suggestedUser;
                const passEl = document.getElementById('edit-store-password');
                if (passEl) {
                    passEl.value = '';
                    passEl.placeholder = 'Password wajib diisi';
                }
                document.getElementById('edit-store-terminal').value = nextTerm;
                document.getElementById('edit-store-cashier').value = rawName ? `Kasir ${rawName}` : 'Kasir Cabang';
                document.getElementById('modal-store-form').classList.remove('hidden');
                setTimeout(() => document.getElementById(rawName ? 'edit-store-username' : 'edit-store-name')?.focus(), 80);
            },
            
            editStore(i) {
                const s = this.state.stores[i];
                if (!s) return;
                this.state.editingStoreId = s.id;
                const titleEl = document.getElementById('modal-store-title');
                if (titleEl) titleEl.innerText = 'Edit Cabang & Akun Kasir';
                document.getElementById('edit-store-name').value = s.name || '';
                document.getElementById('edit-store-address').value = s.address || '';
                document.getElementById('edit-store-tax').value = s.tax ?? '';
                document.getElementById('edit-store-service').value = s.service ?? '';
                document.getElementById('edit-store-username').value = s.username || '';
                const passEl = document.getElementById('edit-store-password');
                if (passEl) {
                    passEl.value = '';
                    passEl.placeholder = 'Kosongkan jika password tetap';
                }
                document.getElementById('edit-store-terminal').value = s.terminalId || `K${String(i + 1).padStart(2, '0')}`;
                document.getElementById('edit-store-cashier').value = s.cashierName || `Kasir ${s.name || 'Cabang'}`;
                document.getElementById('modal-store-form').classList.remove('hidden');
            },
            
            async updateStore() {
                const name = (document.getElementById('edit-store-name')?.value || '').trim();
                const address = (document.getElementById('edit-store-address')?.value || '').trim();
                const rawTax = document.getElementById('edit-store-tax')?.value;
                const rawSvc = document.getElementById('edit-store-service')?.value;
                const username = (document.getElementById('edit-store-username')?.value || '').trim().toLowerCase().replace(/\s+/g, '_');
                const password = document.getElementById('edit-store-password')?.value || '';
                const terminalId = (document.getElementById('edit-store-terminal')?.value || 'K01').replace(/[^A-Za-z0-9_-]/g, '').toUpperCase().slice(0, 8) || 'K01';
                const cashierName = (document.getElementById('edit-store-cashier')?.value || '').trim() || `Kasir ${name}`;

                if (!name) return this.showToast('Nama cabang wajib diisi', 'error');
                if (!username || !/^[a-z0-9_.-]{3,32}$/.test(username)) {
                    return this.showToast('Username cabang minimal 3 karakter (huruf/angka/underscore)', 'error');
                }

                const editingId = this.state.editingStoreId;
                const duplicate = this.state.stores.find(
                    st => st.id !== editingId && String(st.username || '').trim().toLowerCase() === username
                );
                if (duplicate) {
                    return this.showToast(`Username "${username}" sudah dipakai cabang ${duplicate.name}`, 'error');
                }

                const isNew = !editingId;
                const existing = !isNew ? this.state.stores.find(x => x.id === editingId) : null;
                if (isNew && !password) {
                    return this.showToast('Password cabang baru wajib diisi', 'error');
                }
                if (password && (password.length < 6 || (typeof authClient.isWeakCredential === 'function' && authClient.isWeakCredential(password)))) {
                    return this.showToast('Password cabang minimal 6 karakter dan tidak boleh password lemah seperti 1234', 'error');
                }

                this.setLoading(true, "Menyimpan...");
                try {
                    const storeId = isNew
                        ? (typeof branchIdentity.generatePermanentBranchId === 'function'
                            ? branchIdentity.generatePermanentBranchId()
                            : `br_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`)
                        : (existing?.branch_id || editingId);
                    const recordId = isNew ? storeId : (existing?.id || storeId);
                    let passwordHash;
                    let passwordSalt;
                    let nextOfflineVerifier = existing?.offlineVerifier || null;
                    let nextWorkspaceVerifier = existing?.workspaceVerifier || null;
                    if (password && typeof posLogic.hashBranchPassword === 'function') {
                        const hashed = await posLogic.hashBranchPassword(password);
                        passwordHash = hashed.hash;
                        passwordSalt = hashed.salt;
                        const isStandaloneMode = !API_URL;
                        const ttlMs = isStandaloneMode
                            ? (365 * 24 * 60 * 60 * 1000)
                            : authClient.OFFLINE_CASHIER_VERIFIER_TTL_MS;
                        // Derive offlineVerifier untuk cabang aktif ATAU semua cabang lokal pada mode standalone tanpa GAS
                        if (
                            (isStandaloneMode || (this.state.isKasirAuthenticated && this.state.kasirSession?.storeId === storeId)) &&
                            typeof authClient.deriveOfflineVerifier === 'function' &&
                            typeof authClient.buildCashierOfflineDomain === 'function'
                        ) {
                            const domain = authClient.buildCashierOfflineDomain(storeId, getDeviceId());
                            nextOfflineVerifier = await authClient.deriveOfflineVerifier(
                                password,
                                domain,
                                ttlMs
                            );
                            nextOfflineVerifier.storeId = storeId;
                            nextOfflineVerifier.username = username;
                        } else {
                            nextOfflineVerifier = null;
                        }
                        // Derive portable workspaceVerifier terikat email Google Owner agar bisa dipakai login di perangkat baru setelah restore Drive
                        if (
                            isStandaloneMode &&
                            typeof authClient.deriveOfflineVerifier === 'function' &&
                            typeof authClient.buildWorkspaceCashierDomain === 'function'
                        ) {
                            const onbSetting = await db.get('settings', 'onboarding_setup_v1');
                            const linkSetting = await db.get('settings', 'nusapos_google_drive_link_v1');
                            const legacyLinkSetting = !linkSetting ? await db.get('settings', 'google_drive_link_v1') : null;
                            const ownerEmail =
                                linkSetting?.value?.googleEmail ||
                                linkSetting?.value?.linkedEmail ||
                                legacyLinkSetting?.value?.googleEmail ||
                                legacyLinkSetting?.value?.linkedEmail ||
                                onbSetting?.value?.googleEmail ||
                                null;
                            const wsDomain = authClient.buildWorkspaceCashierDomain(storeId, ownerEmail);
                            nextWorkspaceVerifier = await authClient.deriveOfflineVerifier(
                                password,
                                wsDomain,
                                ttlMs
                            );
                            nextWorkspaceVerifier.storeId = storeId;
                            nextWorkspaceVerifier.username = username;
                        }
                    }

                    // Record lokal di IndexedDB tidak menyimpan hash primer server (hanya offlineVerifier & workspaceVerifier)
                    // Phase 2.7: branch_id bersifat permanen & immutable saat nama cabang diubah
                    const s = {
                        id: recordId,
                        branch_id: storeId,
                        name,
                        address,
                        tax: rawTax === '' ? null : rawTax,
                        service: rawSvc === '' ? null : rawSvc,
                        username,
                        terminalId,
                        cashierName,
                        active: existing?.active !== false,
                        receiptConfig: existing?.receiptConfig ?? null,
                        updatedAt: Date.now(),
                        ...(nextOfflineVerifier ? { offlineVerifier: nextOfflineVerifier } : {}),
                        ...(nextWorkspaceVerifier ? { workspaceVerifier: nextWorkspaceVerifier } : {})
                    };

                    // Payload sinkronisasi ke backend menyertakan passwordHash v3 PBKDF2 + passwordSalt (bukan plaintext)
                    const storeSyncPayload = {
                        ...s,
                        ...(passwordHash && passwordSalt ? { passwordHash, passwordSalt } : {})
                    };
                    delete storeSyncPayload.offlineVerifier;
                    delete storeSyncPayload.workspaceVerifier;

                    if (isNew) {
                        this.state.stores.push(s);
                        const newStInput = document.getElementById('new-st-name');
                        if (newStInput) newStInput.value = '';
                    } else {
                        const idx = this.state.stores.findIndex(x => x.id === editingId);
                        if (idx > -1) this.state.stores[idx] = s;
                    }

                    await this.saveStoreToDB(s);
                    if (password) {
                        await clearOfflineLockStatus(`cashier:${username}`);
                    }
                    await this.addToPendingUploads({
                        type: 'store',
                        action: isNew ? 'create' : 'update',
                        data: storeSyncPayload
                    });
                    if (this.isDeviceOnline() && !API_URL) {
                        if (typeof googleDriveBridge.syncNow === 'function') {
                            void googleDriveBridge.syncNow({
                                silent: true,
                                allowInteractiveAuth: false,
                                skipSpreadsheet: false,
                                fast: true,
                            }).catch(() => {});
                        }
                        if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                            googleDriveBridge.scheduleDriveSync();
                        }
                    }

                    // Update active cashier session if this branch is currently active
                    if (this.state.isKasirAuthenticated && (this.state.kasirSession?.storeId === s.id || this.state.currentBranch === existing?.name)) {
                        this.state.currentBranch = s.name;
                        this.state.terminalId = s.terminalId;
                        this.state.cashierName = s.cashierName;
                        const updatedSess = {
                            storeId: s.id,
                            branch: s.name,
                            username: s.username,
                            terminalId: s.terminalId,
                            cashierName: s.cashierName,
                            loggedInAt: this.state.kasirSession?.loggedInAt || new Date().toISOString()
                        };
                        this.state.kasirSession = updatedSess;
                        await this.persistActiveSession(updatedSess, this.state.currentMode);
                        this.updateTerminalUI();
                        await this.saveToIndexedDB();
                    }

                    document.getElementById('modal-store-form').classList.add('hidden');
                    this.showToast(isNew ? 'Cabang & akun kasir ditambahkan' : 'Cabang & akun kasir diperbarui', 'success');
                    this.switchAdminTab('settings_store');
                } finally {
                    this.setLoading(false);
                }
            },
            
            async delStore(id) {
                this.showConfirm('Hapus cabang?', async () => {
                    this.setLoading(true, "Menghapus...");
                    const idx = this.state.stores.findIndex(x => x.id === id);
                    if (idx > -1) {
                        const store = this.state.stores[idx];
                        this.state.stores.splice(idx, 1);
                        if (this.state.selectedReceiptBranchId === id) {
                            this.state.selectedReceiptBranchId = '__global__';
                        }
                        
                        // Delete from IndexedDB
                        await this.deleteStoreFromDB(store.id);
                        
                        // Add to pending uploads
                        await this.addToPendingUploads({
                            type: 'store',
                            action: 'delete',
                            id: store.id
                        });
                        
                        this.showToast('Cabang dihapus');
                    }
                    this.setLoading(false);
                    // Refresh view
                    this.switchAdminTab('settings_store');
                });
            },

            // --- 8. RECEIPT (GLOBAL & PER CABANG) ---
            selectReceiptBranch(branchId) {
                this.state.selectedReceiptBranchId = branchId || '__global__';
                this.switchAdminTab('settings_receipt');
            },

            async resetBranchReceiptConfig() {
                const branchId = this.state.selectedReceiptBranchId;
                if (!branchId || branchId === '__global__') return;
                const store = this.state.stores.find(s => s.id === branchId);
                if (!store) return;

                this.setLoading(true, "Mengembalikan ke default...");
                try {
                    store.receiptConfig = null;
                    await this.saveStoreToDB(store);
                    await this.addToPendingUploads({
                        type: 'store',
                        action: 'update',
                        data: store
                    });
                    this.showToast(`Format struk ${store.name} dikembalikan ke Default Global`, 'success');
                    this.switchAdminTab('settings_receipt');
                } finally {
                    this.setLoading(false);
                }
            },

            renderSettingsReceipt(container) {
    let selectedId = this.state.selectedReceiptBranchId || '__global__';
    if (selectedId !== '__global__' && !this.state.stores.some(s => s.id === selectedId)) {
        selectedId = '__global__';
        this.state.selectedReceiptBranchId = '__global__';
    }
    const targetStore = selectedId !== '__global__' ? this.state.stores.find(s => s.id === selectedId) : null;
    const effectiveCfg = targetStore && typeof posLogic.getEffectiveReceiptConfig === 'function'
        ? posLogic.getEffectiveReceiptConfig(this.state.stores, targetStore.id, this.state.receiptConfig)
        : {
            logo: this.state.receiptConfig?.logo || null,
            header: this.state.receiptConfig?.header || '',
            footer: this.state.receiptConfig?.footer || ''
        };
    const hasBranchOverride = Boolean(targetStore && targetStore.receiptConfig);
    const previewBranchLabel = targetStore ? targetStore.name : this.state.currentBranch;

    container.innerHTML += `
        <h3 class="text-xl md:text-2xl font-bold text-gray-800 mb-6 mt-8 md:mt-0">Format Struk</h3>
        
        <div class="grid grid-cols-1 md:grid-cols-2 landscape:grid-cols-2 gap-6 landscape:gap-8">
            
            <div class="bg-white p-6 rounded-xl shadow-sm border border-gray-200 h-fit">
                <div class="mb-4 pb-4 border-b border-gray-100">
                    <div class="flex items-center justify-between gap-2 mb-1.5">
                        <label for="rcpt-branch-select" class="block text-xs font-bold text-gray-500">Pilih Cabang</label>
                        ${targetStore ? `
                            <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${hasBranchOverride ? 'bg-blue-50 text-blue-700' : 'bg-gray-100 text-gray-600'}">
                                ${hasBranchOverride ? 'Format Khusus Cabang' : 'Mengikuti Default Global'}
                            </span>
                        ` : ''}
                    </div>
                    <div class="flex gap-2">
                        <select id="rcpt-branch-select" onchange="app.selectReceiptBranch(this.value)" class="flex-1 p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm font-medium focus:ring-2 focus:ring-blue-500 outline-none">
                            <option value="__global__" ${selectedId === '__global__' ? 'selected' : ''}>Default Global (Semua Cabang)</option>
                            ${this.state.stores.map(s => `
                                <option value="${s.id}" ${selectedId === s.id ? 'selected' : ''}>${this.escapeHtml(s.name)}${s.receiptConfig ? ' ★ (Format Khusus)' : ''}</option>
                            `).join('')}
                        </select>
                        ${hasBranchOverride ? `
                            <button type="button" onclick="app.resetBranchReceiptConfig()" id="btn-reset-branch-rcpt" class="px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-xs font-bold transition shrink-0" title="Kembalikan ke Default Global">
                                Reset
                            </button>
                        ` : ''}
                    </div>
                </div>

                <h4 class="font-bold text-gray-700 mb-4">Edit Konten ${targetStore ? `(${this.escapeHtml(targetStore.name)})` : '(Default)'}</h4>
                <div class="space-y-4">
                    <div class="pb-4 border-b border-gray-100 flex gap-4 items-center">
                        <button type="button" onclick="app.pickImage('receipt_logo')" class="relative w-12 h-12 bg-gray-50 hover:bg-blue-50 rounded-lg overflow-hidden flex items-center justify-center border border-gray-200 hover:border-blue-400 shrink-0 transition cursor-pointer" title="Pilih Logo Struk">
                            <img id="rcpt-logo-prev" src="${effectiveCfg.logo||''}" class="${effectiveCfg.logo?'':'hidden'} w-full h-full object-contain p-0.5" alt="Logo Struk">
                            <i class="fa-solid fa-image text-gray-400 ${effectiveCfg.logo?'hidden !hidden':''}" style="${effectiveCfg.logo?'display:none;':''}" id="rcpt-logo-hold"></i>
                        </button>
                        <div class="flex-1 min-w-0">
                            <label class="text-xs font-bold text-gray-500 block">Logo Struk</label>
                            <div class="flex items-center gap-2 mt-1.5">
                                <button type="button" onclick="app.pickImage('receipt_logo')" class="px-3 py-1.5 bg-blue-50 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold hover:bg-blue-100 transition">
                                    <i class="fa-solid fa-upload mr-1"></i> Pilih Logo Struk
                                </button>
                                <button type="button" onclick="app.removeImage('receipt_logo')" class="text-xs text-red-500 font-bold hover:underline">Hapus</button>
                            </div>
                            <input type="file" id="file-input-receipt_logo" accept="image/*" onchange="app.handleImageUpload(this, 'receipt_logo')" class="hidden">
                        </div>
                    </div>
                    <div>
                        <label class="block text-xs font-bold text-gray-500 mb-1">Header Struk</label>
                        <textarea id="rcpt-h" rows="2" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm resize-none focus:ring-2 focus:ring-blue-500 outline-none">${this.escapeHtml(effectiveCfg.header||'')}</textarea>
                    </div>
                    <div>
                        <label class="block text-xs font-bold text-gray-500 mb-1">Footer Struk</label>
                        <textarea id="rcpt-f" rows="2" class="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm resize-none focus:ring-2 focus:ring-blue-500 outline-none">${this.escapeHtml(effectiveCfg.footer||'')}</textarea>
                    </div>
                    <button onclick="app.saveReceiptConfig()" class="w-full py-2.5 bg-blue-600 text-white rounded-lg font-bold text-sm shadow-sm hover:bg-blue-700 transition">Simpan Format</button>
                </div>
            </div>

            <div class="bg-white p-6 rounded-xl shadow-sm border border-gray-200 flex flex-col md:sticky md:top-4 h-fit">
                <div class="flex items-center justify-between mb-4">
                    <h4 class="font-bold text-gray-700">Preview Tampilan</h4>
                    <span class="text-[11px] font-bold text-blue-600 bg-blue-50 px-2 py-0.5 rounded">${this.escapeHtml(previewBranchLabel)}</span>
                </div>
                <div class="receipt-preview flex-1 overflow-auto bg-gray-50 border border-gray-100 rounded p-4 max-h-[300px] md:max-h-[400px]">
                    <div class="text-center">
                        ${effectiveCfg.logo ? `<img src="${effectiveCfg.logo}" style="max-height: 50px; margin: 0 auto 10px auto;">` : ''}
                        <h4 style="font-weight: bold; font-size: 14px; margin: 5px 0;">${this.escapeHtml(this.state.storeName)}</h4>
                        <p style="font-size: 11px; margin: 2px 0;">${this.escapeHtml(previewBranchLabel)}</p>
                        ${effectiveCfg.header ? `<p style="font-size: 10px; margin: 5px 0;">${this.escapeHtml(effectiveCfg.header)}</p>` : ''}
                        <hr style="border-top: 1px dashed #000; margin: 8px 0;">
                        <div style="text-align: left;">
                            <p style="margin: 2px 0; font-size: 10px;">ID: TRX-123456</p>
                            <p style="margin: 2px 0; font-size: 10px;">Tgl: ${new Date().toLocaleString('id-ID')}</p>
                        </div>
                        <hr style="border-top: 1px dashed #000; margin: 8px 0;">
                        <div style="text-align: left;">
                            <p style="margin: 3px 0; font-size: 10px;">Nasi Goreng x1</p>
                            <p style="margin: 3px 0; font-size: 10px; text-align: right;">15,000</p>
                        </div>
                        <hr style="border-top: 1px dashed #000; margin: 8px 0;">
                        <div style="text-align: right; font-weight: bold; font-size: 12px;">TOTAL: Rp 15,000</div>
                        <hr style="border-top: 1px dashed #000; margin: 8px 0;">
                        ${effectiveCfg.footer ? `<p style="font-size: 10px; margin: 8px 0; text-align: center;">${this.escapeHtml(effectiveCfg.footer)}</p>` : '<p style="font-size: 10px; margin: 8px 0; text-align: center;">Terima Kasih</p>'}
                    </div>
                </div>
            </div>
        </div>`;
},
            
            async saveReceiptConfig() {
                this.setLoading(true, "Menyimpan...");
                try {
                    const header = document.getElementById('rcpt-h').value;
                    const footer = document.getElementById('rcpt-f').value;
                    const selectedId = document.getElementById('rcpt-branch-select')?.value || this.state.selectedReceiptBranchId || '__global__';
                    const targetStore = selectedId !== '__global__' ? this.state.stores.find(s => s.id === selectedId) : null;

                    if (targetStore) {
                        const prevLogo = targetStore.receiptConfig?.logo !== undefined
                            ? targetStore.receiptConfig.logo
                            : (this.state.receiptConfig?.logo || null);
                        targetStore.receiptConfig = {
                            logo: prevLogo,
                            header,
                            footer
                        };
                        targetStore.updatedAt = Date.now();
                        await this.saveStoreToDB(targetStore);
                        await this.addToPendingUploads({
                            type: 'store',
                            action: 'update',
                            data: targetStore
                        });
                        this.showToast(`Format struk cabang ${targetStore.name} disimpan`, 'success');
                    } else {
                        this.state.receiptConfig = {
                            ...this.state.receiptConfig, 
                            header: header,
                            footer: footer
                        };
                        this.state.appSettingsUpdatedAt = Date.now();
                        try { localStorage.setItem('receiptConfig', JSON.stringify(this.state.receiptConfig)); } catch {}
                        await this.saveToIndexedDB();
                        await this.addToPendingUploads({
                            type: 'settings',
                            action: 'update',
                            data: { receiptConfig: this.state.receiptConfig }
                        });
                        this.showToast('Format struk global & Logo disimpan', 'success');
                    }
                    
                    this.switchAdminTab('settings_receipt'); 
                    
                } catch (error) {
                    console.error('Save receipt config error:', error);
                    this.showToast('Gagal menyimpan format struk', 'error');
                } finally {
                    this.setLoading(false);
                }
            },

// STORAGE & API SETTINGS (BARU) ---
            // --- 9. STORAGE & API SETTINGS (DIPERBARUI) ---
renderStorageSettings(container) {
const linkState = this.state.lastDriveLinkState || null;
const driveEmailText = linkState?.googleEmail
    ? `Terhubung: ${this.escapeHtml(linkState.googleEmail)}`
    : 'Backup otomatis saat online • Offline di perangkat';
const driveStatusMap = {
    connected: 'Terhubung & Aktif',
    expired: 'Izin Kedaluwarsa',
    revoked: 'Izin Dicabut',
    disconnected: 'Siap Backup'
};
const driveStatusText = driveStatusMap[linkState?.status] || 'Siap Backup';

container.innerHTML += `
    <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6 mt-8 md:mt-0">
        <div>
            <h3 class="text-xl md:text-2xl font-bold text-gray-800">Penyimpanan &amp; Backup</h3>
            <p class="text-xs text-gray-500 mt-0.5">Khusus Admin • Kelola backup Google Drive pemilik usaha dan reset database lokal perangkat.</p>
        </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6 max-w-5xl items-start">
        <!-- Admin-Only Backup & Google Drive -->
        <div class="bg-white p-6 rounded-2xl shadow-sm border border-gray-200 flex flex-col gap-5">
            <div>
                <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <div class="flex items-center gap-3">
                        <div class="w-12 h-12 rounded-xl bg-blue-50 flex items-center justify-center text-blue-600 shrink-0">
                            <i class="fa-brands fa-google-drive text-2xl"></i>
                        </div>
                        <div>
                            <h4 class="font-bold text-gray-800">Backup &amp; Google Drive</h4>
                            <p class="text-xs text-gray-500 mt-0.5" id="admin-gdrive-email">${driveEmailText}</p>
                        </div>
                    </div>
                    <span id="admin-gdrive-status" class="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 text-xs font-bold border border-emerald-200">${driveStatusText}</span>
                </div>
                <p class="text-xs text-gray-600 leading-relaxed mb-5">
                    Cadangkan seluruh database usaha (termasuk data bahan baku, resep HPP, ramal belanja, dan transaksi cabang) ke folder pribadi <strong>NUSAPOS_Backups</strong> di Google Drive pemilik saat online, pulihkan data di perangkat baru, atau ekspor file backup terverifikasi SHA-256 secara offline.
                </p>
            </div>
            <div class="flex flex-col sm:flex-row gap-2.5">
                <button type="button" id="btn-open-admin-gdrive-backup" onclick="app.openGoogleDriveCenter('admin', 'backup')" class="flex-1 py-2.5 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs shadow-sm transition flex items-center justify-center gap-2">
                    <i class="fa-solid fa-cloud-arrow-up"></i>
                    <span>Backup &amp; Pulihkan</span>
                </button>
                <button type="button" id="btn-open-admin-gdrive-account" onclick="app.openGoogleDriveCenter('admin', 'account')" class="py-2.5 px-4 bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-xl font-bold text-xs transition flex items-center justify-center gap-2">
                    <i class="fa-solid fa-user-gear"></i>
                    <span>Akun Google</span>
                </button>
            </div>
        </div>

        <div class="bg-white border border-gray-200 rounded-2xl p-6 shadow-sm flex flex-col justify-between gap-5">
            <div>
                <div class="flex items-center gap-3 mb-3">
                    <div class="w-12 h-12 rounded-xl bg-red-50 flex items-center justify-center text-red-600 shrink-0">
                        <i class="fa-solid fa-rotate-left text-xl"></i>
                    </div>
                    <div>
                        <h4 class="font-bold text-gray-800">Reset Database Perangkat</h4>
                        <p class="text-xs text-gray-500 mt-0.5">Pembersihan data uji coba lokal</p>
                    </div>
                </div>
                <p class="text-xs text-gray-500 leading-relaxed">
                    Hapus riwayat transaksi (atau bersihkan sekalian data produk uji coba) langsung pada database lokal perangkat ini.
                </p>
            </div>

            <button type="button" onclick="app.resetDatabaseTotal()" class="w-full sm:w-auto self-start px-4 py-2.5 bg-white border border-red-200 text-red-600 rounded-xl text-xs font-bold hover:bg-red-50 hover:border-red-300 transition-colors shrink-0">
                Kosongkan Data
            </button>
        </div>
    </div> `;
    }, 

changeDeviceProfile(val) {
                localStorage.setItem('nusapos_device_profile', val);
                this.showToast('Profil diperbarui', 'success');
                this.switchAdminTab('storage'); 
            },
 
            // Maintenance modal helpers live cleanly in the Utility section below (deduplicated).

            hardReset() {
                this.showConfirm('Hapus URL dan reset total aplikasi ini?', async () => {
                    localStorage.clear();
                    window.location.reload();
                });
            },
            
            // ==========================================
            // UTILITY METHODS
            // ==========================================
            
            renderCategories() {
                const container = document.getElementById('category-pills');
                if (!container) return;
                container.innerHTML = '';
                (this.state.categories || ['Semua']).forEach((cat) => {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = `px-4 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-all flex-shrink-0 ${this.state.currentFilter === cat ? 'bg-blue-600 text-white shadow-md' : 'bg-white text-gray-600 border border-gray-200'}`;
                    btn.textContent = cat;
                    btn.onclick = () => this.setCategory(cat);
                    container.appendChild(btn);
                });
            },
            
            setCategory(cat) { 
                this.state.currentFilter = cat; 
                this.renderCategories(); 
                this.filterProducts(); 
            },
            
           getInitials(name) { 
                if (!name || typeof name !== 'string') return "NP"; 
                return name.split(' ').map(n => n[0]).join('').substring(0,2).toUpperCase(); 
            },
            
renderProducts(productsToRender = this.state.products) { 
                const grid = document.getElementById('product-grid'); 
                const emptyMsg = document.getElementById('empty-product-msg');
                
                if (!grid || !emptyMsg) return;

                // GRID:
                // Landscape Mobile = 4 Kolom (Agar kartu kecil & pendek)
                grid.className = "grid grid-cols-2 landscape:grid-cols-4 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 pb-24 content-start";

                if (!productsToRender || productsToRender.length === 0) { 
                    grid.innerHTML = ''; 
                    emptyMsg.classList.remove('hidden'); 
                    return; 
                }
                
                emptyMsg.classList.add('hidden');
                
                grid.innerHTML = productsToRender.map(p => {
                    const displayName = p.name ? this.escapeHtml(p.name) : "Tanpa Nama";
                    const displayPrice = p.price ? parseInt(p.price).toLocaleString() : "0";
                    
                    let stockBadge = '';
                    let isOutOfStock = false;
                    
                    // --- LOGIKA BADGE "HABIS" (GAYA NUSAPOS) ---
                    if (p.stock !== null && p.stock !== undefined && p.stock !== '') {
                        const currentStock = parseInt(p.stock);
                        
                        if (currentStock <= 0) {
                            isOutOfStock = true;
                            // BADGE TENGAH: LURUS (Revisi: Menghapus class rotation)
                            stockBadge = `
                            <div class="absolute inset-0 z-20 flex items-center justify-center bg-white/40 backdrop-blur-[1px]">
                                <div class="bg-white/90 backdrop-blur-md border border-red-100 shadow-xl px-3 py-1.5 rounded-full flex items-center gap-1.5 scale-90 landscape:scale-75">
                                    <div class="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse"></div>
                                    <span class="text-[10px] font-extrabold text-red-600 tracking-widest uppercase">HABIS</span>
                                </div>
                            </div>`;
                        } else {
                            // BADGE POJOK: Stok Tersedia
                            stockBadge = `<div class="absolute top-2 right-2 landscape:top-1 landscape:right-1 bg-white/90 backdrop-blur-sm text-gray-500 border border-gray-100 shadow-sm text-[10px] landscape:text-[9px] px-2 py-0.5 rounded-full font-bold z-10 flex items-center gap-1">
                                <i class="fa-solid fa-box-open text-[9px] text-blue-500"></i> ${currentStock}
                            </div>`;
                        }
                    }

                    const clickAction = isOutOfStock ? '' : `onclick="app.addToCart('${p.id}')"`;
                    
                    const containerClass = isOutOfStock 
                        ? 'bg-gray-50 opacity-80 cursor-not-allowed border-gray-200 grayscale-[0.8]' 
                        : 'bg-white hover:shadow-lg hover:-translate-y-1 cursor-pointer active:scale-95 border-gray-100 group';
                        
                    const iconBgClass = isOutOfStock ? 'bg-gray-100 text-gray-400' : 'bg-blue-50 text-blue-600 group-hover:bg-blue-600 group-hover:text-white';

                    const cachedPosImg = (this.state.menuImageCache || {})[p.id]?.dataUrl || '';
                    const posVisualHtml = cachedPosImg
                        ? `<img src="${cachedPosImg}" alt="${this.escapeHtml(displayName)}" class="w-full h-full object-cover" loading="lazy">`
                        : `${this.getInitials(displayName)}`;
                    return `
                    <div ${clickAction} class="${containerClass} p-3 landscape:p-2 rounded-2xl shadow-sm transition-all duration-300 border flex flex-col relative overflow-hidden h-full">
                        ${stockBadge}
                        
                        <div class="w-full aspect-square rounded-xl overflow-hidden ${iconBgClass} font-bold flex items-center justify-center text-xl landscape:text-lg mb-2 landscape:mb-1 transition-colors duration-300">
                            ${posVisualHtml}
                        </div>
                        
                        <div class="flex-1 flex flex-col min-w-0">
                            
                            <h3 class="font-bold text-sm landscape:text-[11px] landscape:leading-tight text-gray-800 line-clamp-2 landscape:line-clamp-1 mb-1 group-hover:text-blue-600 transition-colors" title="${displayName}">
                                ${displayName}
                            </h3>
                            
                            <div class="mt-auto flex items-center justify-between gap-1">
                                
                                <span class="${isOutOfStock ? 'text-gray-400 font-medium' : 'text-blue-600 font-black'} text-sm landscape:text-[11px] whitespace-nowrap truncate">
                                    Rp ${displayPrice}
                                </span>
                                
                                ${isOutOfStock ? '' : `
                                <div class="w-6 h-6 landscape:w-5 landscape:h-5 shrink-0 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                                    <i class="fa-solid fa-plus text-xs landscape:text-[9px]"></i>
                                </div>`}
                            </div>
                        </div>
                    </div>`;
                }).join('');
            },

           // FIX: Filter Produk Super Aman
            filterProducts() {
                if (this.state.searchTimeout) clearTimeout(this.state.searchTimeout);

                this.state.searchTimeout = setTimeout(() => {
                    const searchInput = document.getElementById('search-product');
                    if (!searchInput) return; // Safety check
                    
                    const query = searchInput.value.toLowerCase();
                    const currentBranchName = this.state.currentBranch || "Pusat";
                    
                    // Cari permanent branch_id toko yang sedang aktif (aman meskipun nama cabang diubah)
                    const currentStoreId = this.getActiveBranchId();

                    const filtered = this.state.products.filter(p => {
                        // 1. Safety Check Data Produk
                        if (!p) return false;
                        const pName = p.name ? p.name.toLowerCase() : "";
                        const pBarcode = p.barcode ? String(p.barcode).toLowerCase() : "";
                        
                        // 2. Filter Nama & Barcode
                        const matchName = pName.includes(query) || pBarcode.includes(query);
                        
                        // 3. Filter Kategori
                        const matchCat = (this.state.currentFilter === "Semua" || p.category === this.state.currentFilter);
                        
                        // 4. Filter Cabang (LOGIKA LONGGAR/PERMISSIVE)
                        let matchStore = true;
                        
                        // Normalisasi storeId produk
                        // Jika null/undefined/kosong -> anggap 'all' (Tampil di semua cabang)
                        const pStoreId = p.storeId ? String(p.storeId) : 'all';
                        
                        if (pStoreId !== 'all' && pStoreId !== '') {
                             // Cek 1: Apakah ID nya cocok?
                             const isIdMatch = currentStoreId && pStoreId === String(currentStoreId);
                             
                             // Cek 2: Apakah Namanya cocok? (Case insensitive)
                             const isNameMatch = pStoreId.toLowerCase() === currentBranchName.toLowerCase();
                             
                             // HANYA sembunyikan jika ID tidak cocok DAN Nama tidak cocok
                             if (!isIdMatch && !isNameMatch) {
                                 matchStore = false;
                             }
                        }
                        
                        return matchName && matchCat && matchStore;
                    });

                    this.renderProducts(filtered);
                }, 300); 
            },
            
           async printReceipt(trx, options = {}) {
    const skipBrowserPrint = Boolean(options && options.skipBrowserPrint);
    const branchLabel = trx.branch || this.state.currentBranch;
    const rcpt = typeof posLogic.getEffectiveReceiptConfig === 'function'
        ? posLogic.getEffectiveReceiptConfig(this.state.stores, branchLabel, this.state.receiptConfig)
        : (this.state.receiptConfig || { header: '', footer: 'Terima Kasih', logo: null });

    // 1. DETEKSI OTOMATIS BLUETOOTH PRINT
    const btConnected = typeof BluetoothPrinter !== 'undefined' && BluetoothPrinter.isConnected();
    if (btConnected) {
        try {
            this.showToast('Mencetak Struk (Bluetooth)...', 'info');
            
            // CETAK LOGO
            if (rcpt?.logo) {
                try {
                    const imageData = await this.processImageForPrinter(rcpt.logo, 200);
                    
                    await BluetoothPrinter.print(new Uint8Array([0x1B, 0x61, 0x01])); // Center
                    await BluetoothPrinter.print(imageData); 
                    await BluetoothPrinter.print(new Uint8Array([0x0A])); // Feed line
                } catch (e) { console.error("Logo error:", e); }
            }
            
            // CETAK TEKS STRUK
            const customerData = ESCPOS.generateReceiptData(
                trx, this.state.storeName, branchLabel,
                rcpt.header || '', rcpt.footer || 'Terima Kasih'
            );
            await BluetoothPrinter.print(customerData);

            // CETAK STRUK DAPUR
            this.showToast('Mencetak Struk Dapur...', 'info');
            await new Promise(r => setTimeout(r, 4000)); // Delay agar buffer printer aman
            const kitchenData = ESCPOS.generateKitchenData(trx);
            await BluetoothPrinter.print(kitchenData);

            this.showToast('Selesai.', 'success');
            return; 
        } catch(e) {
            console.error("BT Error:", e);
            if (skipBrowserPrint) {
                this.showToast('Gagal mencetak via Bluetooth', 'warning');
                return;
            }
            this.showToast('Bluetooth gagal, beralih ke mode browser...', 'error');
        }
    } else if (skipBrowserPrint) {
        // Tidak ada printer Bluetooth terhubung saat checkout: jangan tampilkan pratinjau print browser
        return;
    } else if (typeof googleDriveBridge.isNativePlatform === 'function' && googleDriveBridge.isNativePlatform()) {
        this.showToast('Printer Bluetooth belum terhubung. Hubungkan printer terlebih dahulu.', 'warning');
        this.openBluetoothModal();
        return;
    }

    // 2. FALLBACK: BROWSER PRINT (HTML)
    const logo = rcpt?.logo ? `<img src="${rcpt.logo}" style="max-height: 50px; margin: 0 auto 10px auto;">` : '';
    const header = this.escapeHtml(rcpt?.header || "");
    const footer = this.escapeHtml(rcpt?.footer || "Terima Kasih");
    const date = new Date(trx.date).toLocaleString('id-ID');

    const htmlOrderTypes = Array.from(new Set((trx.items || []).map(it => String(it.orderType || 'dine-in').toLowerCase().includes('take') ? 'TAKE AWAY' : 'DINE IN')));
    const htmlOrderTypeSummary = htmlOrderTypes.join(' & ') || 'DINE IN';

    // Render Item Belanja
    let itemsHtml = trx.items.map(i => { 
        const total = (i.price * i.qty) - (i.voucher || 0); 
        const taTag = i.orderType === 'take-away' ? ' [TA]' : '';
        const note = i.notes ? `<div class="text-[9px] italic text-gray-500">(Note: ${this.escapeHtml(i.notes)})</div>` : '';
        return `<div class="flex justify-between mb-0.5"><span>${this.escapeHtml(i.name + taTag)} x${i.qty}</span><span>${total.toLocaleString()}</span></div>${note}`; 
    }).join('');

    // Render Item Dapur
    let kitchenHtml = trx.items.map(i => 
        `<div class="border-b border-dashed border-gray-400 py-1">
            <div class="font-bold text-sm">${i.qty}x ${this.escapeHtml(i.name)}${i.orderType === 'take-away' ? ' [TAKE AWAY]' : ''}</div>
            ${i.notes ? `<div class="italic font-bold">** ${this.escapeHtml(i.notes)}</div>` : ''}
        </div>`
    ).join('');

    const combinedHtml = `
        <style>
            @media print {
                @page { margin: 0; size: 58mm auto; } 
                body { margin: 0; padding: 0; -webkit-print-color-adjust: exact; }
                
                /* Sembunyikan elemen lain saat print */
                body > *:not(#print-area) { display: none; }
                #print-area { display: block; width: 58mm; margin: 0 auto; padding: 5px; box-sizing: border-box; }
            }
        </style>

        <div class="font-mono text-xs w-full text-center p-1">
            ${logo}
            <h2 class="text-base font-bold m-0">${this.escapeHtml(this.state.storeName)}</h2>
            <p class="m-0 text-[10px]">${this.escapeHtml(branchLabel)}</p>
            ${header ? `<p class="font-bold my-1">${header}</p>` : ''}
            <p class="my-1">--------------------------------</p>
            
            <div class="text-left">
                <p>ID: ${this.escapeHtml(trx.id)}</p>
                <p>Tgl: ${this.escapeHtml(date)}</p>
                <p>Kasir: ${this.escapeHtml(trx.cashier)}</p>
                <p>Tipe: ${this.escapeHtml(htmlOrderTypeSummary)}</p>
            </div>
            
            <p class="my-1">--------------------------------</p>
            ${itemsHtml}
            <p class="my-1">--------------------------------</p>
            
            ${(trx.tax>0||trx.service>0) ? `<div class="flex justify-between"><span>Subtotal</span><span>${(trx.subtotal||trx.total).toLocaleString()}</span></div>` : ''}
            ${trx.tax>0 ? `<div class="flex justify-between"><span>Pajak (${trx.taxRate}%)</span><span>${trx.tax.toLocaleString()}</span></div>` : ''}
            ${trx.service>0 ? `<div class="flex justify-between"><span>Layanan (${trx.serviceRate}%)</span><span>${trx.service.toLocaleString()}</span></div>` : ''}
            
            <div class="flex justify-between font-bold text-sm mt-1"><span>TOTAL</span><span>Rp ${trx.total.toLocaleString()}</span></div>
            <div class="flex justify-between"><span>Bayar</span><span>${(trx.payAmount||trx.total).toLocaleString()}</span></div>
            <div class="flex justify-between"><span>Kembali</span><span>${(trx.change||0).toLocaleString()}</span></div>
            <div class="flex justify-between mb-1"><span>Metode</span><span>${this.escapeHtml((trx.method || '').toUpperCase())}</span></div>
            
            <p class="my-1">--------------------------------</p>
            <p class="text-center my-2">${footer}</p>

            <br>
            <hr class="border-dashed border-black my-4">
            <br>

            <div class="border-2 border-black inline-block p-1 mb-2 font-bold text-lg">ORDER DAPUR</div>
            <div class="text-left">
                <p class="font-bold">Meja/Cust: ${this.escapeHtml(trx.customer)}</p>
                <p>Tipe: ${this.escapeHtml(htmlOrderTypeSummary)}</p>
            </div>
            <div class="text-left mt-2">
                ${kitchenHtml}
            </div>
            <br>
            <p class="font-bold">-- Semangat Masak! --</p>
        </div>
    `;
    
    const printArea = document.getElementById('print-area'); 
    if(printArea) {
        printArea.innerHTML = combinedHtml; 
        
        setTimeout(() => {
            // PERBAIKAN 3: Script JsBarcode DIHAPUS dari sini
            window.print();
        }, 500); 
    }
},

            getShiftData() {
                if(!this.state.shift) return null;
                const shiftStart = new Date(this.state.shift.startTime);
                // Filter transaksi yang statusnya completed dan terjadi setelah shift dimulai
                const shiftTx = this.state.transactions.filter(t => new Date(t.date) >= shiftStart && t.status === 'completed');
                
                let revenueByMethod = { cash: 0, qris: 0, transfer: 0, edc: 0, gofood: 0, grab: 0 };
                let totalRevenue = 0; 
                const itemsMap = {};
                
                shiftTx.forEach(t => {
                    // Safety check: Pastikan t.total ada, jika tidak anggap 0
                    totalRevenue += (t.total || 0);
                    
                    // Safety check: Pastikan method ada
                    const method = t.method ? t.method.toLowerCase() : 'cash';
                    
                    // Mapping metode pembayaran
                    let m = 'cash';
                    if (method.includes('grab')) m = 'grab';
                    else if (method.includes('go')) m = 'gofood';
                    else if (['qris', 'transfer', 'edc'].includes(method)) m = method;
                    
                    if(revenueByMethod[m] !== undefined) revenueByMethod[m] += (t.total || 0); 
                    
                    // --- PERBAIKAN UTAMA DI SINI ---
                    // Cek apakah t.items ada dan berbentuk array sebelum di-loop
                    if (t.items && Array.isArray(t.items)) {
                        t.items.forEach(i => { 
                            if (!itemsMap[i.id]) { 
                                itemsMap[i.id] = { name: i.name, qty: 0, total: 0 }; 
                            } 
                            itemsMap[i.id].qty += (i.qty || 0); 
                            itemsMap[i.id].total += ((i.price || 0) * (i.qty || 0)) - (i.voucher || 0); 
                        });
                    }
                });
                
                return { 
                    shiftStart, 
                    revenueByMethod, 
                    totalRevenue, 
                    aggregatedItems: Object.values(itemsMap) 
                };
            },

            async printMutation() {
    const data = this.getShiftData();
    if (!data) return this.showToast('Shift belum dimulai', 'error');

    data.startCash = this.state.shift.startCash;

    // 1. Cetak langsung ke Printer Thermal Bluetooth (ringkas: hanya metode pembayaran & total pendapatan)
    if (BluetoothPrinter.isConnected()) {
        try {
            app.showToast('Mencetak Mutasi ke Printer Thermal...', 'info');
            const rawData = ESCPOS.generateMutationData(data, this.state.storeName, this.state.currentBranch);
            const success = await BluetoothPrinter.print(rawData);
            if (success) {
                app.showToast('Mutasi shift berhasil dicetak', 'success');
                return;
            }
        } catch (e) {
            console.error('Mutation Print Fail', e);
        }
    }

    // Jika di APK Android dan printer belum terhubung, arahkan langsung ke modal Bluetooth
    const isNative = typeof googleDriveBridge.isNativePlatform === 'function' && googleDriveBridge.isNativePlatform();
    if (isNative) {
        this.showToast('Printer Bluetooth belum terhubung. Hubungkan printer terlebih dahulu.', 'warning');
        this.openBluetoothModal();
        return;
    }

    // 2. Fallback Web Print (Desktop Browser — tetap ringkas: hanya metode pembayaran & total pendapatan)
    const now = new Date();
    const { shiftStart, revenueByMethod, totalRevenue } = data;

    const mutationHtml = `
        <div style="text-align:center; font-family: monospace; font-size: 12px; width: 100%;">
            <h2 style="font-size:16px; margin:0;">MUTASI SHIFT</h2>
            <p style="margin:2px 0; font-weight:bold;">${this.escapeHtml(this.state.storeName || 'NUSAPOS')}</p>
            <div style="text-align:left; margin-top:5px;">
                <p style="margin:2px 0;">Tanggal: ${shiftStart.toLocaleString('id-ID')}</p>
                <p style="margin:2px 0;">Cabang: ${this.escapeHtml(this.state.currentBranch || 'Pusat')}</p>
                <p style="margin:2px 0;">Modal Awal: Rp ${Number(this.state.shift.startCash || 0).toLocaleString('id-ID')}</p>
            </div>
            <p style="margin:5px 0;">--------------------------------</p>
            <div style="text-align:left; font-weight:bold;">METODE PEMBAYARAN</div>
            <div style="display:flex; justify-content:space-between;"><span>Tunai:</span><span>Rp ${revenueByMethod.cash.toLocaleString('id-ID')}</span></div>
            <div style="display:flex; justify-content:space-between;"><span>QRIS:</span><span>Rp ${revenueByMethod.qris.toLocaleString('id-ID')}</span></div>
            <div style="display:flex; justify-content:space-between;"><span>Transfer:</span><span>Rp ${revenueByMethod.transfer.toLocaleString('id-ID')}</span></div>
            <div style="display:flex; justify-content:space-between;"><span>EDC:</span><span>Rp ${revenueByMethod.edc.toLocaleString('id-ID')}</span></div>
            <div style="display:flex; justify-content:space-between;"><span>GoFood:</span><span>Rp ${revenueByMethod.gofood.toLocaleString('id-ID')}</span></div>
            <div style="display:flex; justify-content:space-between;"><span>GrabFood:</span><span>Rp ${revenueByMethod.grab.toLocaleString('id-ID')}</span></div>
            <p style="margin:5px 0;">--------------------------------</p>
            <div style="display:flex; justify-content:space-between; font-weight:bold; font-size:14px;">
                <span>TOTAL PENDAPATAN</span>
                <span>Rp ${totalRevenue.toLocaleString('id-ID')}</span>
            </div>
            <p style="margin:5px 0;">--------------------------------</p>
            <p style="font-size:10px;">Dicetak: ${now.toLocaleString('id-ID')}</p>
        </div>`;

    const printArea = document.getElementById('print-area');
    if (printArea) {
        printArea.innerHTML = mutationHtml;
        setTimeout(() => window.print(), 300);
    }
},

            async downloadReport(type) {
                const data = this.getShiftData();
                if (!data) return this.showToast('Shift belum dimulai', 'error');

                const { shiftStart, revenueByMethod, totalRevenue, aggregatedItems } = data;
                const dateStr = shiftStart.toLocaleString('id-ID').replace(/,/g, '');
                const tsTag = new Date().toISOString().slice(0, 10);

                if (type === 'excel') {
                    let csv = `\uFEFFTanggal,${dateStr}\nNama Toko,${String(this.state.storeName || 'NUSAPOS').replace(/,/g, ' ')}\nNama Cabang,${String(this.state.currentBranch || 'Pusat').replace(/,/g, ' ')}\nModal Awal,${this.state.shift.startCash || 0}\n\nRINGKASAN METODE PEMBAYARAN\nMetode,Total (Rp)\nTunai,${revenueByMethod.cash}\nQRIS,${revenueByMethod.qris}\nTransfer,${revenueByMethod.transfer}\nEDC,${revenueByMethod.edc}\nGoFood,${revenueByMethod.gofood}\nGrabFood,${revenueByMethod.grab}\nTOTAL PENDAPATAN,${totalRevenue}\n\nRINCIAN ITEM TERJUAL\nNo,Nama Produk,Jumlah (Qty),Total (Rp)\n`;
                    aggregatedItems.forEach((i, idx) => {
                        const safeName = String(i.name || 'Produk').replace(/,/g, ' ');
                        csv += `${idx + 1},${safeName},${i.qty},${i.total}\n`;
                    });
                    if (aggregatedItems.length === 0) {
                        csv += `-,Belum ada item terjual,0,0\n`;
                    }

                    try {
                        const res = await exportDeviceFile({
                            filename: `Laporan_Shift_${tsTag}_${Date.now()}.csv`,
                            mimeType: 'text/csv;charset=utf-8;',
                            textContent: csv,
                            dialogTitle: 'Simpan / Bagikan Laporan Shift (Excel CSV)',
                        });
                        this.showToast(res?.message || 'Laporan Shift Excel berhasil disimpan', 'success');
                    } catch (err) {
                        this.showToast(err?.message || 'Gagal menyimpan Laporan Shift Excel', 'error');
                    }
                } else if (type === 'pdf') {
                    if (!window.jspdf) return this.showToast('Library PDF gagal dimuat', 'error');

                    const { jsPDF } = window.jspdf;
                    const doc = new jsPDF();

                    doc.setFontSize(14);
                    doc.text(`LAPORAN SHIFT LENGKAP`, 14, 15);
                    doc.setFontSize(10);
                    doc.text(`Toko: ${this.state.storeName || 'NUSAPOS'}  |  Cabang: ${this.state.currentBranch || 'Pusat'}`, 14, 22);
                    doc.text(`Mulai Shift: ${dateStr}  |  Modal Awal: Rp ${Number(this.state.shift.startCash || 0).toLocaleString('id-ID')}`, 14, 28);

                    doc.autoTable({
                        head: [['Metode Pembayaran', 'Total (Rp)']],
                        body: [
                            ['Tunai', `Rp ${revenueByMethod.cash.toLocaleString('id-ID')}`],
                            ['QRIS', `Rp ${revenueByMethod.qris.toLocaleString('id-ID')}`],
                            ['Transfer', `Rp ${revenueByMethod.transfer.toLocaleString('id-ID')}`],
                            ['EDC', `Rp ${revenueByMethod.edc.toLocaleString('id-ID')}`],
                            ['GoFood', `Rp ${revenueByMethod.gofood.toLocaleString('id-ID')}`],
                            ['GrabFood', `Rp ${revenueByMethod.grab.toLocaleString('id-ID')}`],
                            ['TOTAL PENDAPATAN', `Rp ${totalRevenue.toLocaleString('id-ID')}`],
                        ],
                        startY: 34,
                        theme: 'grid',
                        styles: { fontSize: 9 },
                        headStyles: { fillColor: [37, 99, 235] },
                    });

                    const itemsStartY = (doc.lastAutoTable && doc.lastAutoTable.finalY ? doc.lastAutoTable.finalY : 90) + 10;
                    doc.setFontSize(11);
                    doc.text('Rincian Item Terjual', 14, itemsStartY);

                    const itemRows = aggregatedItems.length > 0
                        ? aggregatedItems.map((i, idx) => [
                              String(idx + 1),
                              i.name,
                              `${i.qty} pcs`,
                              `Rp ${Number(i.total || 0).toLocaleString('id-ID')}`,
                          ])
                        : [['-', 'Belum ada item terjual pada shift ini', '-', '-']];

                    doc.autoTable({
                        head: [['No', 'Nama Produk', 'Qty Terjual', 'Total']],
                        body: itemRows,
                        startY: itemsStartY + 4,
                        theme: 'grid',
                        styles: { fontSize: 9 },
                        headStyles: { fillColor: [16, 185, 129] },
                    });

                    try {
                        const res = await saveJsPdfDocument(
                            doc,
                            `Laporan_Shift_${tsTag}_${Date.now()}.pdf`,
                            'Simpan / Bagikan Laporan Shift (PDF)'
                        );
                        this.showToast(res?.message || 'Laporan Shift PDF berhasil disimpan', 'success');
                    } catch (err) {
                        this.showToast(err?.message || 'Gagal menyimpan Laporan Shift PDF', 'error');
                    }
                }
            },
            
            requestBranchChange() { 
                this.state.adminAction = 'change_branch'; 
                document.getElementById('modal-admin').classList.remove('hidden'); 
                document.getElementById('admin-pin').value = ''; 
            },
            
            adminNumpad(val) { 
                const input = document.getElementById('admin-pin'); 
                val === 'clr' ? input.value = '' : input.value += val; 
            },
            
            async verifyAdmin() {
                const pin = document.getElementById('admin-pin').value;
                if (!pin || pin.length < 4) return this.showToast('PIN minimal 4 digit', 'error');
                
                const submitBtn = document.getElementById('btn-verify-admin') || document.querySelector('#modal-admin button[onclick*="verifyAdmin"]');
                const originalHTML = submitBtn.innerHTML;
                submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; 
                submitBtn.disabled = true;
                
                try {
                    let verifiedOffline = false;
                    const deviceId = getDeviceId();
                    purgeLegacyPlaintext();

                    if (API_URL && navigator.onLine) {
                        try {
                            const response = await fetchWithTimeout(API_URL, { 
                                method: 'POST',
                                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                                body: JSON.stringify({ 
                                    action: 'verifyPin', 
                                    payload: { 
                                        pin: pin, 
                                        branch: this.state.currentBranch,
                                        deviceId: deviceId
                                    } 
                                }) 
                            }, 8000);
                            const result = await parseAppsScriptResponse(response);
                            
                            if (result.success) {
                                this.state.isAdminOfflineMode = false;
                                if (result.data && result.data.sessionToken) {
                                    tokenStore.setToken('admin', {
                                        token: result.data.sessionToken,
                                        expiresAt: Number(result.data.expiresAt || (Date.now() + 60 * 60 * 1000)),
                                        deviceId
                                    });
                                }
                                if (
                                    result.data &&
                                    result.data.offlineVerifier &&
                                    typeof authClient.isValidOfflineVerifierRecord === 'function' &&
                                    authClient.isValidOfflineVerifierRecord(result.data.offlineVerifier)
                                ) {
                                    await db.put('settings', {
                                        key: 'admin_pin_verifier',
                                        value: {
                                            ...result.data.offlineVerifier,
                                            updatedAt: Date.now()
                                        }
                                    });
                                }
                                await clearOfflineLockStatus('admin');
                                document.getElementById('modal-admin').classList.add('hidden');
                                document.getElementById('admin-pin').value = '';
                                if (this.state.adminAction === 'change_branch') {
                                    this._hasVerifiedAdminPin = true;
                                    document.getElementById('modal-branch').classList.remove('hidden');
                                    this.loadBranchList();
                                } else if (this.state.adminAction === 'admin_access') {
                                    this.showAdminMode();
                                }
                                this.showToast(result.message || 'PIN Valid', 'success');
                                return;
                            } else if (!result.isNetworkOrGatewayError && result.code !== 'NETWORK_ERROR') {
                                this.showToast(result.message || 'PIN Salah', 'error'); 
                                document.getElementById('admin-pin').value = '';
                                return;
                            } else {
                                verifiedOffline = true;
                            }
                        } catch (netErr) {
                            console.warn('Verifikasi PIN jarak jauh fallback ke lokal:', netErr?.message || netErr);
                            verifiedOffline = true;
                        }
                    } else {
                        verifiedOffline = true;
                    }

                    if (verifiedOffline) {
                        const adminLock = await checkOfflineLockStatus('admin');
                        if (adminLock.blocked) {
                            this.showToast(`Terlalu banyak percobaan PIN offline. Coba lagi dalam ${adminLock.retryAfterSec} detik.`, 'error');
                            document.getElementById('admin-pin').value = '';
                            return;
                        }

                        // Offline / standalone fallback aman: cek verifier lokal terikat perangkat,
                        // lalu fallback ke verifier PBKDF2 portabel (`workspace_admin_pin_verifier`) untuk perangkat baru hasil restore Google Drive.
                        const STANDALONE_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
                        const [verifierEntry, wsVerifierEntry, onbEntry, googleAccountsEntry] = await Promise.all([
                            db.get('settings', 'admin_pin_verifier'),
                            db.get('settings', 'workspace_admin_pin_verifier'),
                            db.get('settings', 'nusapos_workspace_onboarding_v1'),
                            db.get('settings', 'nusapos_google_accounts_v1'),
                        ]);
                        const verifier = verifierEntry && verifierEntry.value ? verifierEntry.value : null;
                        const wsVerifier = wsVerifierEntry && wsVerifierEntry.value ? wsVerifierEntry.value : null;

                        if (typeof authClient.verifyOfflineVerifier !== 'function') {
                            this.showToast('Perangkat belum siap melakukan verifikasi Admin lokal.', 'warning');
                            document.getElementById('admin-pin').value = '';
                            return;
                        }

                        const expectedDomain = typeof authClient.buildAdminOfflineDomain === 'function'
                            ? authClient.buildAdminOfflineDomain(deviceId)
                            : `offline:admin:${deviceId}`;

                        let check = verifier
                            ? await authClient.verifyOfflineVerifier(pin, verifier, expectedDomain)
                            : { ok: false, reason: 'MISSING' };

                        const ownerEmail =
                            onbEntry?.value?.googleEmail ||
                            (Array.isArray(googleAccountsEntry?.value)
                                ? googleAccountsEntry.value.find((a) => a && a.role === 'admin')?.email
                                : null) ||
                            null;

                        // 1. Jika verifier lokal belum ada / mismatch (misal baru restore Google Drive di Device 2),
                        //    verifikasi memakai workspace_admin_pin_verifier (PBKDF2-SHA256) lalu simpan verifier lokal perangkat ini.
                        if (
                            !check.ok &&
                            (check.reason === 'MISSING' || check.reason === 'DOMAIN_MISMATCH') &&
                            wsVerifier &&
                            typeof wsVerifier.domain === 'string' &&
                            wsVerifier.domain.startsWith('workspace:admin:')
                        ) {
                            const wsCheck = await authClient.verifyOfflineVerifier(pin, wsVerifier, wsVerifier.domain);
                            if (wsCheck.ok) {
                                if (typeof authClient.deriveOfflineVerifier === 'function') {
                                    const nowMs = Date.now();
                                    const localDerived = await authClient.deriveOfflineVerifier(
                                        pin,
                                        expectedDomain,
                                        STANDALONE_TTL_MS,
                                        nowMs
                                    );
                                    await db.put('settings', {
                                        key: 'admin_pin_verifier',
                                        value: { ...localDerived, updatedAt: nowMs },
                                    });
                                }
                                check = { ok: true };
                            } else {
                                check = wsCheck;
                            }
                        }

                        // 2. Kompatibilitas mundur: jika backup lama dari Device 1 belum menyimpan workspace_admin_pin_verifier,
                        //    dan Device 2 sudah terautentikasi sebagai Admin Google di mode standalone (!API_URL),
                        //    izinkan inisialisasi verifier lokal + portabel dengan PIN valid (4-8 digit, bukan PIN lemah).
                        const hasVerifiedGoogleAdmin =
                            !API_URL &&
                            (Boolean(onbEntry?.value?.completed && onbEntry?.value?.googleEmail) ||
                                (Array.isArray(googleAccountsEntry?.value) &&
                                    googleAccountsEntry.value.some((a) => a && a.role === 'admin' && a.active !== false)));

                        if (!check.ok && !verifier && !wsVerifier && hasVerifiedGoogleAdmin) {
                            const cleanPin = String(pin || '').trim();
                            const isWeak =
                                authClient.WEAK_CREDENTIAL_SET && typeof authClient.WEAK_CREDENTIAL_SET.has === 'function'
                                    ? authClient.WEAK_CREDENTIAL_SET.has(cleanPin)
                                    : false;
                            if (!/^\d{4,8}$/.test(cleanPin) || isWeak) {
                                this.showToast('PIN Admin harus 4–8 digit angka (bukan PIN lemah seperti 1234/0000).', 'error');
                                document.getElementById('admin-pin').value = '';
                                return;
                            }
                            if (typeof authClient.deriveOfflineVerifier === 'function') {
                                const nowMs = Date.now();
                                const wsDomain = typeof authClient.buildWorkspaceAdminDomain === 'function'
                                    ? authClient.buildWorkspaceAdminDomain(ownerEmail)
                                    : `workspace:admin:${String(ownerEmail || 'default').trim().toLowerCase()}`;
                                const [localDerived, wsDerived] = await Promise.all([
                                    authClient.deriveOfflineVerifier(cleanPin, expectedDomain, STANDALONE_TTL_MS, nowMs),
                                    authClient.deriveOfflineVerifier(cleanPin, wsDomain, STANDALONE_TTL_MS, nowMs),
                                ]);
                                await db.put('settings', {
                                    key: 'admin_pin_verifier',
                                    value: { ...localDerived, updatedAt: nowMs },
                                });
                                await db.put('settings', {
                                    key: 'workspace_admin_pin_verifier',
                                    value: { ...wsDerived, updatedAt: nowMs },
                                });
                                if (this.isDeviceOnline() && typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                    googleDriveBridge.scheduleDriveSync();
                                }
                                check = { ok: true };
                            }
                        }

                        if (!check.ok && !verifier && !wsVerifier) {
                            this.showToast('Perangkat belum pernah verifikasi Admin saat online. Hubungkan internet untuk verifikasi pertama kali.', 'warning');
                            document.getElementById('admin-pin').value = '';
                            return;
                        }

                        if (check.ok) {
                            // Upgrade otomatis backup Device 1 lama agar menyertakan workspace_admin_pin_verifier untuk perangkat lain
                            if (!wsVerifier && !API_URL && typeof authClient.deriveOfflineVerifier === 'function') {
                                try {
                                    const nowMs = Date.now();
                                    const wsDomain = typeof authClient.buildWorkspaceAdminDomain === 'function'
                                        ? authClient.buildWorkspaceAdminDomain(ownerEmail)
                                        : `workspace:admin:${String(ownerEmail || 'default').trim().toLowerCase()}`;
                                    const wsDerived = await authClient.deriveOfflineVerifier(
                                        String(pin || '').trim(),
                                        wsDomain,
                                        STANDALONE_TTL_MS,
                                        nowMs
                                    );
                                    await db.put('settings', {
                                        key: 'workspace_admin_pin_verifier',
                                        value: { ...wsDerived, updatedAt: nowMs },
                                    });
                                    if (this.isDeviceOnline() && typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                        googleDriveBridge.scheduleDriveSync();
                                    }
                                } catch {}
                            }
                            await clearOfflineLockStatus('admin');
                            // Mode Admin offline bersifat lokal saja — tidak menerbitkan atau memakai token sesi server
                            tokenStore.clearToken('admin');
                            this.state.isAdminOfflineMode = true;
                            document.getElementById('modal-admin').classList.add('hidden');
                            document.getElementById('admin-pin').value = '';
                            if (this.state.adminAction === 'change_branch') {
                                this._hasVerifiedAdminPin = true;
                                document.getElementById('modal-branch').classList.remove('hidden');
                                this.loadBranchList();
                            } else if (this.state.adminAction === 'admin_access') {
                                this.showAdminMode();
                            }
                            this.showToast('PIN Valid (Mode Lokal)', 'success');
                        } else if (check.reason === 'EXPIRED') {
                            this.showToast('Verifikasi Admin offline sudah kedaluwarsa (maks 24 jam). Hubungkan internet untuk verifikasi ulang.', 'warning');
                            document.getElementById('admin-pin').value = '';
                        } else if (check.reason === 'DOMAIN_MISMATCH' || check.reason === 'INVALID_FORMAT' || check.reason === 'MISSING') {
                            this.showToast('Verifier Admin offline perlu diperbarui secara online. Hubungkan internet untuk verifikasi ulang.', 'warning');
                            document.getElementById('admin-pin').value = '';
                        } else {
                            await recordOfflineLockFailure('admin');
                            this.showToast('PIN Salah', 'error'); 
                            document.getElementById('admin-pin').value = '';
                        }
                    }
                } catch (e) {
                    console.warn('Admin verification error:', e?.message || e); 
                    this.showToast('Gagal verifikasi PIN', 'error');
                } finally {
                    submitBtn.innerHTML = originalHTML; 
                    submitBtn.disabled = false;
                }
            },
            
            loadBranchList() {
                const container = document.getElementById('branch-list-container');
                if (!container) return;
                container.innerHTML = '';
                const activeBranchId = this.getActiveBranchId();
                const activeStores = (this.state.stores || []).filter(s => s && s.active !== false);
                activeStores.forEach(store => {
                    const storeBranchId = store.branch_id || store.id;
                    const isCurrent = storeBranchId === activeBranchId || store.name === this.state.currentBranch;
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = `w-full p-4 text-left border rounded-xl transition-colors flex justify-between items-center group ${isCurrent ? 'bg-blue-50 border-blue-400' : 'border-gray-200 hover:bg-blue-50 hover:border-blue-200'}`;
                    button.innerHTML = `
                        <div class="flex items-center gap-2.5">
                            <span class="font-bold ${isCurrent ? 'text-blue-700' : 'text-gray-700 group-hover:text-blue-700'}">${this.escapeHtml(store.name)}</span>
                            ${isCurrent ? '<span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-blue-600 text-white">Aktif</span>' : ''}
                        </div>
                        <i class="fa-solid fa-store ${isCurrent ? 'text-blue-600' : 'text-gray-300 group-hover:text-blue-400'}"></i>`;
                    button.onclick = () => this.selectBranch(storeBranchId, store.name);
                    container.appendChild(button);
                });
            },
            
            openStartShiftModal() { 
                document.getElementById('input-start-cash').value = ''; 
                document.getElementById('modal-start-shift').classList.remove('hidden'); 
                setTimeout(() => document.getElementById('input-start-cash').focus(), 100); 
            },
            
            async confirmStartShift() {
                const cashVal = document.getElementById('input-start-cash').value; 
                const startCash = parseInt(cashVal) || 0;
                const activeBranchId = this.getActiveBranchId();
                
                this.state.shift = { 
                    id: this.generateId('SHIFT'),
                    startTime: new Date().toISOString(), 
                    startCash: startCash, 
                    endTime: null, 
                    endCash: 0, 
                    branch: this.state.currentBranch,
                    branch_id: activeBranchId,
                    storeId: activeBranchId,
                    terminalId: this.state.terminalId || 'K01',
                    cashier: this.state.cashierName || 'Kasir'
                };
                
                await this.saveShiftToDB(this.state.shift);
                broadcastStateChange('shift_started', { terminalId: this.state.shift.terminalId });
                if (this.isDeviceOnline() && !API_URL && typeof googleDriveBridge.scheduleDriveSync === 'function') {
                    googleDriveBridge.scheduleDriveSync();
                }
                
                document.getElementById('modal-start-shift').classList.add('hidden');
                this.renderShiftUI(); 
                this.renderHistory(); 
                this.showToast('Shift Dimulai', 'success');
            },

            openEndShiftModal() { 
                document.getElementById('end-shift-cash').value = ''; 
                document.getElementById('modal-end-shift').classList.remove('hidden'); 
                document.getElementById('end-shift-cash').focus(); 
            },
            
            confirmEndShift() {
                const cash = document.getElementById('end-shift-cash').value;
                if (cash !== null && cash !== "") { 
                    this.endShift(parseInt(cash)); 
                    document.getElementById('modal-end-shift').classList.add('hidden'); 
                }
            },
            
            async endShift(endCash) { 
                this.state.shift.endTime = new Date().toISOString(); 
                this.state.shift.endCash = endCash; 
                
                // Update in IndexedDB
                await this.saveShiftToDB(this.state.shift);
                if (this.isDeviceOnline() && !API_URL && typeof googleDriveBridge.scheduleDriveSync === 'function') {
                    googleDriveBridge.scheduleDriveSync();
                }
                
                this.state.shift = null; 
                this.renderShiftUI(); 
                this.showToast('Shift Berakhir', 'success'); 
            },
            
            renderShiftUI() {
                const contentArea = document.getElementById('shift-content-area'); 
                const headerDate = document.getElementById('shift-header-date'); 
                const branchDisplay = document.getElementById('current-branch-name');
                
                const now = new Date(); 
                headerDate.innerText = now.toLocaleDateString('id-ID', { 
                    weekday: 'long', 
                    year: 'numeric', 
                    month: 'long', 
                    day: 'numeric' 
                }); 
                
                branchDisplay.innerText = this.state.currentBranch;
                const isActive = this.state.shift && !this.state.shift.endTime;
                
                if (!isActive) {
                    contentArea.innerHTML = `
                        <div class="min-h-full flex flex-col items-center justify-center py-6 px-4 text-center">
                            <div class="w-16 h-16 md:w-24 md:h-24 bg-gray-100 rounded-full flex items-center justify-center mb-3 md:mb-6">
                                <i class="fa-solid fa-shop text-2xl md:text-4xl text-gray-400"></i>
                            </div>
                            <h3 class="text-lg md:text-xl font-bold text-gray-800 mb-2">Shift Belum Dimulai</h3>
                            <p class="text-sm md:text-base text-gray-500 mb-5 md:mb-8 max-w-sm">Mulai shift baru untuk mencatat transaksi dan memantau pendapatan hari ini.</p>
                            <button onclick="app.openStartShiftModal()" class="px-8 py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 shadow-lg shadow-blue-200 transition-transform active:scale-95">Mulai Shift</button>
                        </div>`;
                } else {
                    const shiftStart = new Date(this.state.shift.startTime);
                    const shiftTx = this.state.transactions.filter(t => new Date(t.date) >= shiftStart && t.status === 'completed');
                    const revenueByMethod = { cash: 0, qris: 0, transfer: 0, edc: 0, gofood: 0, grab: 0 };
                    let totalRevenue = 0;
                    
                    shiftTx.forEach(t => { 
                        totalRevenue += t.total; 
                        const m = t.method.toLowerCase().includes('grab') ? 'grab' : (t.method.toLowerCase().includes('go') ? 'gofood' : t.method); 
                        if(revenueByMethod[m] !== undefined) revenueByMethod[m] += t.total; 
                        else if(m === 'tunai') revenueByMethod.cash += t.total; 
                    });
                    
                    contentArea.innerHTML = `
                        <div class="space-y-6">
                            <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div class="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-4">
                                    <div class="w-12 h-12 rounded-xl bg-blue-50 flex items-center justify-center text-blue-600">
                                        <i class="fa-solid fa-clock text-xl"></i>
                                    </div>
                                    <div>
                                        <p class="text-xs text-gray-500 font-bold uppercase">Waktu Mulai</p>
                                        <p class="font-bold text-gray-800">${shiftStart.toLocaleTimeString('id-ID', {hour:'2-digit', minute:'2-digit'})}</p>
                                    </div>
                                </div>
                                <div class="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-4">
                                    <div class="w-12 h-12 rounded-xl bg-green-50 flex items-center justify-center text-green-600">
                                        <i class="fa-solid fa-wallet text-xl"></i>
                                    </div>
                                    <div>
                                        <p class="text-xs text-gray-500 font-bold uppercase">Modal Awal</p>
                                        <p class="font-bold text-gray-800">Rp ${this.state.shift.startCash.toLocaleString()}</p>
                                    </div>
                                </div>
                                <div class="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-4">
                                    <div class="w-12 h-12 rounded-xl bg-purple-50 flex items-center justify-center text-purple-600">
                                        <i class="fa-solid fa-chart-line text-xl"></i>
                                    </div>
                                    <div>
                                        <p class="text-xs text-gray-500 font-bold uppercase">Total Pendapatan</p>
                                        <p class="font-bold text-gray-800 text-lg">Rp ${totalRevenue.toLocaleString()}</p>
                                    </div>
                                </div>
                            </div>
                            <div class="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
                                <div class="px-6 py-4 border-b border-gray-100 bg-gray-50">
                                    <h3 class="font-bold text-gray-700">Rincian Pendapatan</h3>
                                </div>
                                <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 divide-y md:divide-y-0 md:divide-x divide-gray-100">
                                    ${this._renderStatItem('Tunai', revenueByMethod.cash)}
                                    ${this._renderStatItem('QRIS', revenueByMethod.qris)}
                                    ${this._renderStatItem('Transfer', revenueByMethod.transfer)}
                                    ${this._renderStatItem('EDC', revenueByMethod.edc)}
                                    ${this._renderStatItem('GoFood', revenueByMethod.gofood)}
                                    ${this._renderStatItem('GrabFood', revenueByMethod.grab)}
                                </div>
                            </div>
                            <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <button onclick="app.printMutation()" class="py-4 bg-white border border-gray-200 rounded-xl flex items-center justify-center gap-3 hover:bg-gray-50 shadow-sm transition">
                                    <i class="fa-solid fa-print text-gray-600"></i>
                                    <span class="font-bold text-gray-700">Cetak Mutasi</span>
                                </button>
                                <div class="flex gap-2">
                                    <button onclick="app.downloadReport('excel')" class="flex-1 py-4 bg-green-50 border border-green-100 rounded-xl flex flex-col items-center justify-center gap-1 hover:bg-green-100 transition">
                                        <i class="fa-solid fa-file-excel text-green-600"></i>
                                        <span class="text-xs font-bold text-green-700">Excel</span>
                                    </button>
                                    <button onclick="app.downloadReport('pdf')" class="flex-1 py-4 bg-red-50 border border-red-100 rounded-xl flex flex-col items-center justify-center gap-1 hover:bg-red-100 transition">
                                        <i class="fa-solid fa-file-pdf text-red-600"></i>
                                        <span class="text-xs font-bold text-red-700">PDF</span>
                                    </button>
                                </div>
                                <button onclick="app.openEndShiftModal()" class="py-4 bg-red-600 text-white rounded-xl flex items-center justify-center gap-3 hover:bg-red-700 shadow-lg shadow-red-200 transition">
                                    <i class="fa-solid fa-power-off"></i>
                                    <span class="font-bold">Akhiri Shift</span>
                                </button>
                            </div>
                        </div>`;
                }
            },


            _renderStatItem(label, amount) { 
                return `<div class="p-4 text-center"><p class="text-xs text-gray-400 font-bold uppercase mb-1">${label}</p><p class="font-bold text-gray-800">Rp ${amount.toLocaleString()}</p></div>`; 
            },

	    // ==========================================
            // LOGIKA BARU: TOAST, LOADING & MAINTENANCE
            // ==========================================

           // Cari showToast dan GANTI TOTAL dengan ini:
showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if(!container) return;

    // --- LOGIKA BARU: Batasi maksimal 3 notifikasi ---
    // Jika lebih dari 3, hapus yang paling lama (paling atas)
    while (container.children.length >= 3) {
        container.removeChild(container.firstChild);
    }
    // --------------------------------------------------

    const toast = document.createElement('div');
    
    let iconClass = 'fa-circle-info text-blue-400'; 
    let title = 'Informasi';
    
    if (type === 'error') { 
        iconClass = 'fa-circle-xmark text-red-400'; title = 'Error'; 
    } else if (type === 'warning') { 
        iconClass = 'fa-triangle-exclamation text-yellow-400'; title = 'Peringatan'; 
    } else if (type === 'success') { 
        iconClass = 'fa-circle-check text-emerald-400'; title = 'Berhasil'; 
    }

    toast.className = `toast-glass-dark p-4 rounded-2xl flex items-center gap-3 w-full toast-enter pointer-events-auto transform transition-all duration-300 relative overflow-hidden mb-3 hover:scale-[1.02]`;
    
    toast.innerHTML = `
        <div class="shrink-0 w-10 h-10 rounded-full bg-white/10 flex items-center justify-center text-xl shadow-inner border border-white/5">
            <i class="fa-solid ${iconClass}"></i>
        </div>
        
        <div class="flex-1 min-w-0">
            <h5 class="text-sm font-bold text-white leading-tight tracking-wide">${title}</h5>
            <p class="text-xs font-medium text-gray-300 mt-0.5 leading-snug break-words">${message}</p>
        </div>
        
        <button onclick="this.parentElement.remove()" class="text-white/40 hover:text-white absolute top-2 right-2 transition-colors">
            <i class="fa-solid fa-xmark text-xs"></i>
        </button>
    `;
    
    container.appendChild(toast);
    
    setTimeout(() => {
        if (toast && toast.parentElement) {
            toast.style.opacity = '0';
            toast.style.transform = 'translateX(100%)'; 
            setTimeout(() => toast.remove(), 300);
        }
    }, 3000); // Durasi dikurangi jadi 3 detik agar lebih cepat hilang
},

            // 2. Loading Overlay Modern
            setLoading(isLoading, text = "Memproses...") {
                const el = document.getElementById('loading-overlay');
                if (el) {
                    const textEl = document.getElementById('loading-text');
                    if(textEl) textEl.innerText = text;

                    if(isLoading) {
                        el.classList.remove('hidden');
                        el.classList.add('flex');
                    } else {
                        el.classList.add('hidden');
                        el.classList.remove('flex');
                    }
                }
            },

            // 3. Logika Modal Maintenance (Reset)
            resetDatabaseTotal() {
                // Buka Modal
                const modal = document.getElementById('maintenance-modal');
                if(modal) {
                    modal.classList.remove('hidden');
                    modal.classList.add('flex');
                    
                    // Reset Input State
                    const input = document.getElementById('confirm-input');
                    const btn = document.getElementById('btn-execute-reset');
                    if(input) { input.value = ''; input.focus(); }
                    if(btn) { btn.disabled = true; btn.classList.add('opacity-50', 'cursor-not-allowed'); }
                }
            },

            closeMaintenanceModal() {
                const modal = document.getElementById('maintenance-modal');
                if(modal) {
                    modal.classList.add('hidden');
                    modal.classList.remove('flex');
                }
            },

            checkMaintenanceInput(val) {
                const btn = document.getElementById('btn-execute-reset');
                if(btn) {
                    if(val.toUpperCase() === 'RESET') {
                        btn.disabled = false;
                        btn.classList.remove('opacity-50', 'cursor-not-allowed');
                    } else {
                        btn.disabled = true;
                        btn.classList.add('opacity-50', 'cursor-not-allowed');
                    }
                }
            },

            async executeMaintenance() {
                const includeMaster = Boolean(document.getElementById('reset-include-master')?.checked);
                this.closeMaintenanceModal();

                return await withExclusiveLock(async () => {
                    this.setLoading(true, "MENGHAPUS DATA LOKAL...");
                    try {
                        this.state.transactions = [];
                        this.state.cart = [];
                        this.state.bills = [];
                        this.state.currentShift = null;

                        await db.clear('transactions');
                        await db.clear('bills');
                        await db.clear('cart');
                        await db.clear('pending_uploads');
                        await db.clear('shift');
                        await db.clear('stock_ledger');

                        if (includeMaster) {
                            this.state.products = [];
                            this.state.customers = [];
                            this.state.vouchers = [];
                            this.state.branchInventory = {};
                            await db.clear('products');
                            await db.clear('customers');
                            await db.clear('vouchers');
                            await db.clear('branch_inventory');
                        }

                        this.state.lastSyncTimestamps.transactions = 0;
                        await this.saveToIndexedDB();
                        broadcastStateChange('database_reset');

                        this.showToast(
                            includeMaster
                                ? 'Data transaksi & master produk berhasil dikosongkan!'
                                : 'Riwayat transaksi & shift berhasil dikosongkan!',
                            'success'
                        );
                        if (this.renderHistory) this.renderHistory();
                        if (this.filterProducts) this.filterProducts();
                        this.switchAdminTab('storage');
                    } catch (error) {
                        this.showToast('Gagal Reset: ' + error.message, 'error');
                    } finally {
                        this.setLoading(false);
                    }
                });
            },
           
            setGuideSubTab(subTab) {
                this.state.guideActiveSubTab = subTab || 'kasir';
                const container = document.getElementById('admin-content-area');
                if (container && this.state.activeAdminTab === 'guide') {
                    const toggleBtn = `<button onclick="app.toggleAdminSidebar()" aria-label="Buka Menu Admin" class="md:hidden fixed top-4 left-4 z-10 w-10 h-10 bg-white rounded-full shadow-lg flex items-center justify-center text-gray-600 border border-gray-200"><i class="fa-solid fa-bars"></i></button>`;
                    container.innerHTML = toggleBtn;
                    this.renderAdminGuide(container);
                }
            },

            renderAdminGuide(container) {
                const activeSub = this.state.guideActiveSubTab || 'kasir';
                const guideTabs = [
                    {
                        id: 'kasir',
                        label: 'Kasir & Shift',
                        icon: 'fa-cash-register',
                        sections: [
                            {
                                title: '1. Membuka & Menutup Shift Kasir',
                                badge: 'Wajib Sebelum Jualan',
                                steps: [
                                    'Masuk ke menu <b>Shift</b> di layar kasir lalu klik tombol <b>Mulai Shift</b>.',
                                    'Masukkan jumlah modal awal uang tunai di laci kasir, lalu simpan.',
                                    'Saat toko tutup, buka menu <b>Shift</b> kembali lalu klik <b>Akhiri Shift</b> untuk menghitung total uang laci dan mencetak laporan mutasi shift.',
                                ],
                            },
                            {
                                title: '2. Melayani Transaksi & Split Bill',
                                badge: 'Operasional Harian',
                                steps: [
                                    'Ketuk menu/produk yang dipesan pelanggan (atau scan barcode produk).',
                                    'Ketuk item di keranjang sebelah kanan bila ingin mengubah jumlah, memberi catatan, atau memakai voucher diskon.',
                                    'Jika pelanggan ingin membayar terpisah dalam satu meja, aktifkan tombol <b>Split Bill</b>, centang item yang dibayar lebih dulu, lalu klik <b>Bayar</b>.',
                                    'Pilih metode pembayaran (Tunai, QRIS, Transfer, atau lainnya), lalu selesaikan transaksi.',
                                ],
                            },
                            {
                                title: '3. Pembatalan Transaksi (Approval Batal)',
                                badge: 'Keamanan Kasir',
                                steps: [
                                    'Kasir dapat mengajukan pembatalan transaksi dari riwayat transaksi.',
                                    'Admin menyetujui pembatalan lewat tab <b>Approval Batal</b>. Stok produk akan otomatis dikembalikan ke cabang transaksi tersebut tanpa terhitung ganda.',
                                ],
                            },
                        ],
                    },
                    {
                        id: 'produk',
                        label: 'Produk, Barcode & Bahan',
                        icon: 'fa-box-open',
                        sections: [
                            {
                                title: '1. Kelola Produk & Import Excel (.xlsx)',
                                badge: 'Inventori Produk',
                                steps: [
                                    'Buka tab <b>Inventori Produk</b> untuk menambah menu satu per satu atau mengubah stok &amp; harga.',
                                    'Untuk input banyak produk sekaligus, klik <b>Template</b> untuk mengunduh file Excel (<code>.xlsx</code>) dengan kolom: <code>Nama, Deskripsi, Barcode, Kategori, Harga, Stok, Cabang</code>.',
                                    'Isi file Excel tersebut lalu klik <b>Import</b> agar seluruh produk langsung masuk ke database.',
                                ],
                            },
                            {
                                title: '2. Deskripsi Menu & Cetak Label Barcode 58mm',
                                badge: 'Label & Thermal',
                                steps: [
                                    'Klik ikon <b>Printer Ungu</b> pada produk untuk membuka pratinjau label barcode.',
                                    'Anda dapat mengisi kolom <b>Deskripsi</b> langsung di modal label—perubahan akan tersimpan otomatis dan ikut muncul di label.',
                                    'Urutan tampilan label: <b>Nama Toko &rarr; Nama Menu &rarr; Deskripsi &rarr; Harga &rarr; Barcode</b>.',
                                ],
                            },
                            {
                                title: '3. Database Bahan Baku, Resep & HPP',
                                badge: 'Bahan & HPP',
                                steps: [
                                    'Masukkan seluruh bahan baku beserta harga beli kemasan dan konversi satuan pakai di menu <b>Bahan &amp; HPP &rarr; Database Bahan</b>.',
                                    'Susun komposisi menu di <b>Resep &amp; HPP</b>. Saat disimpan, HPP otomatis dihitung dan menu dapat langsung tampil di <b>Inventori Produk</b> kasir.',
                                    'Pantau bahan baku yang menipis atau habis langsung dari card <b>Stok Bahan Baku Menipis / Habis</b> di halaman <b>Dashboard</b>.',
                                ],
                            },
                        ],
                    },
                    {
                        id: 'cabang',
                        label: 'Multi-Cabang & Backup',
                        icon: 'fa-code-branch',
                        sections: [
                            {
                                title: '1. Mengelola Banyak Cabang & Tarik Data Cabang',
                                badge: 'Multi-Cabang',
                                steps: [
                                    'Atur daftar cabang dan akun login masing-masing kasir cabang di menu <b>Toko &amp; Akun</b>.',
                                    'Di menu <b>Database Bahan</b> atau <b>Resep &amp; HPP</b>, gunakan tombol <b>Tarik Cabang Lain</b> untuk menyalin data bahan/menu dari cabang lain (atau Master GENERAL), lalu klik <b>Simpan Data</b>.',
                                    'Gunakan tab <b>Pantau Cabang</b> untuk melihat omzet, shift aktif, dan stok seluruh cabang dari Google Drive secara terpusat.',
                                ],
                            },
                            {
                                title: '2. Sinkronisasi Lokal & Backup Google Drive',
                                badge: 'Offline-First',
                                steps: [
                                    'Setiap transaksi dan perubahan stok langsung tersimpan aman di perangkat (HP/Tablet) meskipun internet mati.',
                                    'Jika beberapa kasir dalam 1 cabang terhubung ke Wi-Fi / Hotspot yang sama, perubahan stok akan disinkronkan secara cepat antar perangkat.',
                                    'Saat online, aplikasi otomatis melakukan backup ke <b>Google Drive (NUSAPOS_Backups)</b> di latar belakang sehingga data siap dipulihkan kapan saja.',
                                ],
                            },
                        ],
                    },
                    {
                        id: 'printer',
                        label: 'Printer & Perangkat',
                        icon: 'fa-print',
                        sections: [
                            {
                                title: '1. Menghubungkan Printer Thermal Bluetooth 58mm',
                                badge: 'Bluetooth ESC/POS',
                                steps: [
                                    'Nyalakan printer thermal dan lakukan pairing Bluetooth terlebih dahulu melalui pengaturan HP/Tablet.',
                                    'Di aplikasi NusaPOS, klik indikator status / ikon Bluetooth di pojok kiri bawah, lalu pilih <b>Cari Printer</b> dan pilih nama printer Anda.',
                                    'Gunakan tombol <b>Format Struk</b> di sidebar Admin untuk mengatur logo, header, dan footer struk per cabang.',
                                ],
                            },
                            {
                                title: '2. Menjaga Performa & Penyimpanan Perangkat',
                                badge: 'Perawatan',
                                steps: [
                                    'Cek kapasitas penyimpanan lokal secara berkala di menu <b>Penyimpanan &amp; Backup</b>.',
                                    'Sebelum mengosongkan riwayat transaksi lama pada perangkat, pastikan backup Google Drive sudah berstatus hijau / terbaru.',
                                ],
                            },
                        ],
                    },
                ];

                const currentTab = guideTabs.find(t => t.id === activeSub) || guideTabs[0];

                container.innerHTML += `
                    <div class="max-w-5xl mx-auto space-y-6 mt-8 md:mt-0 pb-10">
                        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                            <div>
                                <h3 class="text-xl md:text-2xl font-bold text-slate-900">Panduan Penggunaan NusaPOS</h3>
                                <p class="text-xs text-slate-500 mt-0.5">Tata cara lengkap penggunaan aplikasi kasir, stok, multi-cabang, dan backup.</p>
                            </div>
                            <a href="https://instagram.com/nusapos.app" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 text-white text-xs font-bold shadow-sm hover:opacity-95 transition self-start sm:self-auto">
                                <i class="fa-brands fa-instagram text-sm"></i>
                                <span>Hubungi Developer: @nusapos.app</span>
                            </a>
                        </div>

                        <div class="bg-white border border-slate-200 rounded-2xl p-1.5 flex items-center gap-1.5 overflow-x-auto">
                            ${guideTabs.map(t => `
                                <button type="button" onclick="app.setGuideSubTab('${t.id}')" class="px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap inline-flex items-center gap-2 transition cursor-pointer ${t.id === currentTab.id ? 'bg-[#105BFF] text-white shadow-sm' : 'text-slate-600 hover:bg-slate-50'}">
                                    <i class="fa-solid ${t.icon}"></i>
                                    <span>${t.label}</span>
                                </button>
                            `).join('')}
                        </div>

                        <div class="space-y-4">
                            ${currentTab.sections.map(sec => `
                                <div class="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs">
                                    <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
                                        <h4 class="font-bold text-slate-900 text-sm sm:text-base">${sec.title}</h4>
                                        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 text-[#105BFF] border border-blue-100">${sec.badge}</span>
                                    </div>
                                    <ol class="list-decimal pl-5 space-y-2 text-xs sm:text-sm text-slate-600 leading-relaxed">
                                        ${sec.steps.map(step => `<li>${step}</li>`).join('')}
                                    </ol>
                                </div>
                            `).join('')}
                        </div>

                        <div class="bg-slate-900 text-white rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                            <div>
                                <p class="text-xs font-bold uppercase tracking-wider text-blue-300">Kontak Resmi Developer</p>
                                <h4 class="text-base font-bold mt-0.5">Butuh bantuan teknis, setup cabang, atau konsultasi?</h4>
                                <p class="text-xs text-slate-300 mt-1">Kirim pesan langsung melalui Instagram resmi NusaPOS.</p>
                            </div>
                            <a href="https://instagram.com/nusapos.app" target="_blank" rel="noopener noreferrer" class="px-4 py-2.5 rounded-xl bg-white text-slate-900 font-bold text-xs inline-flex items-center gap-2 hover:bg-blue-50 transition shrink-0 self-start sm:self-auto">
                                <i class="fa-brands fa-instagram text-pink-600 text-base"></i>
                                <span>@nusapos.app</span>
                            </a>
                        </div>
                    </div>
                `;
            },

	    // --- FITUR BUKU PANDUAN (MANUAL BOOK) ---
           // --- FITUR BUKU PANDUAN (LENGKAP) ---
            manualData: [
                {
                    id: 'shift',
                    title: '1. Manajemen Shift',
                    icon: 'fa-user-clock',
                    color: 'text-indigo-500 bg-indigo-50 border-indigo-100',
                    content: `
                        <div class="space-y-4">
                            <div class="bg-indigo-50 p-3 rounded-lg text-xs text-indigo-800 border border-indigo-200">
                                <i class="fa-solid fa-circle-exclamation mr-1"></i> <b>Penting:</b> Anda tidak bisa melakukan transaksi jika Shift belum dimulai.
                            </div>
                            <h4 class="font-bold text-gray-800 text-sm border-b pb-1">Cara Memulai:</h4>
                            <ol class="list-decimal pl-4 space-y-1 text-gray-600">
                                <li>Masuk ke menu <b>Shift</b> di navigasi bawah.</li>
                                <li>Klik tombol biru <b>"Mulai Shift"</b>.</li>
                                <li>Masukkan modal awal (uang kas di laci), lalu konfirmasi.</li>
                            </ol>
                            <h4 class="font-bold text-gray-800 text-sm border-b pb-1 mt-3">Mengakhiri Shift:</h4>
                            <p class="text-gray-600">Klik tombol merah <b>"Akhiri Shift"</b>. Masukkan total uang tunai di laci untuk menghitung selisih (jika ada). Laporan mutasi akan otomatis tercetak.</p>
                        </div>`
                },
                {
                    id: 'pos',
                    title: '2. Transaksi Kasir',
                    icon: 'fa-cash-register',
                    color: 'text-blue-500 bg-blue-50 border-blue-100',
                    content: `
                        <div class="space-y-4">
                            <ul class="list-disc pl-4 space-y-2 text-gray-600">
                                <li><b>Pilih Produk:</b> Klik gambar produk untuk memasukkan ke keranjang.</li>
                                <li><b>Cari:</b> Gunakan kolom pencarian di atas untuk filter nama menu.</li>
                                <li><b>Edit Item:</b> Klik item di keranjang (kanan) untuk ubah jumlah, tambah catatan, atau diskon per item.</li>
                                <li><b>Dine-In / Take-Away:</b> Ganti tipe pesanan lewat tombol toggle di atas keranjang.</li>
                                <li><b>Bayar:</b> Klik tombol "Bayar" di bawah, pilih metode (Tunai, QRIS, Transfer), lalu proses.</li>
                            </ul>
                        </div>`
                },
                {
                    id: 'split',
                    title: '3. Fitur Split Bill',
                    icon: 'fa-scissors',
                    color: 'text-purple-500 bg-purple-50 border-purple-100',
                    content: `
                        <p class="text-gray-600 mb-3">Gunakan ini jika pelanggan ingin membayar pesanan secara terpisah dalam satu meja.</p>
                        <ol class="list-decimal pl-4 space-y-2 text-gray-600">
                            <li>Klik tombol <b>Split Bill</b> di bawah keranjang (tombol berubah jadi ungu).</li>
                            <li>Klik item-item yang ingin dibayar duluan. Item akan tercentang ungu.</li>
                            <li>Klik <b>Bayar</b>. Hanya item yang dipilih yang akan dihitung.</li>
                            <li>Sisa item akan tetap di keranjang untuk pembayaran berikutnya.</li>
                        </ol>`
                },
                {
                    id: 'printer',
                    title: '4. Printer Bluetooth',
                    icon: 'fa-print',
                    color: 'text-slate-600 bg-slate-100 border-slate-200',
                    content: `
                        <div class="space-y-3">
                            <p class="text-gray-600">Aplikasi mendukung printer thermal 58mm via Bluetooth.</p>
                            <div class="bg-yellow-50 p-3 rounded text-xs text-yellow-800 border border-yellow-200">
                                <b>Tips:</b> Pastikan bluetooth HP nyala dan printer sudah dipairing di pengaturan HP sebelum masuk aplikasi.
                            </div>
                            <ol class="list-decimal pl-4 space-y-1 text-gray-600">
                                <li>Masuk menu <b>Settings > Printer Bluetooth</b>.</li>
                                <li>Klik "Cari Printer".</li>
                                <li>Pilih perangkat printer Anda dari daftar.</li>
                                <li>Jika ikon berubah biru, printer siap digunakan.</li>
                            </ol>
                        </div>`
                },
                {
                    id: 'product',
                    title: '5. Kelola Produk',
                    icon: 'fa-box',
                    color: 'text-emerald-500 bg-emerald-50 border-emerald-100',
                    content: `
                        <p class="text-gray-600 mb-2">Hanya bisa diakses di <b>Mode Admin</b>.</p>
                        <ul class="list-disc pl-4 space-y-2 text-gray-600">
                            <li><b>Tambah Manual:</b> Klik tombol "Tambah" di menu Inventori Produk.</li>
                            <li><b>Import Excel:</b> Gunakan fitur Import untuk upload banyak produk sekaligus via file Excel (<code>.xlsx</code>). Format kolom: <code>Nama, Deskripsi, Barcode, Kategori, Harga, Stok, Cabang</code>.</li>
                            <li><b>Hapus:</b> Klik ikon sampah pada produk yang ingin dihapus.</li>
                        </ul>`
                },
                {
                    id: 'customer',
                    title: '6. Pelanggan (CRM)',
                    icon: 'fa-users',
                    color: 'text-pink-500 bg-pink-50 border-pink-100',
                    content: `
                        <p class="text-gray-600">Simpan data pelanggan untuk memudahkan pengiriman struk atau delivery.</p>
                        <ul class="list-disc pl-4 space-y-1 text-gray-600 mt-2">
                            <li>Di menu Kasir, klik ikon <i class="fa-solid fa-user-plus text-xs"></i> di atas keranjang.</li>
                            <li>Pilih pelanggan dari daftar atau tambah baru.</li>
                            <li>Nama pelanggan akan muncul di struk transaksi.</li>
                        </ul>`
                },
                {
                    id: 'sync',
                    title: '7. Sinkronisasi Data',
                    icon: 'fa-rotate',
                    color: 'text-orange-500 bg-orange-50 border-orange-100',
                    content: `
                        <div class="space-y-3">
                            <p class="text-gray-600">Aplikasi menggunakan sistem <b>Hybrid (Online/Offline)</b>.</p>
                            <ul class="list-disc pl-4 space-y-1 text-gray-600">
                                <li><b>Indikator Hijau:</b> Semua data tersimpan di server (Aman).</li>
                                <li><b>Indikator Oranye/Merah:</b> Offline. Transaksi tersimpan di HP.</li>
                            </ul>
                            <p class="text-gray-600 text-xs"><b>Auto-Sync:</b> Saat internet kembali lancar, aplikasi otomatis mengupload data yang tertunda.</p>
                        </div>`
                },
                {
                    id: 'maintenance',
                    title: '8. Reset & Storage',
                    icon: 'fa-server',
                    color: 'text-red-500 bg-red-50 border-red-100',
                    content: `
                        <p class="text-gray-600 mb-2">Menu: <b>Admin > Storage & API</b></p>
                        <ul class="list-disc pl-4 space-y-2 text-gray-600">
                            <li><b>Kapasitas:</b> Cek grafik bar untuk melihat sisa memori HP.</li>
                            <li><b>Zona Berbahaya:</b> Gunakan tombol merah "Kosongkan Database" jika aplikasi terasa lambat. Ini akan menghapus riwayat transaksi di HP & Server (Mulai dari 0). Data produk & pelanggan <b>TIDAK</b> hilang, <b>Pastikan anda telah melakukan backup pada data lama dengan cara menyalin spereadsheet</b>.</li>
                        </ul>`
                }
            ],

            renderManualMenu() {
                const grid = document.getElementById('manual-grid');
                if(grid) {
                    grid.innerHTML = this.manualData.map(topic => `
                        <div onclick="app.openManualTopic('${topic.id}')" class="p-4 rounded-xl border ${topic.color} cursor-pointer hover:shadow-md transition-all group bg-white">
                            <div class="mb-3 w-8 h-8 rounded-full bg-white flex items-center justify-center shadow-sm border border-slate-100 text-slate-600">
                                <i class="fa-solid ${topic.icon}"></i>
                            </div>
                            <h5 class="font-bold text-xs text-slate-700">${topic.title}</h5>
                        </div>
                    `).join('');
                }
            },

            openManualTopic(id) {
                const topic = this.manualData.find(t => t.id === id);
                if(!topic) return;
                document.getElementById('manual-detail-title').innerText = topic.title;
                document.getElementById('manual-detail-content').innerHTML = topic.content;
                const view = document.getElementById('manual-detail-view');
                view.classList.remove('translate-x-full'); view.classList.add('translate-x-0');
            },

            backToManualMenu() {
                const view = document.getElementById('manual-detail-view');
                view.classList.remove('translate-x-0'); view.classList.add('translate-x-full');
            },


	   openManual() {
                const modal = document.getElementById('manual-modal');
                if(modal) {
                    modal.classList.remove('hidden');
                    modal.classList.add('flex');
                    this.renderManualMenu();
                    this.backToManualMenu(); // Reset view ke menu utama
                }
            },

            closeManual() {
                const modal = document.getElementById('manual-modal');
                if(modal) {
                    modal.classList.add('hidden');
                    modal.classList.remove('flex');
                }
            }, 
	   
            // --- AKHIR FITUR BUKU PANDUAN ---

            showConfirm(msg, callback) { 
                document.getElementById('confirm-msg').innerText = msg; 
                this.state.confirmCallback = callback; 
                document.getElementById('modal-confirm').classList.remove('hidden'); 
            },
            
            closeConfirm() { 
                document.getElementById('modal-confirm').classList.add('hidden'); 
                this.state.confirmCallback = null; 
            },
            
            // Force sync method
            async forceSync() {
                if (!API_URL) {
                    await this.syncWithGoogleDrive({ silent: false });
                    return;
                }
                if (this.state.isInitialSyncComplete) {
                    await this.performIncrementalSync(false);
                } else {
                    await this.performInitialSync();
                }
            },
            
            // Sync data method
            async syncData() {
                await this.forceSync();
            },
        
       
// --- FITUR BARU: SCANNER & BARCODE ---

            generateBarcode() {
                const random = Math.floor(10000000 + Math.random() * 90000000);
                document.getElementById('input-prod-barcode').value = random;
            },

            // 1. Handle Scanner Tembak (USB) via Enter di kolom Search
            handleSearchEnter(event) {
                if (event.key === 'Enter') {
                    const query = document.getElementById('search-product').value.trim();
                    if (query) {
                        // Cari produk yg barcode-nya persis sama
                        const product = this.state.products.find(p => p.barcode === query);
                        
                        if (product) {
                            this.playBeep();
                            this.addToCart(product.id);
                            document.getElementById('search-product').value = ''; // Reset input
                            this.filterProducts(); // Reset grid
                            this.showToast(`Scan: ${product.name}`, 'success');
                        }
                    }
                }
            },

           
          // 2. Buka Kamera (Support POS Checkout, Input Stok / Produk Baru Inventori, & Isi Barcode)
            openCameraScan(mode = 'pos') {
                this.state.cameraScanMode = mode || 'pos';
                const modal = document.getElementById('modal-scan-camera');
                modal.classList.remove('hidden');

                const titleEl = document.getElementById('scan-camera-title');
                const hintEl = document.getElementById('scan-camera-hint');
                const manualInput = document.getElementById('scan-manual-input');
                if (manualInput) manualInput.value = '';

                if (titleEl) {
                    if (mode === 'inventory') {
                        titleEl.innerHTML = '<i class="fa-solid fa-boxes-stacked mr-2"></i>Scan Stok / Barang Baru';
                    } else if (mode === 'fill_barcode') {
                        titleEl.innerHTML = '<i class="fa-solid fa-barcode mr-2"></i>Scan Barcode Produk';
                    } else {
                        titleEl.innerHTML = '<i class="fa-solid fa-barcode mr-2"></i>Scan Produk';
                    }
                }
                if (hintEl) {
                    hintEl.innerText = mode === 'inventory'
                        ? 'Scan barcode: barang lama -> tambah stok, barang baru -> tambah produk'
                        : 'Sejajarkan Barcode dalam Kotak';
                }

                this.state.isScanningProcessing = false;
                this._startCameraReader();
            },

            async _startCameraReader() {
                if (this.state.html5QrcodeScanner) {
                    try { await this.state.html5QrcodeScanner.stop(); } catch (e) {}
                    try { this.state.html5QrcodeScanner.clear(); } catch (e) {}
                    this.state.html5QrcodeScanner = null;
                }

                if (!Html5Qrcode) {
                    this.showToast('Gunakan input manual di bawah (kamera tidak tersedia)', 'info');
                    return;
                }

                const formatsToSupport = Html5QrcodeSupportedFormats ? [
                    Html5QrcodeSupportedFormats.QR_CODE,
                    Html5QrcodeSupportedFormats.UPC_A,
                    Html5QrcodeSupportedFormats.UPC_E,
                    Html5QrcodeSupportedFormats.UPC_EAN_EXTENSION,
                    Html5QrcodeSupportedFormats.EAN_13,
                    Html5QrcodeSupportedFormats.EAN_8,
                    Html5QrcodeSupportedFormats.CODE_39,
                    Html5QrcodeSupportedFormats.CODE_93,
                    Html5QrcodeSupportedFormats.CODE_128,
                    Html5QrcodeSupportedFormats.ITF
                ] : undefined;

                this.state.html5QrcodeScanner = new Html5Qrcode("reader", {
                    formatsToSupport,
                    verbose: false
                });

                const qrboxFunction = function(viewfinderWidth, viewfinderHeight) {
                    const minEdgePercentage = 0.85;
                    const qrBoxWidth = Math.max(180, Math.floor(viewfinderWidth * minEdgePercentage));
                    const qrBoxHeight = Math.max(140, Math.floor(viewfinderHeight * 0.40));
                    return { width: qrBoxWidth, height: qrBoxHeight };
                };

                const config = {
                    fps: 20,
                    qrbox: qrboxFunction,
                    aspectRatio: 1.0,
                    disableFlip: false,
                    focusMode: "continuous"
                };

                this.state.html5QrcodeScanner.start(
                    { facingMode: this.state.cameraFacingMode || "environment" },
                    config,
                    (decodedText) => {
                        if (this.state.isScanningProcessing) return;
                        this.state.isScanningProcessing = true;
                        this.playBeep();
                        try {
                            if (this.state.html5QrcodeScanner) this.state.html5QrcodeScanner.pause();
                        } catch (e) {}
                        this.closeCameraScan();
                        this.handleScannedCode(decodedText);
                    },
                    () => {}
                ).catch(err => {
                    console.warn("Camera fallback to manual input:", err);
                    this.showToast("Kamera tidak aktif — silakan ketik atau tembak barcode di kolom bawah", "info");
                });
            },

            async toggleCameraFacing() {
                this.state.cameraFacingMode = this.state.cameraFacingMode === 'environment' ? 'user' : 'environment';
                this.showToast(`Kamera: ${this.state.cameraFacingMode === 'environment' ? 'Belakang' : 'Depan'}`, 'info');
                await this._startCameraReader();
            },

            submitManualScan() {
                const input = document.getElementById('scan-manual-input');
                const code = (input?.value || '').trim();
                if (!code) return this.showToast('Masukkan kode barcode terlebih dahulu', 'warning');
                if (input) input.value = '';
                this.closeCameraScan();
                this.handleScannedCode(code);
            },

            // 3. Tutup Kamera
            closeCameraScan() {
                const modal = document.getElementById('modal-scan-camera');
                if (modal) modal.classList.add('hidden');
                
                if (this.state.html5QrcodeScanner) {
                    const scanner = this.state.html5QrcodeScanner;
                    this.state.html5QrcodeScanner = null;
                    try {
                        const stopPromise = scanner.stop();
                        Promise.resolve(stopPromise)
                            .catch(() => {})
                            .finally(() => {
                                try { scanner.clear(); } catch (e) {}
                            });
                    } catch (e) {
                        try { scanner.clear(); } catch (_) {}
                    }
                }
            },

            // 4. Proses Hasil Scan (POS / Inventori / Isi Form)
            handleScannedCode(rawCode) {
                const code = String(rawCode || '').trim();
                const mode = this.state.cameraScanMode || 'pos';

                if (mode === 'fill_barcode') {
                    const input = document.getElementById('input-prod-barcode');
                    if (input) input.value = code;
                    this.playBeep();
                    this.showToast(`Barcode terisi: ${code}`, 'success');
                    const nameInput = document.getElementById('input-prod-name');
                    if (nameInput) nameInput.focus();
                    return;
                }

                const product = this.state.products.find(p => String(p.barcode || '').trim() === code);

                if (mode === 'inventory') {
                    this.playBeep();
                    if (product) {
                        this.openQuickStockModal(product.id);
                    } else {
                        this.showToast(`Barcode baru (${code}) — lengkapi data produk & stok awal`, 'info');
                        this.openProdModalAdmin(null, code);
                    }
                    return;
                }

                // Default POS Kasir Mode
                if (product) {
                    this.playBeep();
                    this.addToCart(product.id);
                    this.showToast(`${product.name} Masuk!`, 'success');
                } else {
                    this.playBeep(true);
                    this.showToast(`Produk tidak dikenal: ${code}`, 'warning');
                }
            },

            // --- QUICK STOCK MODAL (TAMBAH / SET STOK CEPAT VIA KAMERA) ---
            openQuickStockModal(productId) {
                const product = this.state.products.find(p => String(p.id) === String(productId));
                if (!product) return this.showToast('Produk tidak ditemukan', 'error');

                this.state.quickStockProductId = product.id;
                document.getElementById('qs-prod-name').innerText = product.name || '-';
                document.getElementById('qs-prod-barcode').innerText = product.barcode || 'Tanpa Barcode';
                const currentText = (product.stock === null || product.stock === undefined || product.stock === '')
                    ? 'Tak Terbatas (∞)'
                    : `${product.stock} pcs`;
                document.getElementById('qs-current-stock').innerText = currentText;
                document.getElementById('qs-note-input').value = '';

                this.setQuickStockMode('add');
                const modal = document.getElementById('modal-quick-stock');
                if (modal) modal.classList.remove('hidden');
                setTimeout(() => document.getElementById('qs-qty-input')?.focus(), 100);
            },

            closeQuickStockModal() {
                const modal = document.getElementById('modal-quick-stock');
                if (modal) modal.classList.add('hidden');
                this.state.quickStockProductId = null;
            },

            setQuickStockMode(mode) {
                const normalized = mode === 'set' ? 'set' : (mode === 'unlimited' ? 'unlimited' : 'add');
                this.state.quickStockMode = normalized;
                const btnAdd = document.getElementById('btn-qs-mode-add');
                const btnSet = document.getElementById('btn-qs-mode-set');
                const btnUnl = document.getElementById('btn-qs-mode-unlimited');
                const qtySection = document.getElementById('qs-qty-section');
                const unlBanner = document.getElementById('qs-unlimited-banner');
                const label = document.getElementById('qs-qty-label');
                const input = document.getElementById('qs-qty-input');

                const activeCls = 'flex-1 py-2 text-xs font-bold rounded-lg bg-white text-blue-600 shadow-sm transition flex items-center justify-center gap-1';
                const inactiveCls = 'flex-1 py-2 text-xs font-bold rounded-lg text-gray-500 transition flex items-center justify-center gap-1';

                if (btnAdd) btnAdd.className = normalized === 'add' ? activeCls : inactiveCls;
                if (btnSet) btnSet.className = normalized === 'set' ? activeCls : inactiveCls;
                if (btnUnl) btnUnl.className = normalized === 'unlimited' ? activeCls : inactiveCls;

                if (normalized === 'unlimited') {
                    if (qtySection) qtySection.classList.add('hidden');
                    if (unlBanner) unlBanner.classList.remove('hidden');
                } else {
                    if (qtySection) qtySection.classList.remove('hidden');
                    if (unlBanner) unlBanner.classList.add('hidden');
                    if (normalized === 'add') {
                        if (label) label.innerText = 'Jumlah Penambahan (+Stok Masuk)';
                        if (input) input.value = '1';
                    } else {
                        if (label) label.innerText = 'Set Jumlah Stok Baru (Opname)';
                        const product = this.state.products.find(p => String(p.id) === String(this.state.quickStockProductId));
                        if (input) input.value = (product && product.stock !== null && product.stock !== undefined && product.stock !== '') ? String(product.stock) : '0';
                    }
                }
            },

            adjustQuickStockInput(delta) {
                const input = document.getElementById('qs-qty-input');
                if (!input) return;
                const current = parseInt(input.value, 10) || 0;
                input.value = String(Math.max(0, current + delta));
            },

            async submitQuickStock(scanNextAfter = false) {
                const prodId = this.state.quickStockProductId;
                const mode = this.state.quickStockMode || 'add';
                const qtyRaw = mode === 'unlimited' ? 0 : parseInt(document.getElementById('qs-qty-input')?.value, 10);
                const note = (document.getElementById('qs-note-input')?.value || '').trim() || (mode === 'unlimited' ? 'Aktifkan Stok Unlimited' : 'Scan Kamera Inventori');

                if (!prodId || (mode !== 'unlimited' && (isNaN(qtyRaw) || qtyRaw < 0))) {
                    return this.showToast('Jumlah stok tidak valid', 'error');
                }

                await withExclusiveLock(async () => {
                    const idx = this.state.products.findIndex(p => String(p.id) === String(prodId));
                    if (idx === -1) return;

                    const prod = this.state.products[idx];
                    const opId = this.generateId('OP');
                    const currentBranchKey = this.state.currentBranch.toLowerCase().replace(/\s+/g, '_');

                    const targetStoreHint =
                        this.state.currentMode === 'admin' &&
                        this.state.productsBranchFilter &&
                        this.state.productsBranchFilter !== 'all'
                            ? this.state.productsBranchFilter
                            : prod.storeId;
                    const mutRes = await db.commitStockMutationAtomic({
                        opId,
                        productId: String(prod.id),
                        mode: mode === 'unlimited' ? 'unlimited' : (mode === 'set' ? 'set' : 'add'),
                        qty: qtyRaw,
                        note,
                        branchId: this.getActiveBranchId(targetStoreHint),
                        branchName: this.state.currentBranch,
                        branchKey: currentBranchKey,
                        cashier: this.state.cashierName || 'Kasir',
                        terminalId: this.state.terminalId || 'K01'
                    });

                    if (!mutRes.ok) {
                        this.showToast(mutRes.errorMessage || 'Gagal memperbarui stok cabang', 'error');
                        return;
                    }
                    if (mutRes.duplicate || !mutRes.product) return;

                    if (mutRes.inventory) {
                        const invList = Array.isArray(this.state.branchInventory) ? [...this.state.branchInventory] : [];
                        const invIdx = invList.findIndex(r => r && r.id === mutRes.inventory.id);
                        if (invIdx > -1) invList[invIdx] = mutRes.inventory;
                        else invList.push(mutRes.inventory);
                        this.state.branchInventory = invList;
                    }
                    if (!targetStoreHint || targetStoreHint === 'all' || String(targetStoreHint) === String(this.getActiveBranchId())) {
                        this.state.products[idx] = mutRes.product;
                    }
                    this.state.processedOpIds = mutRes.processedOpIds || this.state.processedOpIds;
                    this.state.pendingUploads = await db.getAll('pending_uploads');
                    this.updatePendingCount();
                    if (this.isDeviceOnline()) {
                        if (API_URL) {
                            this.uploadPendingData();
                        } else {
                            if (typeof googleDriveBridge.syncNow === 'function') {
                                void googleDriveBridge.syncNow({
                                    silent: true,
                                    allowInteractiveAuth: false,
                                    skipSpreadsheet: true,
                                    fast: true,
                                }).catch(() => {});
                            }
                            if (typeof googleDriveBridge.scheduleDriveSync === 'function') {
                                googleDriveBridge.scheduleDriveSync();
                            }
                        }
                    }
                    if (typeof googleDriveBridge.broadcastLanUpdate === 'function') {
                        const mutBranchId = this.getActiveBranchId(mutRes.product.storeId);
                        googleDriveBridge.broadcastLanUpdate({
                            opId: mutRes.ledgerEntry?.opId || this.generateId('OP-STK'),
                            branchId: mutBranchId,
                            scope: 'branch',
                            kind: 'stock',
                            branchInventory: mutRes.inventory ? [mutRes.inventory] : [{
                                id: `${mutBranchId}::${mutRes.product.id}`,
                                branch_id: mutBranchId,
                                product_id: String(mutRes.product.id),
                                quantity: mutRes.product.stock ?? null,
                                updated_at: Date.now(),
                                version: Number(mutRes.product.version || 1),
                            }],
                            ledgerEntries: mutRes.ledgerEntry ? [mutRes.ledgerEntry] : undefined,
                        });
                    }

                    broadcastStateChange('stock_adjusted', { productId: mutRes.product.id, newStock: mutRes.product.stock });
                    this.showToast(
                        mutRes.product.stock === null
                            ? `Stok ${mutRes.product.name}: Unlimited (∞)`
                            : `Stok ${mutRes.product.name}: ${mutRes.product.stock} pcs`,
                        'success'
                    );
                });

                this.closeQuickStockModal();
                this.filterProducts();
                if (this.state.currentMode === 'admin') {
                    const activeTab = document.querySelector('.admin-nav-item.active')?.id.replace('tab-btn-', '') || 'products';
                    this.switchAdminTab(activeTab);
                }
                if (scanNextAfter) {
                    setTimeout(() => this.openCameraScan('inventory'), 150);
                }
            },

            // 5. Efek Suara
            playBeep(isError = false) {
                const ctx = new (window.AudioContext || window.webkitAudioContext)();
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();

                osc.connect(gain);
                gain.connect(ctx.destination);

                osc.type = isError ? 'sawtooth' : 'sine';
                osc.frequency.value = isError ? 200 : 1500; // 1500Hz = Beep Scanner standar

                osc.start();
                gain.gain.exponentialRampToValueAtTime(0.00001, ctx.currentTime + 0.1);
                osc.stop(ctx.currentTime + 0.1);
            }
	};

// Munculkan peringatan jika browser akan ditutup tapi ada data belum sinkron ke Apps Script
	window.onbeforeunload = function (e) {
    	const adaDataBelumSync = Boolean(API_URL) && app.state.transactions.some(t => !t.synced);
   	 if (adaDataBelumSync) {
        const pesan = "Ada transaksi yang belum terkirim ke server. Tetap keluar?";
        e.returnValue = pesan;
        return pesan;
    	    }
	};

  window.app = app;
  window.db = db;
  window.BluetoothPrinter = BluetoothPrinter;
  window.BLE = BLE;

  const unsubTabSync = subscribeMultiTabSync(async (changeType) => {
    try {
      if (changeType && changeType !== "noop") {
        await app.loadFromIndexedDB();
        app.filterProducts();
        app.renderCategories();
        app.renderHistory();
        app.renderShiftUI();
        if (app.state.currentMode === "admin") {
          const active = document.querySelector(".admin-nav-item.active");
          if (active) {
            app.switchAdminTab(active.id.replace("tab-btn-", ""));
          }
        }
      }
    } catch (e) {
      console.warn("Multi-tab sync refresh error:", e);
    }
  });

  app.init().catch(error => {
    console.error("App initialization failed:", error);
    app.showToast("Gagal memulai aplikasi", "error");
  });

  return () => {
    try {
      window.onbeforeunload = null;
      if (app.syncInterval) clearInterval(app.syncInterval);
      if (app._handleVisibilitySync) document.removeEventListener('visibilitychange', app._handleVisibilitySync);
      if (app.chartInstance) app.chartInstance.destroy();
      if (app.closeCameraScan) app.closeCameraScan();
      if (typeof unsubTabSync === "function") unsubTabSync();
    } catch (e) {}
  };
}
