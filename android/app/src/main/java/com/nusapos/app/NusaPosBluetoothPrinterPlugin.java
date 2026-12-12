package com.nusapos.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.os.Build;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Capacitor Android Bluetooth Classic SPP (RFCOMM) thermal printer plugin.
 * Supports 58mm/80mm ESC/POS thermal printers directly inside the APK without Web Bluetooth.
 */
@CapacitorPlugin(
    name = "NusaPosBluetoothPrinter",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = {
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_SCAN
            }
        )
    }
)
public class NusaPosBluetoothPrinterPlugin extends Plugin {

    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();

    private BluetoothSocket activeSocket = null;
    private OutputStream activeOutputStream = null;
    private String connectedName = null;
    private String connectedAddress = null;

    private BluetoothAdapter getBluetoothAdapter() {
        Context ctx = getContext();
        if (ctx == null) return null;
        BluetoothManager manager = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
        if (manager != null && manager.getAdapter() != null) {
            return manager.getAdapter();
        }
        return BluetoothAdapter.getDefaultAdapter();
    }

    private boolean hasBluetoothConnectPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        return getPermissionState("bluetooth") == PermissionState.GRANTED;
    }

    @PluginMethod
    public void listPairedDevices(PluginCall call) {
        if (!hasBluetoothConnectPermission()) {
            requestPermissionForAlias("bluetooth", call, "onBluetoothPermissionForList");
            return;
        }
        resolvePairedDevices(call);
    }

    @PermissionCallback
    private void onBluetoothPermissionForList(PluginCall call) {
        if (!hasBluetoothConnectPermission()) {
            call.reject("Izin Bluetooth ditolak. Aktifkan izin Perangkat di Sekitar pada Pengaturan HP.");
            return;
        }
        resolvePairedDevices(call);
    }

    @SuppressLint("MissingPermission")
    private void resolvePairedDevices(PluginCall call) {
        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null) {
            call.reject("Perangkat ini tidak memiliki modul Bluetooth.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth HP belum aktif. Nyalakan Bluetooth terlebih dahulu.");
            return;
        }

        JSArray devices = new JSArray();
        Set<BluetoothDevice> bonded = adapter.getBondedDevices();
        if (bonded != null) {
            for (BluetoothDevice dev : bonded) {
                JSObject obj = new JSObject();
                String name = dev.getName();
                obj.put("name", (name != null && !name.trim().isEmpty()) ? name : dev.getAddress());
                obj.put("address", dev.getAddress());
                devices.put(obj);
            }
        }

        JSObject res = new JSObject();
        res.put("devices", devices);
        call.resolve(res);
    }

    @PluginMethod
    public void connect(PluginCall call) {
        String address = call.getString("address");
        if (address == null || address.trim().isEmpty()) {
            call.reject("Alamat MAC printer Bluetooth tidak valid.");
            return;
        }
        if (!hasBluetoothConnectPermission()) {
            requestPermissionForAlias("bluetooth", call, "onBluetoothPermissionForConnect");
            return;
        }
        performConnect(call, address.trim());
    }

    @PermissionCallback
    private void onBluetoothPermissionForConnect(PluginCall call) {
        if (!hasBluetoothConnectPermission()) {
            call.reject("Izin Bluetooth ditolak.");
            return;
        }
        String address = call.getString("address");
        if (address == null || address.trim().isEmpty()) {
            call.reject("Alamat MAC printer Bluetooth tidak valid.");
            return;
        }
        performConnect(call, address.trim());
    }

    @SuppressLint("MissingPermission")
    private void performConnect(PluginCall call, String address) {
        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            call.reject("Bluetooth HP belum aktif. Nyalakan Bluetooth terlebih dahulu.");
            return;
        }

        ioExecutor.execute(() -> {
            closeActiveSocket();
            try {
                try {
                    adapter.cancelDiscovery();
                } catch (Exception ignored) {
                    // Ignore if discovery wasn't running
                }

                BluetoothDevice device = adapter.getRemoteDevice(address);
                BluetoothSocket socket = null;
                try {
                    socket = device.createRfcommSocketToServiceRecord(SPP_UUID);
                    socket.connect();
                } catch (IOException primaryErr) {
                    if (socket != null) {
                        try {
                            socket.close();
                        } catch (IOException ignored) {}
                    }
                    // Fallback RFCOMM channel 1 for older/generic 58mm thermal printers
                    Method m = device.getClass().getMethod("createRfcommSocket", int.class);
                    socket = (BluetoothSocket) m.invoke(device, 1);
                    if (socket == null) {
                        throw primaryErr;
                    }
                    socket.connect();
                }

                activeSocket = socket;
                activeOutputStream = socket.getOutputStream();
                String name = device.getName();
                connectedName = (name != null && !name.trim().isEmpty()) ? name : address;
                connectedAddress = address;

                JSObject res = new JSObject();
                res.put("connected", true);
                res.put("name", connectedName);
                res.put("address", connectedAddress);
                call.resolve(res);
            } catch (Exception e) {
                closeActiveSocket();
                call.reject("Gagal menghubungkan ke printer: " + (e.getMessage() != null ? e.getMessage() : "Pastikan printer menyala dan dalam jangkauan."));
            }
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String dataBase64 = call.getString("dataBase64");
        if (dataBase64 == null || dataBase64.isEmpty()) {
            call.reject("Data cetak kosong.");
            return;
        }

        ioExecutor.execute(() -> {
            if (activeSocket == null || !activeSocket.isConnected() || activeOutputStream == null) {
                closeActiveSocket();
                call.reject("Printer Bluetooth belum terhubung.");
                return;
            }
            try {
                byte[] bytes = Base64.decode(dataBase64, Base64.DEFAULT);
                int chunkSize = 256;
                for (int offset = 0; offset < bytes.length; offset += chunkSize) {
                    int len = Math.min(chunkSize, bytes.length - offset);
                    activeOutputStream.write(bytes, offset, len);
                    activeOutputStream.flush();
                    if (offset + len < bytes.length) {
                        Thread.sleep(15);
                    }
                }
                JSObject res = new JSObject();
                res.put("ok", true);
                call.resolve(res);
            } catch (Exception e) {
                closeActiveSocket();
                call.reject("Gagal mengirim data ke printer: " + (e.getMessage() != null ? e.getMessage() : "Koneksi terputus."));
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        ioExecutor.execute(() -> {
            closeActiveSocket();
            JSObject res = new JSObject();
            res.put("connected", false);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void isConnected(PluginCall call) {
        boolean connected = activeSocket != null && activeSocket.isConnected() && activeOutputStream != null;
        JSObject res = new JSObject();
        res.put("connected", connected);
        if (connected) {
            res.put("name", connectedName);
            res.put("address", connectedAddress);
        }
        call.resolve(res);
    }

    private void closeActiveSocket() {
        try {
            if (activeOutputStream != null) {
                activeOutputStream.close();
            }
        } catch (Exception ignored) {}
        try {
            if (activeSocket != null) {
                activeSocket.close();
            }
        } catch (Exception ignored) {}
        activeOutputStream = null;
        activeSocket = null;
        connectedName = null;
        connectedAddress = null;
    }

    @Override
    protected void handleOnDestroy() {
        closeActiveSocket();
        ioExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
