import { initializeApp, getApps } from "firebase/app";
import { getAuth } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getStorage } from "firebase/storage";
import { getFunctions } from "firebase/functions";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";

const isLocalhost = typeof window !== 'undefined' && (
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1' ||
  window.location.hostname === '::1' ||
  window.location.hostname.endsWith('.local')
);

// In accordance with Firebase App Check security guidelines:
// Debug provider is strictly restricted to local development (localhost) when explicitly configured via env.
// Debug tokens must never be hardcoded or shipped to production.
if (typeof window !== 'undefined' && isLocalhost && import.meta.env.DEV && import.meta.env.VITE_APPCHECK_DEBUG_TOKEN) {
  self.FIREBASE_APPCHECK_DEBUG_TOKEN = import.meta.env.VITE_APPCHECK_DEBUG_TOKEN;
}

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || import.meta.env.VITE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || import.meta.env.VITE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || import.meta.env.VITE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || import.meta.env.VITE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || import.meta.env.VITE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID || import.meta.env.VITE_APP_ID
};

let app;
if (!getApps().length) {
  app = initializeApp(firebaseConfig);
} else {
  app = getApps()[0];
}

const recaptchaKey = import.meta.env.VITE_RECAPTCHA_SITE_KEY || import.meta.env.VITE_FIREBASE_RECAPTCHA_SITE_KEY;
const isPlaceholderKey = !recaptchaKey || recaptchaKey === '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';

let appCheck = null;

/**
 * Ensures Firebase App Check is initialized (can be called lazily if the user initially landed on /live/).
 */
export function ensureAppCheckInitialized() {
  if (appCheck || typeof window === 'undefined') return appCheck;
  if (import.meta.env.VITE_ENABLE_APP_CHECK === 'false' && import.meta.env.DEV) {
    return null;
  }
  if (isPlaceholderKey) {
    if (!import.meta.env.DEV) {
      console.error('[AppCheck] Missing or placeholder reCAPTCHA Enterprise site key in production build.');
    }
    return null;
  }
  try {
    const rawKey = recaptchaKey;
    const siteKey = rawKey.includes('/keys/') ? rawKey.split('/keys/')[1] : rawKey;
    appCheck = initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(siteKey),
      isTokenAutoRefreshEnabled: true
    });
    console.info('[AppCheck] Initialized successfully with ReCaptchaEnterpriseProvider.');
  } catch (err) {
    console.warn('[AppCheck] initialization notice:', err);
  }
  return appCheck;
}

// Initialize App Check immediately on all standard authenticated routes
const isPublicSpectatorRoute = typeof window !== 'undefined' && window.location?.pathname?.startsWith('/live/');
if (!isPublicSpectatorRoute) {
  ensureAppCheckInitialized();
}

const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);
const functions = getFunctions(app, import.meta.env.VITE_REGION || import.meta.env.VITE_FIREBASE_REGION || 'asia-east2');

if (import.meta.env.DEV) {
  window.auth = auth;
  window.appCheck = appCheck;
}

export { auth, db, storage, functions, app, appCheck };
export default app;
