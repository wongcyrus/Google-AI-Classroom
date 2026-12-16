import './firebase.js';

import { onCallGenkit, onCall, HttpsError } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { analyzeImageFlow, analyzeAllImagesFlow, analyzeFaceFallbackFlow, analyzeAudioFlow } from "./analysisFlows.js";
import { onAiJobCreated } from './quotaTriggers.js';
export { triggerAutomaticAnalysis } from './triggerAutomaticAnalysis.js';  
import { CORS_ORIGINS, FUNCTION_REGION, isPasskeySharingWhitelisted } from './config.js';
import { translateTeacherSpeech as translateTeacherSpeechInternal } from './subtitleFlows.js';
import { getFirestore } from 'firebase-admin/firestore';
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
  enforceAppCheck: false,
  memory: '1GiB',
  timeoutSeconds: 180,
};

function isTargetStudentEnrolledInClassData(classData = {}, targetUid, targetEmail) {
  const normEmail = (targetEmail || '').trim().toLowerCase();
  const students = classData.students || {};
  const studentEmails = Array.isArray(classData.studentEmails) ? classData.studentEmails : [];
  const teachers = classData.teachers || {};
  const teacherEmails = Array.isArray(classData.teacherEmails) ? classData.teacherEmails : [];

  // Never allow a class teacher to manage another teacher/admin via student passkey endpoints
  if (targetUid && (teachers[targetUid] !== undefined || classData.teacherId === targetUid)) {
    return false;
  }
  if (normEmail) {
    const isTeacherEmail =
      Object.values(teachers).some((e) => typeof e === 'string' && e.trim().toLowerCase() === normEmail) ||
      teacherEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === normEmail);
    if (isTeacherEmail) return false;
  }

  if (targetUid && students[targetUid] !== undefined) {
    return true;
  }
  if (normEmail) {
    if (Object.values(students).some((e) => typeof e === 'string' && e.trim().toLowerCase() === normEmail)) {
      return true;
    }
    if (studentEmails.some((e) => typeof e === 'string' && e.trim().toLowerCase() === normEmail)) {
      return true;
    }
  }
  return false;
}

async function assertTargetStudentInClassOrAdmin(auth, classId, targetUid, targetEmail, dbInstance, errorMessage) {
  if (isAdminCaller(auth)) {
    return null;
  }
  if (!classId) {
    throw new HttpsError('invalid-argument', 'classId is required for teacher-scoped passkey management.');
  }
  const classData = await assertTeacherInClass(auth, classId, dbInstance, errorMessage);
  if (!isTargetStudentEnrolledInClassData(classData, targetUid, targetEmail)) {
    throw new HttpsError('permission-denied', 'Target user is not an enrolled student in this class.');
  }
  return classData;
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
  if (classId) {
    await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers assigned to this class can generate question banks.');
  } else if (!isTeacherRoleCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Only teachers can generate question banks.');
  }
  return await generateBingoQuestionBank({ topic, count, classId, model });
});

export const translateTeacherSpeech = onCall(callOptions, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }
  const classId = request.data?.classId;
  if (classId) {
    await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers can request live subtitle translation.');
  } else if (!isTeacherRoleCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Only teachers can request live subtitle translation.');
  }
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
  const studentUid = requestedUid || request.auth.uid;
  const classId = request.data?.classId;
  if (studentUid !== request.auth.uid && !isAdminCaller(request.auth)) {
    await assertTargetStudentInClassOrAdmin(
      request.auth,
      classId,
      studentUid,
      request.data?.studentEmail,
      getFirestore(),
      'Only assigned teachers can view another student passkey status.'
    );
  }
  return await handleGetStudentPasskeyStatus({
    studentUid,
    studentEmail: studentUid === request.auth.uid ? (request.auth.token?.email || '') : '',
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
      request.auth.uid === studentUid ||
      (callerEmail && studentEmail && callerEmail.toLowerCase() === studentEmail.toLowerCase())
    )
  );

  if (!isAdminCaller(request.auth) && !(isSelf && isCallerWhitelisted)) {
    await assertTargetStudentInClassOrAdmin(
      request.auth,
      classId,
      studentUid,
      studentEmail,
      getFirestore(),
      'Only teachers assigned to this class can reset student passkeys.'
    );
  }

  return await handleResetStudentPasskey({
    studentUid,
    studentEmail,
    classId,
    reason,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || 'teacher',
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
  if (classId) {
    await assertTeacherInClass(request.auth, classId, getFirestore(), 'Only teachers can approve passkey bypass requests.');
    if ((studentUid || studentEmail) && approved !== false && action !== 'dismiss') {
      await assertTargetStudentInClassOrAdmin(
        request.auth,
        classId,
        studentUid,
        studentEmail,
        getFirestore(),
        'Only teachers can approve passkey bypass requests.'
      );
    }
  } else if (!isAdminCaller(request.auth)) {
    throw new HttpsError('permission-denied', 'Only teachers can approve passkey bypass requests.');
  }

  return await handleApproveTeacherPasskeyBypass({
    requestId,
    classId,
    studentUid,
    studentEmail,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || 'teacher',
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

  const { studentEmail, studentUid, classId, exempt, reason } = request.data || {};
  await assertTargetStudentInClassOrAdmin(
    request.auth,
    classId,
    studentUid,
    studentEmail,
    getFirestore(),
    'Only teachers assigned to this class can grant or revoke permanent passkey exemptions.'
  );

  return await handleToggleStudentPasskeyExemption({
    studentEmail,
    studentUid,
    classId,
    exempt: exempt !== false,
    teacherUid: request.auth.uid,
    teacherEmail: request.auth.token?.email || 'teacher',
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