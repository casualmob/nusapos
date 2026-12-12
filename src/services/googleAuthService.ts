import { Capacitor, registerPlugin } from '@capacitor/core';
import { getGoogleOAuthClientId } from '../config/googleOAuthConfig';
import {
  GOOGLE_DRIVE_SCOPES,
  type DriveConnectionStatus,
  type GoogleIdentityProfile,
} from '../types/googleDrive';

/**
 * Native Capacitor Android Google OAuth plugin bridge contract (NO Firebase required).
 * Backed by `NusaPosGoogleAuthPlugin.java` using Android Account Picker + Play Services
 * Identity AuthorizationClient so consent always returns cleanly inside the APK.
 */
interface NativeCapacitorGooglePlugin {
  signIn?: (options: {
    scopes: string[];
    forceAccountPicker?: boolean;
  }) => Promise<{
    uid?: string;
    id?: string;
    email?: string;
    displayName?: string;
    name?: string;
    photoURL?: string;
    imageUrl?: string;
    accessToken: string;
  }>;
  silentSignIn?: (options: {
    scopes: string[];
    email?: string;
  }) => Promise<{
    available: boolean;
    accessToken?: string;
    email?: string;
    needsInteractive?: boolean;
  }>;
  signOut?: () => Promise<void>;
}

const NativeNusaPosGoogleAuth = registerPlugin<NativeCapacitorGooglePlugin>('NusaPosGoogleAuth');

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
}

interface GoogleAccountsNamespace {
  oauth2?: {
    initTokenClient: (config: {
      client_id: string;
      scope: string;
      callback: (response: GisTokenResponse) => void;
      error_callback?: (err: { type?: string; message?: string }) => void;
      prompt?: string;
    }) => GisTokenClient;
    revoke?: (token: string, done?: () => void) => void;
  };
}

const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const OAUTH_IDENTITY_SCOPES = ['openid', 'email', 'profile', ...GOOGLE_DRIVE_SCOPES] as const;

// SECURITY REQUIREMENT:
// OAuth access token is cached strictly in JS memory — NEVER persisted to localStorage or sessionStorage.
let cachedAccessToken: string | null = null;
let cachedTokenExpiresAt = 0;
let cachedTokenStatus: DriveConnectionStatus = 'disconnected';
let cachedIdentity: GoogleIdentityProfile | null = null;
let gisLoadPromise: Promise<void> | null = null;

type AuthObserver = {
  onConnected?: (profile: GoogleIdentityProfile, accessToken: string) => void;
  onNeedsAuth?: (status: DriveConnectionStatus, lastProfile: GoogleIdentityProfile | null) => void;
};
const authObservers = new Set<AuthObserver>();

function notifyAuthObservers(): void {
  for (const obs of authObservers) {
    if (cachedIdentity && cachedAccessToken && cachedTokenStatus === 'connected') {
      obs.onConnected?.(cachedIdentity, cachedAccessToken);
    } else {
      obs.onNeedsAuth?.(cachedTokenStatus, cachedIdentity);
    }
  }
}

function getGoogleNamespace(): GoogleAccountsNamespace | null {
  const g = (
    globalThis as unknown as {
      google?: { accounts?: GoogleAccountsNamespace };
    }
  ).google;
  return g?.accounts ?? null;
}

async function ensureGisScriptLoaded(): Promise<void> {
  if (getGoogleNamespace()?.oauth2?.initTokenClient) return;
  if (typeof document === 'undefined') {
    throw new Error('Google OAuth hanya dapat dijalankan di lingkungan browser/WebView.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Perangkat sedang offline. Hubungkan internet untuk memberi izin Google Drive.');
  }
  if (!gisLoadPromise) {
    gisLoadPromise = new Promise<void>((resolve, reject) => {
      const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`) as HTMLScriptElement | null;
      if (existing) {
        if (getGoogleNamespace()?.oauth2?.initTokenClient) {
          resolve();
          return;
        }
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener(
          'error',
          () => reject(new Error('Gagal memuat Google Identity Services (periksa koneksi internet).')),
          { once: true }
        );
        return;
      }
      const script = document.createElement('script');
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        gisLoadPromise = null;
        reject(new Error('Gagal memuat layanan login Google. Periksa koneksi internet Anda.'));
      };
      document.head.appendChild(script);
    });
  }
  await gisLoadPromise;
  if (!getGoogleNamespace()?.oauth2?.initTokenClient) {
    throw new Error('Layanan OAuth Google tidak siap di browser ini.');
  }
}

async function fetchGoogleUserProfile(accessToken: string): Promise<GoogleIdentityProfile> {
  const res = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Gagal membaca profil akun Google (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as {
    sub?: string;
    email?: string;
    name?: string;
    picture?: string;
    email_verified?: boolean;
  };
  if (!data.email) {
    throw new Error('Akun Google tidak mengembalikan alamat email.');
  }
  return {
    uid: String(data.sub ?? data.email),
    email: data.email,
    displayName: data.name ?? data.email.split('@')[0] ?? 'Pengguna Google',
    photoURL: data.picture ?? null,
    emailVerified: Boolean(data.email_verified ?? true),
  };
}

function isNativeCapacitorRuntime(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function getNativeGooglePlugin(): NativeCapacitorGooglePlugin | null {
  if (!isNativeCapacitorRuntime()) return null;
  try {
    if (Capacitor.isPluginAvailable('NusaPosGoogleAuth')) {
      return NativeNusaPosGoogleAuth;
    }
  } catch {
    // Fallback to global Capacitor.Plugins lookup below
  }
  const plugins = (
    globalThis as unknown as {
      Capacitor?: { Plugins?: Record<string, NativeCapacitorGooglePlugin> };
    }
  ).Capacitor?.Plugins;
  if (!plugins) return null;
  return plugins.NusaPosGoogleAuth ?? plugins.GoogleAuth ?? plugins.SocialLogin ?? null;
}

export interface GoogleSignInOptions {
  /** Force Google account picker (used for "Pilih Akun" & "Ganti Akun"). */
  selectAccount?: boolean;
  /** Force re-consent when Drive permission expired or was revoked. */
  forceConsent?: boolean;
}

export interface GoogleSignInResult {
  profile: GoogleIdentityProfile;
  accessToken: string;
  grantedScopes: string[];
  runtime: 'web_gis_oauth' | 'android_native';
}

/**
 * Subscribes to direct Google OAuth in-memory session updates (no Firebase Auth).
 */
export function initGoogleAuthObserver(
  onConnected?: (profile: GoogleIdentityProfile, accessToken: string) => void,
  onNeedsAuth?: (status: DriveConnectionStatus, lastProfile: GoogleIdentityProfile | null) => void
): () => void {
  const obs: AuthObserver = { onConnected, onNeedsAuth };
  authObservers.add(obs);

  if (cachedIdentity && cachedAccessToken && Date.now() < cachedTokenExpiresAt) {
    onConnected?.(cachedIdentity, cachedAccessToken);
  } else {
    if (cachedAccessToken && Date.now() >= cachedTokenExpiresAt) {
      cachedAccessToken = null;
      cachedTokenStatus = 'expired';
    }
    onNeedsAuth?.(cachedTokenStatus, cachedIdentity);
  }

  return () => {
    authObservers.delete(obs);
  };
}

/**
 * Direct Google OAuth 2.0 Sign-In requesting `https://www.googleapis.com/auth/drive.file`
 * WITHOUT Firebase Auth or any paid SaaS quota.
 * Must be triggered from a user interaction (button click) to avoid popup blockers.
 */
export async function signInWithGoogleDrive(
  options: GoogleSignInOptions = {}
): Promise<GoogleSignInResult> {
  // 1. Native Android Capacitor OAuth plugin path (APK without Firebase, zero browser popups)
  if (isNativeCapacitorRuntime()) {
    const nativePlugin = getNativeGooglePlugin();
    if (!nativePlugin?.signIn) {
      throw new Error(
        'Plugin login Google native belum terpasang pada versi APK ini. Bangun ulang APK terbaru dari GitHub agar login Google langsung di aplikasi.'
      );
    }
    const nativeRes = await nativePlugin.signIn({
      scopes: [...OAUTH_IDENTITY_SCOPES],
      forceAccountPicker: Boolean(options.selectAccount || options.forceConsent),
    });
    if (!nativeRes?.accessToken) {
      throw new Error('Login Google Android tidak mengembalikan access token Drive yang valid.');
    }

    let profile: GoogleIdentityProfile | null = null;
    try {
      profile = await fetchGoogleUserProfile(nativeRes.accessToken);
    } catch {
      if (nativeRes.email) {
        profile = {
          uid: String(nativeRes.uid ?? nativeRes.id ?? nativeRes.email),
          email: nativeRes.email,
          displayName: nativeRes.displayName ?? nativeRes.name ?? nativeRes.email.split('@')[0],
          photoURL: nativeRes.photoURL ?? nativeRes.imageUrl ?? null,
          emailVerified: true,
        };
      }
    }

    if (!profile) {
      throw new Error('Gagal membaca profil akun Google setelah persetujuan. Periksa koneksi internet Anda.');
    }

    cachedIdentity = profile;
    cachedAccessToken = nativeRes.accessToken;
    cachedTokenExpiresAt = Date.now() + 50 * 60 * 1000;
    cachedTokenStatus = 'connected';
    notifyAuthObservers();
    return {
      profile,
      accessToken: nativeRes.accessToken,
      grantedScopes: [...GOOGLE_DRIVE_SCOPES],
      runtime: 'android_native',
    };
  }

  // 2. Direct Google Identity Services (GIS) OAuth 2.0 Token Client (Web browser, Zero Firebase!)
  await ensureGisScriptLoaded();
  const oauth2 = getGoogleNamespace()?.oauth2;
  if (!oauth2?.initTokenClient) {
    throw new Error('Google Identity Services tidak tersedia di perangkat ini.');
  }

  const clientId = getGoogleOAuthClientId();
  const promptMode = options.forceConsent
    ? 'consent select_account'
    : options.selectAccount
      ? 'select_account'
      : 'consent select_account';

  const tokenResp = await new Promise<GisTokenResponse>((resolve, reject) => {
    let settled = false;
    const tokenClient = oauth2.initTokenClient({
      client_id: clientId,
      scope: OAUTH_IDENTITY_SCOPES.join(' '),
      prompt: promptMode,
      callback: (resp) => {
        if (settled) return;
        settled = true;
        if (resp.error || !resp.access_token) {
          reject(
            new Error(
              resp.error_description ||
                resp.error ||
                'Izin Google Drive dibatalkan atau tidak diberikan.'
            )
          );
          return;
        }
        resolve(resp);
      },
      error_callback: (err) => {
        if (settled) return;
        settled = true;
        const isNativeAndroid = (() => {
          try {
            return Capacitor.isNativePlatform();
          } catch {
            return false;
          }
        })();
        if (isNativeAndroid) {
          reject(
            new Error(
              'Login Google langsung di APK Android memerlukan konfigurasi Android OAuth Client ID (Google Cloud Console). Sementara ini Anda tetap bisa bekerja offline penuh dan mencadangkan lewat menu Settings → Backup & Google Drive → Simpan ke Google Drive / Bagikan File.'
            )
          );
          return;
        }
        reject(
          new Error(
            err?.message ||
              (err?.type === 'popup_closed'
                ? 'Jendela izin Google ditutup sebelum selesai.'
                : 'Popup login Google diblokir atau gagal dibuka.')
          )
        );
      },
    });
    tokenClient.requestAccessToken({ prompt: promptMode });
  });

  const accessToken = String(tokenResp.access_token);
  const profile = await fetchGoogleUserProfile(accessToken);
  const ttlSec = Math.max(300, Number(tokenResp.expires_in ?? 3500));

  cachedIdentity = profile;
  cachedAccessToken = accessToken;
  cachedTokenExpiresAt = Date.now() + (ttlSec - 60) * 1000;
  cachedTokenStatus = 'connected';
  notifyAuthObservers();

  const granted = tokenResp.scope
    ? tokenResp.scope.split(/\s+/).filter(Boolean)
    : [...GOOGLE_DRIVE_SCOPES];

  return {
    profile,
    accessToken,
    grantedScopes: granted,
    runtime: 'web_gis_oauth',
  };
}

export function getInMemoryGoogleAccessToken(): string | null {
  if (!cachedAccessToken) return null;
  if (cachedTokenExpiresAt > 0 && Date.now() >= cachedTokenExpiresAt) {
    cachedAccessToken = null;
    cachedTokenStatus = 'expired';
    notifyAuthObservers();
    return null;
  }
  return cachedAccessToken;
}

export function getInMemoryGoogleProfile(): GoogleIdentityProfile | null {
  return cachedIdentity;
}

export function getInMemoryDriveTokenStatus(): DriveConnectionStatus {
  return cachedTokenStatus;
}

/**
 * Attempts zero-UI silent Google Drive token recovery after APK cold start
 * (Android Play Services AuthorizationClient) without disrupting the cashier/admin screen.
 */
export async function trySilentGoogleDriveSignIn(
  emailHint?: string | null
): Promise<GoogleSignInResult | null> {
  const existing = getInMemoryGoogleAccessToken();
  if (existing && cachedIdentity) {
    return {
      profile: cachedIdentity,
      accessToken: existing,
      grantedScopes: [...GOOGLE_DRIVE_SCOPES],
      runtime: isNativeCapacitorRuntime() ? 'android_native' : 'web_gis_oauth',
    };
  }

  if (!isNativeCapacitorRuntime()) {
    return null;
  }

  const nativePlugin = getNativeGooglePlugin();
  if (!nativePlugin?.silentSignIn) {
    return null;
  }

  try {
    const res = await nativePlugin.silentSignIn({
      scopes: [...OAUTH_IDENTITY_SCOPES],
      email: emailHint?.trim() || undefined,
    });
    if (!res?.available || !res.accessToken) {
      return null;
    }

    let profile: GoogleIdentityProfile | null = null;
    try {
      profile = await fetchGoogleUserProfile(res.accessToken);
    } catch {
      const resolvedEmail = res.email || emailHint || '';
      if (resolvedEmail) {
        profile = {
          uid: resolvedEmail,
          email: resolvedEmail,
          displayName: resolvedEmail.split('@')[0] || 'Pengguna Google',
          photoURL: null,
          emailVerified: true,
        };
      }
    }

    if (!profile) {
      return null;
    }

    cachedIdentity = profile;
    cachedAccessToken = res.accessToken;
    cachedTokenExpiresAt = Date.now() + 50 * 60 * 1000;
    cachedTokenStatus = 'connected';
    notifyAuthObservers();

    return {
      profile,
      accessToken: res.accessToken,
      grantedScopes: [...GOOGLE_DRIVE_SCOPES],
      runtime: 'android_native',
    };
  } catch {
    return null;
  }
}

/**
 * Resolves an active Drive access token from memory, silent Android recovery, or optional
 * interactive sign-in (only when triggered by an explicit user tap).
 */
export async function ensureActiveDriveToken(opts?: {
  emailHint?: string | null;
  allowInteractive?: boolean;
}): Promise<string | null> {
  const existing = getInMemoryGoogleAccessToken();
  if (existing) return existing;

  const silent = await trySilentGoogleDriveSignIn(opts?.emailHint);
  if (silent?.accessToken) {
    return silent.accessToken;
  }

  if (opts?.allowInteractive) {
    const interactive = await signInWithGoogleDrive({
      selectAccount: !opts?.emailHint,
    });
    return interactive.accessToken;
  }

  return null;
}

/**
 * Called automatically when Google Drive API returns HTTP 401 (expired) or 403 (revoked/insufficient scope).
 */
export function markGoogleTokenInvalid(reason: 'expired' | 'revoked'): void {
  cachedAccessToken = null;
  cachedTokenExpiresAt = 0;
  cachedTokenStatus = reason;
  notifyAuthObservers();
}

/**
 * Revokes the Google OAuth token in memory & via Google OAuth revoke endpoint.
 * NEVER touches local POS SQLite/IndexedDB data or branch_inventory.
 */
export async function signOutGoogleAccount(): Promise<void> {
  const prevToken = cachedAccessToken;
  cachedAccessToken = null;
  cachedTokenExpiresAt = 0;
  cachedIdentity = null;
  cachedTokenStatus = 'disconnected';
  notifyAuthObservers();

  const nativePlugin = getNativeGooglePlugin();
  if (nativePlugin?.signOut) {
    try {
      await nativePlugin.signOut();
    } catch {
      // Ignore native sign-out errors during cleanup
    }
  }

  if (prevToken) {
    try {
      getGoogleNamespace()?.oauth2?.revoke?.(prevToken);
    } catch {
      // Safe fallback
    }
  }
}
