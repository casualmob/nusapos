package com.nusapos.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private ActivityResultLauncher<Intent> googleAccountPickerLauncher;
    private ActivityResultLauncher<IntentSenderRequest> googleAuthConsentLauncher;
    private ActivityResultLauncher<String> imagePickerLauncher;
    private ActivityResultLauncher<Uri> cameraCaptureLauncher;
    private ActivityResultCallback<ActivityResult> pendingAccountPickerCallback;
    private ActivityResultCallback<ActivityResult> pendingAuthConsentCallback;
    private ActivityResultCallback<Uri> pendingImagePickerCallback;
    private ActivityResultCallback<Boolean> pendingCameraCaptureCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Must register custom Capacitor plugins BEFORE super.onCreate()
        registerPlugin(NusaPosGoogleAuthPlugin.class);
        registerPlugin(NusaPosBluetoothPrinterPlugin.class);
        registerPlugin(NusaPosImagePickerPlugin.class);
        registerPlugin(NusaPosLanSyncPlugin.class);

        super.onCreate(savedInstanceState);

        googleAccountPickerLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            result -> {
                ActivityResultCallback<ActivityResult> cb = pendingAccountPickerCallback;
                pendingAccountPickerCallback = null;
                if (cb != null) {
                    cb.onActivityResult(result);
                }
            }
        );

        googleAuthConsentLauncher = registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            result -> {
                ActivityResultCallback<ActivityResult> cb = pendingAuthConsentCallback;
                pendingAuthConsentCallback = null;
                if (cb != null) {
                    cb.onActivityResult(result);
                }
            }
        );

        imagePickerLauncher = registerForActivityResult(
            new ActivityResultContracts.GetContent(),
            uri -> {
                ActivityResultCallback<Uri> cb = pendingImagePickerCallback;
                pendingImagePickerCallback = null;
                if (cb != null) {
                    cb.onActivityResult(uri);
                }
            }
        );

        cameraCaptureLauncher = registerForActivityResult(
            new ActivityResultContracts.TakePicture(),
            success -> {
                ActivityResultCallback<Boolean> cb = pendingCameraCaptureCallback;
                pendingCameraCaptureCallback = null;
                if (cb != null) {
                    cb.onActivityResult(Boolean.TRUE.equals(success));
                }
            }
        );

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView == null) {
                    finish();
                    return;
                }
                webView.evaluateJavascript(
                    "(function(){ try { return window.__nusaposHandleAndroidBack ? window.__nusaposHandleAndroidBack() : 'exit'; } catch (e) { return 'exit'; } })()",
                    value -> {
                        if ("\"exit\"".equals(value)) {
                            finish();
                        }
                    }
                );
            }
        });
    }

    public void launchGoogleAccountPicker(
        Intent intent,
        ActivityResultCallback<ActivityResult> callback
    ) {
        pendingAccountPickerCallback = callback;
        googleAccountPickerLauncher.launch(intent);
    }

    public void launchGoogleAuthIntentSender(
        IntentSenderRequest request,
        ActivityResultCallback<ActivityResult> callback
    ) {
        pendingAuthConsentCallback = callback;
        googleAuthConsentLauncher.launch(request);
    }

    public void launchImagePicker(
        String mimeType,
        ActivityResultCallback<Uri> callback
    ) {
        pendingImagePickerCallback = callback;
        imagePickerLauncher.launch(mimeType);
    }

    public void launchCameraCapture(
        Uri outputUri,
        ActivityResultCallback<Boolean> callback
    ) {
        pendingCameraCaptureCallback = callback;
        cameraCaptureLauncher.launch(outputUri);
    }
}
