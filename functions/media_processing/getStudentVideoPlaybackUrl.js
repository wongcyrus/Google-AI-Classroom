import './firebase.js';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getStorage } from 'firebase-admin/storage';
import { getFirestore } from 'firebase-admin/firestore';
import { FUNCTION_REGION, CORS_ORIGINS } from './config.js';
import { parsePeriodDateMs } from './examPeriodUtils.js';

export { parsePeriodDateMs };

/**
 * Checks whether a given timestamp falls within any defined exam periods.
 */
export function isTimestampInExamPeriods(timestamp, examPeriods = [], timeZone = 'Asia/Hong_Kong') {
  if (!timestamp || !Array.isArray(examPeriods) || examPeriods.length === 0) return false;
  let timeMs = NaN;
  if (typeof timestamp.toMillis === 'function') {
    timeMs = timestamp.toMillis();
  } else if (timestamp instanceof Date) {
    timeMs = timestamp.getTime();
  } else if (typeof timestamp === 'number') {
    timeMs = timestamp;
  } else if (typeof timestamp === 'string') {
    timeMs = new Date(timestamp).getTime();
  } else if (timestamp && typeof timestamp._seconds === 'number') {
    timeMs = timestamp._seconds * 1000;
  }

  if (isNaN(timeMs)) return false;

  return examPeriods.some(period => {
    if (!period || !period.startDate || !period.endDate) return false;
    const startMs = parsePeriodDateMs(period.startDate, timeZone);
    const endMs = parsePeriodDateMs(period.endDate, timeZone);
    if (isNaN(startMs) || isNaN(endMs)) return false;
    return timeMs >= startMs && timeMs <= endMs;
  });
}

/**
 * Evaluates whether a student is permitted to access a screen recording
 * based on the class's exam periods and policies.
 */
export function evaluateStudentRecordingsAccess({
  examPeriods = [],
  policy = 'disabled',
  releaseDate = null,
  jobData = {},
  timeZone = 'Asia/Hong_Kong',
}) {
  // Recordings for exam/test periods or stamped as exam are strictly confidential and not shared
  const isExam = Boolean(
    jobData.isExam ||
    jobData.lessonType === 'exam' ||
    isTimestampInExamPeriods(jobData.startTime, examPeriods, timeZone) ||
    isTimestampInExamPeriods(jobData.createdAt, examPeriods, timeZone)
  );

  if (isExam) {
    return {
      allowed: false,
      reason: 'Screen recordings for exam or test periods are confidential and not shared with students to protect assessment questions.',
    };
  }

  if (policy === 'always_enabled') {
    return { allowed: true };
  }

  if (policy === 'delayed_release') {
    if (!releaseDate) {
      return {
        allowed: false,
        reason: 'Screen recordings for this class are locked pending a valid release date.',
      };
    }
    const releaseTime = new Date(releaseDate).getTime();
    if (isNaN(releaseTime) || Date.now() < releaseTime) {
      return {
        allowed: false,
        reason: `Screen recordings for this class are locked until ${releaseDate}.`,
      };
    }
    return { allowed: true };
  }

  // Fail closed for 'disabled' or any unrecognized policy
  return {
    allowed: false,
    reason: 'Screen recording playback has been disabled by the instructor for this class.',
  };
}

export async function executeGetStudentVideoPlaybackUrl(request, { db = getFirestore(), storage = getStorage() } = {}) {
  if (!request?.auth) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  const isAdmin = request.auth.token?.role === 'admin';
  if (!isAdmin && request.auth.token?.email_verified !== true) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }

  const { jobId } = request.data || {};
  if (!jobId) {
    throw new HttpsError('invalid-argument', 'jobId is required.');
  }

  const jobDoc = await db.collection('videoJobs').doc(jobId).get();
  if (!jobDoc.exists) {
    throw new HttpsError('not-found', 'Video job not found.');
  }

  const jobData = jobDoc.data();
  const isOwner = jobData.studentUid === request.auth.uid;
  let isTeacher = isAdmin;
  const hasTeacherRole = isAdmin || request.auth.token?.role === 'teacher';

  if (!jobData.classId || typeof jobData.classId !== 'string') {
    throw new HttpsError('failed-precondition', 'Video job is missing a valid classId.');
  }

  const classDoc = await db.collection('classes').doc(jobData.classId).get();
  if (!classDoc.exists) {
    throw new HttpsError('not-found', 'Associated class was not found.');
  }
  const classData = classDoc.data() || {};

  if (!isTeacher && hasTeacherRole) {
    const callerUid = request.auth.uid;
    const callerEmail = (request.auth.token?.email || '').trim().toLowerCase();
    const matchesUid = Boolean(
      callerUid && (
        classData.ownerUid === callerUid ||
        classData.teacherUid === callerUid ||
        classData.createdBy === callerUid ||
        (classData.teachers && typeof classData.teachers === 'object' && Boolean(classData.teachers[callerUid]))
      )
    );
    const matchesEmail = Boolean(
      callerEmail && (
        (classData.teacherEmail && String(classData.teacherEmail).trim().toLowerCase() === callerEmail) ||
        (Array.isArray(classData.teacherEmails) && classData.teacherEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === callerEmail))
      )
    );
    if (matchesUid || matchesEmail) {
      isTeacher = true;
    }
  }

  if (!isOwner && !isTeacher) {
    throw new HttpsError('permission-denied', 'You do not have permission to view this video.');
  }

  // If calling as a student, ALWAYS enforce class-level screen recording access policy & exam periods
  if (!isTeacher) {
    const accessCheck = evaluateStudentRecordingsAccess({
      examPeriods: classData.examPeriods || [],
      policy: classData.studentRecordingsPolicy || 'disabled',
      releaseDate: classData.studentRecordingsReleaseDate || null,
      jobData,
      timeZone: classData.schedule?.timeZone || 'Asia/Hong_Kong',
    });

    if (!accessCheck.allowed) {
      throw new HttpsError('permission-denied', accessCheck.reason);
    }
  }

  if (!jobData.videoPath || typeof jobData.videoPath !== 'string') {
    throw new HttpsError('failed-precondition', 'Video path not available for this job.');
  }

  // Strictly scope videoPath to this class (and for task submissions, to this student's folder)
  const cleanVideoPath = jobData.videoPath.trim().replace(/^\/+/, '');
  if (
    !cleanVideoPath ||
    cleanVideoPath.includes('..') ||
    cleanVideoPath.includes('\\') ||
    cleanVideoPath.includes('\0') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanVideoPath)
  ) {
    throw new HttpsError('permission-denied', 'Invalid video storage path.');
  }
  const allowedPrefixes = [`videos/${jobData.classId}/`];
  if (jobData.isTaskSubmission && jobData.taskId && jobData.studentUid) {
    allowedPrefixes.push(`classes/${jobData.classId}/tasks/${jobData.taskId}/submissions/${jobData.studentUid}/`);
  } else if (isTeacher) {
    allowedPrefixes.push(`classes/${jobData.classId}/tasks/`);
  }
  if (!allowedPrefixes.some((prefix) => cleanVideoPath.startsWith(prefix))) {
    throw new HttpsError('permission-denied', 'Video path is outside the authorized class/student scope.');
  }

  const configuredBucket = process.env.STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET || (process.env.GCLOUD_PROJECT ? `${process.env.GCLOUD_PROJECT}.firebasestorage.app` : undefined);
  let bucket;
  try {
    bucket = storage.bucket(configuredBucket);
  } catch {
    bucket = storage.bucket();
  }
  const file = bucket.file(cleanVideoPath);
  const [exists] = await file.exists();
  if (!exists) {
    throw new HttpsError('not-found', 'Video file not found in storage.');
  }

  // Defense-in-depth for students: verify GCS object metadata is not stamped as exam and belongs to caller
  if (!isTeacher && typeof file.getMetadata === 'function') {
    const [meta] = await file.getMetadata();
    const customMeta = meta?.metadata || {};
    if (customMeta.isExam === 'true') {
      throw new HttpsError('permission-denied', 'Exam recordings are confidential and cannot be accessed by students.');
    }
    if (customMeta.studentUid && customMeta.studentUid !== request.auth.uid) {
      throw new HttpsError('permission-denied', 'You do not have permission to view another student\'s video.');
    }
  }

  // Generate time-limited V4 signed URL only (fail closed — never fall back to permanent getDownloadURL)
  let url = null;
  try {
    const [signedUrl] = await file.getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + 2 * 60 * 60 * 1000,
    });
    url = signedUrl;
  } catch (signErr) {
    console.error('file.getSignedUrl failed (fail-closed, no permanent download URL fallback):', signErr.message);
    throw new HttpsError('internal', 'Could not generate a time-limited playback URL.');
  }

  return { url, videoPath: cleanVideoPath, duration: jobData.duration, size: jobData.size };
}

export const getStudentVideoPlaybackUrl = onCall({
  region: FUNCTION_REGION,
  cors: CORS_ORIGINS,
  enforceAppCheck: true,
  memory: '256MiB',
  timeoutSeconds: 60,
}, async (request) => executeGetStudentVideoPlaybackUrl(request));
