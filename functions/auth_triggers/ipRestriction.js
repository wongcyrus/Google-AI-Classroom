import { beforeUserSignedIn } from 'firebase-functions/v2/identity';
import { HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { Address4, Address6 } from 'ip-address';
import { format } from 'date-fns-tz';
import './firebase.js'; // Ensure firebase is initialized
import { FUNCTION_REGION } from './config.js';

const db = getFirestore();

/**
 * Checks if a login attempt is happening during a class's scheduled time.
 * Compares dates and times strictly in the class's configured timezone.
 * Fail-closed: if a class has IP restrictions and schedule parsing fails, treats as active.
 * @param {object} schedule The class schedule object from Firestore.
 * @param {boolean} failClosedOnError Whether to return true on parse/timezone error.
 * @returns {boolean} True if the current time is within a scheduled slot.
 */
function isDuringScheduledTime(schedule, failClosedOnError = true) {
  if (!schedule || !schedule.startDate || !schedule.endDate || !Array.isArray(schedule.timeSlots) || !schedule.timeZone) {
    return false;
  }

  try {
    const timeZone = schedule.timeZone;
    const now = new Date();

    // Evaluate date, day-of-week, and HH:mm strictly in the class's timezone (no UTC midnight skew)
    const localDate = format(now, 'yyyy-MM-dd', { timeZone });
    if (localDate < String(schedule.startDate).slice(0, 10) || localDate > String(schedule.endDate).slice(0, 10)) {
      return false;
    }

    const currentDay = format(now, 'EEE', { timeZone }); // 'Sun', 'Mon', ...
    const currentTime = format(now, 'HH:mm', { timeZone });

    for (const slot of schedule.timeSlots) {
      if (Array.isArray(slot?.days) && slot.days.includes(currentDay)) {
        if (currentTime >= slot.startTime && currentTime < slot.endTime) {
          return true;
        }
      }
    }
  } catch (e) {
    console.error('Error processing schedule time (fail-closed=' + failClosedOnError + '):', e);
    return failClosedOnError;
  }

  return false;
}

function ipMatchesRestrictionList(normalizedUserIp, restrictions) {
  const isUserIpv6 = normalizedUserIp.includes(':');
  for (const restriction of restrictions) {
    try {
      const normalizedRestriction = String(restriction || '').trim();
      if (!normalizedRestriction) continue;
      const isRestrictionIpv6 = normalizedRestriction.includes(':');

      if (normalizedRestriction.includes('/')) {
        if (isRestrictionIpv6 !== isUserIpv6) continue;
        if (isRestrictionIpv6) {
          const range6 = new Address6(normalizedRestriction);
          const userIp6 = new Address6(normalizedUserIp);
          if (userIp6.isInSubnet(range6)) return true;
        } else {
          const range = new Address4(normalizedRestriction);
          const userIp = new Address4(normalizedUserIp);
          if (userIp.isInSubnet(range)) return true;
        }
      } else {
        if (isRestrictionIpv6 && isUserIpv6) {
          const r6 = new Address6(normalizedRestriction);
          const u6 = new Address6(normalizedUserIp);
          if (r6.canonicalForm() === u6.canonicalForm()) return true;
        } else if (normalizedUserIp === normalizedRestriction) {
          return true;
        }
      }
    } catch (e) {
      console.error(`Invalid IP address or range format: ${restriction}`, e);
    }
  }
  return false;
}

export async function handleBeforeUserSignedInLogic(event, customDeps = {}) {
  console.log('--- checkipaddress function triggered (v2) ---');
  const currentDb = customDeps.db || db;
  const user = event?.data || {};
  const ipAddress = event?.ipAddress;
  console.log(`User: ${user.email}, IP Address: ${ipAddress}`);

  if (user.emailVerified !== true) {
    console.log(`Blocking sign-in for unverified account: ${user.email || user.uid || 'unknown'}`);
    throw new HttpsError(
      'permission-denied',
      'Please verify your email address before signing in.'
    );
  }

  if (!user.email) {
    throw new HttpsError('permission-denied', 'Account email is required to sign in.');
  }

  if (user.customClaims && (user.customClaims.role === 'teacher' || user.customClaims.role === 'admin')) {
    console.log(`Exiting: User is a ${user.customClaims.role}, skipping IP restrictions.`);
    return;
  }

  const classIdSet = new Set();
  const studentProfileRef = currentDb.collection('studentProfiles').doc(user.uid);
  const studentProfileSnap = await studentProfileRef.get();
  if (studentProfileSnap?.exists && Array.isArray(studentProfileSnap.data()?.classes)) {
    studentProfileSnap.data().classes.forEach((cid) => cid && classIdSet.add(cid));
  }

  // Fallback reconciliation if profile sync lagged behind class roster update
  if (classIdSet.size === 0 && typeof currentDb.collection('classes')?.where === 'function') {
    const cleanEmail = String(user.email).trim().toLowerCase();
    const rosterSnap = await currentDb.collection('classes').where('studentEmails', 'array-contains', cleanEmail).get();
    if (rosterSnap && !rosterSnap.empty && typeof rosterSnap.forEach === 'function') {
      rosterSnap.forEach((d) => classIdSet.add(d.id));
    }
  }

  if (classIdSet.size === 0) {
    console.log(`Exiting: User ${user.email} is not enrolled in any classes.`);
    return;
  }

  const classIds = Array.from(classIdSet);
  const classSnapshots = await Promise.all(classIds.map((id) => currentDb.collection('classes').doc(id).get()));
  const allDocs = classSnapshots.filter((snap) => snap?.exists);

  if (allDocs.length === 0) {
    console.log(`Exiting: User ${user.email} is enrolled in classes that may have been deleted.`);
    return;
  }

  // Collect active restricted classes independently (intersection, never union)
  const activeRestrictedClasses = [];
  allDocs.forEach((doc) => {
    const classData = doc.data() || {};
    const hasIpRestrictions = Array.isArray(classData.ipRestrictions) && classData.ipRestrictions.length > 0;
    if (hasIpRestrictions && isDuringScheduledTime(classData.schedule, true)) {
      activeRestrictedClasses.push({ id: doc.id, ipRestrictions: classData.ipRestrictions });
    }
  });

  if (activeRestrictedClasses.length === 0) {
    console.log('Exiting: No active IP restrictions found for this user at this time. Login allowed.');
    return;
  }

  // Fail closed: if student has an active IP-restricted class and client IP is missing, deny sign-in!
  const normalizedUserIp = String(ipAddress || '').trim();
  if (!normalizedUserIp) {
    console.warn(`Blocking login for ${user.email}: missing client IP during active IP-restricted class.`);
    throw new HttpsError(
      'permission-denied',
      'Login is only permitted from a verifiable school network during scheduled class times.'
    );
  }

  // User IP must satisfy EVERY concurrently active restricted class
  for (const activeClass of activeRestrictedClasses) {
    if (!ipMatchesRestrictionList(normalizedUserIp, activeClass.ipRestrictions)) {
      console.log(`Blocking login for ${user.email} from IP ${normalizedUserIp}. IP not allowed for class '${activeClass.id}'.`);
      throw new HttpsError(
        'permission-denied',
        'Login is only permitted from a school network during scheduled class times.'
      );
    }
  }

  console.log(`Login allowed for ${user.email} from IP ${normalizedUserIp}.`);
  return;
}

export const checkipaddress = beforeUserSignedIn({ region: FUNCTION_REGION, memory: '512MiB', cpu: 1 }, async (event) => {
  return handleBeforeUserSignedInLogic(event);
});
