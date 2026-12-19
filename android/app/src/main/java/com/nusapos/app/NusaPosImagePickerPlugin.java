package com.nusapos.app;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Fast, memory-safe native Android image picker & camera capture for App Logo, QRIS, Receipt Logo, and Menu Photos.
 * Supports automatic WebP conversion so menu photos remain tiny (~5-15 KB) and never bloat backups.
 */
@CapacitorPlugin(
    name = "NusaPosImagePicker",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class NusaPosImagePickerPlugin extends Plugin {

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private PluginCall pendingCall = null;
    private int pendingMaxWidth = 360;
    private int pendingQuality = 78;
    private String pendingFormat = "jpeg";
    private File pendingCameraFile = null;
    private Uri pendingCameraUri = null;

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
        String source = call.getString("source", "gallery");
        String format = call.getString("format", "jpeg");

        pendingMaxWidth = Math.max(120, Math.min(1024, maxWidth));
        pendingQuality = Math.max(40, Math.min(95, quality));
        pendingFormat = "webp".equalsIgnoreCase(format) ? "webp" : "jpeg";
        pendingCall = call;

        if ("camera".equalsIgnoreCase(source)) {
            if (getPermissionState("camera") != PermissionState.GRANTED) {
                requestPermissionForAlias("camera", call, "cameraPermissionCallback");
                return;
            }
            launchCameraInternal();
            return;
        }

        MainActivity mainActivity = (MainActivity) activity;
        mainActivity.runOnUiThread(() -> {
            try {
                mainActivity.launchImagePicker("image/*", uri -> onImagePicked(uri, null));
            } catch (Exception e) {
                PluginCall c = pendingCall;
                pendingCall = null;
                if (c != null) {
                    c.reject("Gagal membuka galeri HP: " + e.getMessage());
                }
            }
        });
    }

    @PermissionCallback
    private void cameraPermissionCallback(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            launchCameraInternal();
        } else {
            pendingCall = null;
            call.reject("Izin kamera diperlukan untuk mengambil foto menu langsung.");
        }
    }

    private void launchCameraInternal() {
        Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            PluginCall c = pendingCall;
            pendingCall = null;
            if (c != null) c.reject("Activity utama NUSAPOS tidak siap.");
            return;
        }
        MainActivity mainActivity = (MainActivity) activity;
        mainActivity.runOnUiThread(() -> {
            try {
                File cacheDir = new File(mainActivity.getCacheDir(), "camera_menu");
                if (!cacheDir.exists()) cacheDir.mkdirs();
                File tempFile = File.createTempFile("menu_", ".jpg", cacheDir);
                Uri photoUri = FileProvider.getUriForFile(
                    mainActivity,
                    mainActivity.getPackageName() + ".fileprovider",
                    tempFile
                );
                pendingCameraFile = tempFile;
                pendingCameraUri = photoUri;
                mainActivity.launchCameraCapture(photoUri, success -> {
                    Uri captured = Boolean.TRUE.equals(success) ? pendingCameraUri : null;
                    File fileToDelete = pendingCameraFile;
                    pendingCameraUri = null;
                    pendingCameraFile = null;
                    onImagePicked(captured, fileToDelete);
                });
            } catch (Exception e) {
                if (pendingCameraFile != null) {
                    //noinspection ResultOfMethodCallIgnored
                    pendingCameraFile.delete();
                    pendingCameraFile = null;
                }
                pendingCameraUri = null;
                PluginCall c = pendingCall;
                pendingCall = null;
                if (c != null) {
                    c.reject("Gagal membuka kamera HP: " + e.getMessage());
                }
            }
        });
    }

    private void onImagePicked(Uri uri, File tempFileToDelete) {
        PluginCall call = pendingCall;
        pendingCall = null;
        if (call == null) {
            if (tempFileToDelete != null) {
                //noinspection ResultOfMethodCallIgnored
                tempFileToDelete.delete();
            }
            return;
        }

        if (uri == null) {
            if (tempFileToDelete != null) {
                //noinspection ResultOfMethodCallIgnored
                tempFileToDelete.delete();
            }
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }

        final int maxWidth = pendingMaxWidth;
        final int quality = pendingQuality;
        final String format = pendingFormat;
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

                // 2.5 Apply EXIF orientation if present (camera photos often have 90deg rotation tag)
                try (InputStream exifIs = resolver.openInputStream(uri)) {
                    if (exifIs != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        ExifInterface exif = new ExifInterface(exifIs);
                        int orientation = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
                        int rotDeg = 0;
                        if (orientation == ExifInterface.ORIENTATION_ROTATE_90) rotDeg = 90;
                        else if (orientation == ExifInterface.ORIENTATION_ROTATE_180) rotDeg = 180;
                        else if (orientation == ExifInterface.ORIENTATION_ROTATE_270) rotDeg = 270;
                        if (rotDeg != 0) {
                            Matrix m = new Matrix();
                            m.postRotate(rotDeg);
                            Bitmap rotated = Bitmap.createBitmap(decoded, 0, 0, decoded.getWidth(), decoded.getHeight(), m, true);
                            if (rotated != decoded) decoded.recycle();
                            decoded = rotated;
                        }
                    }
                } catch (Exception ignored) {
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
                boolean isWebp = "webp".equalsIgnoreCase(format);
                if (isWebp) {
                    Bitmap.CompressFormat webpFmt = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? Bitmap.CompressFormat.WEBP_LOSSY
                        : Bitmap.CompressFormat.WEBP;
                    flattened.compress(webpFmt, quality, baos);
                } else {
                    flattened.compress(Bitmap.CompressFormat.JPEG, quality, baos);
                }
                byte[] outBytes = baos.toByteArray();

                if (scaled != decoded) scaled.recycle();
                decoded.recycle();
                flattened.recycle();

                String mime = isWebp ? "image/webp" : "image/jpeg";
                String dataUrl = "data:" + mime + ";base64," + Base64.encodeToString(outBytes, Base64.NO_WRAP);
                JSObject ok = new JSObject();
                ok.put("cancelled", false);
                ok.put("dataUrl", dataUrl);
                ok.put("mimeType", mime);
                ok.put("width", targetW);
                ok.put("height", targetH);
                call.resolve(ok);
            } catch (Exception e) {
                call.reject("Gagal memuat gambar: " + (e.getMessage() != null ? e.getMessage() : "Coba pilih gambar JPG/PNG lain."));
            } finally {
                if (tempFileToDelete != null) {
                    //noinspection ResultOfMethodCallIgnored
                    tempFileToDelete.delete();
                }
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
