/**
 * Browser Firebase Web SDK Module for Amanmart DSS
 * Bundled via `bun build` into frontend/js/firebase-bundle.js
 * Implements Google Sign-In (signInWithPopup only), 127.0.0.1->localhost guard,
 * embedded iframe fallback, gated Firestore realtime listeners, and structured FirestoreErrorInfo.
 */
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as fbSignOut,
  onAuthStateChanged,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  collection,
  query,
  where,
  onSnapshot,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
};

export function handleFirestoreError(error, operationType, path) {
  const u = auth.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid ?? null,
      email: u?.email ?? null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId ?? null,
      providerInfo:
        u?.providerData?.map((p) => ({ providerId: p.providerId, email: p.email })) || [],
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function getStandaloneUrl() {
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') {
    standaloneUrl.hostname = 'localhost';
  }
  return standaloneUrl.toString();
}

export function isEmbeddedPreview() {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export async function signInWithGoogle() {
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') {
    standaloneUrl.hostname = 'localhost';
    window.location.replace(standaloneUrl.toString());
    return null;
  }
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await signInWithPopup(auth, provider);
  return cred.user;
}

export async function signOutUser() {
  await fbSignOut(auth);
}

export async function getFreshIdToken(forceRefresh = false) {
  const u = auth.currentUser;
  if (!u) return null;
  return await u.getIdToken(forceRefresh);
}

export function watchAuthAndRealtime({ onAuthChange, onUserProfile, onNotifications }) {
  let unsubUser = null;
  let unsubNotifs = null;

  function cleanupListeners() {
    if (unsubUser) {
      unsubUser();
      unsubUser = null;
    }
    if (unsubNotifs) {
      unsubNotifs();
      unsubNotifs = null;
    }
  }

  return onAuthStateChanged(auth, async (user) => {
    cleanupListeners();
    if (!user) {
      if (onAuthChange) onAuthChange(null);
      return;
    }

    if (onAuthChange) await onAuthChange(user);

    // Attach gated Firestore realtime listeners ONLY after authenticated
    unsubUser = onSnapshot(
      doc(db, 'users', user.uid),
      (snap) => {
        if (snap.exists() && onUserProfile) {
          onUserProfile({ id: snap.id, ...snap.data() });
        }
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.GET, `users/${user.uid}`);
        } catch {
          // surfaced in console as structured FirestoreErrorInfo
        }
      }
    );

    unsubNotifs = onSnapshot(
      query(collection(db, 'notifications'), where('isBroadcast', '==', true)),
      (snap) => {
        const list = [];
        snap.forEach((d) => list.push({ id: d.id, ...d.data() }));
        list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        if (onNotifications) onNotifications(list);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'notifications');
        } catch {
          // surfaced in console as structured FirestoreErrorInfo
        }
      }
    );
  });
}

// Expose globally for existing frontend/js/api.js and frontend/js/app.js
window.AmanmartFirebase = {
  app,
  db,
  auth,
  OperationType,
  handleFirestoreError,
  getStandaloneUrl,
  isEmbeddedPreview,
  signInWithGoogle,
  signOutUser,
  getFreshIdToken,
  watchAuthAndRealtime,
};
