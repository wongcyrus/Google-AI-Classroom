import './firebase.js';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { fromZonedTime } from 'date-fns-tz';

import { FUNCTION_REGION, CORS_ORIGINS } from './config.js';
import { recalculateStorageUsageInternal } from './storageQuota.js';

const db = getFirestore();
const storage = getStorage();

/**
 * Helper to query documents within a date range using indexed Firestore queries.
 */
async function getDocsInRange(collectionName, classId, start, end, timestampField = 'timestamp') {
  const snap = await db.collection(collectionName)
    .where('classId', '==', classId)
    .where(timestampField, '>=', start)
    .where(timestampField, '<=', end)
    .get();
  return snap.docs;
}

function isSafeScopedPurgePath(rawPath, allowedPrefixes) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const clean = rawPath.trim().replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes('\\') || clean.includes('\0') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) {
    return false;
  }
  return allowedPrefixes.some((prefix) => prefix && clean.startsWith(prefix) && clean.length > prefix.length);
}

/**
 * Helper to purge a list of documents and their corresponding physical Storage files in safe batches.
 * Strictly validates every Storage path against allowed prefixes before calling bucket.file(...).delete().
 */
async function purgeDocList(docs, bucket, pathExtractors, getAllowedPrefixes) {
  const BATCH_SIZE = 400;
  const storagePromises = [];
  let deletedCount = 0;

  if (!docs || docs.length === 0) return 0;

  let batch = db.batch();
  let count = 0;

  for (const docSnap of docs) {
    deletedCount++;
    const data = docSnap.data();
    const prefixes = typeof getAllowedPrefixes === 'function' ? getAllowedPrefixes(data) : [];
    for (const extractor of pathExtractors) {
      const filePath = extractor(data);
      if (filePath) {
        if (!isSafeScopedPurgePath(filePath, prefixes)) {
          console.warn(`[Security] Blocked out-of-scope Storage delete during purge: ${filePath}`);
          continue;
        }
        const cleanPath = filePath.trim().replace(/^\/+/, '');
        storagePromises.push(
          bucket.file(cleanPath).delete({ ignoreNotFound: true }).catch((err) => {
            console.warn(`Could not delete storage file ${cleanPath}:`, err);
          })
        );
      }
    }

    batch.delete(docSnap.ref);
    count++;

    if (count >= BATCH_SIZE) {
      await batch.commit();
      batch = db.batch();
      count = 0;
      if (storagePromises.length > 50) {
        await Promise.allSettled(storagePromises.splice(0, 50));
      }
    }
  }

  if (count > 0) {
    await batch.commit();
  }

  if (storagePromises.length > 0) {
    await Promise.allSettled(storagePromises);
  }

  return deletedCount;
}

/**
 * Helper to sweep and purge orphaned files directly from Google Cloud Storage
 * whose creation timestamps fall within the selected date range.
 */
async function purgeOrphanedStorageFiles(bucket, prefix, start, end) {
  let count = 0;
  const DELETE_CONCURRENCY = 25;
  try {
    const [files] = await bucket.getFiles({ prefix });
    const filesToDelete = [];
    for (const file of files) {
      let created = null;
      if (file.metadata?.timeCreated) {
        created = new Date(file.metadata.timeCreated);
      }
      if (!created || isNaN(created.getTime())) {
        const match = file.name.match(/_(\d{13})/);
        if (match) {
          created = new Date(parseInt(match[1], 10));
        }
      }

      if (created && !isNaN(created.getTime())) {
        if (created >= start && created <= end) {
          filesToDelete.push(file);
        }
      }
    }

    for (let i = 0; i < filesToDelete.length; i += DELETE_CONCURRENCY) {
      const chunk = filesToDelete.slice(i, i + DELETE_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map((file) =>
          file.delete({ ignoreNotFound: true }).catch((err) => {
            console.warn(`Could not delete orphaned file ${file.name}:`, err);
            throw err;
          })
        )
      );
      results.forEach((res) => {
        if (res.status === 'fulfilled') count++;
      });
    }
  } catch (err) {
    console.warn(`[purgeClassTelemetryData] Error scanning prefix ${prefix} for orphans:`, err);
  }
  return count;
}

/**
 * Enhanced granular telemetry and media purge handler.
 * Supports selective deletion of screenshots, audio recordings, compiled student videos,
 * teacher lecture recordings, irregularities evidence, and activity logs within a specified date range.
 */
export const purgeClassTelemetryData = onCall({
  region: FUNCTION_REGION,
  cors: CORS_ORIGINS,
  enforceAppCheck: true,
  memory: '512MiB',
  timeoutSeconds: 300,
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      'unauthenticated',
      'The function must be called while authenticated.'
    );
  }

  console.log('purgeClassTelemetryData received payload:', request.data);

  const {
    classId,
    startDate,
    endDate,
    timezone,
    targets = { screenshots: true, audio: true },
  } = request.data || {};

  if (!classId || !startDate || !endDate) {
    throw new HttpsError(
      'invalid-argument',
      'The function must be called with classId, startDate, and endDate.'
    );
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
      if (classDoc.exists) {
        const cData = classDoc.data() || {};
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
      console.warn('Error checking teacher authorization for class:', e);
    }
  }

  if (!isAuthorizedTeacher) {
    throw new HttpsError('permission-denied', 'Only teachers assigned to this class can purge session telemetry data.');
  }

  const tz = timezone || 'UTC';
  const start = fromZonedTime(startDate, tz);
  const end = fromZonedTime(endDate, tz);

  console.log(`[purgeClassTelemetryData] Commencing selective purge for class ${classId} between ${start.toISOString()} and ${end.toISOString()}. Targets:`, targets);

  const bucket = storage.bucket();
  let totalScreenshots = 0;
  let totalAudio = 0;
  let totalVideos = 0;
  let totalRecordings = 0;
  let totalIrregularities = 0;
  let totalActivityRecords = 0;

  try {
    // 1. Process Screenshots
    if (targets.screenshots !== false) {
      const screenshotDocs = await getDocsInRange('screenshots', classId, start, end, 'timestamp');

      // Safeguard: Before deleting screenshot documents, ensure any lessons in this window have attendance saved
      try {
        const lessonsSnap = await db.collection(`classes/${classId}/lessons`).get();
        if (lessonsSnap && typeof lessonsSnap.forEach === 'function') {
          for (const lDoc of lessonsSnap.docs) {
            const lData = lDoc.data() || {};
            const lStart = lData.startTime?.toDate ? lData.startTime.toDate() : (lData.startTime ? new Date(lData.startTime) : null);
            const lEnd = lData.endTime?.toDate ? lData.endTime.toDate() : (lData.endTime ? new Date(lData.endTime) : null);
            if (!lStart || !lEnd || isNaN(lStart.getTime()) || isNaN(lEnd.getTime())) continue;

            // If lesson overlaps with the purge range
            if (lStart <= end && lEnd >= start) {
              const students = lData.students || {};
              const hasAttendance = Object.values(students).some((s) => (s.sharedScreenMinutes || 0) > 0);
              if (!hasAttendance && screenshotDocs.length > 0) {
                const durationMins = Math.max(1, Math.round((lEnd - lStart) / 60000));
                const updatedStudents = { ...students };
                let changed = false;

                screenshotDocs.forEach((sDoc) => {
                  const sData = sDoc.data ? sDoc.data() : null;
                  if (!sData) return;
                  const sUid = sData.studentUid || sData.userId || sData.uid;
                  if (!sUid) return;
                  const rawTs = sData.timestamp;
                  const ts = rawTs?.toDate ? rawTs.toDate() : (rawTs ? new Date(rawTs) : null);
                  if (!ts || isNaN(ts.getTime())) return;
                  if (ts >= lStart && ts <= lEnd) {
                    if (!updatedStudents[sUid]) {
                      updatedStudents[sUid] = { sharedScreenMinutes: 0, attendance: Array(durationMins).fill(0) };
                    } else if (!Array.isArray(updatedStudents[sUid].attendance)) {
                      updatedStudents[sUid].attendance = Array(durationMins).fill(0);
                    }
                    const mIdx = Math.floor((ts.getTime() - lStart.getTime()) / 60000);
                    if (mIdx >= 0 && mIdx < durationMins) {
                      updatedStudents[sUid].attendance[mIdx] = 1;
                    }
                    changed = true;
                  }
                });

                if (changed) {
                  for (const [uid, sObj] of Object.entries(updatedStudents)) {
                    if (Array.isArray(sObj.attendance)) {
                      sObj.sharedScreenMinutes = sObj.attendance.reduce((sum, v) => sum + (v === 1 ? 1 : 0), 0);
                    }
                  }
                  await lDoc.ref.set({ students: updatedStudents }, { merge: true });
                  console.log(`[purgeClassTelemetryData] Preserved attendance snapshot for lesson ${lDoc.id} before purging screenshots.`);
                }
              }
            }
          }
        }
      } catch (safeErr) {
        console.warn('[purgeClassTelemetryData] Pre-purge attendance preservation warning:', safeErr);
      }

      totalScreenshots = await purgeDocList(
        screenshotDocs,
        bucket,
        [(d) => d.imagePath || d.storagePath],
        (d) => (d.studentUid ? [`screenshots/${classId}/${d.studentUid}/`] : [])
      );
      const orphanShots = await purgeOrphanedStorageFiles(bucket, `screenshots/${classId}/`, start, end);
      totalScreenshots += orphanShots;
    }

    // 2. Process Audio Recordings
    if (targets.audio !== false) {
      const audioDocs = await getDocsInRange('audio', classId, start, end, 'timestamp');
      totalAudio = await purgeDocList(
        audioDocs,
        bucket,
        [(d) => d.audioPath || d.storagePath],
        (d) => (d.studentUid ? [`audio/${classId}/${d.studentUid}/`] : [])
      );
      const orphanAudio = await purgeOrphanedStorageFiles(bucket, `audio/${classId}/`, start, end);
      totalAudio += orphanAudio;
    }

    // 3. Process Compiled Student Videos
    if (targets.videos === true) {
      const videoDocs = await getDocsInRange('videoJobs', classId, start, end, 'createdAt');
      totalVideos = await purgeDocList(
        videoDocs,
        bucket,
        [(d) => d.videoPath || d.resultVideoPath],
        () => [`videos/${classId}/`]
      );
      const orphanVideos = await purgeOrphanedStorageFiles(bucket, `videos/${classId}/`, start, end);
      totalVideos += orphanVideos;
    }

    // 4. Process Teacher Lecture Recordings
    if (targets.lectureRecordings === true) {
      try {
        const lectureCol = db.collection(`classes/${classId}/lectureRecordings`);
        let lectureDocs = [];
        try {
          const lSnap = await lectureCol
            .where('startedAt', '>=', start)
            .where('startedAt', '<=', end)
            .get();
          lectureDocs = lSnap.docs;
        } catch {
          const allSnap = await lectureCol.get();
          lectureDocs = allSnap.docs.filter((d) => {
            const data = d.data();
            const raw = data.startedAt || data.createdAt;
            if (!raw) return false;
            const ts = raw.toDate ? raw.toDate() : new Date(raw);
            return !isNaN(ts.getTime()) && ts >= start && ts <= end;
          });
        }

        for (const lDoc of lectureDocs) {
          totalRecordings++;
          const prefix = `recordings/${classId}/${lDoc.id}/`;
          const subPrefix = `subtitles/${classId}/${lDoc.id}/`;
          await bucket.deleteFiles({ prefix, force: true }).catch((err) => {
            console.warn(`Could not delete lecture recording folder ${prefix}:`, err);
          });
          await bucket.deleteFiles({ prefix: subPrefix, force: true }).catch(() => {});
          await lDoc.ref.delete();
        }
      } catch (lErr) {
        console.warn('Error purging lecture recordings in range:', lErr);
      }
      const orphanRecordings = await purgeOrphanedStorageFiles(bucket, `recordings/${classId}/`, start, end);
      await purgeOrphanedStorageFiles(bucket, `subtitles/${classId}/`, start, end);
      totalRecordings += orphanRecordings;
    }

    // 5. Process Irregularities & Incident Evidences (Optional)
    if (targets.irregularities === true) {
      try {
        const classIrregCol = db.collection(`classes/${classId}/irregularities`);
        let cDocs = [];
        try {
          const cSnap = await classIrregCol.where('timestamp', '>=', start).where('timestamp', '<=', end).get();
          cDocs = cSnap.docs;
        } catch {
          const allSnap = await classIrregCol.get();
          cDocs = allSnap.docs.filter((d) => {
            const raw = d.data()?.timestamp || d.data()?.createdAt;
            if (!raw) return false; // Fail closed: never wipe undated records outside range
            const ts = raw.toDate ? raw.toDate() : new Date(raw);
            return !isNaN(ts.getTime()) && ts >= start && ts <= end;
          });
        }
        totalIrregularities += await purgeDocList(
          cDocs,
          bucket,
          [(d) => d.imagePath || d.screenShotUrl || d.webcamShotUrl],
          (d) => (d.studentUid ? [`irregularities/${classId}/${d.studentUid}/`] : [`irregularities/${classId}/`])
        );
      } catch (iErr) {
        console.warn('Error purging class irregularities:', iErr);
      }

      try {
        const rootIrregDocs = await getDocsInRange('irregularities', classId, start, end, 'timestamp');
        totalIrregularities += await purgeDocList(
          rootIrregDocs,
          bucket,
          [(d) => d.imagePath || d.screenShotUrl || d.webcamShotUrl],
          (d) => (d.studentUid ? [`irregularities/${classId}/${d.studentUid}/`] : [`irregularities/${classId}/`])
        );
      } catch (rErr) {
        console.warn('Error purging root irregularities:', rErr);
      }

      const orphanIrregs = await purgeOrphanedStorageFiles(bucket, `irregularities/${classId}/`, start, end);
      totalIrregularities += orphanIrregs;
    }

    // 6. Process Bingo & Activity Audit Records (Optional)
    if (targets.bingoRecords === true) {
      const subColConfigs = [
        { name: 'bingoRecords', dateField: 'issuedAt' },
        { name: 'attendanceAdjustments', dateField: 'startTime' },
        { name: 'audio_audits', dateField: 'timestamp' },
      ];
      for (const { name: scName, dateField } of subColConfigs) {
        try {
          const colRef = db.collection(`classes/${classId}/${scName}`);
          let docsToDelete = [];
          try {
            const snap = await colRef.where(dateField, '>=', start).where(dateField, '<=', end).get();
            docsToDelete = snap.docs;
          } catch {
            const snap = await colRef.get();
            docsToDelete = snap.docs.filter(d => {
              const data = d.data();
              const raw = data[dateField] || data.issuedAtMillis || data.timestamp || data.createdAt || data.adjustedAt || data.startTime || data.startedAt;
              if (!raw) return false; // Fail closed: never wipe undated records outside range
              const ts = raw.toDate ? raw.toDate() : new Date(raw);
              return !isNaN(ts.getTime()) && ts >= start && ts <= end;
            });
          }

          let batch = db.batch();
          let bCount = 0;
          for (const d of docsToDelete) {
            batch.delete(d.ref);
            bCount++;
            totalActivityRecords++;
            if (bCount >= 400) {
              await batch.commit();
              batch = db.batch();
              bCount = 0;
            }
          }
          if (bCount > 0) {
            await batch.commit();
          }
        } catch (scErr) {
          console.warn(`Error purging subcollection ${scName}:`, scErr);
        }
      }
    }

    // Automatically recalculate storage quota to reconcile actual usage
    try {
      await recalculateStorageUsageInternal(classId);
    } catch (recalcErr) {
      console.warn('Error auto-recalculating storage after purge:', recalcErr);
    }

    const totalPurged = totalScreenshots + totalAudio + totalVideos + totalRecordings + totalIrregularities + totalActivityRecords;
    if (totalPurged === 0) {
      return {
        status: 'success',
        message: 'No session data found matching the selected targets and date range.',
        screenshotsCount: 0,
        audioCount: 0,
        videosCount: 0,
        recordingsCount: 0,
        irregularitiesCount: 0,
        activityRecordsCount: 0,
        totalPurged: 0,
      };
    }

    const parts = [];
    if (totalScreenshots > 0) parts.push(`${totalScreenshots} screenshots`);
    if (totalAudio > 0) parts.push(`${totalAudio} audio recordings`);
    if (totalVideos > 0) parts.push(`${totalVideos} student videos`);
    if (totalRecordings > 0) parts.push(`${totalRecordings} lecture recordings`);
    if (totalIrregularities > 0) parts.push(`${totalIrregularities} irregularity records/files`);
    if (totalActivityRecords > 0) parts.push(`${totalActivityRecords} activity/bingo records`);

    return {
      status: 'success',
      message: `Successfully deleted ${parts.join(', ')}.`,
      screenshotsCount: totalScreenshots,
      audioCount: totalAudio,
      videosCount: totalVideos,
      recordingsCount: totalRecordings,
      irregularitiesCount: totalIrregularities,
      activityRecordsCount: totalActivityRecords,
      totalPurged,
    };
  } catch (error) {
    console.error('Error during selective telemetry purge:', error);
    throw new HttpsError(
      'internal',
      `An error occurred while deleting telemetry: ${error.message}`
    );
  }
});

