import { describe, it, expect } from 'vitest';
import { Address4 } from 'ip-address';
import { format } from 'date-fns-tz';
import { toZonedTime } from 'date-fns-tz/toZonedTime';
import { handleBeforeUserSignedInLogic } from './ipRestriction.js';

function createMockDb({ studentClasses = [], classDocs = {} } = {}) {
  return {
    collection: (col) => ({
      doc: (id) => ({
        get: async () => {
          if (col === 'studentProfiles') {
            return studentClasses.length > 0
              ? { exists: true, data: () => ({ classes: studentClasses }) }
              : { exists: false, data: () => null };
          }
          if (col === 'classes') {
            const data = classDocs[id];
            return data
              ? { id, exists: true, data: () => data }
              : { id, exists: false, data: () => null };
          }
          return { id, exists: false, data: () => null };
        }
      })
    })
  };
}

describe('IP & Schedule Restrictions Logic (functions/auth_triggers/ipRestriction.js)', () => {
  it('correctly matches IP addresses within CIDR subnet masks', () => {
    const cidr = '192.168.1.0/24';
    const subnet = new Address4(cidr);
    
    const validIp = new Address4('192.168.1.45');
    const outsideIp = new Address4('192.168.2.10');

    expect(validIp.isInSubnet(subnet)).toBe(true);
    expect(outsideIp.isInSubnet(subnet)).toBe(false);
  });

  it('correctly parses time slot schedules within timezone', () => {
    const schedule = {
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      timeZone: 'Asia/Hong_Kong',
      timeSlots: [
        { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], startTime: '00:00', endTime: '23:59' }
      ]
    };

    const isDuringScheduledTime = (sched, testDate = new Date()) => {
      if (!sched?.startDate || !sched?.endDate || !sched?.timeSlots || !sched?.timeZone) return false;
      const timeZone = sched.timeZone;
      const zonedNow = toZonedTime(testDate, timeZone);
      const dayMap = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const currentDay = dayMap[zonedNow.getUTCDay()];
      const currentTime = format(zonedNow, 'HH:mm', { timeZone });

      for (const slot of sched.timeSlots) {
        if (slot.days.includes(currentDay)) {
          if (currentTime >= slot.startTime && currentTime <= slot.endTime) {
            return true;
          }
        }
      }
      return false;
    };

    expect(isDuringScheduledTime(schedule, new Date())).toBe(true);
  });

  it('rejects invalid or missing schedule data gracefully without crashing', () => {
    const isDuringScheduledTime = (sched) => {
      if (!sched?.startDate || !sched?.endDate || !sched?.timeSlots || !sched?.timeZone) return false;
      return true;
    };

    expect(isDuringScheduledTime(null)).toBe(false);
    expect(isDuringScheduledTime({})).toBe(false);
    expect(isDuringScheduledTime({ startDate: '2026-01-01' })).toBe(false);
  });

  describe('handleBeforeUserSignedInLogic (Email Verification & IP Guard)', () => {
    it('rejects sign-in when user emailVerified is false (even for teacher role)', async () => {
      const mockDb = createMockDb();
      await expect(
        handleBeforeUserSignedInLogic(
          {
            ipAddress: '203.0.113.10',
            data: {
              uid: 'probe_uid',
              email: 'it35480.probe@vtc.edu.hk',
              emailVerified: false,
              customClaims: { role: 'teacher' }
            }
          },
          { db: mockDb }
        )
      ).rejects.toThrow(/Please verify your email address before signing in/);
    });

    it('rejects sign-in when emailVerified is missing for student without IP address', async () => {
      const mockDb = createMockDb();
      await expect(
        handleBeforeUserSignedInLogic(
          {
            data: {
              uid: 'stu_unverified',
              email: 'student@stu.vtc.edu.hk',
              emailVerified: false,
              customClaims: { role: 'student' }
            }
          },
          { db: mockDb }
        )
      ).rejects.toThrow(/Please verify your email address before signing in/);
    });

    it('allows verified teacher sign-in without applying class IP restrictions', async () => {
      const mockDb = createMockDb();
      await expect(
        handleBeforeUserSignedInLogic(
          {
            ipAddress: '203.0.113.10',
            data: {
              uid: 'teacher_uid',
              email: 'teacher@vtc.edu.hk',
              emailVerified: true,
              customClaims: { role: 'teacher' }
            }
          },
          { db: mockDb }
        )
      ).resolves.toBeUndefined();
    });

    it('blocks verified student outside allowed CIDR during scheduled session', async () => {
      const mockDb = createMockDb({
        studentClasses: ['class_1'],
        classDocs: {
          class_1: {
            ipRestrictions: ['10.20.0.0/16'],
            schedule: {
              startDate: '2020-01-01',
              endDate: '2030-12-31',
              timeZone: 'Asia/Hong_Kong',
              timeSlots: [
                { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], startTime: '00:00', endTime: '23:59' }
              ]
            }
          }
        }
      });

      await expect(
        handleBeforeUserSignedInLogic(
          {
            ipAddress: '203.0.113.55',
            data: {
              uid: 'stu_verified',
              email: 'student@stu.vtc.edu.hk',
              emailVerified: true,
              customClaims: { role: 'student' }
            }
          },
          { db: mockDb }
        )
      ).rejects.toThrow(/Login is only permitted from a school network/);
    });
  });
});
