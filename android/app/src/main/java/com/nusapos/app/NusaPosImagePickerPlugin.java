package com.nusapos.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.net.Uri;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Fast, memory-safe native Android image picker for App Logo, QRIS, and Receipt Logo.
 * Avoids WebView <input type="file"> hangs and OOM freezes when selecting high-res phone photos.
 */
@CapacitorPlugin(name = "NusaPosImagePicker")
public class NusaPosImagePickerPlugin extends Plugin {

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private PluginCall pendingCall = null;
    private int pendingMaxWidth = 360;
    private int pendingQuality = 78;

    @PluginMethod
    public void pickImage(PluginCall call) {
        Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            call.reject("Activity utama NUSAPOS tidak siap.");
            return;
        }

        if (pendingCall != null) {
            pendingCall.reject("Permintaan pilih gambar sebelumnya dibatalkan.");
            pendingCall = null;
        }

        int maxWidth = call.getInt("maxWidth", 360);
        int quality = call.getInt("quality", 78);
        pendingMaxWidth = Math.max(120, Math.min(1024, maxWidth));
        pendingQuality = Math.max(50, Math.min(95, quality));
        pendingCall = call;

        MainActivity mainActivity = (MainActivity) activity;
        mainActivity.runOnUiThread(() -> {
            try {
                mainActivity.launchImagePicker("image/*", this::onImagePicked);
            } catch (Exception e) {
                PluginCall c = pendingCall;
                pendingCall = null;
                if (c != null) {
                    c.reject("Gagal membuka galeri HP: " + e.getMessage());
                }
            }
        });
    }

    private void onImagePicked(Uri uri) {
        PluginCall call = pendingCall;
        pendingCall = null;
        if (call == null) return;

        if (uri == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }

        final int maxWidth = pendingMaxWidth;
        final int quality = pendingQuality;
        final ContentResolver resolver = getContext() != null ? getContext().getContentResolver() : null;
        if (resolver == null) {
            call.reject("Gagal membaca file gambar dari perangkat.");
            return;
        }

        ioExecutor.execute(() -> {
            try {
                // 1. Read bounds only (zero pixel allocation)
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                try (InputStream is = resolver.openInputStream(uri)) {
                    if (is == null) throw new IllegalStateException("File gambar tidak dapat dibuka.");
                    BitmapFactory.decodeStream(is, null, bounds);
                }

                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                    throw new IllegalStateException("Format gambar tidak valid atau rusak.");
                }

                // 2. Compute power-of-2 inSampleSize so high-res photos decode fast with tiny RAM
                int inSampleSize = 1;
                int halfW = bounds.outWidth / 2;
                while (halfW / inSampleSize >= maxWidth) {
                    inSampleSize *= 2;
                }

                BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
                decodeOpts.inSampleSize = inSampleSize;
                decodeOpts.inPreferredConfig = Bitmap.Config.ARGB_8888;

                Bitmap decoded;
                try (InputStream is = resolver.openInputStream(uri)) {
                    if (is == null) throw new IllegalStateException("File gambar tidak dapat dibaca.");
                    decoded = BitmapFactory.decodeStream(is, null, decodeOpts);
                }
                if (decoded == null) {
                    throw new IllegalStateException("Gagal memproses gambar.");
                }

                // 3. Scale cleanly to maxWidth
                int targetW = decoded.getWidth();
                int targetH = decoded.getHeight();
                if (targetW > maxWidth) {
                    float ratio = (float) maxWidth / (float) targetW;
                    targetW = maxWidth;
                    targetH = Math.max(1, Math.round(targetH * ratio));
                }

                Bitmap scaled = (targetW != decoded.getWidth() || targetH != decoded.getHeight())
                    ? Bitmap.createScaledBitmap(decoded, targetW, targetH, true)
                    : decoded;

                // 4. Composite onto solid white background (so transparent PNG logos never turn black)
                Bitmap flattened = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(flattened);
                canvas.drawColor(Color.WHITE);
                canvas.drawBitmap(scaled, 0f, 0f, null);

                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                flattened.compress(Bitmap.CompressFormat.JPEG, quality, baos);
                byte[] jpegBytes = baos.toByteArray();

                if (scaled != decoded) scaled.recycle();
                decoded.recycle();
                flattened.recycle();

                String dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(jpegBytes, Base64.NO_WRAP);
                JSObject ok = new JSObject();
                ok.put("cancelled", false);
                ok.put("dataUrl", dataUrl);
                ok.put("width", targetW);
                ok.put("height", targetH);
                call.resolve(ok);
            } catch (Exception e) {
                call.reject("Gagal memuat gambar: " + (e.getMessage() != null ? e.getMessage() : "Coba pilih gambar JPG/PNG lain."));
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        pendingCall = null;
        ioExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
