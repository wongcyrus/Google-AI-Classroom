import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const db = getFirestore();

function resolveClassAndMetaRefs(classId) {
  let classDocRef = null;
  let aiMetaRef = null;

  if (typeof db?.collection === 'function') {
    const classesCol = db.collection('classes');
    if (classesCol && typeof classesCol.doc === 'function') {
      classDocRef = classesCol.doc(classId);
      if (classDocRef && typeof classDocRef.collection === 'function') {
        const metaCol = classDocRef.collection('metadata');
        if (metaCol && typeof metaCol.doc === 'function') {
          aiMetaRef = metaCol.doc('ai');
        }
      }
    }
  }

  if (!classDocRef && typeof db?.doc === 'function') {
    classDocRef = db.doc(`classes/${classId}`);
  }
  if (!aiMetaRef && typeof db?.doc === 'function') {
    aiMetaRef = db.doc(`classes/${classId}/metadata/ai`);
  }

  return { classDocRef, aiMetaRef };
}

/**
 * Checks if a class has enough quota for an estimated cost.
 * Fail-closed: returns false when classId is missing, class does not exist,
 * aiQuota is missing/invalid, or Firestore lookup fails.
 * @param {string} classId - The ID of the class.
 * @param {number} estimatedCost - The estimated cost of the job.
 * @returns {Promise<boolean>} True if the class has enough quota, false otherwise.
 */
export async function checkQuota(classId, estimatedCost) {
  if (!classId || typeof classId !== 'string' || classId === 'unknown_class') {
    console.warn('checkQuota called without a valid classId (fail-closed).');
    return false;
  }

  const normalizedEstimate = Number(estimatedCost);
  if (!Number.isFinite(normalizedEstimate) || normalizedEstimate < 0) {
    console.warn(`checkQuota called with invalid estimatedCost (${estimatedCost}) for class ${classId} (fail-closed).`);
    return false;
  }

  try {
    const { classDocRef, aiMetaRef } = resolveClassAndMetaRefs(classId);

    const [classDoc, aiMetaDoc] = await Promise.all([
      typeof classDocRef?.get === 'function' ? classDocRef.get() : Promise.resolve(null),
      typeof aiMetaRef?.get === 'function' ? aiMetaRef.get() : Promise.resolve(null),
    ]);

    if (!classDoc?.exists) {
      console.warn(`Class document not found for classId: ${classId}. Failing closed (quota denied).`);
      return false;
    }

    const DEFAULT_CLASS_AI_QUOTA = 10;
    const data = typeof classDoc.data === 'function' ? classDoc.data() : classDoc.data;
    const rawQuota = data?.aiQuota;
    // Newly created classes omit aiQuota (non-admin teachers cannot write aiQuota in firestore.rules),
    // so an existing class with undefined aiQuota receives the server-controlled $10 default cap.
    // Non-existent classes always fail closed above, and explicit invalid/<=0 quotas fail closed here.
    const quota = rawQuota === undefined
      ? DEFAULT_CLASS_AI_QUOTA
      : (typeof rawQuota === 'number' && Number.isFinite(rawQuota) ? rawQuota : 0);
    if (quota <= 0) {
      return false;
    }

    let usedQuota = 0;
    if (aiMetaDoc?.exists) {
      const metaData = typeof aiMetaDoc.data === 'function' ? aiMetaDoc.data() : aiMetaDoc.data;
      usedQuota = Number(metaData?.aiUsedQuota) || 0;
    }

    return (usedQuota + normalizedEstimate) <= quota;
  } catch (error) {
    console.error(`checkQuota failed for class ${classId} (fail-closed):`, error);
    return false;
  }
}

/**
 * Updates the used AI quota for a class.
 * @param {string} classId - The ID of the class.
 * @param {number} cost - The cost of the job to add to the used quota.
 * @returns {Promise<void>}
 */
export async function updateUsage(classId, cost) {
  if (!classId || cost === undefined || cost <= 0) {
    return;
  }
  const { aiMetaRef } = resolveClassAndMetaRefs(classId);
  if (!aiMetaRef || typeof aiMetaRef.set !== 'function') {
    return;
  }

  await aiMetaRef.set({ aiUsedQuota: FieldValue.increment(cost) }, { merge: true });
}
