import './firebase.js';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getStorage } from 'firebase-admin/storage';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { FUNCTION_REGION, CORS_ORIGINS } from './config.js';
import path from 'path';
import os from 'os';
import fs from 'fs';
import crypto from 'crypto';
import ffmpeg from 'fluent-ffmpeg';
import ffmpeg_static from 'ffmpeg-static';
import { ensureFfmpegPath, probeDurationSeconds } from './mergeLectureRecordings.js';

const db = getFirestore();
const storage = getStorage();

/**
 * Runs ffmpeg command wrapped in a Promise.
 */
function runFfmpegCommand(cmd) {
  return new Promise((resolve, reject) => {
    cmd.on('end', () => resolve());
    cmd.on('error', (err) => reject(err));
    cmd.run();
  });
}

/**
 * Core execution logic for merging student voice session clips.
 */
export async function executeMergeStudentSessionAudio(
  { classId, studentUid, startTime, endTime, auth, internalSystemCall = false },
  overrides = {}
) {
  const currentDb = overrides.db || db;
  const currentStorage = overrides.storage || storage;
  const currentFfmpegRunner = overrides.ffmpegRunner || runFfmpegCommand;
  const currentDurationProber = overrides.durationProber || probeDurationSeconds;

  if (!classId) {
    throw new HttpsError('invalid-argument', 'classId is required.');
  }
  if (!studentUid) {
    throw new HttpsError('invalid-argument', 'studentUid is required.');
  }

  // 1. Strictly enforce caller authentication and class-teacher authorization unless explicitly invoked internally
  let callerUid = 'system';
  if (!internalSystemCall) {
    if (!auth || !auth.uid) {
      throw new HttpsError('unauthenticated', 'User must be authenticated to merge student session audio.');
    }
    const isAdmin = auth.token?.role === 'admin';
    if (!isAdmin && auth.token?.email_verified !== true) {
      throw new HttpsError('permission-denied', 'Email verification is required.');
    }
    callerUid = auth.uid;
    const callerEmailNorm = String(auth.token?.email || '').trim().toLowerCase();

    const classDocRef = currentDb.doc(`classes/${classId}`);
    const classDoc = await classDocRef.get();
    if (!classDoc.exists) {
      throw new HttpsError('not-found', `Class "${classId}" does not exist.`);
    }

    const classData = classDoc.data() || {};
    const hasTeacherRole = isAdmin || auth.token?.role === 'teacher';
    const isClassTeacher = hasTeacherRole && Boolean(
      (callerEmailNorm && Array.isArray(classData.teacherEmails) &&
        classData.teacherEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === callerEmailNorm)) ||
      (classData.teachers && typeof classData.teachers === 'object' && (
        Boolean(classData.teachers[callerUid]) ||
        (callerEmailNorm && Object.values(classData.teachers).some((v) => typeof v === 'string' && v.trim().toLowerCase() === callerEmailNorm))
      )) ||
      classData.teacherUid === callerUid ||
      classData.ownerUid === callerUid ||
      classData.createdBy === callerUid ||
      (callerEmailNorm && typeof classData.teacherEmail === 'string' && classData.teacherEmail.trim().toLowerCase() === callerEmailNorm)
    );

    if (!isAdmin && !isClassTeacher) {
      throw new HttpsError('permission-denied', 'Only teachers assigned to this class can merge student audio sessions.');
    }
  }

  // 2. Resolve start and end timestamps
  const startMs = startTime ? (startTime.toDate ? startTime.toDate().getTime() : (startTime._seconds ? startTime._seconds * 1000 : new Date(startTime).getTime())) : 0;
  const endMs = endTime ? (endTime.toDate ? endTime.toDate().getTime() : (endTime._seconds ? endTime._seconds * 1000 : new Date(endTime).getTime())) : Date.now();

  const startDate = new Date(startMs);
  const endDate = new Date(endMs);

  // 3. Query audio clips for this student and class (avoid composite index error by filtering/sorting in JS)
  const snap = await currentDb.collection('audio')
    .where('classId', '==', classId)
    .where('studentUid', '==', studentUid)
    .get();

  const allDocs = snap.docs.map(d => ({ id: d.id, ...d.data() }));

  // Filter by session time window in JS if specified
  const filteredDocs = allDocs.filter(d => {
    if (!d.timestamp) return true;
    const docTime = d.timestamp.toDate ? d.timestamp.toDate().getTime() : (d.timestamp._seconds ? d.timestamp._seconds * 1000 : new Date(d.timestamp).getTime());
    if (startMs > 0 && docTime < startMs) return false;
    if (endMs > 0 && docTime > endMs) return false;
    return true;
  });

  // Sort chronologically ascending
  filteredDocs.sort((a, b) => {
    const tA = a.timestamp?.toDate ? a.timestamp.toDate().getTime() : (a.timestamp?._seconds ? a.timestamp._seconds * 1000 : new Date(a.timestamp || 0).getTime());
    const tB = b.timestamp?.toDate ? b.timestamp.toDate().getTime() : (b.timestamp?._seconds ? b.timestamp._seconds * 1000 : new Date(b.timestamp || 0).getTime());
    return tA - tB;
  });

  // Deduplicate records pointing to the same storage path and merge transcripts
  const pathMap = new Map();
  for (const d of filteredDocs) {
    const sPath = d.audioPath || d.storagePath;
    if (!sPath) continue;
    if (!pathMap.has(sPath)) {
      pathMap.set(sPath, {
        audioPath: sPath,
        audioUrl: d.audioUrl,
        transcript: d.transcript,
        duration: d.duration,
        timestamp: d.timestamp,
      });
    } else {
      const existing = pathMap.get(sPath);
      if (!existing.transcript && d.transcript) existing.transcript = d.transcript;
      if (!existing.audioUrl && d.audioUrl) existing.audioUrl = d.audioUrl;
    }
  }

  const uniqueClips = Array.from(pathMap.values());

  if (uniqueClips.length === 0) {
    return {
      status: 'no_clips',
      message: 'No speech audio clips found for this student during the selected session.',
      clipCount: 0,
      durationSeconds: 0,
      transcript: null,
    };
  }

  const bucket = currentStorage.bucket();
  const tmpDir = path.join(os.tmpdir(), `student_audio_${classId}_${studentUid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const downloadedFiles = [];
  const transcripts = [];

  const ALLOWED_AUDIO_EXTS = new Set(['.webm', '.mp3', '.m4a', '.ogg', '.wav']);
  const isScopedStudentAudioPath = (rawPath) => {
    if (typeof rawPath !== 'string') return false;
    const clean = rawPath.trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\\') || clean.includes('\0') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) {
      return false;
    }
    if (clean.startsWith(`audio/${classId}/${studentUid}/`)) {
      return true;
    }
    // Also permit date-partitioned paths strictly scoped to this class and student: audio/<classId>/YYYY-MM-DD/<studentUid>/<file>
    const escapedClass = String(classId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedUid = String(studentUid).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^audio/${escapedClass}/\\d{4}-\\d{2}-\\d{2}/${escapedUid}/[^/]+$`).test(clean);
  };

  try {
    // 4. Download valid, strictly scoped audio chunks and collect transcripts
    for (let i = 0; i < uniqueClips.length; i++) {
      const clip = uniqueClips[i];
      if (clip.transcript && typeof clip.transcript === 'string' && clip.transcript.trim()) {
        transcripts.push(clip.transcript.trim());
      }

      const storagePath = clip.audioPath;
      if (!storagePath || !isScopedStudentAudioPath(storagePath)) {
        if (storagePath) {
          console.warn(`[mergeStudentSessionAudio] Blocked out-of-scope audio path: ${storagePath}`);
        }
        continue;
      }

      const rawExt = path.extname(storagePath).toLowerCase();
      const ext = ALLOWED_AUDIO_EXTS.has(rawExt) ? rawExt : '.webm';
      const localChunkPath = path.join(tmpDir, `chunk_${String(i).padStart(4, '0')}${ext}`);

      try {
        const fileObj = bucket.file(storagePath.trim().replace(/^\/+/, ''));
        const [exists] = await fileObj.exists();
        if (!exists) continue;

        await fileObj.download({ destination: localChunkPath });
        downloadedFiles.push(localChunkPath);
      } catch (dlErr) {
        console.warn(`[mergeStudentSessionAudio] Failed to download clip ${storagePath}:`, dlErr.message);
      }
    }

    if (downloadedFiles.length === 0) {
      return {
        status: 'no_clips',
        message: 'No downloadable speech files found in storage.',
        clipCount: 0,
        durationSeconds: 0,
        transcript: transcripts.join(' ... ') || null,
      };
    }

    // 5. Concatenate and normalize audio files using FFmpeg
    ensureFfmpegPath();
    const outputFileName = `combined_audio_${Date.now()}.mp3`;
    const localOutputPath = path.join(tmpDir, outputFileName);

    let cmd;
    if (downloadedFiles.length === 1) {
      cmd = ffmpeg(downloadedFiles[0])
        .noVideo()
        .audioCodec('libmp3lame')
        .audioBitrate('128k')
        .audioChannels(2)
        .audioFrequency(48000)
        .outputOptions(['-avoid_negative_ts make_zero', '-fflags +genpts'])
        .output(localOutputPath);
    } else {
      cmd = ffmpeg();
      downloadedFiles.forEach((file) => {
        cmd.input(file);
      });

      const filterInputs = downloadedFiles.map((_, idx) => `[${idx}:a]`).join('');
      const filterComplex = `${filterInputs}concat=n=${downloadedFiles.length}:v=0:a=1[outa]`;

      cmd
        .complexFilter(filterComplex)
        .outputOptions(['-map [outa]', '-avoid_negative_ts make_zero', '-fflags +genpts'])
        .audioCodec('libmp3lame')
        .audioBitrate('128k')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(localOutputPath);
    }

    await currentFfmpegRunner(cmd);

    const durationSeconds = await currentDurationProber(localOutputPath);

    // 6. Upload combined audio to Cloud Storage
    const effectiveDate = startMs > 0
      ? startDate
      : (uniqueClips[0]?.timestamp ? new Date(uniqueClips[0].timestamp.toDate ? uniqueClips[0].timestamp.toDate() : uniqueClips[0].timestamp) : new Date());
    const dateStr = effectiveDate.toISOString().split('T')[0];
    const destinationPath = `audio/${classId}/${dateStr}/${studentUid}/${outputFileName}`;

    const token = crypto.randomUUID();
    await bucket.upload(localOutputPath, {
      destination: destinationPath,
      metadata: {
        contentType: 'audio/mpeg',
        metadata: {
          firebaseStorageDownloadTokens: token,
          classId,
          studentUid,
          isCombinedSessionAudio: 'true',
          clipCount: String(downloadedFiles.length),
        },
      },
    });

    const audioUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(destinationPath)}?alt=media&token=${token}`;
    const combinedTranscript = transcripts.length > 0 ? transcripts.join(' ... ') : null;

    // 7. Save metadata record in Firestore
    const combinedAudioRef = currentDb.collection(`classes/${classId}/combinedAudios`).doc();
    const combinedRecord = {
      id: combinedAudioRef.id,
      classId,
      studentUid,
      startTime: startDate,
      endTime: endDate,
      audioPath: destinationPath,
      audioUrl,
      durationSeconds: Math.round(durationSeconds || 0),
      clipCount: downloadedFiles.length,
      transcript: combinedTranscript,
      createdAt: FieldValue.serverTimestamp(),
      createdBy: callerUid,
    };
    await combinedAudioRef.set(combinedRecord);

    // 8. Auto-purge routine unflagged raw audio clips from Storage & Firestore once successfully combined
    // (Preserves any clips marked for violation/incident evidence review)
    try {
      const routineDocsToPurge = filteredDocs.filter((d) => {
        const isFlagged = d.isFlagged === true ||
                          d.isViolation === true ||
                          Boolean(d.incidentId) ||
                          d.reviewRequired === true ||
                          d.suspicious === true;
        return !isFlagged;
      });

      if (routineDocsToPurge.length > 0) {
        console.log(`[mergeStudentSessionAudio] Purging ${routineDocsToPurge.length} routine raw audio segments for student ${studentUid} in class ${classId}...`);

        for (const docData of routineDocsToPurge) {
          const sPath = docData.audioPath || docData.storagePath;
          if (sPath && sPath !== destinationPath) {
            if (!isScopedStudentAudioPath(sPath)) {
              console.warn(`[mergeStudentSessionAudio] Blocked out-of-scope storage delete: ${sPath}`);
              continue;
            }
            try {
              const fileObj = bucket.file(sPath.trim().replace(/^\/+/, ''));
              if (fileObj && typeof fileObj.delete === 'function') {
                await fileObj.delete({ ignoreNotFound: true }).catch(() => {});
              }
            } catch (delErr) {
              console.warn(`[mergeStudentSessionAudio] Storage file delete note for ${sPath}:`, delErr.message);
            }
          }
        }

        if (typeof currentDb.batch === 'function') {
          const BATCH_SIZE = 400;
          for (let i = 0; i < routineDocsToPurge.length; i += BATCH_SIZE) {
            const batch = currentDb.batch();
            routineDocsToPurge.slice(i, i + BATCH_SIZE).forEach((d) => {
              if (d.id) batch.delete(currentDb.doc(`audio/${d.id}`));
            });
            await batch.commit();
          }
        }
      }
    } catch (purgeErr) {
      console.warn(`[mergeStudentSessionAudio] Routine raw audio purge note:`, purgeErr.message);
    }

    return {
      status: 'success',
      jobId: combinedAudioRef.id,
      audioUrl,
      audioPath: destinationPath,
      durationSeconds: Math.round(durationSeconds || 0),
      clipCount: downloadedFiles.length,
      transcript: combinedTranscript,
      message: `Successfully combined ${downloadedFiles.length} voice clip(s) (${Math.round(durationSeconds || 0)}s total).`,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Callable Cloud Function: mergeStudentSessionAudio
 */
export const mergeStudentSessionAudio = onCall({
  region: FUNCTION_REGION,
  cors: CORS_ORIGINS,
  enforceAppCheck: true,
  memory: '512MiB',
  timeoutSeconds: 300,
}, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated to merge student session audio.');
  }
  return executeMergeStudentSessionAudio({
    classId: request.data?.classId,
    studentUid: request.data?.studentUid,
    startTime: request.data?.startTime,
    endTime: request.data?.endTime,
    auth: request.auth,
    internalSystemCall: false,
  });
});
