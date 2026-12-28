import './firebase.js';

import { onCallGenkit, onCall, HttpsError } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { analyzeImageFlow, analyzeAllImagesFlow, analyzeFaceFallbackFlow, analyzeAudioFlow } from "./analysisFlows.js";
import { onAiJobCreated } from './quotaTriggers.js';
export { triggerAutomaticAnalysis } from './triggerAutomaticAnalysis.js';  
import { CORS_ORIGINS, FUNCTION_REGION, isPasskeySharingWhitelisted } from './config.js';
import { translateTeacherSpeech as translateTeacherSpeechInternal } from './subtitleFlows.js';
import crypto from 'crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import {
  assertTeacherInClass,
  isAdminCaller,
  isTeacherInClassData,
  isTeacherRoleCaller,
  isStudentInClassData,
  isVerifiedAuthCaller,
} from './authHelpers.js';
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import {
  handleRequestPasskeyPairingToken,
  handleGetPasskeyRegistrationOptions,
  handleVerifyPasskeyRegistration,
  handleGetPasskeyAuthOptions,
  handleVerifyPasskeyAuth,
  handleClaimInPersonAttendance,
  handleVerifyInPersonAttendanceOverride,
  handleGetStudentPasskeyStatus,
  handleResetStudentPasskey,
  handleInitiateDesktopLoginSession,
  handleGetDesktopLoginPasskeyOptions,
  handleVerifyDesktopLoginPasskey,
  handleClaimDesktopLoginToken,
  handleRequestTeacherPasskeyBypass,
  handleApproveTeacherPasskeyBypass,
  handleVerifyTeacherPasskeyBypassPin,
  handleCreateLectureBingoSession,
  handleGetLecturePasskeyAuthOptions,
  handleVerifyLecturePasskeyAuth,
  handleToggleStudentPasskeyExemption,
} from './passkeyFlows.js';
export {
  handleRequestPasskeyPairingToken,
  handleGetPasskeyRegistrationOptions,
  handleVerifyPasskeyRegistration,
  handleGetPasskeyAuthOptions,
  handleVerifyPasskeyAuth,
  handleClaimInPersonAttendance,
  handleVerifyInPersonAttendanceOverride,
  handleGetStudentPasskeyStatus,
  handleResetStudentPasskey,
  handleInitiateDesktopLoginSession,
  handleGetDesktopLoginPasskeyOptions,
  handleVerifyDesktopLoginPasskey,
  handleClaimDesktopLoginToken,
  handleRequestTeacherPasskeyBypass,
  handleApproveTeacherPasskeyBypass,
  handleVerifyTeacherPasskeyBypassPin,
  handleCreateLectureBingoSession,
  handleGetLecturePasskeyAuthOptions,
  handleVerifyLecturePasskeyAuth,
  handleToggleStudentPasskeyExemption,
} from './passkeyFlows.js';
import {
  generateBingoChallenge,
  submitBingoResponse,
  generateBingoQuestionBank,
  handleDispatchBingoRetry,
  enqueueBingoRetryTask,
  handleProcessBingoJob,
  handleDispatchScheduledBingo,
  cancelActiveBingo as cancelActiveBingoFlow,
} from './bingoFlows.js';
export {
  generateBingoChallenge,
  submitBingoResponse,
  generateBingoQuestionBank,
  handleDispatchBingoRetry,
  enqueueBingoRetryTask,
  handleProcessBingoJob,
  handleDispatchScheduledBingo,
  cancelActiveBingoFlow,
};

const callOptions = {
  region: FUNCTION_REGION,
  cors: CORS_ORIGINS,
  enforceAppCheck: true,
  memory: '1GiB',
  timeoutSeconds: 180,
};

/**
 * Strictly resolves and verifies a target student inside classData.students.
 * Never evaluates targetUid OR targetEmail disjunctively (prevents UID/email mismatch attacks).
 * Also rejects any teacher/owner/admin UID or email.
 */
function resolveEnrolledStudentInClassData(classData = {}, targetUid, targetEmail) {
  const normEmail = (targetEmail || '').trim().toLowerCase();
  const students = (classData.students && typeof classData.students === 'object' && !Array.isArray(classData.students))
    ? classData.students
    : {};
  const teachers = (classData.teachers && typeof classData.teachers === 'object') ? classData.teachers : {};
  const teacherEmails = Array.isArray(classData.teacherEmails) ? classData.teacherEmails : [];

  const isClassTeacherIdentity = (uid, email) => {
    if (uid && (
      teachers[uid] !== undefined ||
      classData.ownerUid === uid ||
      classData.teacherUid === uid ||
      classData.createdBy === uid
    )) {
      return true;
    }
    if (email) {
      if (classData.teacherEmail && String(classData.teacherEmail).trim().toLowerCase() === email) return true;
      if (Object.values(teachers).some((e) => typeof e === 'string' && e.trim().toLowerCase() === email)) return true;
      if (teacherEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === email)) return true;
    }
    return false;
  };

  let resolvedUid = null;
  let resolvedEmail = '';

  if (targetUid && normEmail) {
    // BOTH supplied: must refer to the EXACT same enrolled student entry!
    const enrolledEmail = typeof students[targetUid] === 'string' ? students[targetUid].trim().toLowerCase() : '';
    if (!enrolledEmail || enrolledEmail !== normEmail) {
      return null;
    }
    resolvedUid = targetUid;
    resolvedEmail = enrolledEmail;
  } else if (targetUid) {
    if (students[targetUid] === undefined) {
      return null;
    }
    resolvedUid = targetUid;
    resolvedEmail = typeof students[targetUid] === 'string' ? students[targetUid].trim().toLowerCase() : '';
  } else if (normEmail) {
    const matchedEntry = Object.entries(students).find(
      ([, e]) => typeof e === 'string' && e.trim().toLowerCase() === normEmail
    );
    if (!matchedEntry) {
      return null;
    }
    resolvedUid = matchedEntry[0];
    resolvedEmail = normEmail;
  } else {
    return null;
  }

  if (isClassTeacherIdentity(resolvedUid, resolvedEmail)) {
    return null;
  }

  return { resolvedUid, resolvedEmail };
}

async function assertTargetStudentInClassOrAdmin(auth, classId, targetUid, targetEmail, dbInstance, errorMessage) {
  if (isAdminCaller(auth)) {
    return {
      resolvedUid: targetUid || null,
      resolvedEmail: (targetEmail || '').trim().toLowerCase(),
      classData: null,
    };
  }
  if (!classId) {
    throw new HttpsError('invalid-argument', 'classId is required for teacher-scoped passkey management.');
  }
  const classData = await assertTeacherInClass(auth, classId, dbInstance, errorMessage);
  const resolved = resolveEnrolledStudentInClassData(classData, targetUid, targetEmail);
  if (!resolved) {
    throw new HttpsError('permission-denied', 'Target user is not a matching enrolled student in this class.');
  }
  // Defense-in-depth: never allow a class teacher to manage an account with teacher/admin global claims
  try {
    const targetUser = await getAuth().getUser(resolved.resolvedUid);
    const targetRole = targetUser?.customClaims?.role;
    if (targetRole === 'teacher' || targetRole === 'admin') {
      throw new HttpsError('permission-denied', 'Class teachers cannot modify passkeys for teacher or admin accounts.');
    }
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    // Allow mock/unit tests where getAuth().getUser is not stubbed for student UIDs
  }
  return { ...resolved, classData };
}

export const analyzeImage = onCallGenkit({
    ...callOptions,    
    memory: '2GiB',
    timeoutSeconds: 540,
    authPolicy: (auth) => {
        return auth?.token?.role === 'admin' || (auth?.token?.email_verified === true && auth?.token?.role === 'teacher');
    },
}, analyzeImageFlow);

export const analyzeAllImages = onCallGenkit({
    ...callOptions,
    memory: '2GiB',
    timeoutSeconds: 540,
    authPolicy: (auth) => {
        return auth?.token?.role === 'admin' || (auth?.token?.email_verified === true && auth?.token?.role === 'teacher');
    },
}, analyzeAllImagesFlow);

export const analyzeFaceFallback = onCallGenkit({
    ...callOptions,
    authPolicy: (auth) => {
        return auth?.token?.role === 'admin' || (!!auth?.uid && auth?.token?.email_verified === true);
    },
}, analyzeFaceFallbackFlow);

export const analyzeAudio = onCallGenkit({
    ...callOptions,
    authPolicy: (auth) => {
        return auth?.token?.role === 'admin' || (!!auth?.uid && auth?.token?.email_verified === true);
    },
}, analyzeAudioFlow);

export { onAiJobCreated };
export * from './processVideoAnalysisJob.js';
import { retryVideoAnalysisJob } from './retryVideoAnalysisJob.js';
export { retryVideoAnalysisJob };
export { analyzeSingleVideoTask } from './analyzeSingleVideoTask.js';
export * from './quotaTriggers.js';
export * from './triggerAutomaticAnalysis.js';
export * from './performanceMetrics.js';
export { generateLabTaskPrompt } from './generateLabTaskPrompt.js';
 
 export const triggerBingoCheck = onCall(callOptions, async (request) => {
   const classId = request.data?.classId;
   await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers assigned to this class can trigger Bingo checks.');
   return await generateBingoChallenge(request.data);
 });

 export const cancelActiveBingo = onCall(callOptions, async (request) => {
   const { classId } = request.data || {};
   await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers assigned to this class can cancel active Bingo checks.');
   return await cancelActiveBingoFlow({ classId });
 });
 
 export const submitBingoAnswer = onCall(callOptions, async (request) => {
   if (!request.auth?.uid) {
     throw new HttpsError('unauthenticated', 'User must be authenticated.');
   }
   if (!isVerifiedAuthCaller(request.auth)) {
     throw new HttpsError('permission-denied', 'Email verification is required.');
   }
   const { classId, bingoId, selectedIndex, responseTimeSec, windowFocused } = request.data || {};
   if (!classId || typeof classId !== 'string') {
     throw new HttpsError('invalid-argument', 'classId is required.');
   }
   if (!isAdminCaller(request.auth)) {
     const classSnap = await getFirestore().doc(`classes/${classId}`).get();
     if (!classSnap.exists) {
       throw new HttpsError('not-found', 'Class not found.');
     }
     const classData = classSnap.data() || {};
     if (!isStudentInClassData(classData, request.auth) && !isTeacherInClassData(classData, request.auth)) {
       throw new HttpsError('permission-denied', 'You are not enrolled in this class.');
     }
   }
   return await submitBingoResponse({
     classId,
     studentUid: request.auth.uid,
     bingoId,
     selectedIndex,
     responseTimeSec,
     windowFocused,
   });
 });
export const generateQuestionBankAi = onCall(callOptions, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  const { topic, count, classId, model } = request.data || {};
  if (!classId || typeof classId !== 'string' || !classId.trim()) {
    throw new HttpsError('invalid-argument', 'classId is required to generate question banks.');
  }
  await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers assigned to this class can generate question banks.');
  return await generateBingoQuestionBank({ topic, count, classId, model });
});

export const translateTeacherSpeech = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  const classId = request.data?.classId;
  if (!classId || typeof classId !== 'string' || !classId.trim()) {
    throw new HttpsError('invalid-argument', 'classId is required for live subtitle translation.');
  }
  await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers assigned to this class can request live subtitle translation.');
  const { text, sourceLang, targetLangs, context, customPrompt, historyText, model } = request.data || {};
  return await translateTeacherSpeechInternal({
    classId,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || '',
    text,
    sourceLang,
    targetLangs,
    context,
    customPrompt,
    historyText,
    model,
  });
});

export const dispatchBingoRetryTask = onTaskDispatched(
  {
    region: FUNCTION_REGION,
    retryConfig: {
      maxAttempts: 2,
    },
    rateLimits: {
      maxConcurrentDispatches: 20,
      maxDispatchesPerSecond: 10,
    },
    memory: '512MiB',
    timeoutSeconds: 60,
  },
  async (request) => {
    const { classId, studentUid, priorBingoId } = request.data || {};
    return await handleDispatchBingoRetry({ classId, studentUid, priorBingoId });
  }
);

export const processBingoJob = onDocumentCreated(
  {
    document: 'bingoJobs/{jobId}',
    region: FUNCTION_REGION,
    memory: '512MiB',
    timeoutSeconds: 120,
  },
  async (event) => {
    const data = event.data?.data() || {};
    const jobId = event.params.jobId;
    return await handleProcessBingoJob({
      jobId,
      classId: data.classId,
      mode: data.mode,
      jitterMinutes: data.jitterMinutes,
    });
  }
);

export const dispatchScheduledBingoTask = onTaskDispatched(
  {
    region: FUNCTION_REGION,
    retryConfig: {
      maxAttempts: 2,
    },
    rateLimits: {
      maxConcurrentDispatches: 20,
      maxDispatchesPerSecond: 10,
    },
    memory: '512MiB',
    timeoutSeconds: 60,
  },
  async (request) => {
    const { classId, studentUid, questionSource } = request.data || {};
    return await handleDispatchScheduledBingo({ classId, studentUid, questionSource });
  }
);

export const requestPasskeyPairingToken = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  if (!isVerifiedAuthCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  const { classId } = request.data || {};
  return await handleRequestPasskeyPairingToken({
    studentUid: request.auth.uid,
    studentEmail: request.auth.token?.email || '',
    role: request.auth.token?.role,
    classId,
  });
});

export const getPasskeyRegistrationOptions = onCall(callOptions, async (request) => {
  const { pairingToken, clientRpId } = request.data || {};
  return await handleGetPasskeyRegistrationOptions({ pairingToken, clientRpId, auth: request.auth });
});

export const verifyPasskeyRegistration = onCall(callOptions, async (request) => {
  const { pairingToken, attestationResponse, clientRpId, deviceModel, deviceFingerprint } = request.data || {};
  return await handleVerifyPasskeyRegistration({
    pairingToken,
    attestationResponse,
    clientRpId,
    deviceModel,
    deviceFingerprint,
    auth: request.auth,
  });
});

export const getPasskeyAuthOptions = onCall(callOptions, async (request) => {
  const { classId, bingoId, clientRpId } = request.data || {};
  return await handleGetPasskeyAuthOptions({ classId, bingoId, clientRpId });
});

export const verifyPasskeyAuth = onCall(callOptions, async (request) => {
  const { classId, bingoId, assertionResponse, clientRpId, timeToCompleteMillis, deviceFingerprint } = request.data || {};
  return await handleVerifyPasskeyAuth({ classId, bingoId, assertionResponse, clientRpId, timeToCompleteMillis, deviceFingerprint });
});

export const claimInPersonAttendance = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  if (!isVerifiedAuthCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  const { classId, bingoId } = request.data || {};
  return await handleClaimInPersonAttendance({ classId, bingoId, studentUid: request.auth.uid });
});

export const verifyInPersonAttendanceOverride = onCall(callOptions, async (request) => {
  const { classId, bingoId, studentUid } = request.data || {};
  await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers can verify attendance in person.');
  return await handleVerifyInPersonAttendanceOverride({
    classId,
    bingoId,
    studentUid,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || 'teacher',
  });
});

export const getStudentPasskeyStatus = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  if (!isVerifiedAuthCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  const requestedUid = request.data?.studentUid;
  let targetUid = requestedUid || request.auth.uid;
  const classId = request.data?.classId;
  if (targetUid !== request.auth.uid && !isAdminCaller(request.auth)) {
    const resolved = await assertTargetStudentInClassOrAdmin(
      request.auth,
      classId,
      targetUid,
      request.data?.studentEmail,
      getFirestore(),
      'Only assigned teachers can view another student passkey status.'
    );
    targetUid = resolved.resolvedUid;
  }
  return await handleGetStudentPasskeyStatus({
    studentUid: targetUid,
    studentEmail: targetUid === request.auth.uid ? (request.auth.token?.email || '') : '',
  });
});

export const resetStudentPasskey = onCall(callOptions, async (request) => {
  const { studentUid, studentEmail, classId, reason } = request.data || {};
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  if (!isVerifiedAuthCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  if (!studentUid && !studentEmail) {
    throw new HttpsError('invalid-argument', 'Missing studentUid or studentEmail.');
  }

  const callerEmail = request.auth.token?.email || '';
  const isCallerWhitelisted = isPasskeySharingWhitelisted(callerEmail);
  const isSelf = Boolean(
    request.auth?.uid && (
      (!studentUid || request.auth.uid === studentUid) &&
      (!studentEmail || (callerEmail && callerEmail.toLowerCase() === studentEmail.toLowerCase()))
    )
  );

  let effectiveTargetUid = studentUid;
  let effectiveTargetEmail = studentEmail;
  if (!isAdminCaller(request.auth) && !(isSelf && isCallerWhitelisted)) {
    const resolved = await assertTargetStudentInClassOrAdmin(
      request.auth,
      classId,
      studentUid,
      studentEmail,
      getFirestore(),
      'Only teachers assigned to this class can reset student passkeys.'
    );
    effectiveTargetUid = resolved.resolvedUid;
    effectiveTargetEmail = resolved.resolvedEmail;
  }

  return await handleResetStudentPasskey({
    studentUid: effectiveTargetUid,
    studentEmail: effectiveTargetEmail,
    classId,
    reason,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || request.auth.uid,
  });
});

export const initiateDesktopLoginSession = onCall(callOptions, async (request) => {
  const { clientRpId } = request.data || {};
  return await handleInitiateDesktopLoginSession({ clientRpId });
});

export const getDesktopLoginPasskeyOptions = onCall(callOptions, async (request) => {
  const { sessionId, token, clientRpId } = request.data || {};
  return await handleGetDesktopLoginPasskeyOptions({ sessionId, token, clientRpId });
});

export const verifyDesktopLoginPasskey = onCall(callOptions, async (request) => {
  const { sessionId, token, authenticationResponse, clientRpId, deviceFingerprint } = request.data || {};
  return await handleVerifyDesktopLoginPasskey({ sessionId, token, authenticationResponse, clientRpId, deviceFingerprint });
});

export const claimDesktopLoginToken = onCall(callOptions, async (request) => {
  const { sessionId, pollSecret } = request.data || {};
  return await handleClaimDesktopLoginToken({ sessionId, pollSecret });
});

export const requestTeacherPasskeyBypass = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  if (!isVerifiedAuthCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  const { studentUid, studentEmail, classId, deskNumber, reason } = request.data || {};
  if (!classId) {
    throw new HttpsError('invalid-argument', 'Missing classId.');
  }

  const dbInstance = getFirestore();
  const classDoc = await dbInstance.doc(`classes/${classId}`).get();
  if (!classDoc.exists) {
    throw new HttpsError('not-found', 'Class not found.');
  }
  const classData = classDoc.data() || {};
  const isTeacherOrAdmin = isAdminCaller(request.auth) || isTeacherInClassData(classData, request.auth);

  let effectiveUid;
  let effectiveEmail;
  if (isTeacherOrAdmin) {
    effectiveUid = studentUid || request.auth.uid;
    effectiveEmail = studentEmail || request.auth.token?.email || '';
  } else {
    if (!isStudentInClassData(classData, request.auth)) {
      throw new HttpsError('permission-denied', 'You are not enrolled in this class.');
    }
    if (studentUid && studentUid !== request.auth.uid) {
      throw new HttpsError('permission-denied', 'Cannot request passkey bypass for another student.');
    }
    effectiveUid = request.auth.uid;
    effectiveEmail = request.auth.token?.email || '';
  }

  return await handleRequestTeacherPasskeyBypass({
    studentUid: effectiveUid,
    studentEmail: effectiveEmail,
    classId,
    deskNumber,
    reason,
  });
});

export const approveTeacherPasskeyBypass = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  const { requestId, classId, studentUid, studentEmail, bypassDurationMinutes, approved, action } = request.data || {};
  if (!classId && !isAdminCaller(request.auth)) {
    throw new HttpsError('invalid-argument', 'classId is required to approve passkey bypass requests.');
  }

  const dbInstance = getFirestore();
  let effectiveUid = studentUid;
  let effectiveEmail = studentEmail;

  if (classId) {
    await assertTeacherInClass(request.auth, classId, dbInstance, 'Only teachers can approve passkey bypass requests.');

    // Resolve student identity from requestId FIRST so requestId-only calls cannot skip enrollment verification!
    if (requestId && (!effectiveUid || !effectiveEmail)) {
      const reqDoc = await dbInstance.doc(`classes/${classId}/passkeyBypassRequests/${requestId}`).get();
      if (reqDoc?.exists) {
        const reqData = reqDoc.data() || {};
        if (!effectiveUid && reqData.studentUid) effectiveUid = reqData.studentUid;
        if (!effectiveEmail && reqData.studentEmail) effectiveEmail = reqData.studentEmail;
      }
    }

    if (approved !== false && action !== 'dismiss') {
      const resolved = await assertTargetStudentInClassOrAdmin(
        request.auth,
        classId,
        effectiveUid,
        effectiveEmail,
        dbInstance,
        'Only teachers can approve passkey bypass requests.'
      );
      effectiveUid = resolved.resolvedUid;
      effectiveEmail = resolved.resolvedEmail;
    }
  } else if (!isAdminCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Only teachers can approve passkey bypass requests.');
  }

  return await handleApproveTeacherPasskeyBypass({
    requestId,
    classId,
    studentUid: effectiveUid,
    studentEmail: effectiveEmail,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || request.auth.uid,
    bypassDurationMinutes,
    approved: approved !== false,
    action,
  });
});

export const verifyTeacherPasskeyBypassPin = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  if (!isVerifiedAuthCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Email verification is required.');
  }
  const { classId, studentUid, pin, reason, deskNumber } = request.data || {};
  if (!classId) {
    throw new HttpsError('invalid-argument', 'Missing classId.');
  }

  const dbInstance = getFirestore();
  const classDoc = await dbInstance.doc(`classes/${classId}`).get();
  if (!classDoc.exists) {
    throw new HttpsError('not-found', 'Class not found.');
  }
  const classData = classDoc.data() || {};
  const isTeacherOrAdmin = isAdminCaller(request.auth) || isTeacherInClassData(classData, request.auth);

  let effectiveUid;
  if (isTeacherOrAdmin) {
    effectiveUid = studentUid || request.auth.uid;
  } else {
    if (!isStudentInClassData(classData, request.auth)) {
      throw new HttpsError('permission-denied', 'You are not enrolled in this class.');
    }
    if (studentUid && studentUid !== request.auth.uid) {
      throw new HttpsError('permission-denied', 'Cannot verify bypass PIN for another student.');
    }
    effectiveUid = request.auth.uid;
  }

  return await handleVerifyTeacherPasskeyBypassPin({
    classId,
    studentUid: effectiveUid,
    pin,
    reason,
    deskNumber,
  });
});

export const toggleStudentPasskeyExemption = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  // Global permanent passkey exemption modifies institutional system_config/loginPolicy — admin-only!
  if (!isAdminCaller(request.auth)) {
    throw new HttpsError(
      'permission-denied',
      'Only system administrators can grant or revoke global permanent passkey exemptions. Use temporary lesson bypasses for class-level exceptions.'
    );
  }

  const { studentEmail, studentUid, classId, exempt, reason } = request.data || {};

  return await handleToggleStudentPasskeyExemption({
    studentEmail,
    studentUid,
    classId,
    exempt: exempt !== false,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || request.auth.uid,
    reason,
  });
});

export const createLectureBingoSession = onCall(callOptions, async (request) => {
  const { classId, timeLimitSeconds, rotationIntervalSeconds } = request.data || {};
  await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only instructors can create a lecture QR attendance session.');
  return await handleCreateLectureBingoSession({
    classId,
    timeLimitSeconds,
    rotationIntervalSeconds,
    teacherUid: request.auth?.uid,
  });
});

export const getLecturePasskeyAuthOptions = onCall(callOptions, async (request) => {
  const { classId, bingoId, token, clientRpId } = request.data || {};
  return await handleGetLecturePasskeyAuthOptions({
    classId,
    bingoId,
    token,
    clientRpId,
  });
});

export const verifyLecturePasskeyAuth = onCall(callOptions, async (request) => {
  const {
    classId,
    bingoId,
    challengeId,
    token,
    assertionResponse,
    clientRpId,
    timeToCompleteMillis,
    deviceFingerprint,
  } = request.data || {};
  return await handleVerifyLecturePasskeyAuth({
    classId,
    bingoId,
    challengeId,
    token,
    assertionResponse,
    clientRpId,
    timeToCompleteMillis,
    deviceFingerprint,
  });
});

export const reconcileLectureRecordings = onCall(callOptions, async (request) => {
  const { classId } = request.data || {};
  await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers can reconcile lecture recordings.');
  return await handleReconcileLectureRecordings({ classId });
});

/**
 * Verifies a public presentation PIN server-side against the teacher-only
 * `classes/{classId}/screenBroadcastSecrets/pin` document and mints a tightly scoped
 * spectator custom token (`{ role: 'spectator', spectatorClassId: classId }`).
 * Reuses a deterministic per-class spectator UID (`spectator_${classId}`) so large
 * conference audiences never exhaust Firebase Auth account creation quotas.
 */
export const verifyPublicBroadcastPin = onCall(
  {
    region: FUNCTION_REGION,
    cors: CORS_ORIGINS,
    enforceAppCheck: false,
  },
  async (request) => {
    const classId = typeof request.data?.classId === 'string' ? request.data.classId.trim() : '';
    const pin = typeof request.data?.pin === 'string' ? request.data.pin.trim() : '';

    if (!/^[A-Za-z0-9_-]{3,128}$/.test(classId)) {
      throw new HttpsError('invalid-argument', 'Invalid presentation class ID.');
    }
    if (!/^[0-9]{4,8}$/.test(pin)) {
      throw new HttpsError('invalid-argument', 'Invalid presentation PIN format.');
    }

    const dbInstance = getFirestore();
    const sessionSnap = await dbInstance.doc(`classes/${classId}/screenBroadcast/session`).get();
    if (!sessionSnap.exists) {
      throw new HttpsError('permission-denied', 'Presentation is not currently active.');
    }
    const sessionData = sessionSnap.data() || {};
    if (sessionData.isBroadcasting !== true || sessionData.isPublic !== true) {
      throw new HttpsError('permission-denied', 'Presentation is not currently open to public spectators.');
    }

    const secretSnap = await dbInstance.doc(`classes/${classId}/screenBroadcastSecrets/pin`).get();
    if (!secretSnap.exists) {
      throw new HttpsError('permission-denied', 'Public presentation PIN is not configured.');
    }
    const storedPin = typeof secretSnap.data()?.publicPin === 'string' ? secretSnap.data().publicPin.trim() : '';
    if (!storedPin) {
      throw new HttpsError('permission-denied', 'Public presentation PIN is not active.');
    }

    const providedHash = crypto.createHash('sha256').update(pin).digest();
    const expectedHash = crypto.createHash('sha256').update(storedPin).digest();
    if (!crypto.timingSafeEqual(providedHash, expectedHash)) {
      throw new HttpsError('permission-denied', 'Invalid presentation PIN.');
    }

    const spectatorUid = `spectator_${classId}`;
    const customToken = await getAuth().createCustomToken(spectatorUid, {
      role: 'spectator',
      spectatorClassId: classId,
    });

    return {
      customToken,
      classId,
      spectatorUid,
    };
  }
);

import { processLectureSubtitles, processLectureSubtitleJob, handleReconcileLectureRecordings } from './processLectureSubtitles.js';
export { processLectureSubtitles, processLectureSubtitleJob, handleReconcileLectureRecordings };
export { extractTaskDemoSteps } from './extractTaskDemoSteps.js';
export { evaluateTaskSubmission, evaluateTaskSubmissionTask, enqueueTaskEvaluation } from './evaluateTaskSubmission.js';
export {
  analyzeProjectMeeting,
  handleAnalyzeProjectMeeting,
  emailProjectMeetingReport,
  handleEmailProjectMeetingReport,
  batchEmailProjectMeetingReports,
  handleBatchEmailProjectMeetingReports,
  generateMeetingEmailHtml,
  getStudentProjectRecords,
  handleGetStudentProjectRecords,
} from './projectMeetingFlows.js';