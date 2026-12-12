package com.nusapos.app;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.app.Activity;
import android.content.Intent;
import android.content.IntentSender;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.IntentSenderRequest;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.CommonStatusCodes;
import com.google.android.gms.common.api.Scope;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONException;

/**
 * Native Capacitor Android Google OAuth 2.0 plugin (ZERO Firebase, ZERO browser popups).
 *
 * Uses Android's native Google Account Picker + Google Play Services Identity AuthorizationClient
 * so login & Google Drive consent happen directly inside the APK and always return to NUSAPOS
 * without blank browser pages.
 */
@CapacitorPlugin(name = "NusaPosGoogleAuth")
public class NusaPosGoogleAuthPlugin extends Plugin {

    private static final String GOOGLE_ACCOUNT_TYPE = "com.google";
    private static final String DEFAULT_DEBUG_SHA1 =
        "43:2F:04:67:51:A8:9A:8A:FB:2E:8F:C5:24:9C:85:0F:1A:36:4D:26";

    private PluginCall pendingCall = null;
    private Account pendingAccount = null;
    private Account lastSelectedAccount = null;
    private List<Scope> pendingScopes = new ArrayList<>();

    @PluginMethod
    public void signIn(PluginCall call) {
        Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            call.reject("Activity utama NUSAPOS tidak siap untuk login Google.");
            return;
        }

        // Clean up any stale interrupted call
        if (pendingCall != null) {
            pendingCall.reject("Permintaan login Google sebelumnya dibatalkan.");
            clearPendingState();
        }

        List<Scope> requestedScopes = parseRequestedScopes(call.getArray("scopes"));
        boolean forceAccountPicker = Boolean.TRUE.equals(call.getBoolean("forceAccountPicker", true));

        pendingCall = call;
        pendingScopes = requestedScopes;
        pendingAccount = null;

        MainActivity mainActivity = (MainActivity) activity;
        mainActivity.runOnUiThread(() -> {
            if (forceAccountPicker || lastSelectedAccount == null) {
                try {
                    Intent pickerIntent = AccountManager.newChooseAccountIntent(
                        lastSelectedAccount,
                        null,
                        new String[] { GOOGLE_ACCOUNT_TYPE },
                        null,
                        null,
                        null,
                        null
                    );
                    mainActivity.launchGoogleAccountPicker(pickerIntent, this::onAccountPickerResult);
                } catch (Exception e) {
                    // Fallback directly to Play Services AuthorizationClient if picker unavailable
                    requestGoogleAuthorization(mainActivity, null, requestedScopes);
                }
            } else {
                pendingAccount = lastSelectedAccount;
                requestGoogleAuthorization(mainActivity, lastSelectedAccount, requestedScopes);
            }
        });
    }

    /**
     * Silent Google Drive token recovery without showing any picker or consent UI.
     * Used after APK cold-start or by background sync when `googleEmail` is already linked.
     */
    @PluginMethod
    public void silentSignIn(PluginCall call) {
        Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            JSObject unavailable = new JSObject();
            unavailable.put("available", false);
            unavailable.put("needsInteractive", true);
            call.resolve(unavailable);
            return;
        }

        String requestedEmail = call.getString("email");
        Account targetAccount = null;
        if (requestedEmail != null && !requestedEmail.trim().isEmpty()) {
            targetAccount = new Account(requestedEmail.trim(), GOOGLE_ACCOUNT_TYPE);
        } else if (lastSelectedAccount != null) {
            targetAccount = lastSelectedAccount;
        }

        if (targetAccount == null) {
            JSObject unavailable = new JSObject();
            unavailable.put("available", false);
            unavailable.put("needsInteractive", true);
            call.resolve(unavailable);
            return;
        }

        List<Scope> requestedScopes = parseRequestedScopes(call.getArray("scopes"));
        final Account resolvedAccount = targetAccount;
        MainActivity mainActivity = (MainActivity) activity;

        mainActivity.runOnUiThread(() -> {
            AuthorizationRequest request = AuthorizationRequest.builder()
                .setRequestedScopes(requestedScopes)
                .setAccount(resolvedAccount)
                .build();

            Identity.getAuthorizationClient(mainActivity)
                .authorize(request)
                .addOnSuccessListener(mainActivity, authResult -> {
                    String token = authResult.getAccessToken();
                    if (!authResult.hasResolution() && token != null && !token.trim().isEmpty()) {
                        lastSelectedAccount = resolvedAccount;
                        JSObject ok = new JSObject();
                        ok.put("available", true);
                        ok.put("accessToken", token);
                        ok.put("email", resolvedAccount.name);
                        call.resolve(ok);
                    } else {
                        JSObject needsUi = new JSObject();
                        needsUi.put("available", false);
                        needsUi.put("needsInteractive", true);
                        call.resolve(needsUi);
                    }
                })
                .addOnFailureListener(mainActivity, e -> {
                    JSObject failed = new JSObject();
                    failed.put("available", false);
                    failed.put("needsInteractive", true);
                    call.resolve(failed);
                });
        });
    }

    @PluginMethod
    public void signOut(PluginCall call) {
        lastSelectedAccount = null;
        clearPendingState();
        call.resolve();
    }

    private void onAccountPickerResult(ActivityResult result) {
        PluginCall call = pendingCall;
        if (call == null) return;

        Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            clearPendingState();
            call.reject("Activity utama NUSAPOS tidak aktif.");
            return;
        }

        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            clearPendingState();
            call.reject("Pemilihan akun Google dibatalkan.");
            return;
        }

        String accountName = result.getData().getStringExtra(AccountManager.KEY_ACCOUNT_NAME);
        String accountType = result.getData().getStringExtra(AccountManager.KEY_ACCOUNT_TYPE);
        if (accountName == null || accountName.trim().isEmpty()) {
            clearPendingState();
            call.reject("Akun Google tidak terbaca dari perangkat.");
            return;
        }

        Account chosen = new Account(
            accountName.trim(),
            accountType != null && !accountType.trim().isEmpty() ? accountType.trim() : GOOGLE_ACCOUNT_TYPE
        );
        pendingAccount = chosen;
        lastSelectedAccount = chosen;

        requestGoogleAuthorization((MainActivity) activity, chosen, pendingScopes);
    }

    private void requestGoogleAuthorization(MainActivity activity, Account account, List<Scope> scopes) {
        AuthorizationRequest.Builder builder = AuthorizationRequest.builder()
            .setRequestedScopes(scopes);
        if (account != null) {
            builder.setAccount(account);
        }

        Identity.getAuthorizationClient(activity)
            .authorize(builder.build())
            .addOnSuccessListener(activity, authResult -> {
                PluginCall call = pendingCall;
                if (call == null) return;

                if (authResult.hasResolution() && authResult.getPendingIntent() != null) {
                    try {
                        IntentSender sender = authResult.getPendingIntent().getIntentSender();
                        IntentSenderRequest req = new IntentSenderRequest.Builder(sender).build();
                        activity.launchGoogleAuthIntentSender(req, this::onConsentResult);
                    } catch (Exception e) {
                        clearPendingState();
                        call.reject("Gagal membuka layar persetujuan Google: " + e.getMessage());
                    }
                } else {
                    resolveWithToken(call, authResult.getAccessToken(), account);
                }
            })
            .addOnFailureListener(activity, e -> {
                PluginCall call = pendingCall;
                if (call == null) return;
                clearPendingState();
                call.reject(formatFriendlyError(e));
            });
    }

    private void onConsentResult(ActivityResult result) {
        PluginCall call = pendingCall;
        if (call == null) return;

        Activity activity = getActivity();
        if (activity == null) {
            clearPendingState();
            call.reject("Activity utama NUSAPOS tidak aktif.");
            return;
        }

        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            clearPendingState();
            call.reject("Persetujuan izin Google Drive dibatalkan.");
            return;
        }

        try {
            AuthorizationResult authResult = Identity.getAuthorizationClient(activity)
                .getAuthorizationResultFromIntent(result.getData());
            resolveWithToken(call, authResult.getAccessToken(), pendingAccount);
        } catch (ApiException e) {
            clearPendingState();
            call.reject(formatFriendlyError(e));
        } catch (Exception e) {
            clearPendingState();
            call.reject("Gagal memproses hasil login Google: " + e.getMessage());
        }
    }

    private void resolveWithToken(PluginCall call, String accessToken, Account account) {
        clearPendingState();
        if (accessToken == null || accessToken.trim().isEmpty()) {
            call.reject("Google tidak mengembalikan access token Drive. Coba ulangi login.");
            return;
        }
        JSObject payload = new JSObject();
        payload.put("accessToken", accessToken);
        if (account != null && account.name != null) {
            payload.put("email", account.name);
        }
        call.resolve(payload);
    }

    private List<Scope> parseRequestedScopes(JSArray arr) {
        List<Scope> scopes = new ArrayList<>();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                try {
                    String s = arr.getString(i);
                    if (s != null && !s.trim().isEmpty()) {
                        scopes.add(new Scope(s.trim()));
                    }
                } catch (JSONException ignored) {
                    // Skip malformed entries
                }
            }
        }
        if (scopes.isEmpty()) {
            scopes.add(new Scope("openid"));
            scopes.add(new Scope("email"));
            scopes.add(new Scope("profile"));
            scopes.add(new Scope("https://www.googleapis.com/auth/drive.file"));
        }
        return scopes;
    }

    private String formatFriendlyError(Exception e) {
        if (e instanceof ApiException) {
            int code = ((ApiException) e).getStatusCode();
            if (code == CommonStatusCodes.CANCELED || code == 16) {
                return "Login Google dibatalkan.";
            }
            if (code == CommonStatusCodes.NETWORK_ERROR) {
                return "Gagal terhubung ke Google. Periksa koneksi internet HP Anda.";
            }
            if (code == CommonStatusCodes.DEVELOPER_ERROR || code == 10 || code == 28444) {
                return "APK belum terdaftar di Google Cloud Console (Error " + code + "). "
                    + "Tambahkan Android OAuth Client ID di Google Cloud → Credentials dengan Package: com.nusapos.app "
                    + "dan SHA-1: " + DEFAULT_DEBUG_SHA1;
            }
            return "Gagal login Google Android (Kode " + code + "): " + e.getMessage();
        }
        return e.getMessage() != null ? e.getMessage() : "Gagal login Google di perangkat Android.";
    }

    private void clearPendingState() {
        pendingCall = null;
        pendingAccount = null;
        pendingScopes = new ArrayList<>();
    }
}
