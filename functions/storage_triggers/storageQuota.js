import { onObjectFinalized, onObjectDeleted } from 'firebase-functions/v2/storage';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import './firebase.js'; // Ensure firebase is initialized
import { FUNCTION_REGION, CORS_ORIGINS, DEFAULT_CLASS_QUOTA_BYTES } from './config.js';

const db = getFirestore();
const adminStorage = getStorage();

async function deleteFileWithoutDecrement(file) {
  if (typeof file?.setMetadata === 'function') {
    await file.setMetadata({ metadata: { skipDeleteDecrement: 'true' } });
  }
  await file.delete();
}

function resolveEffectiveStorageQuota(rawQuota) {
  const n = Number(rawQuota);
  // Fail closed: missing, zero, or negative storageQuota falls back to DEFAULT_CLASS_QUOTA_BYTES (never unlimited!)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CLASS_QUOTA_BYTES;
}

/**
 * Resolves the class ID and the quota usage field for any Storage file path.
 * Supports all classroom assets: screenshots, student videos, lecture recordings,
 * subtitles, audio clips, irregularities, zip archives, task attachments/demos,
 * student submissions, and AI incident dossier reports.
 * @param {string} filePath
 * @returns {{ classId: string, usageField: string } | null}
 */
export function getStorageCategoryAndClass(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const parts = filePath.split('/');
  if (parts.length < 3) return null;

  // Handle classes/{classId}/tasks/...
  if (parts[0] === 'classes') {
    return { classId: parts[1], usageField: 'storageUsageTasks' };
  }

  const classId = parts[1];
  if (parts[0] === 'screenshots') {
    return { classId, usageField: 'storageUsageScreenShots' };
  } else if (parts[0] === 'videos') {
    return { classId, usageField: 'storageUsageVideos' };
  } else if (parts[0] === 'recordings' || parts[0] === 'subtitles') {
    return { classId, usageField: 'storageUsageRecordings' };
  } else if (parts[0] === 'audio') {
    return { classId, usageField: 'storageUsageAudio' };
  } else if (parts[0] === 'irregularities') {
    return { classId, usageField: 'storageUsageIrregularities' };
  } else if (parts[0] === 'zips') {
    return { classId, usageField: 'storageUsageZips' };
  } else if (parts[0] === 'tasks' || parts[0] === 'submissions') {
    return { classId, usageField: 'storageUsageTasks' };
  } else if (parts[0] === 'reports') {
    return { classId, usageField: 'storageUsageReports' };
  } else if (parts[0] === 'projectMeetings') {
    return { classId, usageField: 'storageUsageProjectMeetings' };
  } else if (parts[0] === 'broadcasts') {
    return { classId, usageField: 'storageUsageScreenShots' };
  } else if (parts[0] === 'temp_ai') {
    return { classId, usageField: 'storageUsageScreenShots' };
  }

  return null;
}

// Function to update storage usage when a file is uploaded
export const updateStorageUsageOnUpload = onObjectFinalized({
  region: FUNCTION_REGION,
  cpu: 'gcf_gen1'
}, async (event) => {
  const filePath = event.data.name;
  const size = event.data.size;

  const target = getStorageCategoryAndClass(filePath);
  if (!target) {
    console.log(`Ignoring file: ${filePath} as it is not in a tracked folder or invalid structure.`);
    return;
  }

  const { classId, usageField } = target;
  const fileSize = parseInt(size, 10);

  if (isNaN(fileSize) || fileSize === 0) {
    console.log(`Ignoring file with invalid size: ${fileSize}`);
    return;
  }

  const customMeta = event.data?.metadata || {};
  if (customMeta.isRemuxOverwrite === 'true') {
    console.log(`Ignoring remux overwrite for ${filePath} (isRemuxOverwrite=true).`);
    return;
  }

  // Dispatch lecture.webm EBML indexing only for matching lecture recordings (avoids 44K+/day 2GiB trigger invocations)
  const lectureMatch = filePath.match(/^recordings\/([^/]+)\/([^/]+)\/lecture\.webm$/);
  if (lectureMatch && customMeta.hasCuesIndex !== 'true') {
    const [, lecClassId, lecSessionId] = lectureMatch;
    await db.collection('lectureIndexJobs').doc(`${lecClassId}_${lecSessionId}_${Date.now()}`).set({
      filePath,
      bucket: event.bucket,
      metadata: customMeta,
      classId: lecClassId,
      sessionId: lecSessionId,
      createdAt: FieldValue.serverTimestamp(),
    }).catch((err) => console.warn(`Could not enqueue lectureIndexJob for ${filePath}:`, err));
  }

  console.log(`Updating storage for class ${classId} by ${fileSize} bytes for ${usageField}.`);

  const classRef = db.collection('classes').doc(classId);
  const storageRef = classRef.collection('metadata').doc('storage');
    
  try {
    const updatePayload = {
      storageUsage: FieldValue.increment(fileSize),
      [usageField]: FieldValue.increment(fileSize)
    };
    await storageRef.update(updatePayload);
    console.log(`Successfully updated storage usage for class ${classId}.`);

    const classDoc = await classRef.get();
    const storageDoc = await storageRef.get();

    if (classDoc.exists) {
      const classData = classDoc.data() || {};
      const storageData = storageDoc.data() || {};
      const usage = storageData.storageUsage || 0;
      const quota = resolveEffectiveStorageQuota(classData.storageQuota);

      if (usage > quota) {
        console.log(`Quota exceeded for class ${classId}. Usage: ${usage}, Quota: ${quota}. Deleting file: ${filePath}`);
                
        const bucket = adminStorage.bucket(event.bucket);
        const file = bucket.file(filePath);
        await deleteFileWithoutDecrement(file);
        console.log(`Successfully deleted ${filePath}.`);
                
        const revertPayload = {
          storageUsage: FieldValue.increment(-fileSize),
          [usageField]: FieldValue.increment(-fileSize)
        };
        await storageRef.update(revertPayload);
        console.log(`Reverted storage usage increment for ${classId}.`);
      }
    }

  } catch (error) {
    if (error.code === 5) { // NOT_FOUND on the update, meaning the storage doc doesn't exist
      console.log(`Handling NOT_FOUND error for storage doc on class ${classId}.`);
      const classDoc = await classRef.get();
      if (classDoc.exists) {
        const classData = classDoc.data() || {};
        const quota = resolveEffectiveStorageQuota(classData.storageQuota);

        if (fileSize > quota) {
          console.log(`Quota exceeded for class ${classId} on first upload. Deleting file: ${filePath}`);
          const bucket = adminStorage.bucket(event.bucket);
          await deleteFileWithoutDecrement(bucket.file(filePath));
          console.log(`Successfully deleted ${filePath}.`);
        } else {
          const initialPayload = { 
            storageUsage: fileSize,
            [usageField]: fileSize
          };
          await storageRef.set(initialPayload);
          console.log(`Initialized storageUsage for class ${classId}.`);
        }
      } else {
        console.error(`Class document ${classId} not found. Deleting orphaned file: ${filePath}`);
        const bucket = adminStorage.bucket(event.bucket);
        await deleteFileWithoutDecrement(bucket.file(filePath));
        console.log('Successfully deleted orphaned file.');
      }
    } else {
      console.error(`Failed to update storage usage for class ${classId}:`, error);
      throw error;
    }
  }
});

// Function to update storage usage when a file is deleted
export const updateStorageUsageOnDelete = onObjectDeleted({
  region: FUNCTION_REGION,
  cpu: 'gcf_gen1'
}, async (event) => {
  const filePath = event.data.name;
  const size = event.data.size;

  const target = getStorageCategoryAndClass(filePath);
  if (!target) {
    console.log(`Ignoring file: ${filePath} as it is not in a tracked folder or invalid structure.`);
    return;
  }

  const { classId, usageField } = target;
  const fileSize = parseInt(size, 10);

  if (isNaN(fileSize) || fileSize === 0) {
    console.log(`Ignoring file with invalid size: ${fileSize}`);
    return;
  }

  const customMeta = event.data?.metadata || {};
  if (customMeta.skipDeleteDecrement === 'true') {
    console.log(`Skipping decrement for internal/quota-rejected deletion of ${filePath}.`);
    return;
  }

  console.log(`Decreasing storage for class ${classId} by ${fileSize} bytes for ${usageField}.`);

  const classRef = db.collection('classes').doc(classId);
  const storageRef = classRef.collection('metadata').doc('storage');

  try {
    let decField = fileSize;
    let decTotal = fileSize;

    try {
      const docSnap = await storageRef.get();
      if (docSnap && (docSnap.exists === true || (typeof docSnap.exists === 'function' && docSnap.exists()))) {
        const currentData = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
        const hasField = usageField in currentData;
        const currentFieldVal = Number(currentData[usageField]) || 0;
        const currentTotalVal = Number(currentData.storageUsage) || 0;

        // Self-heal negative balance if already <= 0
        if (hasField && currentFieldVal <= 0 && currentTotalVal <= 0) {
          console.log(`Class ${classId} already has 0 or negative storage for ${usageField}. Skipping decrement to prevent negative drift.`);
          if (currentFieldVal < 0 || currentTotalVal < 0) {
            await storageRef.update({
              [usageField]: Math.max(0, currentFieldVal),
              storageUsage: Math.max(0, currentTotalVal)
            }).catch(() => {});
          }
          return;
        }

        // Never decrement below 0 if field exists
        if (hasField) decField = Math.min(fileSize, Math.max(0, currentFieldVal));
        if ('storageUsage' in currentData) decTotal = Math.min(fileSize, Math.max(0, currentTotalVal));
      }
    } catch (getErr) {
      console.warn(`Could not read storage doc before decrement for class ${classId}:`, getErr);
    }

    if (decField > 0 || decTotal > 0) {
      const updatePayload = {};
      if (decField > 0) updatePayload[usageField] = FieldValue.increment(-decField);
      if (decTotal > 0) updatePayload.storageUsage = FieldValue.increment(-decTotal);

      await storageRef.update(updatePayload);
      console.log(`Successfully decreased storage usage for class ${classId} (decField: ${decField}, decTotal: ${decTotal}).`);
    }
  } catch (error) {
    console.error(`Failed to decrease storage usage for class ${classId}:`, error);
  }
});

/**
 * Callable function to audit and synchronize Cloud Storage usage for a class.
 * Scans physical blobs across all class directories and updates metadata/storage.
 */
export const recalculateStorageUsage = onCall({
  region: FUNCTION_REGION,
  cors: CORS_ORIGINS,
  enforceAppCheck: true,
  memory: '512MiB',
  timeoutSeconds: 300,
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'The function must be called while authenticated.');
  }

  const { classId } = request.data || {};
  if (!classId) {
    throw new HttpsError('invalid-argument', 'Missing classId.');
  }

  // Authorization Check: Must be admin or verified teacher assigned to this specific class
  const isAdmin = request.auth.token?.role === 'admin';
  if (!isAdmin && request.auth.token?.email_verified !== true) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  let isAuthorizedTeacher = isAdmin;
  const hasTeacherRole = isAdmin || request.auth.token?.role === 'teacher';
  const callerUid = request.auth.uid;
  const callerEmail = (request.auth.token?.email || '').trim().toLowerCase();

  if (!isAuthorizedTeacher && hasTeacherRole && (callerUid || callerEmail)) {
    try {
      const classDoc = await db.collection('classes').doc(classId).get();
      if (classDoc?.exists) {
        const cData = (typeof classDoc.data === 'function' ? classDoc.data() : classDoc.data) || {};
        const matchesUid = Boolean(
          callerUid && (
            cData.ownerUid === callerUid ||
            cData.teacherUid === callerUid ||
            cData.createdBy === callerUid ||
            (cData.teachers && typeof cData.teachers === 'object' && Boolean(cData.teachers[callerUid]))
          )
        );
        const matchesEmail = Boolean(
          callerEmail && (
            (cData.teacherEmail && String(cData.teacherEmail).trim().toLowerCase() === callerEmail) ||
            (Array.isArray(cData.teacherEmails) && cData.teacherEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === callerEmail))
          )
        );
        if (matchesUid || matchesEmail) {
          isAuthorizedTeacher = true;
        }
      }
    } catch (e) {
      console.warn('Error checking teacher authorization:', e);
    }
  }

  if (!isAuthorizedTeacher) {
    throw new HttpsError('permission-denied', 'Only teachers assigned to this class can recalculate storage.');
  }

  const results = await recalculateStorageUsageInternal(classId);

  return {
    status: 'success',
    message: `Storage recalculated successfully. Total usage: ${(results.storageUsage / (1024 * 1024)).toFixed(2)} MB.`,
    ...results,
  };
});

/**
 * Internal helper to audit and reconcile class storage usage directly against GCS bucket prefixes.
 * Can be called by storageQuota onCall or internally by purge routines.
 * @param {string} classId
 * @returns {Promise<Object>}
 */
export async function recalculateStorageUsageInternal(classId) {
  const bucket = adminStorage.bucket();
  const categories = [
    { prefix: `screenshots/${classId}/`, field: 'storageUsageScreenShots' },
    { prefix: `videos/${classId}/`, field: 'storageUsageVideos' },
    { prefix: `zips/${classId}/`, field: 'storageUsageZips' },
    { prefix: `audio/${classId}/`, field: 'storageUsageAudio' },
    { prefix: `recordings/${classId}/`, field: 'storageUsageRecordings' },
    { prefix: `subtitles/${classId}/`, field: 'storageUsageRecordings' },
    { prefix: `irregularities/${classId}/`, field: 'storageUsageIrregularities' },
    { prefix: `classes/${classId}/tasks/`, field: 'storageUsageTasks' },
    { prefix: `tasks/${classId}/`, field: 'storageUsageTasks' },
    { prefix: `submissions/${classId}/`, field: 'storageUsageTasks' },
    { prefix: `reports/${classId}/`, field: 'storageUsageReports' },
    { prefix: `projectMeetings/${classId}/`, field: 'storageUsageProjectMeetings' },
    { prefix: `broadcasts/${classId}/`, field: 'storageUsageScreenShots' },
    { prefix: `temp_ai/${classId}/`, field: 'storageUsageScreenShots' },
  ];

  const results = {
    storageUsageScreenShots: 0,
    storageUsageVideos: 0,
    storageUsageZips: 0,
    storageUsageAudio: 0,
    storageUsageRecordings: 0,
    storageUsageIrregularities: 0,
    storageUsageTasks: 0,
    storageUsageReports: 0,
    storageUsageProjectMeetings: 0,
    storageUsage: 0,
  };

  // Fail closed: if ANY category scan fails, abort rather than overwriting usage with 0
  for (const cat of categories) {
    const [files] = await bucket.getFiles({ prefix: cat.prefix });
    let catTotal = 0;
    for (const file of files) {
      const metadata = file.metadata || {};
      const sz = parseInt(metadata.size, 10);
      if (!isNaN(sz) && sz > 0) {
        catTotal += sz;
      }
    }
    results[cat.field] = (results[cat.field] || 0) + catTotal;
    results.storageUsage += catTotal;
  }

  const storageRef = db.collection('classes').doc(classId).collection('metadata').doc('storage');
  const classRef = db.collection('classes').doc(classId);

  await storageRef.set({
    ...results,
    lastAuditedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  try {
    await classRef.set({
      storageUsage: results.storageUsage,
    }, { merge: true });
  } catch (e) {
    console.warn(`Could not sync storageUsage to class ${classId}:`, e);
  }

  console.log(`Audited and synchronized storage usage for class ${classId}:`, results);
  return results;
}

