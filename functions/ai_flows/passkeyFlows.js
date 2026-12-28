import './firebase.js';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { HttpsError } from 'firebase-functions/v2/https';
import crypto from 'crypto';
import { deriveUserRole, isPasskeySharingWhitelisted } from './config.js';
import {
  isAdminCaller,
  isTeacherInClassData,
  isStudentInClassData,
  isVerifiedAuthCaller,
} from './authHelpers.js';

const db = getFirestore();

export const RP_NAME = 'Gemini AI Classroom Assistant';

function getDynamicCustomDomains() {
  return (process.env.CUSTOM_DOMAINS || process.env.VITE_CUSTOM_DOMAINS || '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean);
}

function getCurrentProjectId() {
  return (
    process.env.GCLOUD_PROJECT ||
    (() => {
      try {
        return JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId || '';
      } catch {
        return '';
      }
    })() ||
    ''
  );
}

export function isDevOrLocalEnv() {
  return (
    process.env.FUNCTIONS_EMULATOR === 'true' ||
    process.env.VITEST === 'true' ||
    process.env.NODE_ENV === 'test' ||
    process.env.ALLOW_LOCALHOST_ORIGINS === 'true'
  );
}

const ENV_CUSTOM_DOMAINS = getDynamicCustomDomains();

export function getAllowedRpIds() {
  const dynamicCustom = getDynamicCustomDomains();
  const projectId = getCurrentProjectId();
  const baseProd = [
    ...dynamicCustom,
    ...(projectId ? [`${projectId}.web.app`, `${projectId}.firebaseapp.com`] : []),
  ];
  if (isDevOrLocalEnv()) {
    return [
      ...new Set([
        ...baseProd,
        'localhost',
        '127.0.0.1',
      ]),
    ];
  }
  return [...new Set(baseProd)];
}

export const ALLOWED_RP_IDS = getAllowedRpIds();
export const ALLOWED_ORIGINS = ALLOWED_RP_IDS.map((d) =>
  d === 'localhost' || d === '127.0.0.1' ? `http://${d}:5173` : `https://${d}`
);

export function getExpectedOriginsForRpId(rpID) {
  const normalized = (rpID || '').trim().toLowerCase();
  if (normalized === 'localhost') {
    return isDevOrLocalEnv()
      ? ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:4173', 'https://localhost:5173']
      : [];
  }
  if (normalized === '127.0.0.1') {
    return isDevOrLocalEnv()
      ? ['http://127.0.0.1:5173', 'http://127.0.0.1:3000', 'http://127.0.0.1:4173', 'https://127.0.0.1:5173']
      : [];
  }
  const origins = [`https://${normalized}`];
  const dynamicCustom = getDynamicCustomDomains();
  for (const domain of dynamicCustom) {
    if (domain === normalized || domain === `www.${normalized}`) {
      origins.push(`https://${domain}`);
    }
  }
  return [...new Set(origins)];
}

function timingSafeEqualString(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hashB = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const VALID_ROLES = new Set(['student', 'teacher', 'admin']);
const DEVICE_FINGERPRINT_REGEX = /^[A-Za-z0-9_.:-]{8,256}$/;

function requireAuthoritativeRole(roleClaim) {
  if (typeof roleClaim === 'string' && VALID_ROLES.has(roleClaim)) {
    return roleClaim;
  }
  throw new HttpsError('permission-denied', 'Account role claim is missing or revoked.');
}

function requireValidDeviceFingerprint(fp) {
  if (typeof fp !== 'string' || !DEVICE_FINGERPRINT_REGEX.test(fp.trim())) {
    throw new HttpsError(
      'invalid-argument',
      'A valid mobile device fingerprint is required for hardware-bound passkey security.'
    );
  }
  return fp.trim();
}

function maskEmailForDisplay(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return '';
  const [local, domain] = email.trim().split('@');
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

async function assertActiveVerifiedAuthUser(uid) {
  let userRecord;
  try {
    userRecord = await getAuth().getUser(uid);
  } catch {
    throw new HttpsError('not-found', 'Associated user account could not be found.');
  }
  if (userRecord.disabled) {
    throw new HttpsError('permission-denied', 'This account has been disabled.');
  }
  const authoritativeRole = requireAuthoritativeRole(userRecord.customClaims?.role);
  if (userRecord.emailVerified !== true && authoritativeRole !== 'admin') {
    throw new HttpsError('permission-denied', 'Please verify your email address before continuing.');
  }
  return { userRecord, authoritativeRole };
}

/**
 * Resolves safe RP ID strictly from allowlist; rejects untrusted clientRpId (fail closed).
 */
export function resolveRpId(clientRpId) {
  const allowedSet = new Set(getAllowedRpIds());
  if (clientRpId !== undefined && clientRpId !== null && String(clientRpId).trim() !== '') {
    const normalized = String(clientRpId).trim().toLowerCase();

    if (normalized.startsWith('www.')) {
      const apex = normalized.slice(4);
      if (allowedSet.has(apex)) {
        return apex;
      }
    }
    if (allowedSet.has(normalized)) {
      return normalized;
    }
    throw new HttpsError('invalid-argument', `Unauthorized RP ID: "${normalized}".`);
  }
  const projectId = getCurrentProjectId();
  if (projectId) {
    return `${projectId}.web.app`;
  }
  const dynamicCustom = getDynamicCustomDomains();
  if (dynamicCustom.length > 0) {
    return dynamicCustom[0];
  }
  if (isDevOrLocalEnv()) {
    return 'localhost';
  }
  throw new HttpsError('failed-precondition', 'Unable to resolve RP ID for current project.');
}

function resolveVerificationRpId(storedRpId, clientRpId) {
  if (!storedRpId) {
    throw new HttpsError('failed-precondition', 'Missing server-recorded RP ID on challenge.');
  }
  const expectedRpId = resolveRpId(storedRpId);
  if (clientRpId !== undefined && clientRpId !== null && String(clientRpId).trim() !== '') {
    const normalizedClient = resolveRpId(clientRpId);
    if (normalizedClient !== expectedRpId) {
      throw new HttpsError('permission-denied', 'RP ID mismatch between challenge and verification.');
    }
  }
  return expectedRpId;
}

/**
 * 1. Request Passkey Pairing Token (Student / Teacher on Lab PC)
 * Generates a temporary 10-minute token for mobile phone pairing without typing password
 */
export async function handleRequestPasskeyPairingToken({ studentUid, studentEmail, classId, role: callerRole }) {
  if (!studentUid) {
    throw new HttpsError('unauthenticated', 'User must be authenticated to request pairing token.');
  }

  const role = requireAuthoritativeRole(callerRole);
  const canReplaceOwnPasskey = role === 'teacher' || role === 'admin' || isPasskeySharingWhitelisted(studentEmail);
  if (!canReplaceOwnPasskey) {
    const existingPasskeyDoc = await db.doc(`studentPasskeys/${studentUid}`).get();
    if (existingPasskeyDoc?.exists) {
      throw new HttpsError(
        'already-exists',
        'A mobile passkey is already paired with your account. Please ask your instructor to reset your passkey before pairing a new phone.'
      );
    }
  }

  const tokenId = crypto.randomUUID();
  const expiresAtMillis = Date.now() + 10 * 60 * 1000; // 10 minutes

  await db.doc(`passkeyPairingTokens/${tokenId}`).set({
    tokenId,
    studentUid,
    studentEmail: (studentEmail || '').toLowerCase(),
    role,
    classId: classId || null,
    createdAt: FieldValue.serverTimestamp(),
    expiresAtMillis,
    used: false,
  });

  return { tokenId, expiresAtMillis, role };
}

/**
 * 2. Get Passkey Registration Options (Mobile Phone via Scanned QR or Authenticated Session)
 */
export async function handleGetPasskeyRegistrationOptions({ pairingToken, clientRpId, auth }) {
  let studentUid;
  let studentEmail;
  let userRole;
  let tokenRef = null;

  if (pairingToken) {
    tokenRef = db.doc(`passkeyPairingTokens/${pairingToken}`);
    const tokenDoc = await tokenRef.get();

    if (!tokenDoc.exists) {
      throw new HttpsError('not-found', 'Invalid pairing token.');
    }

    const tokenData = tokenDoc.data();
    if (tokenData.used) {
      throw new HttpsError('failed-precondition', 'This pairing token has already been used.');
    }

    if (Date.now() > tokenData.expiresAtMillis) {
      throw new HttpsError('deadline-exceeded', 'This pairing token has expired. Please refresh the QR code on your PC.');
    }

    const { userRecord, authoritativeRole } = await assertActiveVerifiedAuthUser(tokenData.studentUid);
    studentUid = tokenData.studentUid;
    studentEmail = (userRecord.email || tokenData.studentEmail || '').toLowerCase();
    userRole = authoritativeRole;
  } else if (auth && auth.uid) {
    if (!isVerifiedAuthCaller(auth)) {
      throw new HttpsError('permission-denied', 'Email verification is required before registering a passkey.');
    }
    studentUid = auth.uid;
    studentEmail = (auth.token?.email || '').toLowerCase();
    userRole = requireAuthoritativeRole(auth.token?.role);
  } else {
    throw new HttpsError('invalid-argument', 'Missing pairing token or authenticated user session.');
  }

  const canReplaceExisting = userRole === 'teacher' || userRole === 'admin' || isPasskeySharingWhitelisted(studentEmail);
  if (!canReplaceExisting) {
    const existingOwnDoc = await db.doc(`studentPasskeys/${studentUid}`).get();
    if (existingOwnDoc?.exists) {
      throw new HttpsError(
        'already-exists',
        'A mobile passkey is already paired with this account. Please ask your instructor to reset your passkey before pairing a new device.'
      );
    }
  }

  const rpID = resolveRpId(clientRpId);
  const roleLabel = userRole === 'teacher' ? 'Teacher' : 'Student';
  const userDisplayName = studentEmail
    ? `${studentEmail.split('@')[0]} (${roleLabel})`
    : roleLabel;

  // Generate WebAuthn options for registering biometric passkey
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userID: new Uint8Array(Buffer.from(studentUid)),
    userName: studentEmail || studentUid,
    userDisplayName,
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
      authenticatorAttachment: 'platform',
    },
  });

  if (tokenRef) {
    // Save the registration challenge onto the pairing token document
    await tokenRef.update({
      currentChallenge: options.challenge,
      rpIdUsed: rpID,
    });
  } else {
    // Save the registration challenge onto a temporary challenge document for authenticated user
    await db.doc(`passkeyRegistrationChallenges/${studentUid}`).set({
      studentUid,
      studentEmail,
      role: userRole,
      currentChallenge: options.challenge,
      rpIdUsed: rpID,
      createdAt: FieldValue.serverTimestamp(),
      expiresAtMillis: Date.now() + 2 * 60 * 1000,
    });
  }

  return options;
}

/**
 * 3. Verify Passkey Registration (Mobile Phone)
 * Enforces 1-PHONE = 1-STUDENT Hardware Lock!
 */
export async function handleVerifyPasskeyRegistration({ pairingToken, attestationResponse, clientRpId, deviceModel, deviceFingerprint, auth }) {
  if (!attestationResponse) {
    throw new HttpsError('invalid-argument', 'Missing attestation response.');
  }

  let studentUid;
  let studentEmail;
  let userRole;
  let expectedChallenge;
  let rpIdUsed;
  let tokenRef = null;
  let challengeRef = null;

  if (pairingToken) {
    tokenRef = db.doc(`passkeyPairingTokens/${pairingToken}`);
    const tokenDoc = await tokenRef.get();

    if (!tokenDoc.exists) {
      throw new HttpsError('not-found', 'Invalid pairing token.');
    }

    const tokenData = tokenDoc.data();
    if (tokenData.used) {
      throw new HttpsError('failed-precondition', 'This pairing token has already been used.');
    }

    if (Date.now() > tokenData.expiresAtMillis) {
      throw new HttpsError('deadline-exceeded', 'Pairing token expired.');
    }

    const { userRecord, authoritativeRole } = await assertActiveVerifiedAuthUser(tokenData.studentUid);
    expectedChallenge = tokenData.currentChallenge;
    rpIdUsed = tokenData.rpIdUsed;
    studentUid = tokenData.studentUid;
    studentEmail = (userRecord.email || tokenData.studentEmail || '').toLowerCase();
    userRole = authoritativeRole;
  } else if (auth && auth.uid) {
    if (!isVerifiedAuthCaller(auth)) {
      throw new HttpsError('permission-denied', 'Email verification is required before registering a passkey.');
    }
    studentUid = auth.uid;
    challengeRef = db.doc(`passkeyRegistrationChallenges/${studentUid}`);
    const challengeDoc = await challengeRef.get();

    if (!challengeDoc.exists) {
      throw new HttpsError('failed-precondition', 'Registration challenge expired or not found. Please try again.');
    }

    const challengeData = challengeDoc.data();
    if (Date.now() > challengeData.expiresAtMillis) {
      throw new HttpsError('deadline-exceeded', 'Registration challenge expired.');
    }

    expectedChallenge = challengeData.currentChallenge;
    rpIdUsed = challengeData.rpIdUsed;
    studentEmail = (auth.token?.email || challengeData.studentEmail || '').toLowerCase();
    userRole = requireAuthoritativeRole(auth.token?.role);
  } else {
    throw new HttpsError('invalid-argument', 'Missing pairing token or authenticated user session.');
  }

  if (!expectedChallenge) {
    throw new HttpsError('failed-precondition', 'No registration challenge found.');
  }

  const validFingerprint = requireValidDeviceFingerprint(deviceFingerprint);
  const rpID = resolveVerificationRpId(rpIdUsed, clientRpId);

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: attestationResponse,
      expectedChallenge,
      expectedOrigin: getExpectedOriginsForRpId(rpID),
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (err) {
    console.error('[verifyPasskeyRegistration] WebAuthn verification error:', err);
    throw new HttpsError('invalid-argument', `WebAuthn registration failed: ${err.message}`);
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw new HttpsError('invalid-argument', 'Passkey registration could not be verified.');
  }

  const { credential } = verification.registrationInfo;
  const credentialID = credential.id;

  // =========================================================================
  // CRITICAL SECURITY ENFORCEMENT: 1 Phone = 1 Student Hardware Lock
  // 1. Check persistent deviceFingerprint: A phone cannot be shared across multiple students!
  //    EXCEPTION: Teachers and whitelisted testing accounts can share devices across roles.
  // 2. Check WebAuthn credentialID: Credential cannot be shared across multiple students!
  // =========================================================================
  const isIncomingWhitelisted = userRole === 'teacher' || userRole === 'admin' || isPasskeySharingWhitelisted(studentEmail);

  const existingDeviceSnap = await db.collection('studentPasskeys')
    .where('deviceFingerprint', '==', validFingerprint)
    .get();

  if (!existingDeviceSnap.empty) {
    for (const doc of existingDeviceSnap.docs) {
      if (doc.id !== studentUid) {
        const existingData = doc.data() || {};
        const boundEmail = existingData.studentEmail || doc.id;
        const existingRole = VALID_ROLES.has(existingData.role) ? existingData.role : 'student';
        const isExistingWhitelisted = existingRole === 'teacher' || existingRole === 'admin' || isPasskeySharingWhitelisted(boundEmail);

        // Enforce 1 Phone = 1 Student lock if neither account is a teacher or whitelisted
        if (!isIncomingWhitelisted && !isExistingWhitelisted) {
          console.warn(`[verifyPasskeyRegistration] Hardware collision! Phone ${validFingerprint} already registered to student ${boundEmail}`);
          throw new HttpsError(
            'already-exists',
            `Hardware Lock: This physical phone is already bound to another student account. Each mobile phone can only be used by one student.`
          );
        } else {
          console.info(`[verifyPasskeyRegistration] Multi-role device sharing permitted for phone ${validFingerprint} between ${boundEmail} and ${studentEmail}`);
        }
      }
    }
  }

  const existingSnap = await db.collection('studentPasskeys')
    .where('credentialID', '==', credentialID)
    .get();

  if (!existingSnap.empty) {
    for (const doc of existingSnap.docs) {
      if (doc.id !== studentUid) {
        console.warn(`[verifyPasskeyRegistration] Hardware collision detected! Phone credential ${credentialID} already registered to student ${doc.id}`);
        throw new HttpsError(
          'already-exists',
          'This physical mobile device is already registered to another user. Each phone can only be paired with one user account.'
        );
      }
    }
  }

  const credentialPublicKey = Buffer.from(credential.publicKey).toString('base64');
  const transports = credential.transports || attestationResponse.response?.transports || ['internal'];
  const passkeyRef = db.doc(`studentPasskeys/${studentUid}`);

  // Atomically check single-use token/challenge + prevent silent overwrite + write passkey
  await db.runTransaction(async (tx) => {
    const existingOwnDoc = await tx.get(passkeyRef);
    if (existingOwnDoc?.exists && !isIncomingWhitelisted) {
      throw new HttpsError(
        'already-exists',
        'A mobile passkey is already paired with this account. Please ask your instructor to reset your passkey before pairing a new device.'
      );
    }

    if (tokenRef) {
      const freshTokenDoc = await tx.get(tokenRef);
      if (!freshTokenDoc?.exists) {
        throw new HttpsError('not-found', 'Invalid pairing token.');
      }
      const freshTokenData = freshTokenDoc.data() || {};
      if (freshTokenData.used) {
        throw new HttpsError('failed-precondition', 'This pairing token has already been used.');
      }
      if (Date.now() > freshTokenData.expiresAtMillis) {
        throw new HttpsError('deadline-exceeded', 'Pairing token expired.');
      }
      tx.update(tokenRef, {
        used: true,
        completedAt: FieldValue.serverTimestamp(),
      });
    } else if (challengeRef) {
      const freshChallengeDoc = await tx.get(challengeRef);
      if (!freshChallengeDoc?.exists) {
        throw new HttpsError('failed-precondition', 'Registration challenge expired or already consumed.');
      }
      if (Date.now() > freshChallengeDoc.data()?.expiresAtMillis) {
        throw new HttpsError('deadline-exceeded', 'Registration challenge expired.');
      }
      tx.delete(challengeRef);
    }

    tx.set(passkeyRef, {
      studentUid,
      studentEmail,
      role: userRole,
      credentialID,
      credentialPublicKey,
      deviceFingerprint: validFingerprint,
      counter: credential.counter || 0,
      deviceModel: deviceModel || 'Mobile Device',
      transports,
      registeredAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return {
    verified: true,
    studentUid,
    role: userRole,
    deviceModel: deviceModel || 'Mobile Device',
  };
}

/**
 * 4. Get Passkey Authentication Options (For In-Class Routine Bingo Verification)
 */
export async function handleGetPasskeyAuthOptions({ classId, bingoId, clientRpId }) {
  if (!classId || !bingoId) {
    throw new HttpsError('invalid-argument', 'Missing classId or bingoId.');
  }

  const bingoRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}`);
  const bingoDoc = await bingoRef.get();

  if (!bingoDoc.exists) {
    throw new HttpsError('not-found', 'Bingo challenge not found.');
  }

  const bingoData = bingoDoc.data();
  if (bingoData.result === 'passed') {
    return {
      alreadyPassed: true,
      message: 'Attendance challenge already verified.',
    };
  }
  if (bingoData.status === 'cancelled' || bingoData.status === 'timeout') {
    throw new HttpsError('failed-precondition', 'This attendance challenge is no longer active.');
  }
  if (bingoData.expiresAtMillis && Date.now() > Number(bingoData.expiresAtMillis) + 30000) {
    throw new HttpsError('deadline-exceeded', 'This attendance challenge has expired.');
  }

  const studentUid = bingoData.studentUid;
  const passkeyDoc = await db.doc(`studentPasskeys/${studentUid}`).get();

  if (!passkeyDoc.exists) {
    return {
      error: 'no_passkey',
      studentEmail: maskEmailForDisplay(bingoData.studentEmail),
      message: 'No paired phone found for this student account. Please ask your instructor or pair your phone from an authenticated session.',
    };
  }

  const passkey = passkeyDoc.data();
  const rpID = resolveRpId(clientRpId);

  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials: [
      {
        id: passkey.credentialID,
        transports: passkey.transports || ['internal'],
      },
    ],
    userVerification: 'required',
  });

  // Store passkey challenge on the bingo record
  await bingoRef.update({
    passkeyChallenge: options.challenge,
    passkeyRpIdUsed: rpID,
  });

  return {
    options,
    studentEmail: maskEmailForDisplay(bingoData.studentEmail),
    timeLimitSeconds: bingoData.timeLimitSeconds,
    expiresAtMillis: bingoData.expiresAtMillis,
  };
}

/**
 * 5. Verify Passkey Authentication (Instant ~2s Attendance Verification)
 */
export async function handleVerifyPasskeyAuth({ classId, bingoId, assertionResponse, clientRpId, timeToCompleteMillis, deviceFingerprint }) {
  if (!classId || !bingoId || !assertionResponse) {
    throw new HttpsError('invalid-argument', 'Missing classId, bingoId, or assertion response.');
  }

  const bingoRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}`);
  const bingoDoc = await bingoRef.get();

  if (!bingoDoc.exists) {
    throw new HttpsError('not-found', 'Bingo record not found.');
  }

  const bingoData = bingoDoc.data();
  if (bingoData.result === 'passed') {
    return { verified: true, alreadyPassed: true };
  }
  if (bingoData.status === 'cancelled' || bingoData.status === 'timeout') {
    throw new HttpsError('failed-precondition', 'This attendance challenge is no longer active.');
  }
  if (bingoData.expiresAtMillis && Date.now() > Number(bingoData.expiresAtMillis) + 30000) {
    throw new HttpsError('deadline-exceeded', 'This attendance challenge has expired.');
  }

  const studentUid = bingoData.studentUid;
  await assertActiveVerifiedAuthUser(studentUid);

  const passkeyRef = db.doc(`studentPasskeys/${studentUid}`);
  const passkeyDoc = await passkeyRef.get();

  if (!passkeyDoc.exists) {
    throw new HttpsError('failed-precondition', 'No passkey registered for this student.');
  }

  const passkey = passkeyDoc.data();

  // Fail-closed hardware device fingerprint verification (never skip if stored fingerprint is missing!)
  const incomingFingerprint = requireValidDeviceFingerprint(deviceFingerprint);
  if (!passkey.deviceFingerprint || passkey.deviceFingerprint !== incomingFingerprint) {
    console.warn(`[verifyPasskeyAuth] Device mismatch! Registered: ${passkey.deviceFingerprint || 'MISSING'}, got: ${incomingFingerprint}`);
    throw new HttpsError('permission-denied', 'Device Mismatch: Attendance must be verified using your registered mobile phone.');
  }

  // Verify the assertion credential ID matches the student's registered credential
  if (assertionResponse.id !== passkey.credentialID) {
    throw new HttpsError(
      'permission-denied',
      'Credential mismatch: This phone does not match the paired hardware key for this student.'
    );
  }

  const expectedChallenge = bingoData.passkeyChallenge;
  if (!expectedChallenge) {
    throw new HttpsError('failed-precondition', 'Missing authentication challenge on bingo record.');
  }

  const rpID = resolveVerificationRpId(bingoData.passkeyRpIdUsed, clientRpId);

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: assertionResponse,
      expectedChallenge,
      expectedOrigin: getExpectedOriginsForRpId(rpID),
      expectedRPID: rpID,
      credential: {
        id: passkey.credentialID,
        publicKey: new Uint8Array(Buffer.from(passkey.credentialPublicKey, 'base64')),
        counter: passkey.counter || 0,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
  } catch (err) {
    console.error('[verifyPasskeyAuth] WebAuthn authentication error:', err);
    throw new HttpsError('invalid-argument', `Biometric verification failed: ${err.message}`);
  }

  if (!verification.verified) {
    throw new HttpsError('invalid-argument', 'Passkey biometric verification failed.');
  }

  const txResult = await db.runTransaction(async (tx) => {
    const freshBingoDoc = await tx.get(bingoRef);
    if (!freshBingoDoc.exists) {
      throw new HttpsError('not-found', 'Bingo record not found.');
    }
    const freshBingoData = freshBingoDoc.data();
    if (freshBingoData.result === 'passed') {
      return {
        alreadyPassed: true,
        elapsedSec: freshBingoData.responseTimeSec || 0.1,
      };
    }
    if (freshBingoData.status === 'cancelled' || freshBingoData.status === 'timeout') {
      throw new HttpsError('failed-precondition', 'This attendance challenge is no longer active.');
    }
    if (freshBingoData.expiresAtMillis && Date.now() > Number(freshBingoData.expiresAtMillis) + 30000) {
      throw new HttpsError('deadline-exceeded', 'This attendance challenge has expired.');
    }
    if (!freshBingoData.passkeyChallenge || freshBingoData.passkeyChallenge !== expectedChallenge) {
      throw new HttpsError('failed-precondition', 'Authentication challenge expired or already consumed.');
    }

    const issuedAt = Number(freshBingoData.issuedAtMillis) || Date.now();
    const elapsedSec = Math.max(0.1, Math.round((Date.now() - issuedAt) / 100) / 10);

    tx.update(passkeyRef, {
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: FieldValue.serverTimestamp(),
    });

    tx.update(bingoRef, {
      result: 'passed',
      status: 'completed',
      passkeyVerified: true,
      inPersonVerified: false,
      passkeyChallenge: FieldValue.delete(),
      responseTimeSec: elapsedSec,
      answeredAt: FieldValue.serverTimestamp(),
      pointsAwarded: 10,
    });

    return { alreadyPassed: false, elapsedSec };
  });

  if (txResult.alreadyPassed) {
    return {
      verified: true,
      alreadyPassed: true,
      responseTimeSec: txResult.elapsedSec,
    };
  }

  const elapsedSec = txResult.elapsedSec;

  // Update Student Active Bingo Realtime State
  try {
    await db.doc(`classes/${classId}/studentProperties/${studentUid}`).update({
      'activeBingo.result': 'passed',
      'activeBingo.status': 'completed',
      'activeBingo.passkeyVerified': true,
      'activeBingo.responseTimeSec': elapsedSec,
      'activeBingo.pointsAwarded': 10,
    });
  } catch (propErr) {
    console.warn('[verifyPasskeyAuth] Failed to update student activeBingo property:', propErr);
  }

  return {
    verified: true,
    responseTimeSec: elapsedSec,
  };
}

/**
 * 6. Student In-Person Claim (Lab PC fallback when student phone is dead or broken)
 */
export async function handleClaimInPersonAttendance({ classId, bingoId, studentUid }) {
  if (!classId || !bingoId || !studentUid) {
    throw new HttpsError('invalid-argument', 'Missing classId, bingoId, or studentUid.');
  }

  const bingoRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}`);
  const bingoDoc = await bingoRef.get();

  if (!bingoDoc.exists) {
    throw new HttpsError('not-found', 'Bingo record not found.');
  }

  const bingoData = bingoDoc.data();
  if (bingoData.studentUid !== studentUid) {
    throw new HttpsError('permission-denied', 'Cannot claim in-person verification for another student.');
  }

  if (bingoData.result === 'passed') {
    return { success: true, message: 'Already passed.' };
  }

  await bingoRef.update({
    inPersonClaim: true,
    inPersonClaimedAt: FieldValue.serverTimestamp(),
  });

  try {
    await db.doc(`classes/${classId}/studentProperties/${studentUid}`).update({
      'activeBingo.inPersonClaim': true,
    });
  } catch (e) {
    console.warn('[handleClaimInPersonAttendance] Failed to update student property:', e);
  }

  return { success: true };
}

/**
 * 7. Teacher In-Person Podium Override
 * Teacher physically checks the student standing at the podium and approves presence
 */
export async function handleVerifyInPersonAttendanceOverride({ classId, bingoId, studentUid, teacherUid, teacherEmail }) {
  if (!classId || !bingoId || !studentUid) {
    throw new HttpsError('invalid-argument', 'Missing classId, bingoId, or studentUid.');
  }

  const bingoRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}`);
  const bingoDoc = await bingoRef.get();

  if (!bingoDoc.exists) {
    throw new HttpsError('not-found', 'Bingo record not found.');
  }
  const bingoData = bingoDoc.data() || {};
  if (bingoData.studentUid && bingoData.studentUid !== studentUid) {
    throw new HttpsError('permission-denied', 'Bingo record does not belong to the specified student.');
  }

  await bingoRef.update({
    result: 'passed',
    status: 'completed',
    inPersonVerified: true,
    passkeyVerified: false,
    inPersonClaim: false,
    verifiedByTeacherUid: teacherUid || null,
    verifiedByTeacherEmail: teacherEmail || teacherUid || 'unknown',
    verifiedAt: FieldValue.serverTimestamp(),
    pointsAwarded: 10,
  });

  try {
    await db.doc(`classes/${classId}/studentProperties/${studentUid}`).update({
      'activeBingo.result': 'passed',
      'activeBingo.status': 'completed',
      'activeBingo.inPersonVerified': true,
      'activeBingo.inPersonClaim': false,
      'activeBingo.pointsAwarded': 10,
    });
  } catch (e) {
    console.warn('[handleVerifyInPersonAttendanceOverride] Failed to update student property:', e);
  }

  return { success: true };
}

/**
 * 8. Get Student Passkey Status
 */
export async function handleGetStudentPasskeyStatus({ studentUid, studentEmail }) {
  if (!studentUid) {
    throw new HttpsError('invalid-argument', 'Missing studentUid.');
  }

  const passkeySnap = await db.doc(`studentPasskeys/${studentUid}`).get();

  let isExempt = false;
  try {
    const profileSnap = await db.doc(`studentProfiles/${studentUid}`).get();
    const profileData = profileSnap?.exists ? profileSnap.data() || {} : {};
    if (profileData.passkeyPermanentExempt === true) {
      isExempt = true;
    } else {
      const policySnap = await db.doc('system_config/loginPolicy').get();
      if (policySnap?.exists) {
        const policyData = policySnap.data() || {};
        const uidList = Array.isArray(policyData.passwordWhitelistUids) ? policyData.passwordWhitelistUids : [];
        const emailList = Array.isArray(policyData.passwordWhitelist) ? policyData.passwordWhitelist : [];
        const normalizedEmail = (studentEmail || profileData.email || '').toLowerCase().trim();
        isExempt =
          uidList.includes(studentUid) ||
          (normalizedEmail !== '' && emailList.some((e) => typeof e === 'string' && e.toLowerCase().trim() === normalizedEmail));
      }
    }
  } catch (err) {
    console.warn(`[handleGetStudentPasskeyStatus] Exemption lookup failed for ${studentUid}:`, err);
  }

  if (!passkeySnap?.exists) {
    return { isPaired: false, isExempt };
  }

  const data = passkeySnap.data() || {};
  return {
    isPaired: true,
    isExempt,
    deviceModel: data.deviceModel || 'Mobile Device',
    registeredAt: data.registeredAt || null,
  };
}

/**
 * 9. Reset Student Passkey (Teacher-Assisted Phone Replacement)
 * Unbinds student's old phone so they can scan pairing QR code with their new phone
 */
export async function handleResetStudentPasskey({ studentUid, studentEmail, classId, teacherUid, teacherEmail, reason }) {
  let targetUid = studentUid;
  let targetEmail = studentEmail ? studentEmail.toLowerCase() : '';

  if (!targetUid && targetEmail) {
    const snap = await db.collection('studentPasskeys')
      .where('studentEmail', '==', targetEmail)
      .limit(1)
      .get();
    if (!snap.empty) {
      targetUid = snap.docs[0].id;
    }
  }

  if (!targetUid && !targetEmail) {
    throw new HttpsError('invalid-argument', 'Missing studentUid or studentEmail.');
  }

  let previousData = null;
  if (targetUid) {
    const passkeyRef = db.doc(`studentPasskeys/${targetUid}`);
    const passkeyDoc = await passkeyRef.get();
    if (passkeyDoc.exists) {
      previousData = passkeyDoc.data();
      if (!targetEmail && previousData.studentEmail) {
        targetEmail = previousData.studentEmail;
      }
      await passkeyRef.delete();
    }
  }

  // Record audit log
  await db.collection('passkeyAuditLogs').add({
    studentUid: targetUid || 'unknown',
    studentEmail: targetEmail || null,
    action: 'RESET_PASSKEY_PHONE_REPLACEMENT',
    reason: reason || 'Phone replacement',
    teacherUid: teacherUid || null,
    teacherEmail: teacherEmail || 'teacher',
    previousCredentialID: previousData?.credentialID || null,
    previousDeviceModel: previousData?.deviceModel || null,
    timestamp: FieldValue.serverTimestamp(),
  });

  // Clear or update student properties if classId provided
  if (classId && targetUid) {
    try {
      await db.doc(`classes/${classId}/studentProperties/${targetUid}`).update({
        'passkeyStatus': 'unpaired',
        'passkeyResetAt': FieldValue.serverTimestamp(),
        'passkeyResetBy': teacherEmail || 'teacher',
      });
    } catch (e) {
      console.warn('[handleResetStudentPasskey] Could not update student properties:', e);
    }
  }

  return {
    success: true,
    studentUid: targetUid,
    studentEmail: targetEmail,
    previousDeviceModel: previousData?.deviceModel || null,
    message: 'Passkey reset successfully. Student can now pair their new mobile phone.',
  };
}

export const DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_SEC = 15;
export const DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_MS = DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_SEC * 1000;
export const DESKTOP_QR_GRACE_INTERVALS = 1; // Allows current + 1 previous interval (~15-30s window)

/**
 * Computes a dynamic rotating token for a desktop login session given sessionSecret and timeInterval.
 */
export function computeDesktopQrToken(sessionSecret, timeInterval) {
  if (!sessionSecret) return '';
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`desktop_login_qr_${timeInterval}`)
    .digest('hex')
    .substring(0, 16);
}

/**
 * Validates a dynamic rotating token against a desktop session secret and timestamp with grace intervals.
 */
export function isValidDesktopQrToken(sessionSecret, token, timestamp = Date.now(), rotationIntervalMs = DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_MS) {
  if (!sessionSecret || !token || typeof token !== 'string' || token.length !== 16) {
    return false;
  }
  const intervalMs = Number(rotationIntervalMs) > 0 ? Number(rotationIntervalMs) : DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_MS;
  const currentInterval = Math.floor(timestamp / intervalMs);
  for (let i = 0; i <= DESKTOP_QR_GRACE_INTERVALS; i++) {
    const expected = computeDesktopQrToken(sessionSecret, currentInterval - i);
    if (expected.length === token.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

/**
 * 10. Initiate Desktop Login Session
 * Shared Lab PC calls this to generate an ephemeral login session and rotating QR payload.
 */
export async function handleInitiateDesktopLoginSession({ clientRpId } = {}) {
  const sessionId = crypto.randomUUID();
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const pollSecret = crypto.randomBytes(32).toString('hex');
  const pollSecretHash = crypto.createHash('sha256').update(pollSecret).digest('hex');
  const expiresAtMillis = Date.now() + 5 * 60 * 1000; // 5 minutes
  const rpId = resolveRpId(clientRpId);

  await db.doc(`loginSessions/${sessionId}`).set({
    sessionId,
    sessionSecret,
    pollSecretHash,
    rotationIntervalSeconds: DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_SEC,
    status: 'pending',
    createdAt: FieldValue.serverTimestamp(),
    expiresAtMillis,
    rpId,
    studentUid: null,
    studentEmail: null,
  });

  return {
    sessionId,
    sessionSecret,
    pollSecret,
    rotationIntervalSeconds: DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_SEC,
    expiresAtMillis,
    qrUrl: `/mobile-login?session=${sessionId}`,
  };
}

/**
 * 11. Get Desktop Login Passkey Options
 * Scanned from mobile camera: retrieves WebAuthn challenge for the desktop login session.
 */
export async function handleGetDesktopLoginPasskeyOptions({ sessionId, token, clientRpId }) {
  if (!sessionId) {
    throw new HttpsError('invalid-argument', 'Missing sessionId.');
  }

  const sessionRef = db.doc(`loginSessions/${sessionId}`);
  const sessionDoc = await sessionRef.get();

  if (!sessionDoc.exists) {
    throw new HttpsError('not-found', 'Login session not found or expired.');
  }

  const sessionData = sessionDoc.data();
  if (sessionData.status !== 'pending') {
    throw new HttpsError('failed-precondition', `Session is ${sessionData.status}.`);
  }

  if (Date.now() > sessionData.expiresAtMillis) {
    await sessionRef.update({ status: 'expired' });
    throw new HttpsError('deadline-exceeded', 'Login session expired. Please refresh the QR code on the desktop.');
  }

  // Fail closed: sessionSecret MUST exist and rotating token MUST be valid
  if (!sessionData.sessionSecret) {
    throw new HttpsError('failed-precondition', 'Login session is missing required security secret.');
  }
  const rotationIntervalMs = (sessionData.rotationIntervalSeconds || DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_SEC) * 1000;
  if (!isValidDesktopQrToken(sessionData.sessionSecret, token, Date.now(), rotationIntervalMs)) {
    throw new HttpsError(
      'invalid-argument',
      'Expired or invalid QR code. Please scan the current live QR code displayed on the lab desktop screen.'
    );
  }

  const rpID = resolveVerificationRpId(sessionData.rpId, clientRpId);
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'required',
  });

  await sessionRef.update({
    challenge: options.challenge,
    tokenUsed: token || null,
    rpIdUsed: rpID,
  });

  return {
    options,
    sessionId,
    expiresAtMillis: sessionData.expiresAtMillis,
  };
}

/**
 * 12. Verify Desktop Login Passkey
 * Mobile device submits biometric assertion. If verified, mints Firebase Custom Auth Token
 * for the desktop session so the shared PC signs in automatically.
 */
export async function handleVerifyDesktopLoginPasskey({ sessionId, token, authenticationResponse, clientRpId, deviceFingerprint }) {
  if (!sessionId || !authenticationResponse) {
    throw new HttpsError('invalid-argument', 'Missing sessionId or authenticationResponse.');
  }

  const sessionRef = db.doc(`loginSessions/${sessionId}`);
  const sessionDoc = await sessionRef.get();

  if (!sessionDoc.exists) {
    throw new HttpsError('not-found', 'Login session not found.');
  }

  const sessionData = sessionDoc.data();
  if (sessionData.status !== 'pending') {
    throw new HttpsError('failed-precondition', `Login session is already ${sessionData.status}.`);
  }

  if (Date.now() > sessionData.expiresAtMillis) {
    await sessionRef.update({ status: 'expired' });
    throw new HttpsError('deadline-exceeded', 'Login session expired.');
  }

  // Fail closed: sessionSecret MUST exist and explicit live rotating token MUST be verified (no tokenUsed fallback!)
  if (!sessionData.sessionSecret) {
    throw new HttpsError('failed-precondition', 'Login session is missing required security secret.');
  }
  const rotationIntervalMs = (sessionData.rotationIntervalSeconds || DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_SEC) * 1000;
  if (!isValidDesktopQrToken(sessionData.sessionSecret, token, Date.now(), rotationIntervalMs)) {
    throw new HttpsError(
      'invalid-argument',
      'The scanned login QR token is missing or expired. Please scan the live QR code on the desktop.'
    );
  }

  const expectedChallenge = sessionData.challenge;
  if (!expectedChallenge) {
    throw new HttpsError('failed-precondition', 'Missing challenge in login session.');
  }

  const credentialId = authenticationResponse.id;
  if (!credentialId) {
    throw new HttpsError('invalid-argument', 'Missing credential ID in authentication response.');
  }

  // Lookup passkey by hardware credential ID
  const passkeySnap = await db.collection('studentPasskeys')
    .where('credentialID', '==', credentialId)
    .limit(1)
    .get();

  if (passkeySnap.empty) {
    throw new HttpsError('not-found', 'No passkey found matching this mobile device. Please pair your phone first.');
  }

  const passkeyDoc = passkeySnap.docs[0];
  const passkeyData = passkeyDoc.data();
  const studentUid = passkeyDoc.id;

  // Verify authoritative Firebase Auth account state (not disabled, email verified, authoritative role claim — zero fallback!)
  const { userRecord, authoritativeRole: detectedRole } = await assertActiveVerifiedAuthUser(studentUid);
  const effectiveEmail = (userRecord.email || passkeyData.studentEmail || '').toLowerCase();

  // Fail-closed hardware device fingerprint check
  const incomingFingerprint = requireValidDeviceFingerprint(deviceFingerprint);
  if (!passkeyData.deviceFingerprint || passkeyData.deviceFingerprint !== incomingFingerprint) {
    console.warn(`[verifyDesktopLoginPasskey] Device mismatch! Registered: ${passkeyData.deviceFingerprint || 'MISSING'}, got: ${incomingFingerprint}`);
    throw new HttpsError('permission-denied', 'Device Mismatch: This passkey was registered on a different physical smartphone.');
  }

  const rpID = resolveVerificationRpId(sessionData.rpIdUsed || sessionData.rpId, clientRpId);

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: authenticationResponse,
      expectedChallenge,
      expectedOrigin: getExpectedOriginsForRpId(rpID),
      expectedRPID: rpID,
      credential: {
        id: passkeyData.credentialID,
        publicKey: new Uint8Array(Buffer.from(passkeyData.credentialPublicKey, 'base64')),
        counter: passkeyData.counter || 0,
        transports: passkeyData.transports,
      },
      requireUserVerification: true,
    });
  } catch (err) {
    console.error('[verifyDesktopLoginPasskey] WebAuthn verification error:', err);
    throw new HttpsError('invalid-argument', `Biometric authentication failed: ${err.message}`);
  }

  if (!verification.verified) {
    throw new HttpsError('invalid-argument', 'Passkey biometric verification failed.');
  }

  // Atomically authorize the login session WITHOUT storing customToken in Firestore.
  // The initiating desktop claims the one-time token via claimDesktopLoginToken using its pollSecret.
  await db.runTransaction(async (tx) => {
    const freshSessionDoc = await tx.get(sessionRef);
    if (!freshSessionDoc?.exists) {
      throw new HttpsError('not-found', 'Login session not found.');
    }
    const freshSession = freshSessionDoc.data() || {};
    if (freshSession.status !== 'pending') {
      throw new HttpsError('failed-precondition', `Login session is already ${freshSession.status}.`);
    }
    if (Date.now() > freshSession.expiresAtMillis) {
      tx.update(sessionRef, { status: 'expired' });
      throw new HttpsError('deadline-exceeded', 'Login session expired.');
    }

    tx.update(passkeyDoc.ref, {
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: FieldValue.serverTimestamp(),
      lastLoginType: 'desktop_qr',
    });

    tx.update(sessionRef, {
      status: 'authorized',
      studentUid,
      studentEmail: effectiveEmail || null,
      role: detectedRole,
      deviceModel: passkeyData.deviceModel || 'Mobile Device',
      authorizedAt: FieldValue.serverTimestamp(),
      challenge: FieldValue.delete(),
    });
  });

  // Audit log
  const auditAction = detectedRole === 'teacher' ? 'TEACHER_DESKTOP_LOGIN_VIA_MOBILE_QR' : 'DESKTOP_LOGIN_VIA_MOBILE_QR';
  await db.collection('passkeyAuditLogs').add({
    action: auditAction,
    role: detectedRole,
    studentUid,
    studentEmail: effectiveEmail || null,
    deviceModel: passkeyData.deviceModel || 'Mobile Device',
    sessionId,
    timestamp: FieldValue.serverTimestamp(),
  });

  return {
    verified: true,
    studentUid,
    studentEmail: effectiveEmail || null,
    role: detectedRole,
    deviceModel: passkeyData.deviceModel || 'Mobile Device',
    message: detectedRole === 'teacher'
      ? 'Teacher passkey verified. Desktop login authorized.'
      : 'Mobile passkey verified. Desktop login authorized.',
  };
}

/**
 * 12b. Claim Desktop Login Custom Token (One-Time Exchange by Initiating Desktop)
 * Verifies the initiating desktop's pollSecret, atomically marks the authorized session as consumed,
 * and mints a short-lived Firebase Custom Token on demand without ever storing it in Firestore.
 */
export async function handleClaimDesktopLoginToken({ sessionId, pollSecret }) {
  if (!sessionId || !pollSecret) {
    throw new HttpsError('invalid-argument', 'Missing sessionId or pollSecret.');
  }

  const sessionRef = db.doc(`loginSessions/${sessionId}`);
  const incomingHash = crypto.createHash('sha256').update(String(pollSecret)).digest('hex');

  const txResult = await db.runTransaction(async (tx) => {
    const sessionDoc = await tx.get(sessionRef);
    if (!sessionDoc?.exists) {
      throw new HttpsError('not-found', 'Login session not found or expired.');
    }

    const sessionData = sessionDoc.data() || {};
    if (!sessionData.pollSecretHash || !timingSafeEqualString(sessionData.pollSecretHash, incomingHash)) {
      throw new HttpsError('permission-denied', 'Invalid login session secret.');
    }

    if (Date.now() > sessionData.expiresAtMillis) {
      if (sessionData.status === 'pending' || sessionData.status === 'authorized') {
        tx.update(sessionRef, { status: 'expired' });
      }
      return { status: 'expired' };
    }

    if (sessionData.status === 'pending') {
      return { status: 'pending' };
    }

    if (sessionData.status !== 'authorized') {
      return { status: sessionData.status };
    }

    tx.update(sessionRef, {
      status: 'consumed',
      consumedAt: FieldValue.serverTimestamp(),
    });

    return {
      status: 'authorized',
      studentUid: sessionData.studentUid,
      studentEmail: sessionData.studentEmail || null,
      role: sessionData.role || 'student',
    };
  });

  if (txResult.status !== 'authorized') {
    return { status: txResult.status };
  }

  const { userRecord, authoritativeRole } = await assertActiveVerifiedAuthUser(txResult.studentUid);
  const customToken = await getAuth().createCustomToken(txResult.studentUid, { role: authoritativeRole });

  return {
    status: 'authorized',
    customToken,
    studentUid: txResult.studentUid,
    studentEmail: userRecord.email || txResult.studentEmail || null,
    role: authoritativeRole,
  };
}

/**
 * 13. Request Teacher Passkey Bypass (Student on Lab PC)
 * Creates a pending bypass claim for students with dead batteries, forgotten phones, or damaged cameras.
 */
export async function handleRequestTeacherPasskeyBypass({ studentUid, studentEmail, classId, deskNumber, reason }) {
  if (!classId) {
    throw new HttpsError('invalid-argument', 'Missing classId.');
  }
  if (!studentUid && !studentEmail) {
    throw new HttpsError('invalid-argument', 'Missing studentUid or studentEmail.');
  }

  const requestId = crypto.randomUUID();
  const normalizedEmail = (studentEmail || '').toLowerCase();
  const now = Date.now();
  const expiresAtMillis = now + 15 * 60 * 1000; // 15 min TTL
  const expireAt = new Date(now + 24 * 60 * 60 * 1000); // 24h TTL policy for Firestore

  // Supersede any older pending requests from this student in this class
  try {
    const existingSnap = await db.collection(`classes/${classId}/passkeyBypassRequests`)
      .where('status', '==', 'pending')
      .get();

    if (existingSnap && !existingSnap.empty && typeof existingSnap.forEach === 'function') {
      const updates = [];
      existingSnap.forEach((docSnap) => {
        const d = docSnap.data() || {};
        const matchEmail = normalizedEmail && (d.studentEmail || '').toLowerCase() === normalizedEmail;
        const matchUid = studentUid && d.studentUid === studentUid;
        if (matchEmail || matchUid) {
          if (docSnap.ref && typeof docSnap.ref.update === 'function') {
            updates.push(docSnap.ref.update({
              status: 'superseded',
              supersededAt: FieldValue.serverTimestamp(),
            }));
          }
        }
      });
      if (updates.length > 0) {
        await Promise.all(updates);
      }
    }
  } catch (err) {
    console.warn(`[handleRequestTeacherPasskeyBypass] Could not supersede previous requests:`, err.message);
  }

  await db.doc(`classes/${classId}/passkeyBypassRequests/${requestId}`).set({
    requestId,
    studentUid: studentUid || null,
    studentEmail: normalizedEmail,
    classId,
    deskNumber: deskNumber || 'Lab PC',
    reason: reason || 'Phone unavailable',
    status: 'pending',
    requestedAt: FieldValue.serverTimestamp(),
    expiresAtMillis, // 15 min TTL
    expireAt, // 24h TTL policy
  });

  // Also log the request
  await db.collection('passkeyAuditLogs').add({
    action: 'BYPASS_REQUEST_CREATED',
    studentUid: studentUid || null,
    studentEmail: normalizedEmail,
    classId,
    deskNumber: deskNumber || 'Lab PC',
    reason: reason || 'Phone unavailable',
    requestId,
    timestamp: FieldValue.serverTimestamp(),
  });

  return {
    success: true,
    requestId,
    message: 'Bypass request submitted. Please notify your instructor.',
  };
}

/**
 * 14. Approve Teacher Passkey Bypass (Teacher Podium 1-Click Action)
 * Grants a temporary lesson-scoped bypass for a student.
 */
export async function handleApproveTeacherPasskeyBypass({
  requestId,
  classId,
  studentUid,
  studentEmail,
  teacherUid,
  teacherEmail,
  bypassDurationMinutes = 180,
  approved = true,
  action,
}) {
  if (!classId) {
    throw new HttpsError('invalid-argument', 'Missing classId.');
  }

  let targetUid = studentUid;
  let targetEmail = (studentEmail || '').toLowerCase();
  let requestData = null;

  if (requestId) {
    const reqRef = db.doc(`classes/${classId}/passkeyBypassRequests/${requestId}`);
    const reqDoc = await reqRef.get();
    if (reqDoc.exists) {
      requestData = reqDoc.data();
      if (!targetUid && requestData.studentUid) targetUid = requestData.studentUid;
      if (!targetEmail && requestData.studentEmail) targetEmail = requestData.studentEmail;

      const newStatus = action === 'dismiss' ? 'dismissed' : (approved ? 'approved' : 'rejected');
      await reqRef.update({
        status: newStatus,
        resolvedAt: FieldValue.serverTimestamp(),
        resolvedBy: teacherEmail || 'teacher',
      });
    }
  }

  // Handle explicit dismissal action
  if (action === 'dismiss') {
    return {
      success: true,
      dismissed: true,
      message: 'Bypass request dismissed.',
    };
  }

  // Handle rejection without requiring targetUid to be resolvable
  if (!approved) {
    if (targetUid || targetEmail) {
      await db.collection('passkeyAuditLogs').add({
        action: 'TEACHER_BYPASS_REJECTED',
        studentUid: targetUid || null,
        studentEmail: targetEmail || null,
        classId,
        teacherUid: teacherUid || null,
        teacherEmail: teacherEmail || 'teacher',
        reason: requestData?.reason || 'Teacher Rejected',
        timestamp: FieldValue.serverTimestamp(),
      });
    }
    return {
      success: true,
      approved: false,
      message: 'Bypass request rejected.',
    };
  }

  // Resolve targetUid strictly from class roster in classes/${classId} (no global studentPasskeys / Auth fallbacks!)
  const classDoc = await db.doc(`classes/${classId}`).get();
  if (!classDoc.exists) {
    throw new HttpsError('not-found', `Class ${classId} not found.`);
  }
  const classData = classDoc.data() || {};
  const studentsMap = classData.students || {};
  if (!targetUid && targetEmail) {
    const foundUid = Object.keys(studentsMap).find(
      (uid) => typeof studentsMap[uid] === 'string' && studentsMap[uid].trim().toLowerCase() === targetEmail
    );
    if (foundUid) {
      targetUid = foundUid;
    }
  }

  if (!targetUid || !studentsMap[targetUid]) {
    throw new HttpsError('permission-denied', 'Target student is not enrolled in this class.');
  }

  const rawDurationMin = Number(bypassDurationMinutes);
  if (!Number.isFinite(rawDurationMin) || rawDurationMin < 15 || rawDurationMin > 240) {
    throw new HttpsError('invalid-argument', 'bypassDurationMinutes must be between 15 and 240 minutes.');
  }
  const durationMin = Math.round(rawDurationMin);
  const expiresAtMillis = Date.now() + durationMin * 60 * 1000;

  // Set bypass in studentProperties
  await db.doc(`classes/${classId}/studentProperties/${targetUid}`).set({
    passkeyBypass: {
      active: true,
      grantedAt: FieldValue.serverTimestamp(),
      expiresAtMillis,
      expiresAt: new Date(expiresAtMillis).toISOString(),
      grantedBy: teacherEmail || 'teacher',
      teacherUid: teacherUid || null,
      reason: requestData?.reason || 'Teacher Podium Approval',
      deskNumber: requestData?.deskNumber || null,
      scope: 'current_lesson',
    },
  }, { merge: true });

  // Record audit log
  await db.collection('passkeyAuditLogs').add({
    action: 'TEACHER_BYPASS_GRANTED',
    studentUid: targetUid,
    studentEmail: targetEmail || null,
    classId,
    teacherUid: teacherUid || null,
    teacherEmail: teacherEmail || 'teacher',
    reason: requestData?.reason || 'Teacher Podium Approval',
    deskNumber: requestData?.deskNumber || null,
    expiresAtMillis,
    timestamp: FieldValue.serverTimestamp(),
  });

  return {
    success: true,
    approved: true,
    studentUid: targetUid,
    expiresAtMillis: approved ? expiresAtMillis : null,
    message: approved
      ? `Bypass granted for ${durationMin} minutes.`
      : 'Bypass request rejected.',
  };
}

/**
 * 15. Verify Teacher Emergency PIN (Aisle Walk-Around Direct PC Entry)
 * Allows teacher to punch in daily/lesson 6-digit PIN on student screen.
 */
export async function handleVerifyTeacherPasskeyBypassPin({ classId, studentUid, pin, reason, deskNumber }) {
  if (!classId || !studentUid || !pin) {
    throw new HttpsError('invalid-argument', 'Missing classId, studentUid, or pin.');
  }

  const classRef = db.doc(`classes/${classId}`);
  const classDoc = await classRef.get();

  if (!classDoc.exists) {
    throw new HttpsError('not-found', 'Class not found.');
  }

  const classData = classDoc.data() || {};
  // Never fall back to stale legacy emergencyPasskeyPin field
  const validPin = classData.teacherBypassPin;
  if (classData.teacherBypassPinExpiresAtMillis && Date.now() > Number(classData.teacherBypassPinExpiresAtMillis)) {
    throw new HttpsError('deadline-exceeded', 'The teacher emergency PIN for this class has expired.');
  }

  // Atomically enforce per-(classId, studentUid) brute-force lockout inside a transaction (no race condition!)
  const MAX_PIN_ATTEMPTS = 5;
  const LOCKOUT_MS = 15 * 60 * 1000;
  const attemptRef = db.doc(`classes/${classId}/pinAttempts/${studentUid}`);
  const submittedPin = String(pin).trim();
  const expectedPin = validPin ? String(validPin).trim() : '';
  const isValidPin = Boolean(expectedPin) && timingSafeEqualString(submittedPin, expectedPin);

  await db.runTransaction(async (tx) => {
    const attemptDoc = await tx.get(attemptRef);
    const attemptData = attemptDoc?.exists ? attemptDoc.data() || {} : {};
    const now = Date.now();

    if (attemptData.lockedUntilMillis && now < attemptData.lockedUntilMillis) {
      throw new HttpsError(
        'resource-exhausted',
        'Too many failed PIN attempts. Please wait 15 minutes or ask your instructor to approve from the podium.'
      );
    }

    if (!isValidPin) {
      const prevCount = attemptData.lockedUntilMillis && now >= attemptData.lockedUntilMillis
        ? 0
        : (Number(attemptData.failedCount) || 0);
      const nextCount = prevCount + 1;
      const lockedUntilMillis = nextCount >= MAX_PIN_ATTEMPTS ? now + LOCKOUT_MS : null;
      tx.set(attemptRef, {
        failedCount: nextCount,
        lastFailedAt: FieldValue.serverTimestamp(),
        lockedUntilMillis,
        expireAt: new Date(now + 24 * 60 * 60 * 1000),
      });
      throw new HttpsError('permission-denied', 'Invalid teacher emergency PIN.');
    }

    if (attemptDoc?.exists) {
      tx.delete(attemptRef);
    }
  });

  const expiresAtMillis = Date.now() + 180 * 60 * 1000; // 180 minutes

  await db.doc(`classes/${classId}/studentProperties/${studentUid}`).set({
    passkeyBypass: {
      active: true,
      grantedAt: FieldValue.serverTimestamp(),
      expiresAtMillis,
      expiresAt: new Date(expiresAtMillis).toISOString(),
      grantedBy: 'Teacher Emergency PIN',
      reason: reason || 'In-Person Teacher Emergency PIN',
      deskNumber: deskNumber || null,
      scope: 'current_lesson',
    },
  }, { merge: true });

  await db.collection('passkeyAuditLogs').add({
    action: 'TEACHER_BYPASS_PIN_VERIFIED',
    studentUid,
    classId,
    deskNumber: deskNumber || null,
    reason: reason || 'In-Person Teacher Emergency PIN',
    expiresAtMillis,
    timestamp: FieldValue.serverTimestamp(),
  });

  return {
    success: true,
    studentUid,
    expiresAtMillis,
    message: 'Teacher emergency PIN verified. Bypass granted for current lesson.',
  };
}

// =========================================================================
// 16. LECTURE HALL DYNAMIC ROTATING QR CODE PASSKEY BINGO FLOWS
// =========================================================================

export const DEFAULT_LECTURE_QR_ROTATION_INTERVAL_SEC = 15;
export const DEFAULT_LECTURE_QR_ROTATION_INTERVAL_MS = DEFAULT_LECTURE_QR_ROTATION_INTERVAL_SEC * 1000; // 15-second default rotation
export const LECTURE_QR_ROTATION_INTERVAL_MS = DEFAULT_LECTURE_QR_ROTATION_INTERVAL_MS; // Backwards compatible alias
export const LECTURE_QR_GRACE_INTERVALS = 2; // Allow current + past 2 intervals (~30-45s window)

/**
 * Computes a dynamic rotating token for a lecture session given a session secret and interval.
 */
export function computeLectureQrToken(sessionSecret, timeInterval) {
  if (!sessionSecret) return '';
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`lecture_qr_bingo_${timeInterval}`)
    .digest('hex')
    .substring(0, 16);
}

/**
 * Validates a dynamic rotating token against a session secret and timestamp with grace intervals.
 */
export function isValidLectureQrToken(sessionSecret, token, timestamp = Date.now(), rotationIntervalMs = DEFAULT_LECTURE_QR_ROTATION_INTERVAL_MS) {
  if (!sessionSecret || !token || typeof token !== 'string' || token.length !== 16) {
    return false;
  }
  const intervalMs = Number(rotationIntervalMs) > 0 ? Number(rotationIntervalMs) : DEFAULT_LECTURE_QR_ROTATION_INTERVAL_MS;
  const currentInterval = Math.floor(timestamp / intervalMs);
  for (let i = 0; i <= LECTURE_QR_GRACE_INTERVALS; i++) {
    const expected = computeLectureQrToken(sessionSecret, currentInterval - i);
    if (expected.length === token.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

/**
 * 16.1 Create Lecture Bingo Session (Teacher screen/projector modal)
 */
export async function handleCreateLectureBingoSession({ classId, timeLimitSeconds, rotationIntervalSeconds, teacherUid }) {
  if (!classId) {
    throw new HttpsError('invalid-argument', 'Missing classId.');
  }

  const classRef = db.doc(`classes/${classId}`);
  const classDoc = await classRef.get();
  if (!classDoc.exists) {
    throw new HttpsError('not-found', 'Class not found.');
  }

  const effectiveTimeLimit = Number(timeLimitSeconds) || 90;
  const effectiveRotationSec = Number(rotationIntervalSeconds) >= 5 ? Number(rotationIntervalSeconds) : DEFAULT_LECTURE_QR_ROTATION_INTERVAL_SEC;
  const effectiveRotationMs = effectiveRotationSec * 1000;

  const issuedAtMillis = Date.now();
  const expiresAtMillis = issuedAtMillis + effectiveTimeLimit * 1000;
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const roundId = `round_lecture_${issuedAtMillis}`;

  const bingoRef = db.collection(`classes/${classId}/bingoRecords`).doc();
  const bingoRecord = {
    id: bingoRef.id,
    roundId,
    classId,
    teacherUid: teacherUid || null,
    questionSource: 'lecture_passkey_qr',
    triggerType: 'teacher_lecture_qr',
    question: 'Lecture Hall Biometric Passkey Check-In',
    options: ['Biometric QR Check-In Verified'],
    correctIndex: 0,
    timeLimitSeconds: effectiveTimeLimit,
    rotationIntervalSeconds: effectiveRotationSec,
    rotationIntervalMs: effectiveRotationMs,
    issuedAt: FieldValue.serverTimestamp(),
    issuedAtMillis,
    expiresAtMillis,
    sessionSecret,
    status: 'active',
    result: 'pending',
    responses: {},
    verifiedStudentsCount: 0,
  };

  await bingoRef.set(bingoRecord);

  // Update active lecture session doc for quick real-time listeners
  await db.doc(`classes/${classId}/lectureQrSession/active`).set({
    bingoId: bingoRef.id,
    roundId,
    classId,
    status: 'active',
    issuedAtMillis,
    expiresAtMillis,
    timeLimitSeconds: effectiveTimeLimit,
    rotationIntervalSeconds: effectiveRotationSec,
    rotationIntervalMs: effectiveRotationMs,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  const initialInterval = Math.floor(issuedAtMillis / effectiveRotationMs);
  const initialToken = computeLectureQrToken(sessionSecret, initialInterval);

  return {
    bingoId: bingoRef.id,
    roundId,
    sessionSecret,
    rotationIntervalSeconds: effectiveRotationSec,
    rotationIntervalMs: effectiveRotationMs,
    issuedAtMillis,
    expiresAtMillis,
    timeLimitSeconds: effectiveTimeLimit,
    initialToken,
  };
}

/**
 * 16.2 Get Lecture Passkey Auth Options (Mobile Phone Scanned QR)
 */
export async function handleGetLecturePasskeyAuthOptions({ classId, bingoId, token, clientRpId }) {
  if (!classId || !bingoId || !token) {
    throw new HttpsError('invalid-argument', 'Missing classId, bingoId, or rotating token.');
  }

  const bingoRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}`);
  const bingoDoc = await bingoRef.get();

  if (!bingoDoc.exists) {
    throw new HttpsError('not-found', 'Lecture attendance challenge not found.');
  }

  const bingoData = bingoDoc.data();
  if (bingoData.status === 'completed' || bingoData.status === 'cancelled') {
    throw new HttpsError('failed-precondition', 'This attendance check has ended.');
  }

  if (Date.now() > bingoData.expiresAtMillis + 15000) {
    throw new HttpsError('deadline-exceeded', 'This lecture attendance challenge has expired.');
  }

  // Validate rotating QR token against session secret with configured rotation interval
  const rotationIntervalMs = bingoData.rotationIntervalMs || (bingoData.rotationIntervalSeconds ? bingoData.rotationIntervalSeconds * 1000 : DEFAULT_LECTURE_QR_ROTATION_INTERVAL_MS);
  if (!isValidLectureQrToken(bingoData.sessionSecret, token, Date.now(), rotationIntervalMs)) {
    throw new HttpsError(
      'invalid-argument',
      'Expired or invalid QR code. Please scan the current live QR code displayed on the lecture screen.'
    );
  }

  const rpID = resolveRpId(clientRpId);

  // Generate WebAuthn authentication options with userVerification: 'required' (Face ID / Fingerprint)
  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials: [], // Allows device to use its resident hardware passkey
    userVerification: 'required',
  });

  const challengeId = crypto.randomUUID();
  const challengeExpiresAtMillis = Date.now() + 45 * 1000; // 45s TTL aligned with anti-relay rotation window

  await db.doc(`classes/${classId}/bingoRecords/${bingoId}/challenges/${challengeId}`).set({
    challengeId,
    challenge: options.challenge,
    token,
    rpIdUsed: rpID,
    createdAt: FieldValue.serverTimestamp(),
    expiresAtMillis: challengeExpiresAtMillis,
  });

  return {
    options,
    challengeId,
    bingoId,
    classId,
    expiresAtMillis: bingoData.expiresAtMillis,
    timeLimitSeconds: bingoData.timeLimitSeconds,
  };
}

/**
 * 16.3 Verify Lecture Passkey Auth (Mobile Phone Assertion Submission)
 */
export async function handleVerifyLecturePasskeyAuth({
  classId,
  bingoId,
  challengeId,
  token,
  assertionResponse,
  clientRpId,
  timeToCompleteMillis,
  deviceFingerprint,
}) {
  if (!classId || !bingoId || !challengeId || !assertionResponse) {
    throw new HttpsError('invalid-argument', 'Missing verification parameters.');
  }

  const bingoRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}`);
  const bingoDoc = await bingoRef.get();

  if (!bingoDoc.exists) {
    throw new HttpsError('not-found', 'Lecture attendance record not found.');
  }

  const bingoData = bingoDoc.data();
  if (bingoData.status !== 'active') {
    throw new HttpsError(
      'failed-precondition',
      bingoData.status === 'cancelled'
        ? 'This attendance challenge was cancelled by the instructor.'
        : 'This attendance challenge is no longer active.'
    );
  }
  if (bingoData.expiresAtMillis && Date.now() > Number(bingoData.expiresAtMillis) + 30000) {
    throw new HttpsError('deadline-exceeded', 'This lecture attendance challenge has expired.');
  }

  // Retrieve challenge doc
  const challengeRef = db.doc(`classes/${classId}/bingoRecords/${bingoId}/challenges/${challengeId}`);
  const challengeDoc = await challengeRef.get();

  if (!challengeDoc.exists) {
    throw new HttpsError('failed-precondition', 'Challenge expired or not found. Please scan the QR code again.');
  }

  const challengeData = challengeDoc.data();
  if (Date.now() > challengeData.expiresAtMillis) {
    throw new HttpsError('deadline-exceeded', 'Verification challenge expired.');
  }

  // Require explicit rotating token on verification (no fallback to challengeData.token or creation-time relay window!)
  if (!bingoData.sessionSecret) {
    throw new HttpsError('failed-precondition', 'Lecture attendance session is missing required security secret.');
  }
  const rotationIntervalMs = bingoData.rotationIntervalMs || (bingoData.rotationIntervalSeconds ? bingoData.rotationIntervalSeconds * 1000 : DEFAULT_LECTURE_QR_ROTATION_INTERVAL_MS);
  if (!token || !isValidLectureQrToken(bingoData.sessionSecret, token, Date.now(), rotationIntervalMs)) {
    throw new HttpsError(
      'invalid-argument',
      'The scanned QR token is missing or expired. Please scan the current live code on the screen.'
    );
  }

  // Identify student passkey by assertion credential ID
  const credentialID = assertionResponse.id;
  const passkeySnap = await db.collection('studentPasskeys')
    .where('credentialID', '==', credentialID)
    .limit(1)
    .get();

  if (passkeySnap.empty) {
    throw new HttpsError(
      'not-found',
      'This phone passkey is not paired with any student account in the system. Please pair your phone with your account first.'
    );
  }

  const studentPasskeyDoc = passkeySnap.docs[0];
  const passkeyData = studentPasskeyDoc.data();
  const studentUid = passkeyData.studentUid || studentPasskeyDoc.id;

  // Authoritatively verify Firebase Auth account state (not disabled, email verified, real role claims — never syntheticAuth!)
  const { userRecord, authoritativeRole } = await assertActiveVerifiedAuthUser(studentUid);
  const studentEmail = (userRecord.email || passkeyData.studentEmail || '').toLowerCase();

  // Verify the user is enrolled in this class (or is a teacher/admin in this class)
  const classDoc = await db.doc(`classes/${classId}`).get();
  if (!classDoc?.exists) {
    throw new HttpsError('not-found', 'Class not found.');
  }
  const classData = classDoc.data() || {};
  const verifiedAuth = {
    uid: studentUid,
    token: {
      email: studentEmail,
      email_verified: userRecord.emailVerified === true,
      role: authoritativeRole,
    },
  };
  const isEnrolled =
    isStudentInClassData(classData, verifiedAuth) ||
    isTeacherInClassData(classData, verifiedAuth) ||
    isAdminCaller(verifiedAuth);
  if (!isEnrolled) {
    throw new HttpsError('permission-denied', 'Your account is not enrolled in this class.');
  }

  // Fail-closed hardware device fingerprint check
  const incomingFingerprint = requireValidDeviceFingerprint(deviceFingerprint);
  if (!passkeyData.deviceFingerprint || passkeyData.deviceFingerprint !== incomingFingerprint) {
    console.warn(`[verifyLecturePasskeyAuth] Device mismatch for student ${studentEmail}! Registered: ${passkeyData.deviceFingerprint || 'MISSING'}, scanned: ${incomingFingerprint}`);
    throw new HttpsError('permission-denied', 'Device Mismatch: Attendance must be verified using your registered phone.');
  }

  const expectedChallenge = challengeData.challenge;
  const rpID = resolveVerificationRpId(challengeData.rpIdUsed, clientRpId);

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: assertionResponse,
      expectedChallenge,
      expectedOrigin: getExpectedOriginsForRpId(rpID),
      expectedRPID: rpID,
      credential: {
        id: passkeyData.credentialID,
        publicKey: new Uint8Array(Buffer.from(passkeyData.credentialPublicKey, 'base64')),
        counter: passkeyData.counter || 0,
        transports: passkeyData.transports,
      },
      requireUserVerification: true,
    });
  } catch (err) {
    console.error('[verifyLecturePasskeyAuth] WebAuthn assertion verification failed:', err);
    throw new HttpsError('invalid-argument', `Biometric verification failed: ${err.message}`);
  }

  if (!verification.verified) {
    throw new HttpsError('invalid-argument', 'Passkey biometric assertion was not valid.');
  }

  const individualDocRef = db.collection(`classes/${classId}/bingoRecords`).doc(`${bingoId}_${studentUid}`);

  const txResult = await db.runTransaction(async (tx) => {
    const freshChallengeDoc = await tx.get(challengeRef);
    if (!freshChallengeDoc?.exists) {
      throw new HttpsError('failed-precondition', 'Challenge expired or already consumed. Please scan the QR code again.');
    }

    const freshBingoDoc = await tx.get(bingoRef);
    if (!freshBingoDoc.exists) {
      throw new HttpsError('not-found', 'Lecture attendance record not found.');
    }
    const freshBingoData = freshBingoDoc.data();
    if (freshBingoData.status !== 'active') {
      throw new HttpsError('failed-precondition', 'This attendance challenge is no longer active.');
    }
    if (freshBingoData.expiresAtMillis && Date.now() > Number(freshBingoData.expiresAtMillis) + 30000) {
      throw new HttpsError('deadline-exceeded', 'This lecture attendance challenge has expired.');
    }

    const issuedAt = Number(freshBingoData.issuedAtMillis) || Date.now();
    const responseTimeSec = Math.max(0.1, Math.round((Date.now() - issuedAt) / 100) / 10);

    // Consume the one-time challenge inside the transaction to prevent replay
    tx.delete(challengeRef);

    const existingResponses = freshBingoData.responses || {};
    if (existingResponses[studentUid]) {
      return {
        alreadyVerified: true,
        responseTimeSec: existingResponses[studentUid].responseTimeSec || responseTimeSec,
        pointsAwarded: existingResponses[studentUid].pointsAwarded || 10,
      };
    }

    const currentVerifiedCount = Object.keys(existingResponses).length + 1;
    const responseData = {
      studentUid,
      studentEmail,
      verifiedAt: FieldValue.serverTimestamp(),
      verifiedAtMillis: Date.now(),
      responseTimeSec,
      rank: currentVerifiedCount,
      passkeyVerified: true,
      pointsAwarded: 10,
      deviceModel: passkeyData.deviceModel || 'Mobile Device',
    };

    tx.update(studentPasskeyDoc.ref, {
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: FieldValue.serverTimestamp(),
    });

    tx.update(bingoRef, {
      [`responses.${studentUid}`]: responseData,
      verifiedStudentsCount: FieldValue.increment(1),
    });

    tx.set(individualDocRef, {
      id: individualDocRef.id,
      parentBingoId: bingoId,
      roundId: freshBingoData.roundId,
      classId,
      studentUid,
      studentEmail,
      question: freshBingoData.question,
      options: freshBingoData.options,
      correctIndex: 0,
      selectedIndex: 0,
      selectedOptionText: 'Biometric QR Check-In Verified',
      result: 'passed',
      status: 'completed',
      passkeyVerified: true,
      responseTimeSec,
      rank: currentVerifiedCount,
      pointsAwarded: 10,
      questionSource: 'lecture_passkey_qr',
      triggerType: 'teacher_lecture_qr',
      strikeNumber: 1,
      issuedAt: freshBingoData.issuedAt || FieldValue.serverTimestamp(),
      issuedAtMillis: freshBingoData.issuedAtMillis,
      answeredAt: FieldValue.serverTimestamp(),
      timeLimitSeconds: freshBingoData.timeLimitSeconds,
    });

    return {
      alreadyVerified: false,
      responseTimeSec,
      currentVerifiedCount,
      freshBingoData,
    };
  });

  if (txResult.alreadyVerified) {
    return {
      verified: true,
      alreadyVerified: true,
      studentUid,
      studentEmail,
      responseTimeSec: txResult.responseTimeSec,
      pointsAwarded: txResult.pointsAwarded,
    };
  }

  const { responseTimeSec, currentVerifiedCount, freshBingoData } = txResult;

  // Update Student Active Bingo Realtime State
  try {
    await db.doc(`classes/${classId}/studentProperties/${studentUid}`).set({
      activeBingo: {
        bingoId,
        roundId: freshBingoData.roundId,
        classId,
        question: freshBingoData.question,
        options: freshBingoData.options,
        status: 'completed',
        result: 'passed',
        passkeyVerified: true,
        responseTimeSec,
        rank: currentVerifiedCount,
        pointsAwarded: 10,
        questionSource: 'lecture_passkey_qr',
      },
    }, { merge: true });
  } catch (propErr) {
    console.warn('[verifyLecturePasskeyAuth] Failed to update student activeBingo:', propErr);
  }

  return {
    verified: true,
    studentUid,
    studentEmail,
    responseTimeSec,
    rank: currentVerifiedCount,
    pointsAwarded: 10,
  };
}

/**
 * 18. Toggle Student Passkey Permanent Exemption (Uncommon Case)
 * Exempts a student whose phone cannot use Credential Manager (WebAuthn)
 * by managing system_config/loginPolicy passwordWhitelist and recording audit log.
 */
export async function handleToggleStudentPasskeyExemption({
  studentEmail,
  studentUid,
  classId,
  exempt = true,
  teacherUid,
  teacherEmail,
  reason,
}) {
  const cleanEmail = (studentEmail || '').toLowerCase().trim();
  if (!cleanEmail) {
    throw new HttpsError('invalid-argument', 'Missing studentEmail.');
  }

  let resolvedUid = studentUid;
  if (!resolvedUid) {
    try {
      const authUser = await getAuth().getUserByEmail(cleanEmail);
      if (authUser && authUser.uid) {
        resolvedUid = authUser.uid;
      }
    } catch (e) {
      console.warn(`[handleToggleStudentPasskeyExemption] Could not resolve UID for ${cleanEmail}:`, e.message);
    }
  }

  const loginPolicyRef = db.doc('system_config/loginPolicy');

  if (exempt) {
    const updatePayload = {
      passwordWhitelist: FieldValue.arrayUnion(cleanEmail),
      updatedAt: FieldValue.serverTimestamp(),
      lastModifiedBy: teacherEmail || 'teacher',
    };
    if (resolvedUid) {
      updatePayload.passwordWhitelistUids = FieldValue.arrayUnion(resolvedUid);
    }
    await loginPolicyRef.set(updatePayload, { merge: true });
  } else {
    const updatePayload = {
      passwordWhitelist: FieldValue.arrayRemove(cleanEmail),
      updatedAt: FieldValue.serverTimestamp(),
      lastModifiedBy: teacherEmail || 'teacher',
    };
    if (resolvedUid) {
      updatePayload.passwordWhitelistUids = FieldValue.arrayRemove(resolvedUid);
    }
    await loginPolicyRef.set(updatePayload, { merge: true });
  }

  // Record audit log
  await db.collection('passkeyAuditLogs').add({
    studentUid: resolvedUid || 'unknown',
    studentEmail: cleanEmail,
    action: exempt ? 'GRANT_PERMANENT_PASSKEY_EXEMPTION' : 'REVOKE_PERMANENT_PASSKEY_EXEMPTION',
    reason: reason || (exempt ? 'Phone incompatible with Credential Manager' : 'Revoked by teacher'),
    teacherUid: teacherUid || null,
    teacherEmail: teacherEmail || 'teacher',
    timestamp: FieldValue.serverTimestamp(),
  });

  if (classId && resolvedUid) {
    try {
      await db.doc(`classes/${classId}/studentProperties/${resolvedUid}`).set({
        passkeyPermanentExempt: {
          exempt: !!exempt,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: teacherEmail || 'teacher',
          reason: reason || (exempt ? 'Phone incompatible with Credential Manager' : 'Revoked by teacher'),
        },
      }, { merge: true });
    } catch (e) {
      console.warn(`[handleToggleStudentPasskeyExemption] Could not update studentProperties for ${resolvedUid}:`, e);
    }
  }

  // Also mirror exemption status onto the student's owner-only studentProfiles/{uid} document
  // so clients do not need read access to the global system_config/loginPolicy email whitelist.
  if (resolvedUid) {
    try {
      await db.doc(`studentProfiles/${resolvedUid}`).set({
        passkeyPermanentExempt: !!exempt,
        passkeyExemptionReason: reason || (exempt ? 'Phone incompatible with Credential Manager' : 'Revoked by teacher'),
        passkeyExemptionUpdatedAt: FieldValue.serverTimestamp(),
        passkeyExemptionUpdatedBy: teacherEmail || 'teacher',
      }, { merge: true });
    } catch (e) {
      console.warn(`[handleToggleStudentPasskeyExemption] Could not update studentProfiles for ${resolvedUid}:`, e);
    }
  }

  return {
    success: true,
    exempt: !!exempt,
    studentEmail: cleanEmail,
    studentUid: resolvedUid || null,
    message: exempt
      ? `Permanent passkey exemption granted for ${cleanEmail}.`
      : `Permanent passkey exemption revoked for ${cleanEmail}.`,
  };
}

