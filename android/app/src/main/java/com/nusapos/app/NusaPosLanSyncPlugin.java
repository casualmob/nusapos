package com.nusapos.app;

import android.content.Context;
import android.net.wifi.WifiManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Enumeration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Zero-configuration LAN sync plugin for NUSAPOS devices on the same local network
 * (Wi-Fi, USB-to-Ethernet LAN cable, or USB Tethering).
 * Uses UDP Multicast (239.255.77.88:47888) + per-interface subnet & limited broadcast
 * to deliver sub-second stock & transaction updates without manual IP setup.
 */
@CapacitorPlugin(name = "NusaPosLanSync")
public class NusaPosLanSyncPlugin extends Plugin {
    private static final String MULTICAST_GROUP = "239.255.77.88";
    private static final int LAN_PORT = 47888;
    private static final int MAX_PACKET_BYTES = 60000;

    private final ExecutorService sendExecutor = Executors.newSingleThreadExecutor();
    private volatile boolean listening = false;
    private volatile String activeBranchId = "";
    private volatile String activeDeviceId = "";
    private Thread listenerThread;
    private MulticastSocket multicastSocket;
    private WifiManager.MulticastLock multicastLock;

    @PluginMethod
    public void start(PluginCall call) {
        String branchId = call.getString("branchId", "");
        String deviceId = call.getString("deviceId", "");
        activeBranchId = branchId != null ? branchId.trim() : "";
        activeDeviceId = deviceId != null ? deviceId.trim() : "";

        if (!listening) {
            startListener();
        }

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("listening", listening);
        ret.put("port", LAN_PORT);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopListener();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void broadcast(PluginCall call) {
        String payloadJson = call.getString("payloadJson", "");
        if (payloadJson == null || payloadJson.trim().isEmpty()) {
            call.reject("payloadJson is required");
            return;
        }
        byte[] bytes = payloadJson.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_PACKET_BYTES) {
            call.reject("Payload exceeds UDP packet limit");
            return;
        }

        sendExecutor.execute(() -> {
            boolean sent = false;
            try (DatagramSocket socket = new DatagramSocket()) {
                socket.setBroadcast(true);
                InetAddress group = InetAddress.getByName(MULTICAST_GROUP);
                try {
                    DatagramPacket mPacket = new DatagramPacket(bytes, bytes.length, group, LAN_PORT);
                    socket.send(mPacket);
                    sent = true;
                } catch (Exception ignored) {
                }

                // Send subnet-directed broadcast on ALL active Wi-Fi, Ethernet LAN (eth*), and USB Tethering (rndis*/usb*) interfaces
                Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
                if (interfaces != null) {
                    for (NetworkInterface nif : Collections.list(interfaces)) {
                        if (!nif.isUp() || nif.isLoopback()) continue;
                        for (InterfaceAddress addr : nif.getInterfaceAddresses()) {
                            InetAddress bcast = addr.getBroadcast();
                            if (bcast != null) {
                                try {
                                    DatagramPacket bPacket = new DatagramPacket(bytes, bytes.length, bcast, LAN_PORT);
                                    socket.send(bPacket);
                                    sent = true;
                                } catch (Exception ignored) {
                                }
                            }
                        }
                    }
                }

                // Fallback limited broadcast for USB tethering / ad-hoc OTG links
                try {
                    InetAddress limitedBcast = InetAddress.getByName("255.255.255.255");
                    DatagramPacket lPacket = new DatagramPacket(bytes, bytes.length, limitedBcast, LAN_PORT);
                    socket.send(lPacket);
                    sent = true;
                } catch (Exception ignored) {
                }
            } catch (Exception ignored) {
            }

            JSObject ret = new JSObject();
            ret.put("ok", sent);
            call.resolve(ret);
        });
    }

    private synchronized void startListener() {
        if (listening) return;
        try {
            WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi != null) {
                multicastLock = wifi.createMulticastLock("NusaPosLanSyncLock");
                multicastLock.setReferenceCounted(false);
                multicastLock.acquire();
            }

            MulticastSocket sock = new MulticastSocket(null);
            sock.setReuseAddress(true);
            sock.bind(new InetSocketAddress(LAN_PORT));
            sock.setBroadcast(true);
            InetAddress group = InetAddress.getByName(MULTICAST_GROUP);
            InetSocketAddress groupSocketAddr = new InetSocketAddress(group, LAN_PORT);

            // Join multicast on every active non-loopback interface (Wi-Fi, Ethernet LAN, USB Tethering)
            boolean joinedAny = false;
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            if (interfaces != null) {
                for (NetworkInterface nif : Collections.list(interfaces)) {
                    try {
                        if (!nif.isUp() || nif.isLoopback()) continue;
                        sock.joinGroup(groupSocketAddr, nif);
                        joinedAny = true;
                    } catch (Exception ignored) {
                    }
                }
            }
            if (!joinedAny) {
                try {
                    sock.joinGroup(group);
                } catch (Exception ignored) {
                    // Still keep socket open to receive subnet/limited UDP broadcasts
                }
            }
            multicastSocket = sock;
            listening = true;

            listenerThread = new Thread(() -> {
                byte[] buf = new byte[MAX_PACKET_BYTES];
                while (listening && multicastSocket != null && !multicastSocket.isClosed()) {
                    try {
                        DatagramPacket packet = new DatagramPacket(buf, buf.length);
                        multicastSocket.receive(packet);
                        String raw = new String(packet.getData(), packet.getOffset(), packet.getLength(), StandardCharsets.UTF_8);
                        JSONObject json = new JSONObject(raw);
                        String senderDeviceId = json.optString("deviceId", "");
                        if (!activeDeviceId.isEmpty() && activeDeviceId.equals(senderDeviceId)) {
                            continue;
                        }
                        String pktBranchId = json.optString("branchId", "");
                        String scope = json.optString("scope", "branch");
                        if (!"all".equals(scope) && !activeBranchId.isEmpty() && !activeBranchId.equals(pktBranchId)) {
                            continue;
                        }
                        JSObject eventData = new JSObject();
                        eventData.put("payloadJson", raw);
                        eventData.put("senderIp", packet.getAddress() != null ? packet.getAddress().getHostAddress() : "");
                        notifyListeners("lanSyncEvent", eventData);
                    } catch (Exception e) {
                        if (!listening) break;
                    }
                }
            }, "NusaPosLanSyncListener");
            listenerThread.setDaemon(true);
            listenerThread.start();
        } catch (Exception e) {
            stopListener();
        }
    }

    private synchronized void stopListener() {
        listening = false;
        if (multicastSocket != null) {
            try {
                multicastSocket.close();
            } catch (Exception ignored) {
            }
            multicastSocket = null;
        }
        if (multicastLock != null && multicastLock.isHeld()) {
            try {
                multicastLock.release();
            } catch (Exception ignored) {
            }
            multicastLock = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        stopListener();
        sendExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
