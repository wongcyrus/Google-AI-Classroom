import { beforeUserSignedIn } from 'firebase-functions/v2/identity';
import { HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { Address4, Address6 } from 'ip-address';
import { format } from 'date-fns-tz';
import { toZonedTime } from 'date-fns-tz/toZonedTime';
import './firebase.js'; // Ensure firebase is initialized
import { FUNCTION_REGION } from './config.js';

const db = getFirestore();

/**
 * Checks if a login attempt is happening during a class's scheduled time.
 * @param {object} schedule The class schedule object from Firestore.
 * @returns {boolean} True if the current time is within a scheduled slot.
 */
function isDuringScheduledTime(schedule) {
  if (!schedule || !schedule.startDate || !schedule.endDate || !schedule.timeSlots || !schedule.timeZone) {
    return false;
  }

  try {
    const timeZone = schedule.timeZone;
    const now = new Date(); // Current time in UTC

    // Get current time details in the class's timezone
    const zonedNow = toZonedTime(now, timeZone);

    const startDate = new Date(schedule.startDate);
    const endDate = new Date(schedule.endDate);
    endDate.setUTCHours(23, 59, 59, 999); // Compare dates in UTC

    if (now < startDate || now > endDate) {
      return false; // Not within the date range of the class
    }

    const dayMap = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const currentDay = dayMap[zonedNow.getUTCDay()];
    const currentTime = format(zonedNow, 'HH:mm', { timeZone });

    for (const slot of schedule.timeSlots) {
      if (slot.days.includes(currentDay)) {
        if (currentTime >= slot.startTime && currentTime < slot.endTime) {
          return true; // We are in a scheduled slot
        }
      }
    }
  } catch (e) {
    console.error('Error processing schedule time:', e);
    return false; // Fail safe: if time zone is invalid, don't block
  }

  return false; // Not in any scheduled time slot for the current day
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

  if (!user.email || !ipAddress) {
    console.log('Exiting: Missing user email or IP address.');
    return;
  }

  if (user.customClaims && (user.customClaims.role === 'teacher' || user.customClaims.role === 'admin')) {
    console.log(`Exiting: User is a ${user.customClaims.role}, skipping IP restrictions.`);
    return;
  }

  const studentProfileRef = currentDb.collection('studentProfiles').doc(user.uid);
  const studentProfileSnap = await studentProfileRef.get();

  if (!studentProfileSnap.exists || !studentProfileSnap.data().classes || studentProfileSnap.data().classes.length === 0) {
    console.log(`Exiting: User ${user.email} is not enrolled in any classes.`);
    return;
  }

  const classIds = studentProfileSnap.data().classes;
  const classPromises = classIds.map(id => currentDb.collection('classes').doc(id).get());
  const classSnapshots = await Promise.all(classPromises);

  const allDocs = classSnapshots.filter(snap => snap.exists);

  if (allDocs.length === 0) {
    console.log(`Exiting: User ${user.email} is enrolled in classes that may have been deleted.`);
    return;
  }

  console.log(`User ${user.email} is in ${allDocs.length} class(es). Checking for active IP restrictions...`);

  let allRestrictions = [];
  let restrictionsFound = false;

  allDocs.forEach(doc => {
    const classData = doc.data();
    // Only consider restrictions if the login is during a scheduled time
    if (isDuringScheduledTime(classData.schedule)) {
      console.log(`Class '${doc.id}' is currently in a scheduled session.`);
      if (classData.ipRestrictions && classData.ipRestrictions.length > 0) {
        console.log(`Found ${classData.ipRestrictions.length} IP restrictions for class '${doc.id}'.`);
        restrictionsFound = true;
        allRestrictions = allRestrictions.concat(classData.ipRestrictions);
      } else {
        console.log(`No IP restrictions for active class '${doc.id}'.`);
      }
    }
  });

  if (!restrictionsFound) {
    // No active restrictions at this time, so allow login.
    console.log('Exiting: No active IP restrictions found for this user at this time. Login allowed.');
    return;
  }

  const uniqueRestrictions = [...new Set(allRestrictions)];
  console.log(`Consolidated unique IP restrictions: ${uniqueRestrictions.join(', ')}`);

  const normalizedUserIp = String(ipAddress || '').trim();
  const isUserIpv6 = normalizedUserIp.includes(':');
  let ipAllowed = false;
  for (const restriction of uniqueRestrictions) {
    try {
      const normalizedRestriction = String(restriction || '').trim();
      if (!normalizedRestriction) continue;
      const isRestrictionIpv6 = normalizedRestriction.includes(':');

      if (normalizedRestriction.includes('/')) { // CIDR range
        if (isRestrictionIpv6 !== isUserIpv6) continue;
        if (isRestrictionIpv6) {
          const range6 = new Address6(normalizedRestriction);
          const userIp6 = new Address6(normalizedUserIp);
          if (userIp6.isInSubnet(range6)) {
            ipAllowed = true;
            break;
          }
        } else {
          const range = new Address4(normalizedRestriction);
          const userIp = new Address4(normalizedUserIp);
          if (userIp.isInSubnet(range)) {
            ipAllowed = true;
            break;
          }
        }
      } else { // Single IP
        if (isRestrictionIpv6 && isUserIpv6) {
          const r6 = new Address6(normalizedRestriction);
          const u6 = new Address6(normalizedUserIp);
          if (r6.canonicalForm() === u6.canonicalForm()) {
            ipAllowed = true;
            break;
          }
        } else if (normalizedUserIp === normalizedRestriction) {
          ipAllowed = true;
          break;
        }
      }
    } catch (e) {
      console.error(`Invalid IP address or range format: ${restriction}`, e);
    }
  }

  if (!ipAllowed) {
    console.log(`Blocking login for ${user.email} from IP ${ipAddress}. IP not in allowed list.`);
    throw new HttpsError(
      'permission-denied',
      'Login is only permitted from a school network during scheduled class times.'
    );
  }

  console.log(`Login allowed for ${user.email} from IP ${ipAddress}.`);
  return;
}

export const checkipaddress = beforeUserSignedIn({ region: FUNCTION_REGION, memory: '512MiB', cpu: 1 }, async (event) => {
  return handleBeforeUserSignedInLogic(event);
});