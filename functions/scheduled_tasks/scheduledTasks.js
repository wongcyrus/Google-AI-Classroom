import crypto from 'crypto';
import { getAuth } from 'firebase-admin/auth';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { format, fromZonedTime } from 'date-fns-tz';
import { FUNCTION_REGION } from './config.js';

const db = getFirestore();
const adminAuth = getAuth();

/**
 * Safely parses date strings into millisecond timestamps.
 * If the string contains an explicit timezone (Z or offset), it is parsed as standard ISO.
 * If naive (e.g. "YYYY-MM-DDTHH:mm" from datetime-local input), it is interpreted in the class timezone.
 */
export function parsePeriodDateMs(dateStr, timeZone = 'Asia/Hong_Kong') {
  if (!dateStr) return NaN;
  if (typeof dateStr.toMillis === 'function') return dateStr.toMillis();
  if (dateStr instanceof Date) return dateStr.getTime();
  if (typeof dateStr === 'number') return dateStr;
  if (typeof dateStr !== 'string') return NaN;

  if (/Z$|[+-]\d{2}(?::?\d{2})?$/i.test(dateStr.trim())) {
    return new Date(dateStr).getTime();
  }

  try {
    const zoned = fromZonedTime(dateStr, timeZone);
    const ms = zoned.getTime();
    if (!isNaN(ms)) return ms;
  } catch {}

  return new Date(dateStr).getTime();
}

// Helper to get local time, day, and date in a specific timezone
export function getLocalTimeAndDay(date, timeZone) {
  const options = {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  };
  const formatter = new Intl.DateTimeFormat('en-US', options);
  const parts = formatter.formatToParts(date);

  const localTime = parts.find(p => p.type === 'hour').value + ':' + parts.find(p => p.type === 'minute').value;
  const localDay = parts.find(p => p.type === 'weekday').value;
  const year = parts.find(p => p.type === 'year')?.value;
  const month = parts.find(p => p.type === 'month')?.value;
  const day = parts.find(p => p.type === 'day')?.value;
  const localDate = year && month && day ? `${year}-${month}-${day}` : '';

  return { localTime, localDay, localDate };
}

// Helper to get local time and day in a specific timezone
export function getLocalTimeInfo(date, timeZone) {
  return getLocalTimeAndDay(date, timeZone);
}

/**
 * Evaluates whether a class session is currently active:
 *  - Scheduled class: Active when current time is within schedule date range and an active time slot.
 *    If outside schedule, only active if teacher explicitly enabled manual capture (overtime).
 *  - Unscheduled / manual class: Active when isCapturing is true and started < 3 hours ago.
 */
export function isClassSessionActive(classData, now = new Date()) {
  if (!classData) return false;

  const { schedule, captureStartedAt, isCapturing, overtimeUntil } = classData;

  // Explicit overtime extension set by teacher or active broadcast
  if (overtimeUntil) {
    const overtimeMs = parsePeriodDateMs(overtimeUntil, schedule?.timeZone || 'UTC');
    if (!isNaN(overtimeMs) && overtimeMs > now.getTime()) {
      return true;
    }
  }

  // Case 1: Scheduled class (session active within scheduled start and end time)
  if (schedule && schedule.timeZone && Array.isArray(schedule.timeSlots) && schedule.timeSlots.length > 0) {
    try {
      const { localTime, localDay, localDate } = getLocalTimeAndDay(now, schedule.timeZone);

      const isWithinDates = !schedule.startDate || !schedule.endDate || (localDate >= schedule.startDate && localDate <= schedule.endDate);

      if (isWithinDates) {
        const activeSlot = schedule.timeSlots.find(slot => {
          if (!slot.days || !slot.days.includes(localDay)) return false;
          if (slot.startTime > slot.endTime) {
            return localTime >= slot.startTime || localTime <= slot.endTime;
          }
          return localTime >= slot.startTime && localTime <= slot.endTime;
        });

        if (activeSlot) return true;
      }

      // If outside scheduled slot, allow manual / ad-hoc capture if explicitly started after the scheduled slot (within 3 hours)
      if (isCapturing && captureStartedAt) {
        const startedMillis = captureStartedAt.toMillis ? captureStartedAt.toMillis() : new Date(captureStartedAt).getTime();
        if (!isNaN(startedMillis) && (now.getTime() - startedMillis) <= 3 * 60 * 60 * 1000) {
          const startedInfo = getLocalTimeAndDay(new Date(startedMillis), schedule.timeZone);
          const wasStartedForScheduledSlot = isWithinDates && schedule.timeSlots.some(slot => {
            if (!slot.days || !slot.days.includes(startedInfo.localDay)) return false;
            // Auto-capture starts 5 mins before slot.startTime
            return startedInfo.localTime <= slot.endTime;
          });
          if (!wasStartedForScheduledSlot) {
            return true;
          }
        }
      }

      return false;
    } catch {
      return false;
    }
  }

  // Case 2: Manual / unscheduled class (fail closed if captureStartedAt is missing or invalid)
  if (isCapturing) {
    if (!captureStartedAt) {
      return false;
    }
    const startedMillis = captureStartedAt.toMillis ? captureStartedAt.toMillis() : new Date(captureStartedAt).getTime();
    if (Number.isNaN(startedMillis) || (now.getTime() - startedMillis) > 3 * 60 * 60 * 1000) {
      return false;
    }
    return true;
  }

  return false;
}


const scheduleOptions = {
  schedule: '5,25,35,55 * * * *',
  memory: '512MB',
  region: FUNCTION_REGION
};

export const handleAutomaticCapture = onSchedule(scheduleOptions, async () => {
  const now = new Date();
  const currentMinutes = now.getMinutes();

  const isStartTime = currentMinutes === 25 || currentMinutes === 55;
  const isStopTime = currentMinutes === 5 || currentMinutes === 35;

  const classesRef = db.collection('classes');
  const snapshot = await classesRef.where('automaticCapture', '==', true).get();

  if (snapshot.empty) {
    logger.info('No classes with automaticCapture enabled.');
    return;
  }

  const promises = [];

  snapshot.forEach(doc => {
    const classData = doc.data();
    const classId = doc.id;
    const { schedule } = classData;

    if (!schedule || !schedule.timeZone || !schedule.timeSlots || schedule.timeSlots.length === 0) {
      return; // Skip if no valid schedule
    }

    const { localTime, localDay, localDate } = getLocalTimeInfo(now, schedule.timeZone);
    const isWithinDates = !schedule.startDate || !schedule.endDate || !localDate || (localDate >= schedule.startDate && localDate <= schedule.endDate);
    let matchedSlotStop = false;

    if (isWithinDates) {
      schedule.timeSlots.forEach(slot => {
        if (!slot.days?.includes(localDay)) {
          return; // Not scheduled for today
        }

        if (isStartTime) {
          // Check if a class should start in 5 minutes
          const targetStart = new Date(now.getTime() + 5 * 60 * 1000);
          const { localTime: targetLocalTime } = getLocalTimeInfo(targetStart, schedule.timeZone);

          if (slot.startTime === targetLocalTime && !classData.isCapturing) {
            logger.info(`Starting capture for class ${classId} at ${localTime} (${schedule.timeZone})`);
            promises.push(doc.ref.update({ isCapturing: true, captureStartedAt: FieldValue.serverTimestamp() }));
          }
        } else if (isStopTime) {
          // Check if a class should have ended 5 minutes ago
          const targetEnd = new Date(now.getTime() - 5 * 60 * 1000);
          const { localTime: targetLocalTime } = getLocalTimeInfo(targetEnd, schedule.timeZone);

          if (slot.endTime === targetLocalTime && classData.isCapturing) {
            matchedSlotStop = true;
            const stopCheckPromise = (async () => {
              // Do NOT auto-stop capture if teacher extended overtime or is actively broadcasting screen
              if (classData.overtimeUntil) {
                const overtimeMs = parsePeriodDateMs(classData.overtimeUntil, schedule.timeZone);
                if (!isNaN(overtimeMs) && overtimeMs > now.getTime()) {
                  logger.info(`Skipping auto-stop for class ${classId}: overtime active until ${new Date(overtimeMs).toISOString()}`);
                  return;
                }
              }
              try {
                const sessionSnap = await db.doc(`classes/${classId}/screenBroadcast/session`).get();
                const sessionData = sessionSnap?.exists ? (sessionSnap.data() || {}) : {};
                if (sessionData.isBroadcasting === true && (sessionData.startedAt || sessionData.broadcastMode)) {
                  logger.info(`Skipping auto-stop for class ${classId}: teacher screen broadcast is still active in overtime.`);
                  return;
                }
              } catch (err) {
                logger.warn(`Could not check broadcast session for class ${classId} during auto-stop:`, err);
              }

              logger.info(`Stopping capture for class ${classId} at ${localTime} (${schedule.timeZone})`);
              await doc.ref.update({ isCapturing: false, captureStartedAt: null });
            })();
            promises.push(stopCheckPromise);
          }
        }
      });
    }

    // Sweep stale post-overtime capture or zombie broadcast flags on classes that are no longer in an active session
    if (isStopTime && !matchedSlotStop && (classData.isCapturing || classData.isBroadcasting)) {
      if (!isClassSessionActive(classData, now)) {
        const staleSweepPromise = (async () => {
          try {
            const sessionSnap = await db.doc(`classes/${classId}/screenBroadcast/session`).get();
            const sessionData = sessionSnap?.exists ? (sessionSnap.data() || {}) : {};
            const activityTs = sessionData.lastActiveAt || sessionData.startedAt;
            const frameUpdatedMs = typeof sessionData.frameUpdatedAt === 'number' ? sessionData.frameUpdatedAt : 0;
            const activityMs = activityTs
              ? (typeof activityTs.toMillis === 'function' ? activityTs.toMillis() : new Date(activityTs).getTime())
              : 0;
            const recentSessionMs = Math.max(
              !isNaN(activityMs) ? activityMs : 0,
              !isNaN(frameUpdatedMs) ? frameUpdatedMs : 0
            );
            if (sessionData.isBroadcasting && recentSessionMs > 0 && now.getTime() - recentSessionMs < 15 * 60 * 1000) {
              logger.info(`Skipping stale sweep for class ${classId}: broadcast session active recently.`);
              return;
            }

            const frameSnap = await db.doc(`classes/${classId}/screenBroadcast/liveFrame`).get();
            const frameData = frameSnap?.exists ? (frameSnap.data() || {}) : {};
            const frameTs = frameData.timestamp;
            const frameMs = frameTs
              ? (typeof frameTs.toMillis === 'function' ? frameTs.toMillis() : new Date(frameTs).getTime())
              : 0;
            if (!isNaN(frameMs) && frameMs > 0 && now.getTime() - frameMs < 15 * 60 * 1000) {
              logger.info(`Skipping stale sweep for class ${classId}: live broadcast frame emitted recently.`);
              return;
            }
          } catch (err) {
            logger.warn(`Could not check broadcast session or liveFrame for class ${classId} during stale sweep:`, err);
          }

          logger.info(`Sweeping expired overtime/zombie capture & broadcast state for class ${classId}`);
          await doc.ref.update({
            isCapturing: false,
            isBroadcasting: false,
            captureStartedAt: null,
            overtimeUntil: null,
          });
          try {
            await db.doc(`classes/${classId}/screenBroadcast/session`).set(
              { isBroadcasting: false, endedAt: FieldValue.serverTimestamp() },
              { merge: true }
            );
            await db.doc(`classes/${classId}/liveSubtitles/current`).set(
              { active: false },
              { merge: true }
            );
          } catch {}
        })();
        promises.push(staleSweepPromise);
      }
    }
  });

  await Promise.all(promises);
});

const videoCombinationOptions = {
  schedule: '15,45 * * * *',
  memory: '512MB',
  region: FUNCTION_REGION
};

export const handlePostLessonMediaConsolidation = onSchedule(videoCombinationOptions, async () => {
  const now = new Date();
  logger.info(`handlePostLessonMediaConsolidation triggered at ${now.toISOString()}`);

  const classesRef = db.collection('classes');
  const snapshot = await classesRef.get();

  if (!snapshot || snapshot.empty) {
    logger.info('No classes found in Firestore.');
    return;
  }

  logger.info(`Found ${snapshot.size} classes to check for student video jobs and teacher lecture combination.`);

  const jobCreationPromises = [];
  const notificationsToCreate = new Map(); // Use a map to avoid duplicate notifications per class

  for (const doc of snapshot.docs) {
    const classData = doc.data() || {};
    const classId = doc.id;
    const { schedule, students, teachers } = classData;
    const studentUids = Object.keys(students || {});
    const teacherUids = Object.keys(teachers || {});

    // 1. STUDENT SCREEN VIDEO COMBINATION:
    // Check schedule timeSlots BEFORE reading screenBroadcast/session to avoid unnecessary subcollection reads for idle classes
    let hasRecentlyEndedSlot = false;
    if (classData.automaticCombine !== false && schedule?.timeZone && Array.isArray(schedule.timeSlots)) {
      const { timeZone } = schedule;
      const { localDay, localDate } = getLocalTimeInfo(now, timeZone);
      const isWithinDates = !schedule.startDate || !schedule.endDate || !localDate || (localDate >= schedule.startDate && localDate <= schedule.endDate);
      if (isWithinDates) {
        const todayStr = format(now, 'yyyy-MM-dd', { timeZone });
        const consolidationLookbackCutoff = new Date(now.getTime() - 120 * 60 * 1000);
        const offset = format(now, 'XXX', { timeZone });

        for (const slot of schedule.timeSlots) {
          if (!slot.days?.includes(localDay)) continue;
          const lessonEndDateTimeInZone = new Date(`${todayStr}T${slot.endTime}:00${offset}`);
          if (lessonEndDateTimeInZone > consolidationLookbackCutoff && lessonEndDateTimeInZone <= now) {
            hasRecentlyEndedSlot = true;
            break;
          }
        }
      }
    }

    // Check if class is currently in active overtime or teacher is still actively broadcasting
    const overtimeMs = classData.overtimeUntil ? parsePeriodDateMs(classData.overtimeUntil, schedule?.timeZone || 'UTC') : NaN;
    let isOvertimeOrBroadcasting = !isNaN(overtimeMs) && overtimeMs > now.getTime();
    if (!isOvertimeOrBroadcasting && (hasRecentlyEndedSlot || classData.isBroadcasting)) {
      try {
        const sessionSnap = await db.doc(`classes/${classId}/screenBroadcast/session`).get();
        const sessionData = sessionSnap?.exists ? (sessionSnap.data() || {}) : {};
        if (sessionData.isBroadcasting === true && (sessionData.startedAt || sessionData.broadcastMode)) {
          const tz = schedule?.timeZone || 'UTC';
          const activityTs = sessionData.lastActiveAt || sessionData.frameUpdatedAt || sessionData.startedAt;
          const activityMs = activityTs ? parsePeriodDateMs(activityTs, tz) : NaN;
          if (!Number.isNaN(activityMs) && (now.getTime() - activityMs) <= 10 * 60 * 1000) {
            isOvertimeOrBroadcasting = true;
          }
        }
      } catch {
        // Ignore session check errors
      }
    }

    // Automatically enabled across ALL classes with a schedule and students (zero special settings required)
    // Only skips if explicitly disabled with automaticCombine === false (for backward compatibility)
    if (hasRecentlyEndedSlot && !isOvertimeOrBroadcasting && classData.automaticCombine !== false && schedule?.timeZone && Array.isArray(schedule.timeSlots) && studentUids.length > 0) {
      const { timeZone } = schedule;
      const { localDay, localTime } = getLocalTimeInfo(now, timeZone);
      const todayStr = format(now, 'yyyy-MM-dd', { timeZone });
      const consolidationLookbackCutoff = new Date(now.getTime() - 120 * 60 * 1000);

      logger.info(`Checking student screen video jobs for class '${classId}'. Current time in ${timeZone}: ${localDay} ${localTime}.`);

      for (const slot of schedule.timeSlots) {
        if (!slot.days?.includes(localDay)) {
          continue; // Not scheduled for today
        }

        const offset = format(now, 'XXX', { timeZone });
        const lessonEndDateTimeStr = `${todayStr}T${slot.endTime}:00${offset}`;
        const lessonEndDateTimeInZone = new Date(lessonEndDateTimeStr);

        // Check if the lesson ended within the consolidation lookback window (2 hours)
        // Idempotent via existingSlotJobs check so delayed post-broadcast runs are caught safely.
        if (lessonEndDateTimeInZone > consolidationLookbackCutoff && lessonEndDateTimeInZone <= now) {
          const lessonStartDateTimeInZone = new Date(`${todayStr}T${slot.startTime}:00${offset}`);

          // Check if this lesson overlaps with any defined exam/test periods
          const isExamSession = (classData.examPeriods || []).some(period => {
            if (!period || !period.startDate || !period.endDate) return false;
            const pStart = parsePeriodDateMs(period.startDate, timeZone);
            const pEnd = parsePeriodDateMs(period.endDate, timeZone);
            if (isNaN(pStart) || isNaN(pEnd)) return false;
            const lStart = lessonStartDateTimeInZone.getTime();
            const lEnd = lessonEndDateTimeInZone.getTime();
            return (lStart >= pStart && lStart <= pEnd) || (lEnd >= pStart && lEnd <= pEnd) || (pStart >= lStart && pEnd <= lEnd);
          }) || Boolean(slot.isExam || slot.type === 'exam');

          logger.info(`Found recently ended lesson slot for class '${classId}' (ends at ${slot.endTime}, isExam=${isExamSession}). Triggering student video combination.`);

          const videoJobsRef = db.collection('videoJobs');
          const slotCheckAndCreatePromise = (async () => {
            const existingStudentUids = new Set();
            let slotHasOpaqueDocs = false;

            try {
              const existingSlotJobs = await videoJobsRef
                .where('classId', '==', classId)
                .where('startTime', '==', lessonStartDateTimeInZone)
                .where('endTime', '==', lessonEndDateTimeInZone)
                .get();

              if (existingSlotJobs && !existingSlotJobs.empty && Array.isArray(existingSlotJobs.docs)) {
                for (const jDoc of existingSlotJobs.docs) {
                  if (typeof jDoc.data === 'function') {
                    const existingUid = jDoc.data()?.studentUid;
                    if (existingUid) existingStudentUids.add(existingUid);
                  } else {
                    slotHasOpaqueDocs = true;
                  }
                }
              }
            } catch (slotErr) {
              // Fail closed: abort batch creation on query error so duplicate 8GiB videoJobs are not spawned
              logger.error(`Error querying existing videoJobs for class '${classId}' (aborting slot batch):`, slotErr);
              return;
            }

            if (slotHasOpaqueDocs) {
              logger.info(`Video jobs already exist for slot in class ${classId}, skipping batch creation.`);
              return;
            }

            const videoRetentionDays = classData.videoRetentionDays ?? classData.retentionDays ?? 90;
            const videoExpireAt = new Date(Date.now() + videoRetentionDays * 24 * 60 * 60 * 1000);

            await Promise.all(studentUids.map(async (studentUid) => {
              if (existingStudentUids.has(studentUid)) {
                logger.info(`Video job already exists for student ${studentUid} in class ${classId}, skipping.`);
                return;
              }
              try {
                const rawStudentEntry = students?.[studentUid];
                let studentEmail = '';
                if (typeof rawStudentEntry === 'string') {
                  studentEmail = rawStudentEntry.replace(/\s/g, '').toLowerCase();
                } else if (rawStudentEntry && typeof rawStudentEntry === 'object' && typeof rawStudentEntry.email === 'string') {
                  studentEmail = rawStudentEntry.email.replace(/\s/g, '').toLowerCase();
                }

                if (!studentEmail || !studentEmail.includes('@')) {
                  const userRecord = await adminAuth.getUser(studentUid);
                  studentEmail = userRecord?.email || '';
                }

                if (!studentEmail) {
                  logger.error(`Student with UID ${studentUid} has no email. Cannot create video job.`);
                  return;
                }

                const newDocRef = videoJobsRef.doc();
                logger.info(`Creating video job for student ${studentEmail} (${studentUid}) in class ${classId} (isExam=${isExamSession})`);
                await newDocRef.set({
                  jobId: newDocRef.id,
                  classId: classId,
                  studentUid: studentUid,
                  studentEmail: studentEmail,
                  startTime: lessonStartDateTimeInZone,
                  endTime: lessonEndDateTimeInZone,
                  status: 'pending',
                  captureInterval: classData.sessionFrameRate || classData.frameRate || 15,
                  isExam: isExamSession,
                  createdAt: FieldValue.serverTimestamp(),
                  expireAt: videoExpireAt,
                });
                if (teacherUids?.length > 0 && !notificationsToCreate.has(classId)) {
                  notificationsToCreate.set(classId, teacherUids);
                }
              } catch (e) {
                logger.error(`Failed to create video job for UID ${studentUid}`, e);
              }
            }));
          })();
          jobCreationPromises.push(slotCheckAndCreatePromise);

          // 1b. Automatically freeze attendance snapshot into lessons/{lessonId} immediately post-lesson
          const attendanceSnapshotPromise = (async () => {
            try {
              const lessonStartTimeISO = lessonStartDateTimeInZone.toISOString();
              const lessonEndTimeISO = lessonEndDateTimeInZone.toISOString();
              const lessonId = crypto.createHash('sha256').update(`${lessonStartTimeISO}-${lessonEndTimeISO}`).digest('hex');
              const lessonRef = db.collection('classes').doc(classId).collection('lessons').doc(lessonId);

              const lessonSnap = await lessonRef.get().catch(() => null);
              const existingData = lessonSnap?.exists ? (lessonSnap.data() || {}) : {};
              const existingStudents = existingData.students || {};

              const durationMinutes = Math.max(1, Math.round((lessonEndDateTimeInZone - lessonStartDateTimeInZone) / 60000));

              const shotsSnap = await db.collection('screenshots')
                .where('classId', '==', classId)
                .where('timestamp', '>=', lessonStartDateTimeInZone)
                .where('timestamp', '<=', lessonEndDateTimeInZone)
                .get().catch(() => null);

              const studentMinutesMap = {};
              if (shotsSnap && typeof shotsSnap.forEach === 'function') {
                shotsSnap.forEach(sDoc => {
                  const sData = sDoc.data ? sDoc.data() : null;
                  if (!sData || sData.deleted === true) return;
                  const sUid = sData.studentUid || sData.userId || sData.uid;
                  if (!sUid) return;
                  if (!studentMinutesMap[sUid]) {
                    studentMinutesMap[sUid] = Array(durationMinutes).fill(0);
                  }
                  const rawTs = sData.timestamp;
                  const ts = rawTs?.toDate ? rawTs.toDate() : new Date(rawTs);
                  if (!ts || isNaN(ts.getTime())) return;
                  const minIdx = Math.floor((ts.getTime() - lessonStartDateTimeInZone.getTime()) / 60000);
                  if (minIdx >= 0 && minIdx < durationMinutes) {
                    studentMinutesMap[sUid][minIdx] = 1;
                  }
                });
              }

              const studentsPayload = { ...existingStudents };
              for (const sUid of studentUids) {
                const liveBitmask = studentMinutesMap[sUid] || Array(durationMinutes).fill(0);
                const priorBitmask = Array.isArray(existingStudents[sUid]?.attendance) ? existingStudents[sUid].attendance : [];
                const mergedBitmask = Array(durationMinutes).fill(0);
                for (let i = 0; i < durationMinutes; i++) {
                  if (i < priorBitmask.length && priorBitmask[i] > 0) {
                    mergedBitmask[i] = priorBitmask[i];
                  } else if (liveBitmask[i] > 0) {
                    mergedBitmask[i] = liveBitmask[i];
                  }
                }
                const sharedMins = mergedBitmask.reduce((acc, v) => acc + (v === 1 || v === 3 || v === 4 ? 1 : 0), 0);
                studentsPayload[sUid] = {
                  ...(existingStudents[sUid] || {}),
                  sharedScreenMinutes: sharedMins,
                  attendance: mergedBitmask,
                  deductedMinutes: existingStudents[sUid]?.deductedMinutes || 0,
                };
              }

              await lessonRef.set({
                startTime: lessonStartDateTimeInZone,
                endTime: lessonEndDateTimeInZone,
                students: studentsPayload,
              }, { merge: true });

              logger.info(`[handlePostLessonMediaConsolidation] Automatically saved attendance snapshot for class ${classId}, lesson ${lessonId}`);
            } catch (attErr) {
              logger.warn(`[handlePostLessonMediaConsolidation] Error freezing attendance for class ${classId}:`, attErr);
            }
          })();
          jobCreationPromises.push(attendanceSnapshotPromise);
        }
      }
    }

    // 2. TEACHER LECTURE RECORDING COMBINATION:
    // ALWAYS enabled across ALL classes unconditionally (ZERO special settings required!)
    // Scans classes/{classId}/lectureRecordings for unmerged rolling clips or fragments after class.
    const lectureMergePromise = (async () => {
      try {
        const lectureRecsRef = db.collection(`classes/${classId}/lectureRecordings`);
        const lectureSnap = await lectureRecsRef.get();
        if (!lectureSnap || lectureSnap.empty || !lectureSnap.forEach) return;

        const consolidateLessonVideo = classData.consolidateLessonVideo !== false;

        const unmergedClips = [];
        const existingCombinedClips = [];
        let hasActiveRecording = false;
        lectureSnap.forEach((recDoc) => {
          const r = recDoc.data() || {};
          if (r.status === 'recording' || r.status === 'uploading') {
            hasActiveRecording = true;
            return;
          }
          if (r.isSegmentDeleted || r.status === 'discarded') return;
          if (!r.storagePath && !r.videoUrl) return;

          const rStartMs = r.startedAt?.toMillis ? r.startedAt.toMillis() : (r.startedAt ? new Date(r.startedAt).getTime() : 0);

          if (r.isCombined) {
            if (!r.mergedIntoSessionId) {
              existingCombinedClips.push({ id: recDoc.id, ...r, rStartMs });
            }
            return;
          }

          if (r.mergedIntoSessionId) return;

          // Must be at least 2 minutes old to ensure chunk upload is completely finalized
          if (rStartMs && Date.now() - rStartMs < 2 * 60 * 1000) return;

          unmergedClips.push({ id: recDoc.id, ...r, rStartMs });
        });

        if (unmergedClips.length === 0 && (!consolidateLessonVideo || existingCombinedClips.length < 2)) return;

        // Check if a timetable slot is active, ongoing, or recently ended for this class (if timetable exists)
        let activeSlot = null;
        let isSlotOngoing = Boolean(isOvertimeOrBroadcasting || hasActiveRecording);
        let todayStr = new Date().toISOString().slice(0, 10);
        let slotStartMs = 0;
        let slotEndMs = 0;

        if (schedule?.timeZone && Array.isArray(schedule.timeSlots)) {
          const { timeZone, timeSlots } = schedule;
          const { localDay } = getLocalTimeInfo(now, timeZone);
          todayStr = format(now, 'yyyy-MM-dd', { timeZone });
          const ninetyMinutesAgo = new Date(now.getTime() - 90 * 60 * 1000);

          for (const slot of timeSlots) {
            if (!slot.days?.includes(localDay)) continue;
            const offset = format(now, 'XXX', { timeZone });
            const sStart = new Date(`${todayStr}T${slot.startTime}:00${offset}`);
            const sEnd = new Date(`${todayStr}T${slot.endTime}:00${offset}`);
            if (sEnd > ninetyMinutesAgo && sEnd <= now) {
              if (!isSlotOngoing) {
                activeSlot = slot;
              }
              slotStartMs = sStart.getTime();
              slotEndMs = sEnd.getTime();
              break;
            }
            if (sStart <= now && sEnd > now) {
              isSlotOngoing = true;
              slotStartMs = sStart.getTime();
              slotEndMs = sEnd.getTime();
            }
          }
        }

        if (isOvertimeOrBroadcasting || hasActiveRecording) {
          logger.info(`Deferring post-lesson lecture merge for class '${classId}': session is actively broadcasting or recording in overtime.`);
        }

        // Handle Consolidation for Scheduled Active Slot:
        // When a scheduled lesson slot has concluded and consolidateLessonVideo !== false,
        // gather all unmerged segments AND any existing partial combined recordings belonging to that slot
        // into a single unified master merge job.
        if (activeSlot && consolidateLessonVideo && !isSlotOngoing) {
          const cleanStart = (activeSlot.startTime || '').replace(':', '');
          const cleanEnd = (activeSlot.endTime || '').replace(':', '');
          const mergeJobId = `merge_${classId}_${cleanStart}_${cleanEnd}_${todayStr}`;

          // Find all unmerged clips and existing combined clips that fall within this lesson slot (15-min early buffer, 90-min overrun buffer)
          const earlyBufferMs = 15 * 60 * 1000;
          const overrunBufferMs = 90 * 60 * 1000;
          const slotClips = unmergedClips.filter(
            (c) => c.rStartMs >= (slotStartMs - earlyBufferMs) && c.rStartMs <= (slotEndMs + overrunBufferMs)
          );
          const slotCombined = existingCombinedClips.filter(
            (c) => c.rStartMs >= (slotStartMs - earlyBufferMs) && c.rStartMs <= (slotEndMs + overrunBufferMs)
          );

          const itemsToConsolidate = [...slotCombined, ...slotClips];
          if (itemsToConsolidate.length >= 2 || (slotCombined.length >= 1 && slotClips.length >= 1)) {
            const mergeJobRef = db.collection('lectureMergeJobs').doc(mergeJobId);
            const existingMergeJob = await mergeJobRef.get();
            const existingJobData = existingMergeJob.exists ? existingMergeJob.data() : null;
            const existingIds = new Set(existingJobData?.recordingIds || []);
            const hasNewItems = itemsToConsolidate.some((item) => !existingIds.has(item.id));
            const existingStatus = existingJobData?.status;
            const retryCount = Number(existingJobData?.autoRetryCount || 0);
            const canRetryFailed = existingStatus === 'failed' && retryCount < 1;

            if (!existingMergeJob.exists || canRetryFailed || (hasNewItems && existingStatus === 'completed')) {
              const sortedIds = itemsToConsolidate.map((c) => c.id).sort();
              const recombineHash = crypto.createHash('sha256').update(sortedIds.join('|')).digest('hex').slice(0, 12);
              const isRecombine = Boolean(existingMergeJob.exists && existingStatus === 'completed' && hasNewItems);
              const effectiveJobId = isRecombine
                ? `${mergeJobId}_recombine_${recombineHash}`
                : mergeJobId;

              const targetDocRef = isRecombine
                ? db.collection('lectureMergeJobs').doc(effectiveJobId)
                : mergeJobRef;

              let shouldWrite = true;
              let nextRetryCount = existingStatus === 'failed' ? retryCount + 1 : 0;
              if (isRecombine) {
                const targetSnap = await targetDocRef.get();
                const targetData = targetSnap?.exists ? targetSnap.data() : null;
                const targetStatus = targetData?.status;
                const targetRetryCount = Number(targetData?.autoRetryCount || 0);
                if (targetSnap?.exists && !(targetStatus === 'failed' && targetRetryCount < 1)) {
                  shouldWrite = false;
                } else if (targetStatus === 'failed') {
                  nextRetryCount = targetRetryCount + 1;
                }
              }

              if (shouldWrite) {
                logger.info(`Creating consolidated lesson merge job '${effectiveJobId}' for ${itemsToConsolidate.length} items (${slotCombined.length} previous combined, ${slotClips.length} segments) in class ${classId}`);
                await targetDocRef.set({
                  jobId: effectiveJobId,
                  classId,
                  recordingIds: itemsToConsolidate.map((c) => c.id),
                  sessionGroupId: `slot_${cleanStart}_${cleanEnd}`,
                  customTitle: `Combined Full Lecture - ${todayStr}`,
                  status: 'pending',
                  autoRetryCount: nextRetryCount,
                  createdAt: FieldValue.serverTimestamp(),
                });
              }

              // Mark these clips as handled so they aren't processed again in the group loop below
              const handledIds = new Set(itemsToConsolidate.map((i) => i.id));
              for (let i = unmergedClips.length - 1; i >= 0; i--) {
                if (handledIds.has(unmergedClips[i].id)) {
                  unmergedClips.splice(i, 1);
                }
              }
            }
          }
        }

        // Group any remaining unmerged clips by sessionGroupId (or date/session prefix)
        const groups = new Map();
        for (const clip of unmergedClips) {
          const groupId = clip.sessionGroupId || clip.sessionId || `session_${clip.rStartMs ? new Date(clip.rStartMs).toISOString().slice(0, 10) : 'default'}`;
          if (!groups.has(groupId)) {
            groups.set(groupId, []);
          }
          groups.get(groupId).push(clip);
        }

        for (const [groupId, clips] of groups.entries()) {
          const isRolling = clips.some((c) => c.isRollingSegment);
          const latestClipMs = Math.max(...clips.map((c) => c.rStartMs || 0));
          // If rolling segments, session timeout requires 10 minutes of inactivity
          const isPastSession = latestClipMs > 0 && (Date.now() - latestClipMs >= (isRolling ? 10 * 60 * 1000 : 5 * 60 * 1000));

          let isConcluded = false;
          if (isSlotOngoing && isRolling) {
            // Lecture is actively recording rolling segments right now during scheduled class time;
            // DO NOT prematurely combine until class concludes!
            isConcluded = false;
          } else if (activeSlot) {
            isConcluded = true;
          } else if (isPastSession) {
            isConcluded = true;
          } else if (!isRolling && clips.some((c) => c.status === 'ready' || c.status === 'completed')) {
            isConcluded = true;
          }

          if (!isConcluded) {
            // Lecture is actively recording rolling segments right now during class; do not prematurely combine until class concludes
            continue;
          }

          if (clips.length >= 2) {
            let mergeJobId;
            if (activeSlot) {
              const cleanStart = (activeSlot.startTime || '').replace(':', '');
              const cleanEnd = (activeSlot.endTime || '').replace(':', '');
              mergeJobId = `merge_${classId}_${cleanStart}_${cleanEnd}_${todayStr}`;
            } else {
              const cleanGroupId = groupId.replace(/[^a-zA-Z0-9_-]/g, '_');
              mergeJobId = `merge_${classId}_${cleanGroupId}`;
            }

            const mergeJobRef = db.collection('lectureMergeJobs').doc(mergeJobId);
            const existingMergeJob = await mergeJobRef.get();
            const existingJobData = existingMergeJob?.exists ? existingMergeJob.data() : null;
            const retryCount = Number(existingJobData?.autoRetryCount || 0);
            const canRetryFailed = existingJobData?.status === 'failed' && retryCount < 1;

            if (!existingMergeJob || !existingMergeJob.exists || canRetryFailed) {
              logger.info(`Creating automatic lecture merge job '${mergeJobId}' for ${clips.length} clips in class ${classId} (zero special settings required)`);
              await mergeJobRef.set({
                jobId: mergeJobId,
                classId,
                recordingIds: clips.map((c) => c.id),
                sessionGroupId: groupId,
                customTitle: `Combined Full Lecture - ${todayStr}`,
                status: 'pending',
                autoRetryCount: existingJobData?.status === 'failed' ? retryCount + 1 : 0,
                createdAt: FieldValue.serverTimestamp(),
              });
            }
          } else if (clips.length === 1 && clips[0].status === 'processing_subtitles') {
            const singleClip = clips[0];
            const subtitleJobId = `sub_${classId}_${singleClip.id}`;
            const subJobRef = db.collection('lectureSubtitleJobs').doc(subtitleJobId);
            const existingSubJob = await subJobRef.get();
            if (!existingSubJob || !existingSubJob.exists) {
              logger.info(`Enqueuing subtitle job for unfinalized single clip ${singleClip.id} in class ${classId}`);
              await subJobRef.set({
                jobId: subtitleJobId,
                classId,
                sessionId: singleClip.id,
                storagePath: singleClip.storagePath,
                audioStoragePath: singleClip.normalizedAudioStoragePath || singleClip.audioStoragePath,
                title: singleClip.title,
                status: 'pending',
                createdAt: FieldValue.serverTimestamp(),
              });
            }
          }
        }
      } catch (lecErr) {
        logger.warn(`Automatic lecture combination check for class ${classId} skipped: ${lecErr.message}`);
      }
    })();
    jobCreationPromises.push(lectureMergePromise);
  }

  await Promise.all(jobCreationPromises);

  const notificationPromises = [];
  for (const [classId, teachers] of notificationsToCreate.entries()) {
    for (const teacherUid of teachers) {
      const promise = db.collection('notifications').add({
        userId: teacherUid,
        message: `Automatic video creation has started for class '${classId}'. Videos will appear in the Playback tab as they become available.`,
        createdAt: FieldValue.serverTimestamp(),
        read: false,
        type: 'info'
      });
      notificationPromises.push(promise);
    }
  }

  await Promise.all(notificationPromises);
});

export const syncGeminiPricing = onSchedule({
  schedule: 'every 24 hours',
  memory: '256MB',
  region: FUNCTION_REGION,
}, async () => {
  logger.info('Starting daily sync of Gemini model pricing and Cloud Storage rates...');
  try {
    const VERTEX_SERVICE_ID = 'C7E2-9256-1C43';
    const STORAGE_SERVICE_ID = '95FF-2EF5-5EA1';
    const pricingData = {
      'gemini-4-carbon': { input: 4.00, output: 20.00 },
      'gemini-4-neon': { input: 3.00, output: 15.00 },
      'gemini-4-hydrogen': { input: 1.50, output: 7.50 },
      'gemini-3.8-flash': { input: 0.75, output: 3.75 },
      'gemini-3.5-flash-lite': { input: 0.15, output: 1.25 },
      'gemini-3.5-transcribe': { input: 2.00, output: 12.00 },
      'gemini-3.5-transcribe-preview': { input: 2.00, output: 12.00 },
      'gemini-3.5-transcribe-live': { input: 3.50, output: 21.00 },
      'gemini-3.5-transcribe-live-preview': { input: 3.50, output: 21.00 },
      'gemini-4-argon': { input: 2.00, output: 10.00 },
      'cloud-storage': {
        unit: 'GiB/month',
        ratePerGibMonth: 0.023,
        region: 'asia-east2',
        currency: 'USD',
        description: 'Standard Storage Hong Kong (Baseline)',
      },
      lastSyncedAt: new Date().toISOString(),
      source: 'catalog_sync_or_baseline',
    };

    const apiKey = process.env.GOOGLE_CLOUD_API_KEY || process.env.GEMINI_API_KEY;
    if (apiKey) {
      try {
        const res = await fetch(`https://cloudbilling.googleapis.com/v1/services/${VERTEX_SERVICE_ID}/skus?key=${apiKey}`);
        if (res.ok) {
          const data = await res.json();
          logger.info(`Fetched ${data.skus?.length || 0} Vertex AI SKUs from Cloud Billing Catalog API (using verified baseline model rates).`);
          pricingData.source = 'baseline_vertex_and_live_storage_catalog';
        }
      } catch (fetchErr) {
        logger.warn('Could not query Billing Catalog API directly, using verified baseline rates:', fetchErr.message);
      }

      try {
        const resStorage = await fetch(`https://cloudbilling.googleapis.com/v1/services/${STORAGE_SERVICE_ID}/skus?key=${apiKey}`);
        if (resStorage.ok) {
          const dataStorage = await resStorage.json();
          const hkSku = dataStorage.skus?.find(s =>
            (s.serviceRegions?.includes('asia-east2') || s.description?.toLowerCase().includes('hong kong')) &&
            s.description?.toLowerCase().includes('standard storage')
          );
          if (hkSku?.pricingInfo?.[0]?.pricingExpression?.tieredRates?.[0]?.unitPrice) {
            const up = hkSku.pricingInfo[0].pricingExpression.tieredRates[0].unitPrice;
            const rate = Number(up.units || 0) + Number(up.nanos || 0) / 1e9;
            if (rate > 0) {
              pricingData['cloud-storage'] = {
                unit: 'GiB/month',
                ratePerGibMonth: rate,
                region: 'asia-east2',
                currency: up.currencyCode || 'USD',
                skuId: hkSku.skuId,
                description: hkSku.description,
              };
              logger.info(`Successfully fetched live Cloud Storage rate from Cloud Billing Catalog API: $${rate}/GiB-month (${hkSku.description})`);
            }
          }
        }
      } catch (storageErr) {
        logger.warn('Could not query Storage Billing Catalog API directly, using verified baseline rates:', storageErr.message);
      }
    }

    const pricingRef = db.collection('system_config').doc('pricing');
    await pricingRef.set(pricingData, { merge: true });
    logger.info('Successfully updated system_config/pricing in Firestore.');
  } catch (error) {
    logger.error('Error syncing Gemini pricing:', error);
  }
});

const bingoScheduleOptions = {
  schedule: '* * * * *',
  memory: '512MB',
  region: FUNCTION_REGION,
};

export const handleAutomaticBingo = onSchedule(bingoScheduleOptions, async () => {
  const now = new Date();
  logger.info(`handleAutomaticBingo triggered at ${now.toISOString()}`);

  const classesRef = db.collection('classes');
  const snapshot = await classesRef
    .where('autoBingoEnabled', '==', true)
    .get();

  if (snapshot.empty) {
    logger.info('No classes with autoBingoEnabled found.');
    return;
  }

  const batchJobs = [];

  for (const doc of snapshot.docs) {
    const classId = doc.id;
    const classData = doc.data() || {};

    // Stop bingo if class has ended or is not active (capturing stopped or outside schedule)
    if (!isClassSessionActive(classData, now)) {
      logger.info(`Class '${classId}' is not in an active session (capturing stopped or outside schedule). Skipping auto-bingo.`);
      continue;
    }

    // Auto-Bingo requires teacher's screen to be actively broadcasting!
    // If screen is not sharing, auto-bingo must stop immediately.
    try {
      const screenSessionDoc = await db.doc(`classes/${classId}/screenBroadcast/session`).get();
      const isScreenSharing = screenSessionDoc.exists && screenSessionDoc.data()?.isBroadcasting === true;
      if (!isScreenSharing) {
        logger.info(`Class '${classId}' is not broadcasting screen. Skipping auto-bingo.`);
        continue;
      }
    } catch (err) {
      logger.warn(`Failed to check screen broadcast session for class '${classId}':`, err);
      continue;
    }

    const intervalMinutes = Math.max(5, Math.min(30, Number(classData.autoBingoIntervalMinutes) || 5));
    const intervalMs = intervalMinutes * 60 * 1000;
    const mode = classData.autoBingoMode || 'teacher_screen';

    let isDue = false;
    if (classData.lastAutoBingoAt) {
      const lastAtMillis = classData.lastAutoBingoAt.toMillis ? classData.lastAutoBingoAt.toMillis() : new Date(classData.lastAutoBingoAt).getTime();
      if ((now.getTime() - lastAtMillis) >= intervalMs) {
        isDue = true;
      }
    } else if (classData.captureStartedAt) {
      const startedAtMillis = classData.captureStartedAt.toMillis ? classData.captureStartedAt.toMillis() : new Date(classData.captureStartedAt).getTime();
      if ((now.getTime() - startedAtMillis) >= intervalMs) {
        isDue = true;
      }
    } else {
      isDue = true;
    }

    if (isDue) {
      logger.info(`Class '${classId}' is due for automated Bingo check (interval: ${intervalMinutes}m, mode: ${mode}).`);

      const windowBucket = Math.floor(now.getTime() / 60000);
      const deterministicJobId = `auto_${classId}_${windowBucket}`;
      const jobRef = db.collection('bingoJobs').doc(deterministicJobId);
      const jobPromise = (async () => {
        await jobRef.set({
          jobId: deterministicJobId,
          classId,
          mode,
          status: 'pending',
          createdAt: FieldValue.serverTimestamp(),
        });
        await doc.ref.update({
          lastAutoBingoAt: FieldValue.serverTimestamp(),
        });
      })();

      batchJobs.push(jobPromise);
    }
  }

  await Promise.all(batchJobs);
});

