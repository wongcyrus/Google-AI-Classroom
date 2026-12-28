import './firebase.js';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { assertScopedStoragePath } from './storagePathUtils.js';
import { getFunctions } from 'firebase-admin/functions';
import { FUNCTION_REGION } from './config.js';
import { formatInTimeZone } from 'date-fns-tz';

const db = getFirestore();
const storage = getStorage();

function getISOString(date) {
  if (!date) return null;
  if (typeof date.toDate === 'function') { // Firestore Timestamp
    return date.toDate().toISOString();
  }
  if (date instanceof Date) {
    return date.toISOString();
  }
  // For strings or other types, try to create a Date object
  const d = new Date(date);
  if (!isNaN(d)) {
    return d.toISOString();
  }
  return null;
}



const ALLOWED_VIDEO_FILTER_FIELDS = new Set(['startTime', 'endTime', 'createdAt']);

export function resolveVideoDetails(video, bucketName) {
  let raw = video?.videoPath || video?.path || video?.url || '';
  if (!raw || raw.endsWith('/undefined') || raw === 'undefined') return { relativePath: '', gsUri: '' };

  const trimmed = String(raw).trim();
  const normBucket = String(bucketName || '').trim().toLowerCase();
  const gsPrefix = `gs://${bucketName}/`;
  const httpsPrefix = `https://storage.googleapis.com/${bucketName}/`;

  let relativePath = trimmed;
  if (relativePath.startsWith('gs://')) {
    const rest = relativePath.slice(5);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return { relativePath: '', gsUri: '' };
    const uriBucket = rest.slice(0, slashIdx).toLowerCase();
    // Fail closed on cross-bucket URIs (never strip foreign bucket names!)
    if (!normBucket || uriBucket !== normBucket) {
      return { relativePath: '', gsUri: '' };
    }
    relativePath = rest.slice(slashIdx + 1);
  } else if (relativePath.startsWith(httpsPrefix) || relativePath.startsWith('https://storage.googleapis.com/')) {
    try {
      const parsed = new URL(relativePath);
      const cleanPathname = parsed.pathname.replace(/^\/+/, '');
      const slashIdx = cleanPathname.indexOf('/');
      if (slashIdx <= 0) return { relativePath: '', gsUri: '' };
      const uriBucket = decodeURIComponent(cleanPathname.slice(0, slashIdx)).toLowerCase();
      if (!normBucket || uriBucket !== normBucket) {
        return { relativePath: '', gsUri: '' };
      }
      relativePath = decodeURIComponent(cleanPathname.slice(slashIdx + 1));
    } catch {
      return { relativePath: '', gsUri: '' };
    }
  } else if (relativePath.startsWith('https://firebasestorage.googleapis.com/')) {
    try {
      const parsed = new URL(relativePath);
      const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsed.pathname);
      if (!m) return { relativePath: '', gsUri: '' };
      const uriBucket = decodeURIComponent(m[1]).toLowerCase();
      if (!normBucket || uriBucket !== normBucket) {
        return { relativePath: '', gsUri: '' };
      }
      relativePath = decodeURIComponent(m[2]);
    } catch {
      return { relativePath: '', gsUri: '' };
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relativePath)) {
    return { relativePath: '', gsUri: '' };
  }

  if (relativePath.startsWith('/')) {
    relativePath = relativePath.substring(1);
  }
  if (!relativePath || relativePath.includes('..') || relativePath.includes('\\') || relativePath.includes('\0')) {
    return { relativePath: '', gsUri: '' };
  }

  const gsUri = `gs://${bucketName}/${relativePath}`;

  return {
    relativePath,
    gsUri
  };
}

export const processVideoAnalysisJob = onDocumentCreated({ document: 'videoAnalysisJobs/{jobId}', region: FUNCTION_REGION, cpu: 1, memory: '2GiB', timeoutSeconds: 540, concurrency: 1, maxInstances: 5 }, async (event) => {
  const jobDoc = event.data;
  const masterJobId = event.params.jobId;
  const jobData = jobDoc.data();

  await db.collection('videoAnalysisJobs').doc(masterJobId).update({ status: 'processing', failedVideos: [] });

  try {
    const bucketName = storage.bucket().name;
    let videosToAnalyze = [];

    if (jobData.videos) { // Job for selected videos
      videosToAnalyze = jobData.videos.map(v => {
        const { relativePath } = resolveVideoDetails(v, bucketName);
        if (!relativePath || !jobData.classId) return null;
        try {
          const scopedPath = assertScopedStoragePath(relativePath, [`videos/${jobData.classId}/`], { bucketName });
          return {
            ...v,
            videoPath: scopedPath,
            path: scopedPath,
          };
        } catch {
          return null;
        }
      }).filter(Boolean);
    } else { // Job for all videos in a time range
      const effectiveFilterField = ALLOWED_VIDEO_FILTER_FIELDS.has(jobData.filterField)
        ? jobData.filterField
        : 'startTime';
      const videoJobsRef = db.collection('videoJobs');
      const q = videoJobsRef
        .where('status', '==', 'completed')
        .where('classId', '==', jobData.classId)
        .where(effectiveFilterField, '>=', jobData.startTime)
        .where(effectiveFilterField, '<=', jobData.endTime)
        .orderBy(effectiveFilterField, 'desc');
      
      const querySnapshot = await q.get();
      
      // De-duplicate and strictly scope videos to videos/{classId}/
      const videoMap = new Map();
      querySnapshot.forEach(doc => {
        const video = doc.data();
        const { relativePath } = resolveVideoDetails(video, bucketName);
        if (!relativePath || !jobData.classId) return;
        let scopedPath;
        try {
          scopedPath = assertScopedStoragePath(relativePath, [`videos/${jobData.classId}/`], { bucketName });
        } catch {
          return;
        }
        if (!videoMap.has(scopedPath)) {
          videoMap.set(scopedPath, { 
            studentUid: video.studentUid, 
            studentEmail: video.studentEmail, 
            videoPath: scopedPath,
            path: scopedPath,
            captureInterval: video.captureInterval,
          });
        }
      });
      videosToAnalyze = Array.from(videoMap.values());
    }

    const MAX_VIDEOS_PER_JOB = 100;
    let jobNotes = jobData.notes || null;

    if (videosToAnalyze.length > MAX_VIDEOS_PER_JOB) {
        videosToAnalyze = videosToAnalyze.slice(0, MAX_VIDEOS_PER_JOB);
        jobNotes = `Job truncated to the first ${MAX_VIDEOS_PER_JOB} unique videos found. Create a new job with a more specific time range to process remaining videos.`;
    }

    if (videosToAnalyze.length === 0) {
      await db.collection('videoAnalysisJobs').doc(masterJobId).update({
        status: 'completed',
        videos: [],
        totalVideos: 0,
        processedCount: 0,
        successCount: 0,
        failureCount: 0,
        finishedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    const classRef = db.collection('classes').doc(jobData.classId);
    const classDoc = await classRef.get();
    const classData = (classDoc && typeof classDoc.data === 'function' && classDoc.exists) ? classDoc.data() : {};
    const configuredCaptureInterval = classData.sessionFrameRate || classData.frameRate || 15;
    videosToAnalyze.forEach(v => {
      if (!v.captureInterval) {
        v.captureInterval = configuredCaptureInterval;
      }
    });

    const modelToUse = jobData.model || classData.aiModel || 'gemini-3.5-flash-lite';
    const timezone = classData.schedule?.timeZone || 'UTC';
    const startDate = jobData.startTime ? formatInTimeZone(jobData.startTime.toDate(), timezone, "yyyy-MM-dd'T'HH:mm:ssXXX") : 'N/A';
    const endDate = jobData.endTime ? formatInTimeZone(jobData.endTime.toDate(), timezone, "yyyy-MM-dd'T'HH:mm:ssXXX") : 'N/A';
    const startTimeIso = getISOString(jobData.startTime);
    const endTimeIso = getISOString(jobData.endTime);

    // Initial state: Set totalVideos, persist resolved videos list, and mark job as processing
    await db.collection('videoAnalysisJobs').doc(masterJobId).update({
      status: 'processing',
      modelUsed: modelToUse,
      videos: videosToAnalyze,
      totalVideos: videosToAnalyze.length,
      processedCount: 0,
      successCount: 0,
      failureCount: 0,
      completedVideoPaths: [],
      failedVideos: [],
      dispatchedAt: FieldValue.serverTimestamp(),
      ...(jobNotes ? { notes: jobNotes } : {})
    });

    // Enqueue all videos to Cloud Tasks queue for distributed, rate-limited processing
    const queue = getFunctions().taskQueue(`locations/${FUNCTION_REGION}/functions/analyzeSingleVideoTask`);

    const CHUNK_SIZE = 20;
    for (let i = 0; i < videosToAnalyze.length; i += CHUNK_SIZE) {
      const chunk = videosToAnalyze.slice(i, i + CHUNK_SIZE);
      await Promise.all(chunk.map((video, idx) => {
        const sanitizedTaskId = `video-${masterJobId}-${i + idx}-${Date.now().toString(36)}`
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 100);

        return queue.enqueue(
          {
            masterJobId,
            video,
            classId: jobData.classId,
            modelToUse,
            prompt: jobData.prompt || '',
            startDate,
            endDate,
            startTimeIso,
            endTimeIso,
          },
          {
            id: sanitizedTaskId,
          }
        );
      }));
    }

    console.log(`[processVideoAnalysisJob] Successfully enqueued ${videosToAnalyze.length} video tasks for job ${masterJobId}.`);

  } catch (error) {
    console.error('Failed to process video analysis job:', error);
    await db.collection('videoAnalysisJobs').doc(masterJobId).update({
      status: 'failed',
      error: error.message,
    });
  }
});

