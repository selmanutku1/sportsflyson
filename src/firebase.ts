import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  initializeAuth,
  setPersistence,
  browserSessionPersistence,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  type Auth,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDocFromServer,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import { isNativeCapacitorApp } from './utils/mobileBridge';

// Resolve configuration from Vercel environment variables or bundled config
const metaEnv = typeof import.meta !== 'undefined' ? (import.meta as any).env || {} : {};

export const activeFirebaseConfig = {
  projectId: metaEnv.VITE_FIREBASE_PROJECT_ID || firebaseConfig.projectId,
  appId: metaEnv.VITE_FIREBASE_APP_ID || firebaseConfig.appId,
  apiKey: metaEnv.VITE_FIREBASE_API_KEY || firebaseConfig.apiKey,
  authDomain: metaEnv.VITE_FIREBASE_AUTH_DOMAIN || firebaseConfig.authDomain,
  firestoreDatabaseId: metaEnv.VITE_FIRESTORE_DATABASE_ID || metaEnv.VITE_FIREBASE_DATABASE_ID || firebaseConfig.firestoreDatabaseId,
  storageBucket: metaEnv.VITE_FIREBASE_STORAGE_BUCKET || firebaseConfig.storageBucket,
  messagingSenderId: metaEnv.VITE_FIREBASE_MESSAGING_SENDER_ID || firebaseConfig.messagingSenderId,
};

// Initialize Firebase App singleton
export const app = getApps().length > 0 ? getApp() : initializeApp(activeFirebaseConfig);

// Initialize Firestore with the provisioned database ID
export const db = getFirestore(app, activeFirebaseConfig.firestoreDatabaseId);

// Persist Firebase Auth session across preview reloads until explicit logout.
const preferredPersistence = browserLocalPersistence;

let authInstance: Auth;
try {
  authInstance = initializeAuth(app, {
    persistence: preferredPersistence,
    popupRedirectResolver: browserPopupRedirectResolver,
  });
} catch {
  authInstance = getAuth(app);
  setPersistence(authInstance, preferredPersistence).catch(() => {});
}
export const auth: Auth = authInstance;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

const FIRESTORE_QUOTA_COOLDOWN_MS = 10 * 60 * 1000; // 10 dakika boyunca gereksiz tekrar isteklerini durdur
const FIRESTORE_QUOTA_STORAGE_KEY = `sportsfly_fs_quota_until_${
  activeFirebaseConfig.projectId || 'default'
}_${activeFirebaseConfig.firestoreDatabaseId || 'default'}`;

let firestoreQuotaExhaustedUntil = 0;
let firestoreQuotaWarningLogged = false;

export function isFirestoreQuotaExceededError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('free daily read units')
  );
}

export function isFirestoreQuotaExhausted(): boolean {
  const now = Date.now();
  if (firestoreQuotaExhaustedUntil > now) {
    return true;
  }
  if (typeof window !== 'undefined') {
    try {
      const stored = Number(sessionStorage.getItem(FIRESTORE_QUOTA_STORAGE_KEY) || '0');
      if (Number.isFinite(stored) && stored > now) {
        firestoreQuotaExhaustedUntil = stored;
        return true;
      }
      if (stored > 0 && stored <= now) {
        sessionStorage.removeItem(FIRESTORE_QUOTA_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
  return false;
}

export function markFirestoreQuotaExhausted(): void {
  const until = Date.now() + FIRESTORE_QUOTA_COOLDOWN_MS;
  firestoreQuotaExhaustedUntil = until;
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.setItem(FIRESTORE_QUOTA_STORAGE_KEY, String(until));
      window.dispatchEvent(new CustomEvent('sportsfly_firestore_quota_exhausted'));
    } catch {
      // ignore storage errors
    }
  }
  if (!firestoreQuotaWarningLogged) {
    firestoreQuotaWarningLogged = true;
    console.warn(
      '[SportsFly] Firestore günlük ücretsiz okuma/yazma kotası dolduğu için veriler yerel önbellekten (localStorage) çalıştırılıyor.'
    );
  }
}

export function clearFirestoreQuotaExhausted(): void {
  firestoreQuotaExhaustedUntil = 0;
  firestoreQuotaWarningLogged = false;
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.removeItem(FIRESTORE_QUOTA_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  if (isFirestoreQuotaExceededError(error)) {
    markFirestoreQuotaExhausted();
  }

  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };

  if (!isFirestoreQuotaExceededError(error)) {
    // Enhanced Diagnostic Logging for non-quota issues (e.g. permission rules)
    console.error('[Diagnostic] Firestore Operation Failed: ', {
      operationType,
      path,
      error: errInfo.error,
      isCorsError: errInfo.error.includes('CORS') || errInfo.error.includes('fetch'),
      isPermissionError: errInfo.error.includes('permission'),
      firebaseConfigUsed: {
        databaseId: activeFirebaseConfig.firestoreDatabaseId || 'default',
        projectId: activeFirebaseConfig.projectId || (app as any).options?.projectId,
      },
      fullDetails: errInfo,
    });
  }

  throw new Error(JSON.stringify(errInfo));
}

// Validate connection to Firestore on boot
export async function testFirestoreConnection(): Promise<void> {
  if (isFirestoreQuotaExhausted()) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (isFirestoreQuotaExceededError(error)) {
      markFirestoreQuotaExhausted();
      return;
    }
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firestore connection failed: client is offline. Please check your Firebase configuration.');
    }
  }
}

