import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

if (getApps().length === 0) {
  let firebaseConfigProjectId = '';
  try {
    if (process.env.FIREBASE_CONFIG) {
      firebaseConfigProjectId = JSON.parse(process.env.FIREBASE_CONFIG)?.projectId || '';
    }
  } catch {}
  const projectId =
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    firebaseConfigProjectId ||
    '';

  if (projectId) {
    initializeApp({
      projectId,
      storageBucket: process.env.STORAGE_BUCKET_NAME || `${projectId}.firebasestorage.app`,
    });
  } else {
    initializeApp();
  }
}

try {
  getFirestore().settings({ ignoreUndefinedProperties: true });
} catch {}
