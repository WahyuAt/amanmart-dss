/**
 * Firebase Admin SDK & Firestore Enterprise Connector for Amanmart DSS Server.
 * Uses named Firestore Enterprise DB from firebase-applet-config.json and verifies Firebase ID tokens.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.resolve(__dirname, '../firebase-applet-config.json');
export const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

export const BOOTSTRAP_ADMIN_EMAIL = 'wahyu.tarumadoya@gmail.com';

const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp({ projectId: firebaseConfig.projectId });

export const adminAuth = getAuth(adminApp);
export const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

export const ROLE_NAMES = {
  owner_admin: 'Owner / Admin IT',
  store_manager: 'Manajer Toko / Operasional & Promo',
  purchasing_staff: 'Staff Purchasing / Data',
};

export async function getAllParameters() {
  const snap = await db.collection('system_parameters').get();
  const params = {};
  snap.forEach((doc) => {
    const d = doc.data();
    params[doc.id] = d.value;
  });
  return params;
}

export async function logAudit(userId, userName, userEmail, actionType, detail = {}) {
  const id = `aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await db.collection('audit_logs').doc(id).set({
    id,
    userId: userId || 'system',
    fullName: userName || 'Sistem',
    email: userEmail || '',
    actionType,
    detail,
    createdAt: new Date().toISOString(),
  });
}

/**
 * Resolve or auto-provision a Firebase-authenticated user's RBAC profile in Firestore.
 * Bootstraps owner_admin strictly for BOOTSTRAP_ADMIN_EMAIL with email_verified === true.
 */
export async function resolveOrProvisionUser(decoded) {
  const uid = decoded.uid;
  const email = String(decoded.email || '').toLowerCase();
  const emailVerified = Boolean(decoded.email_verified);
  const displayName = decoded.name || email.split('@')[0] || 'Pengguna Amanmart';
  const photoURL = decoded.picture || '';
  const now = new Date().toISOString();

  const userRef = db.collection('users').doc(uid);
  const privRef = db.collection('users_private').doc(uid);
  const snap = await userRef.get();

  if (!snap.exists) {
    const isBootstrapAdmin = email === BOOTSTRAP_ADMIN_EMAIL && emailVerified;
    const role = isBootstrapAdmin ? 'owner_admin' : 'purchasing_staff';
    const profile = {
      uid,
      displayName,
      photoURL,
      role,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const priv = {
      uid,
      email,
      createdAt: now,
      updatedAt: now,
    };
    await Promise.all([userRef.set(profile), privRef.set(priv)]);
    await logAudit(uid, displayName, email, 'user_first_signin', { role });
    return {
      id: uid,
      full_name: profile.displayName,
      email,
      photo_url: profile.photoURL,
      role_code: profile.role,
      role_name: ROLE_NAMES[profile.role] || profile.role,
      is_active: profile.isActive,
    };
  }

  const data = snap.data();
  // Ensure bootstrap admin always keeps owner_admin & active access
  let role = data.role || 'purchasing_staff';
  let isActive = data.isActive !== false;
  if (email === BOOTSTRAP_ADMIN_EMAIL && emailVerified && (role !== 'owner_admin' || !isActive)) {
    role = 'owner_admin';
    isActive = true;
    await userRef.update({ role, isActive, updatedAt: now });
  }
  await privRef.set({ uid, email, updatedAt: now }, { merge: true });

  return {
    id: uid,
    full_name: data.displayName || displayName,
    email,
    photo_url: data.photoURL || photoURL,
    role_code: role,
    role_name: ROLE_NAMES[role] || role,
    is_active: isActive,
  };
}

/**
 * Express middleware: verifies Firebase ID token via Admin SDK.
 */
export async function requireAuth(req, res, next) {
  try {
    let token = null;
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (req.query.token) {
      token = String(req.query.token);
    }

    if (!token) {
      return res.status(401).json({ detail: 'Autentikasi Google diperlukan untuk mengakses fitur ini.' });
    }

    const decoded = await adminAuth.verifyIdToken(token);
    const user = await resolveOrProvisionUser(decoded);
    if (!user.is_active) {
      return res.status(403).json({ detail: 'Akun ini sedang dinonaktifkan. Hubungi Owner/Admin.' });
    }
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ detail: 'Sesi Google tidak valid atau telah berakhir. Silakan masuk kembali.' });
  }
}

export function requireRoles(allowedRoles) {
  return [
    requireAuth,
    (req, res, next) => {
      if (!allowedRoles.includes(req.user.role_code)) {
        return res.status(403).json({
          detail: `Akses ditolak. Fitur ini hanya tersedia untuk peran: ${allowedRoles.join(', ')}.`,
        });
      }
      next();
    },
  ];
}
