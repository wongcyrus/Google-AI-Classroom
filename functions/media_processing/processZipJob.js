import './firebase.js';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { getStorage } from 'firebase-admin/storage';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { ZIP_COMPRESSION_LEVEL, FUNCTION_REGION } from './config.js';
import path from 'path';
import os from 'os';
import fs from 'fs';
import archiver from 'archiver';
import { stringify } from 'csv-stringify/sync';

const db = getFirestore();
const storage = getStorage();
const adminAuth = getAuth();
const bucket = storage.bucket();

function toDateSafe(ts) {
  if (!ts) return new Date(NaN);
  if (typeof ts.toDate === 'function') return ts.toDate();
  if (typeof ts.seconds === 'number') return new Date(ts.seconds * 1000);
  if (typeof ts._seconds === 'number') return new Date(ts._seconds * 1000);
  if (ts instanceof Date) return ts;
  return new Date(ts);
}

const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

function escapeHtml(str = '') {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeCsvCell(val) {
  const s = String(val ?? '');
  return /^[\s]*[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export const processZipJob = onDocumentCreated({
  document: 'zipJobs/{jobId}',
  region: FUNCTION_REGION,
  cpu: 2,
  memory: '8GiB', 
  timeoutSeconds: 540
}, async (event) => {
  const snap = event.data;
  if (!snap) {
    console.log('No data associated with the event');
    return;
  }
  const jobData = snap.data() || {};
  // Always use authoritative Firestore doc ID (never client-controlled jobData.jobId)
  const jobId = event.params?.jobId;
  const { videos, requester, classId } = jobData;
  const jobRef = snap.ref;

  if (jobData.status && jobData.status !== 'pending') {
    console.log(`Zip job ${jobId} is not in 'pending' state (${jobData.status}). Aborting.`);
    return;
  }

  console.log(`Processing zip job: ${jobId} for ${requester}`);

  let tempDir = null;
  let outputZipPath = null;

  try {
    if (!jobId || !SAFE_ID_REGEX.test(jobId) || !classId || !SAFE_ID_REGEX.test(String(classId)) || !requester) {
      throw new Error('Invalid zip job parameters: valid jobId, classId, and requester are required.');
    }

    // Re-verify requester is an active, verified teacher assigned to classId (or admin)
    const [classDoc, requesterUser] = await Promise.all([
      db.collection('classes').doc(classId).get(),
      adminAuth.getUser(requester),
    ]);
    if (!classDoc.exists) {
      throw new Error(`Class ${classId} not found.`);
    }
    if (requesterUser.disabled) {
      throw new Error(`Requester ${requester} account is disabled.`);
    }
    const classInfo = classDoc.data() || {};
    const isAdmin = requesterUser.customClaims?.role === 'admin';
    const reqEmailNorm = String(requesterUser.email || '').trim().toLowerCase();
    const isClassTeacher =
      requesterUser.emailVerified === true &&
      requesterUser.customClaims?.role === 'teacher' &&
      Boolean(
        classInfo.ownerUid === requester ||
        classInfo.teacherUid === requester ||
        classInfo.createdBy === requester ||
        (classInfo.teachers && typeof classInfo.teachers === 'object' && Boolean(classInfo.teachers[requester])) ||
        (reqEmailNorm && classInfo.teacherEmail && String(classInfo.teacherEmail).trim().toLowerCase() === reqEmailNorm) ||
        (reqEmailNorm && Array.isArray(classInfo.teacherEmails) && classInfo.teacherEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === reqEmailNorm))
      );
    if (!isAdmin && !isClassTeacher) {
      throw new Error(`Unauthorized: requester ${requester} is not an active verified teacher for class ${classId}.`);
    }

    if (!Array.isArray(videos) || videos.length === 0) {
      await jobRef.update({ status: 'failed', finishedAt: new Date(), error: 'No videos supplied for archive.' });
      return;
    }

    await jobRef.update({ status: 'processing', startedAt: new Date() });

    const tmpRoot = path.resolve(os.tmpdir());
    tempDir = path.resolve(tmpRoot, `zjob_${jobId}`);
    if (!tempDir.startsWith(tmpRoot + path.sep)) {
      throw new Error('Unsafe tempDir resolved.');
    }
    fs.mkdirSync(tempDir, { recursive: true });

    console.log(`Downloading ${videos.length} videos to ${tempDir}`);

    const sanitizeSegment = (val, fallback) =>
      String(val || fallback).replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.+/g, '_').slice(0, 80) || fallback;

    const assertScopedVideoPath = (videoPath) => {
      if (typeof videoPath !== 'string' || !videoPath.trim()) {
        throw new Error('Missing video storage path in zip job.');
      }
      const clean = videoPath.trim().replace(/^\/+/, '');
      if (clean.includes('..') || clean.includes('\\')) {
        throw new Error(`Invalid traversal in video storage path: ${videoPath}`);
      }
      if (!classId || !clean.startsWith(`videos/${classId}/`)) {
        throw new Error(`Unauthorized cross-class video path in zip job: ${videoPath}`);
      }
      return clean;
    };

    const buildVideoFilename = (video, idx) => {
      const parsedDate = toDateSafe(video.startTime);
      const formattedStartTime = !isNaN(parsedDate.getTime())
        ? parsedDate.toISOString().replace(/:/g, '-').replace(/\..+/, '').replace('T', '_')
        : `clip_${idx}`;
      const safeEmail = sanitizeSegment((video.studentEmail || 'unknown').replace(/[@.]/g, '_'), 'unknown');
      const safeClass = sanitizeSegment(video.classId || classId || 'class', 'class');
      return `${safeClass}_${safeEmail}_${formattedStartTime}_${idx}.mp4`;
    };

    const DOWNLOAD_CONCURRENCY = 10;
    for (let i = 0; i < videos.length; i += DOWNLOAD_CONCURRENCY) {
      const chunk = videos.slice(i, i + DOWNLOAD_CONCURRENCY);
      await Promise.all(chunk.map((video, offset) => {
        const idx = i + offset;
        const scopedPath = assertScopedVideoPath(video.path);
        const newFileName = buildVideoFilename(video, idx);
        const tempFilePath = path.resolve(tempDir, newFileName);
        if (!tempFilePath.startsWith(path.resolve(tempDir) + path.sep)) {
          throw new Error(`Unsafe zip temp path rejected: ${newFileName}`);
        }
        return bucket.file(scopedPath).download({ destination: tempFilePath });
      }));
    }

    console.log('All videos downloaded. Generating CSV summary.');

    const csvData = videos.map((video, idx) => {
      const parsedDate = toDateSafe(video.startTime);
      return {
        student_email: sanitizeCsvCell(video.studentEmail || ''),
        video_start_time: !isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : '',
        filename_in_zip: sanitizeCsvCell(buildVideoFilename(video, idx))
      };
    });

    const csvString = stringify(csvData, { header: true });
    fs.writeFileSync(path.join(tempDir, 'summary.csv'), csvString);

    console.log('CSV summary generated. Starting zip process.');

    const outputZipName = `${jobId}.zip`;
    outputZipPath = path.resolve(tmpRoot, outputZipName);
    if (!outputZipPath.startsWith(tmpRoot + path.sep)) {
      throw new Error('Unsafe outputZipPath resolved.');
    }
    const output = fs.createWriteStream(outputZipPath);
    const archive = archiver('zip', {
      zlib: { level: ZIP_COMPRESSION_LEVEL } // Sets the compression level.
    });

    const outputClosedPromise = new Promise((resolve, reject) => {
      output.on('close', resolve);
      output.on('error', reject);
      archive.on('error', reject);
    });

    archive.pipe(output);
    archive.directory(tempDir, false);
    await Promise.all([outputClosedPromise, archive.finalize()]);

    const destinationPath = `zips/${classId}/${outputZipName}`;
    await bucket.upload(outputZipPath, {
      destination: destinationPath,
      metadata: {
        contentType: 'application/zip',
        metadata: {
          classId,
          requester,
        }
      }
    });

    console.log(`Zip file uploaded to ${destinationPath}. Getting signed URL.`);

    const requesterEmail = requesterUser.email;

    if (!requesterEmail) {
      console.error(`Requester ${requester} has no email address.`);
      // Still mark job as complete, but admin may need to manually notify.
    } else {
      const title = `Video archive for class '${classId}'`;

      // Create email document with download link
      await db.collection('mails').add({
        to: requesterEmail,
        title: title,
        createdAt: new Date(),
        read: false,
        message: {
          subject: 'Your video archive is ready for download',
          html: `Hello,<br><br>Your requested video archive for class '${escapeHtml(classId)}' is ready.`
        },
        attachments: [
          { name: jobId + '.zip', key: destinationPath }
        ]
      });
      console.log(`Email with download link sent to ${requesterEmail}.`);
    }

    await jobRef.update({ status: 'completed', finishedAt: new Date(), zipPath: destinationPath });

    console.log(`Job ${jobId} completed successfully.`);

  } catch (error) {
    console.error(`Job ${jobId} failed:`, error);
    await jobRef.update({ status: 'failed', finishedAt: new Date(), error: error.message });
  } finally {
    try {
      if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
    try {
      if (outputZipPath && fs.existsSync(outputZipPath)) fs.unlinkSync(outputZipPath);
    } catch {}
  }
});