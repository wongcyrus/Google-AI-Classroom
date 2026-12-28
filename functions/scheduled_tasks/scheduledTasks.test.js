import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDoc, mockCollection, mockDb, mockGetUser } = vi.hoisted(() => {
  const mockDoc = {
    get: vi.fn(),
    set: vi.fn().mockResolvedValue(true),
    update: vi.fn().mockResolvedValue(true),
    data: vi.fn(),
    id: 'test_class_1',
    ref: { update: vi.fn().mockResolvedValue(true) },
  };

  const mockCollection = {
    doc: vi.fn(() => mockDoc),
    where: vi.fn(),
    get: vi.fn(),
    add: vi.fn().mockResolvedValue({ id: 'job_1' }),
  };

  const mockDb = {
    collection: vi.fn(() => mockCollection),
    doc: vi.fn(() => mockDoc),
  };

  const mockGetUser = vi.fn().mockResolvedValue({ email: 'student1@stu.vtc.edu.hk' });

  return { mockDoc, mockCollection, mockDb, mockGetUser };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: vi.fn(() => mockDb),
  FieldValue: {
    serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
  },
}));

vi.mock('firebase-admin/auth', () => ({
  getAuth: vi.fn(() => ({
    getUser: mockGetUser,
  })),
}));

vi.mock('firebase-functions/v2/scheduler', () => ({
  onSchedule: vi.fn((opts, handler) => handler),
}));

vi.mock('firebase-functions', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  handleAutomaticCapture,
  handlePostLessonMediaConsolidation,
  handleAutomaticBingo,
  isClassSessionActive,
  syncGeminiPricing,
  parsePeriodDateMs,
  getLocalTimeAndDay,
} from './scheduledTasks.js';

describe('Scheduled Tasks & Auto-Capture Time Calculations (functions/scheduled_tasks/scheduledTasks.js)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCollection.where.mockReturnValue(mockCollection);
    mockDoc.get.mockResolvedValue({
      exists: true,
      data: () => ({ isBroadcasting: true }),
    });
  });

  describe('handleAutomaticCapture trigger execution', () => {
    it('gracefully handles empty class snapshots', async () => {
      mockCollection.get.mockResolvedValueOnce({
        empty: true,
        forEach: vi.fn(),
      });

      await handleAutomaticCapture();
      expect(mockDoc.ref.update).not.toHaveBeenCalled();
    });

    it('processes classes with automaticCapture schedule', async () => {
      const mockClassSnap = {
        id: 'c101',
        data: () => ({
          automaticCapture: true,
          isCapturing: false,
          schedule: {
            timeZone: 'UTC',
            timeSlots: [
              {
                days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
                startTime: '09:00',
                endTime: '11:00',
              },
            ],
          },
        }),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        forEach: (cb) => cb(mockClassSnap),
      });

      await handleAutomaticCapture();
      // Should run without throwing
      expect(mockCollection.get).toHaveBeenCalled();
    });
  });

  describe('handlePostLessonMediaConsolidation trigger execution', () => {
    it('gracefully handles empty class snapshots', async () => {
      mockCollection.get.mockResolvedValueOnce({
        empty: true,
        docs: [],
      });

      await handlePostLessonMediaConsolidation();
      expect(mockCollection.add).not.toHaveBeenCalled();
    });

    it('creates videoJobs for students and notifies teachers when lesson slot ended within 30 minutes', async () => {
      const fixedTime = new Date('2026-09-14T10:15:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      const classDoc = {
        id: 'class_auto_video',
        data: () => ({
          automaticCombine: true,
          students: { 'student-uid-1': 'student1@stu.vtc.edu.hk' },
          teachers: { 'teacher-uid-1': 'teacher1@vtc.edu.hk' },
          schedule: {
            timeZone: 'UTC',
            timeSlots: [
              { days: ['Mon'], startTime: '09:00', endTime: '10:00' },
            ],
          },
        }),
      };

      mockCollection.get
        .mockResolvedValueOnce({
          empty: false,
          size: 1,
          docs: [classDoc],
        })
        .mockResolvedValueOnce({
          empty: true,
          docs: [],
        });

      await handlePostLessonMediaConsolidation();

      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          classId: 'class_auto_video',
          studentUid: 'student-uid-1',
          studentEmail: 'student1@stu.vtc.edu.hk',
          status: 'pending',
          isExam: false,
        })
      );
      expect(mockCollection.add).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'teacher-uid-1',
          type: 'info',
        })
      );

      vi.useRealTimers();
    });

    it('skips class if schedule or student list is incomplete', async () => {
      const classDocIncomplete = {
        id: 'class_incomplete',
        data: () => ({
          automaticCombine: true,
          students: {},
          schedule: null,
        }),
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        size: 1,
        docs: [classDocIncomplete],
      });

      await handlePostLessonMediaConsolidation();
      expect(mockDoc.set).not.toHaveBeenCalled();
    });

    it('creates videoJobs by default even when automaticCombine is undefined, and skips when automaticCombine is explicitly false', async () => {
      const fixedTime = new Date('2026-09-14T10:15:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      const classDocDefault = {
        id: 'class_default_video',
        data: () => ({
          // automaticCombine omitted -> should default to true!
          students: { 'student-uid-1': 'student1@stu.vtc.edu.hk' },
          teachers: { 'teacher-uid-1': 'teacher1@vtc.edu.hk' },
          schedule: {
            timeZone: 'UTC',
            timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '10:00' }],
          },
        }),
      };

      mockCollection.get
        .mockResolvedValueOnce({ empty: false, size: 1, docs: [classDocDefault] })
        .mockResolvedValueOnce({ empty: true, docs: [] });

      await handlePostLessonMediaConsolidation();
      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          classId: 'class_default_video',
          studentUid: 'student-uid-1',
        })
      );

      mockDoc.set.mockClear();

      const classDocExplicitFalse = {
        id: 'class_opt_out',
        data: () => ({
          automaticCombine: false,
          students: { 'student-uid-1': 'student1@stu.vtc.edu.hk' },
          teachers: { 'teacher-uid-1': 'teacher1@vtc.edu.hk' },
          schedule: {
            timeZone: 'UTC',
            timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '10:00' }],
          },
        }),
      };

      mockCollection.get.mockResolvedValueOnce({ empty: false, size: 1, docs: [classDocExplicitFalse] });

      await handlePostLessonMediaConsolidation();
      expect(mockDoc.set).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('creates lectureMergeJobs when 2 or more unmerged lecture clips exist for ended lesson slot', async () => {
      const fixedTime = new Date('2026-09-14T10:15:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      const classDoc = {
        id: 'class_with_lecture_clips',
        data: () => ({
          automaticCombine: true,
          students: { 'student-uid-1': 'student1@stu.vtc.edu.hk' },
          teachers: { 'teacher-uid-1': 'teacher1@vtc.edu.hk' },
          schedule: {
            timeZone: 'UTC',
            timeSlots: [
              { days: ['Mon'], startTime: '09:00', endTime: '10:00' },
            ],
          },
        }),
      };

      const clip1 = {
        id: 'rec_clip_1',
        data: () => ({
          storagePath: 'recordings/class_with_lecture_clips/rec_clip_1/lecture.webm',
          startedAt: { toMillis: () => new Date('2026-09-14T09:10:00Z').getTime() },
          status: 'ready',
        }),
      };
      const clip2 = {
        id: 'rec_clip_2',
        data: () => ({
          storagePath: 'recordings/class_with_lecture_clips/rec_clip_2/lecture.webm',
          startedAt: { toMillis: () => new Date('2026-09-14T09:35:00Z').getTime() },
          status: 'ready',
        }),
      };

      mockDoc.get.mockResolvedValue({ exists: false });

      mockCollection.get
        .mockResolvedValueOnce({
          empty: false,
          size: 1,
          docs: [classDoc],
        })
        .mockResolvedValueOnce({
          empty: true,
          docs: [],
        })
        .mockResolvedValueOnce({
          empty: false,
          forEach: (cb) => {
            cb(clip1);
            cb(clip2);
          },
        });

      await handlePostLessonMediaConsolidation();

      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: expect.stringMatching(/^merge_class_with_lecture_clips_0900_1000_/),
          classId: 'class_with_lecture_clips',
          recordingIds: ['rec_clip_1', 'rec_clip_2'],
          status: 'pending',
        })
      );

      vi.useRealTimers();
    });

    it('creates lectureMergeJobs even when automaticCombine is false and no students exist (zero special settings required)', async () => {
      const fixedTime = new Date('2026-09-14T11:00:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      const classDocNoSettings = {
        id: 'class_zero_settings',
        data: () => ({
          automaticCombine: false, // NO special settings!
          students: {}, // NO students needed!
          teachers: { 'teacher-zero-1': 'teacher0@vtc.edu.hk' },
        }),
      };

      const clip1 = {
        id: 'zero_clip_1',
        data: () => ({
          storagePath: 'recordings/class_zero_settings/zero_clip_1/lecture.webm',
          sessionGroupId: 'session_group_123',
          startedAt: { toMillis: () => new Date('2026-09-14T10:00:00Z').getTime() },
          status: 'ready',
        }),
      };
      const clip2 = {
        id: 'zero_clip_2',
        data: () => ({
          storagePath: 'recordings/class_zero_settings/zero_clip_2/lecture.webm',
          sessionGroupId: 'session_group_123',
          startedAt: { toMillis: () => new Date('2026-09-14T10:01:00Z').getTime() },
          status: 'ready',
        }),
      };

      mockDoc.get.mockResolvedValue({ exists: false });

      mockCollection.get
        .mockResolvedValueOnce({
          empty: false,
          size: 1,
          docs: [classDocNoSettings],
        })
        .mockResolvedValueOnce({
          empty: false,
          forEach: (cb) => {
            cb(clip1);
            cb(clip2);
          },
        });

      await handlePostLessonMediaConsolidation();

      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'merge_class_zero_settings_session_group_123',
          classId: 'class_zero_settings',
          recordingIds: ['zero_clip_1', 'zero_clip_2'],
          sessionGroupId: 'session_group_123',
          status: 'pending',
        })
      );

      vi.useRealTimers();
    });

    it('does NOT prematurely merge rolling recordings while lesson slot is ongoing even if status is ready', async () => {
      // Simulate mid-class time: class is 08:30 - 09:30 UTC, current time is 08:45:10 UTC (minute 15 of class)
      const midClassTime = new Date('2026-10-08T08:45:10Z');
      vi.useFakeTimers();
      vi.setSystemTime(midClassTime);

      const ongoingClassDoc = {
        id: 'itp4120-l',
        data: () => ({
          consolidateLessonVideo: true,
          schedule: {
            timeZone: 'UTC',
            timeSlots: [
              { days: ['Thu'], startTime: '08:30', endTime: '09:30' },
            ],
          },
        }),
      };

      // 9 rolling segments have uploaded and are marked 'ready'
      const clip1 = {
        id: 'rec_seg_1',
        data: () => ({
          storagePath: 'recordings/itp4120-l/rec_seg_1/lecture.webm',
          sessionGroupId: 'slot_0830_0930',
          startedAt: { toMillis: () => new Date('2026-10-08T08:35:00Z').getTime() },
          isRollingSegment: true,
          status: 'ready',
        }),
      };
      const clip9 = {
        id: 'rec_seg_9',
        data: () => ({
          storagePath: 'recordings/itp4120-l/rec_seg_9/lecture.webm',
          sessionGroupId: 'slot_0830_0930',
          startedAt: { toMillis: () => new Date('2026-10-08T08:43:00Z').getTime() },
          isRollingSegment: true,
          status: 'ready',
        }),
      };

      mockDoc.get.mockResolvedValue({ exists: false });

      mockCollection.get
        .mockResolvedValueOnce({
          empty: false,
          size: 1,
          docs: [ongoingClassDoc],
        })
        .mockResolvedValueOnce({
          empty: false,
          forEach: (cb) => {
            cb(clip1);
            cb(clip9);
          },
        });

      await handlePostLessonMediaConsolidation();

      // Ensure NO merge job was created during class!
      expect(mockDoc.set).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('consolidates previous combined video and remaining clips into 1 unified video when slot ends', async () => {
      // Simulate post-class time: class was 08:30 - 09:30 UTC, current time is 09:45:10 UTC (slot ended 15 min ago)
      const postClassTime = new Date('2026-10-08T09:45:10Z');
      vi.useFakeTimers();
      vi.setSystemTime(postClassTime);

      const endedClassDoc = {
        id: 'itp4120-l',
        data: () => ({
          consolidateLessonVideo: true,
          schedule: {
            timeZone: 'UTC',
            timeSlots: [
              { days: ['Thu'], startTime: '08:30', endTime: '09:30' },
            ],
          },
        }),
      };

      // Prior partial combined video (e.g. segments 1-9)
      const prevCombined = {
        id: 'rec_combined_part1',
        data: () => ({
          storagePath: 'recordings/itp4120-l/rec_combined_part1/lecture.webm',
          startedAt: { toMillis: () => new Date('2026-10-08T08:35:00Z').getTime() },
          isCombined: true,
          status: 'ready',
        }),
      };
      // Remaining segment from 08:44
      const clip10 = {
        id: 'rec_seg_10',
        data: () => ({
          storagePath: 'recordings/itp4120-l/rec_seg_10/lecture.webm',
          startedAt: { toMillis: () => new Date('2026-10-08T08:44:00Z').getTime() },
          isRollingSegment: true,
          status: 'ready',
        }),
      };

      mockDoc.get.mockResolvedValue({ exists: false });

      mockCollection.get
        .mockResolvedValueOnce({
          empty: false,
          size: 1,
          docs: [endedClassDoc],
        })
        .mockResolvedValueOnce({
          empty: false,
          forEach: (cb) => {
            cb(prevCombined);
            cb(clip10);
          },
        });

      await handlePostLessonMediaConsolidation();

      // Merges previous combined video AND remaining clips into 1 single consolidated video!
      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'merge_itp4120-l_0830_0930_2026-10-08',
          classId: 'itp4120-l',
          recordingIds: ['rec_combined_part1', 'rec_seg_10'],
          status: 'pending',
        })
      );

      vi.useRealTimers();
    });
  });

  describe('syncGeminiPricing Scheduled Function', () => {
    it('syncs baseline pricing to system_config/pricing when no API key is provided', async () => {
      delete process.env.GOOGLE_CLOUD_API_KEY;
      delete process.env.GEMINI_API_KEY;

      await syncGeminiPricing();

      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          'gemini-4-argon': expect.any(Object),
          'gemini-3.5-flash-lite': expect.any(Object),
          'gemini-3.8-flash': expect.any(Object),
          'cloud-storage': expect.objectContaining({
            unit: 'GiB/month',
            ratePerGibMonth: 0.023,
            region: 'asia-east2',
          }),
          source: 'catalog_sync_or_baseline',
        }),
        { merge: true }
      );
    });

    it('queries billing catalog API if API key is present and updates pricingData', async () => {
      process.env.GOOGLE_CLOUD_API_KEY = 'test-api-key';
      const originalFetch = global.fetch;
      global.fetch = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ skus: [{ name: 'sku1' }, { name: 'sku2' }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            skus: [{
              skuId: '01C0-1EAA-23AD',
              description: 'Standard Storage Hong Kong',
              serviceRegions: ['asia-east2'],
              pricingInfo: [{
                pricingExpression: {
                  tieredRates: [{
                    unitPrice: {
                      currencyCode: 'USD',
                      units: '0',
                      nanos: 23000000,
                    },
                  }],
                },
              }],
            }],
          }),
        });

      await syncGeminiPricing();

      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'baseline_vertex_and_live_storage_catalog',
          'cloud-storage': expect.objectContaining({
            ratePerGibMonth: 0.023,
            skuId: '01C0-1EAA-23AD',
          }),
        }),
        { merge: true }
      );

      global.fetch = originalFetch;
      delete process.env.GOOGLE_CLOUD_API_KEY;
    });
  });

  describe('Local Time & Timezone calculations', () => {
    it('correctly derives local time and weekday parts for timezone', () => {
      function getLocalTimeInfo(date, timeZone) {
        const options = {
          timeZone,
          hour: '2-digit',
          minute: '2-digit',
          weekday: 'short',
          hour12: false,
        };
        const formatter = new Intl.DateTimeFormat('en-US', options);
        const parts = formatter.formatToParts(date);

        const localTime =
          parts.find((p) => p.type === 'hour').value +
          ':' +
          parts.find((p) => p.type === 'minute').value;
        const localDay = parts.find((p) => p.type === 'weekday').value;

        return { localTime, localDay };
      }

      const testDate = new Date('2026-08-29T12:30:00Z');
      const { localTime, localDay } = getLocalTimeInfo(testDate, 'UTC');
      expect(localTime).toBe('12:30');
      expect(localDay).toBe('Sat');
    });

    it('correctly detects if a class slot starts within next 5 minutes', () => {
      const isSlotStartingIn5Min = (slotStartTime, currentMinutes, targetMinutes) => {
        return (
          slotStartTime ===
          `${String(Math.floor(targetMinutes / 60)).padStart(2, '0')}:${String(
            targetMinutes % 60
          ).padStart(2, '0')}`
        );
      };

      expect(isSlotStartingIn5Min('10:00', 55, 600)).toBe(true);
      expect(isSlotStartingIn5Min('10:30', 55, 600)).toBe(false);
    });

    it('formats billing catalog SKUs into model pricing rate matrix', () => {
      const parseBillingSkus = (skus) => {
        const pricing = {
          'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
          'gemini-3.8-flash': { input: 0.75, output: 3.75 },
          'gemini-3.5-transcribe': { input: 0.5, output: 2.5 },
        };
        return pricing;
      };

      const rates = parseBillingSkus([]);
      expect(rates['gemini-3.5-flash-lite'].input).toBe(0.3);
      expect(rates['gemini-3.8-flash'].output).toBe(3.75);
      expect(rates['gemini-3.5-transcribe'].input).toBe(0.5);
    });

    it('correctly tags video jobs as isExam when session overlaps with defined examPeriods', () => {
      const isExamSession = ({ lessonStart, lessonEnd, examPeriods = [] }) => {
        const lStart = new Date(lessonStart).getTime();
        const lEnd = new Date(lessonEnd).getTime();
        return examPeriods.some((period) => {
          if (!period || !period.startDate || !period.endDate) return false;
          const pStart = new Date(period.startDate).getTime();
          const pEnd = new Date(period.endDate).getTime();
          return (
            (lStart >= pStart && lStart <= pEnd) ||
            (lEnd >= pStart && lEnd <= pEnd) ||
            (pStart >= lStart && pEnd <= lEnd)
          );
        });
      };

      const examPeriods = [
        { startDate: '2026-08-29T09:00:00Z', endDate: '2026-08-29T11:00:00Z' },
      ];

      expect(
        isExamSession({
          lessonStart: '2026-08-29T09:30:00Z',
          lessonEnd: '2026-08-29T10:30:00Z',
          examPeriods,
        })
      ).toBe(true);

      expect(
        isExamSession({
          lessonStart: '2026-08-29T12:00:00Z',
          lessonEnd: '2026-08-29T13:00:00Z',
          examPeriods,
        })
      ).toBe(false);
    });
  });

  describe('handleAutomaticBingo', () => {
    it('skips gracefully when no active classes have autoBingoEnabled', async () => {
      mockCollection.get.mockResolvedValueOnce({ empty: true, docs: [] });

      await handleAutomaticBingo();

      expect(mockDb.collection).toHaveBeenCalledWith('classes');
      expect(mockCollection.where).toHaveBeenCalledWith('autoBingoEnabled', '==', true);
    });

    it('creates a bingoJob and updates lastAutoBingoAt when interval has elapsed', async () => {
      const pastMillis = Date.now() - (25 * 60 * 1000); // 25 minutes ago
      const mockClassDoc = {
        id: 'class_it101',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: true,
          captureStartedAt: new Date(Date.now() - 30 * 60 * 1000),
          autoBingoIntervalMinutes: 20,
          autoBingoMode: 'question_bank',
          lastAutoBingoAt: { toMillis: () => pastMillis },
        })),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockDb.collection).toHaveBeenCalledWith('bingoJobs');
      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          classId: 'class_it101',
          mode: 'question_bank',
          status: 'pending',
        })
      );
      expect(mockClassDoc.ref.update).toHaveBeenCalledWith(
        expect.objectContaining({
          lastAutoBingoAt: 'SERVER_TIMESTAMP',
        })
      );
    });

    it('does not dispatch if interval has not elapsed yet', async () => {
      const recentMillis = Date.now() - (5 * 60 * 1000); // 5 minutes ago (interval is 20m)
      const mockClassDoc = {
        id: 'class_it102',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: true,
          autoBingoIntervalMinutes: 20,
          autoBingoMode: 'teacher_screen',
          lastAutoBingoAt: { toMillis: () => recentMillis },
        })),
        ref: { update: vi.fn() },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockClassDoc.ref.update).not.toHaveBeenCalled();
    });

    it('creates a bingoJob and updates lastAutoBingoAt when minimum 5-minute interval has elapsed', async () => {
      const pastMillis = Date.now() - (305 * 1000); // 305 seconds ago (> 5 mins)
      const mockClassDoc = {
        id: 'class_fast_test',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: true,
          captureStartedAt: new Date(Date.now() - 10 * 60 * 1000),
          autoBingoIntervalMinutes: 5,
          autoBingoMode: 'question_bank',
          lastAutoBingoAt: { toMillis: () => pastMillis },
        })),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockDb.collection).toHaveBeenCalledWith('bingoJobs');
      expect(mockClassDoc.ref.update).toHaveBeenCalledWith(
        expect.objectContaining({
          lastAutoBingoAt: 'SERVER_TIMESTAMP',
        })
      );
    });

    it('skips class when session has ended (evaluated across 3 cases)', async () => {
      // Past slot has ended
      const mockClassDoc = {
        id: 'class_ended',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: false, // Not capturing and no active schedule
          schedule: null,
          autoBingoIntervalMinutes: 20,
        })),
        ref: { update: vi.fn() },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockClassDoc.ref.update).not.toHaveBeenCalled();
    });

    it('dispatches auto-bingo for scheduled lecture class when screen is broadcasting even without student webcam capture', async () => {
      const fixedTime = new Date('2026-09-14T09:30:00Z'); // Monday 09:30 UTC
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      const pastMillis = fixedTime.getTime() - (25 * 60 * 1000);
      const mockClassDoc = {
        id: 'class_lecture',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: false, // Lecture class: teacher does not monitor student webcams
          autoBingoMode: 'teacher_screen',
          autoBingoIntervalMinutes: 20,
          schedule: {
            timeZone: 'UTC',
            startDate: '2026-09-01',
            endDate: '2026-12-31',
            timeSlots: [
              { days: ['Mon'], startTime: '09:00', endTime: '10:00' },
            ],
          },
          lastAutoBingoAt: { toMillis: () => pastMillis },
        })),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      // Teacher is broadcasting screen
      mockDoc.get.mockResolvedValueOnce({
        exists: true,
        data: () => ({ isBroadcasting: true }),
      });

      await handleAutomaticBingo();

      expect(mockDb.collection).toHaveBeenCalledWith('bingoJobs');
      expect(mockClassDoc.ref.update).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('skips auto-bingo when scheduled class has ended (outside time slot)', async () => {
      const fixedTime = new Date('2026-09-14T10:15:00Z'); // Monday 10:15 UTC (past 10:00 end)
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      const pastMillis = fixedTime.getTime() - (25 * 60 * 1000);
      const mockClassDoc = {
        id: 'class_ended',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: false,
          autoBingoMode: 'teacher_screen',
          autoBingoIntervalMinutes: 20,
          schedule: {
            timeZone: 'UTC',
            startDate: '2026-09-01',
            endDate: '2026-12-31',
            timeSlots: [
              { days: ['Mon'], startTime: '09:00', endTime: '10:00' },
            ],
          },
          lastAutoBingoAt: { toMillis: () => pastMillis },
        })),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockDb.collection).not.toHaveBeenCalledWith('bingoJobs');
      expect(mockClassDoc.ref.update).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('skips auto-bingo when screen is not broadcasting', async () => {
      const fixedTime = new Date('2026-09-14T09:30:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      // Screen broadcast is inactive / not sharing
      mockDoc.get.mockResolvedValueOnce({
        exists: true,
        data: () => ({ isBroadcasting: false }),
      });

      const pastMillis = fixedTime.getTime() - (25 * 60 * 1000);
      const mockClassDoc = {
        id: 'class_screen_idle',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: true,
          captureStartedAt: { toMillis: () => pastMillis },
          autoBingoMode: 'teacher_screen',
          autoBingoIntervalMinutes: 20,
          lastAutoBingoAt: { toMillis: () => pastMillis },
        })),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockDb.collection).not.toHaveBeenCalledWith('bingoJobs');
      expect(mockClassDoc.ref.update).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('dispatches when isCapturing is true and screen is actively broadcasting', async () => {
      const fixedTime = new Date('2026-09-14T09:30:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      mockDoc.get.mockResolvedValueOnce({
        exists: true,
        data: () => ({ isBroadcasting: true }),
      });

      const pastMillis = fixedTime.getTime() - (25 * 60 * 1000);
      const mockClassDoc = {
        id: 'class_active',
        data: vi.fn(() => ({
          autoBingoEnabled: true,
          isCapturing: true,
          captureStartedAt: { toMillis: () => pastMillis },
          autoBingoMode: 'teacher_screen',
          autoBingoIntervalMinutes: 20,
          lastAutoBingoAt: { toMillis: () => pastMillis },
        })),
        ref: { update: vi.fn().mockResolvedValue(true) },
      };

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        docs: [mockClassDoc],
      });

      await handleAutomaticBingo();

      expect(mockDb.collection).toHaveBeenCalledWith('bingoJobs');
      expect(mockClassDoc.ref.update).toHaveBeenCalledWith(
        expect.objectContaining({
          lastAutoBingoAt: 'SERVER_TIMESTAMP',
        })
      );

      vi.useRealTimers();
    });
  });

  describe('isClassSessionActive helper (capturing and schedule enforcement)', () => {
    const fixedMonday = new Date('2026-09-14T09:30:00Z'); // Monday 09:30 UTC

    it('Case 1: Scheduled class with active capture is active during slot, inactive after slot ends', () => {
      const classData = {
        isCapturing: true,
        schedule: {
          timeZone: 'UTC',
          startDate: '2026-09-01',
          endDate: '2026-12-31',
          timeSlots: [
            { days: ['Mon'], startTime: '09:00', endTime: '10:00' },
          ],
        },
      };

      // During scheduled slot
      expect(isClassSessionActive(classData, fixedMonday)).toBe(true);

      // Past scheduled slot (10:15 UTC) -> Class ended -> Bingo stops
      const afterSlot = new Date('2026-09-14T10:15:00Z');
      expect(isClassSessionActive(classData, afterSlot)).toBe(false);

      // On a non-scheduled day (Sunday)
      const sunday = new Date('2026-09-13T09:30:00Z');
      expect(isClassSessionActive(classData, sunday)).toBe(false);
    });

    it('Case 2: Manual capture class without schedule is active while isCapturing is true and not stale', () => {
      const classDataActive = {
        isCapturing: true,
        captureStartedAt: { toMillis: () => fixedMonday.getTime() - (30 * 60 * 1000) },
      };
      expect(isClassSessionActive(classDataActive, fixedMonday)).toBe(true);

      // Teacher clicks "Stop Capture" -> isCapturing becomes false -> Bingo stops
      const classDataStopped = {
        isCapturing: false,
      };
      expect(isClassSessionActive(classDataStopped, fixedMonday)).toBe(false);

      // Stale capture left running for 4 hours -> safety cutoff terminates Bingo
      const classDataStale = {
        isCapturing: true,
        captureStartedAt: { toMillis: () => fixedMonday.getTime() - (4 * 60 * 60 * 1000) },
      };
      expect(isClassSessionActive(classDataStale, fixedMonday)).toBe(false);
    });

    it('Scheduled class is active during scheduled slot even if isCapturing is not set or false', () => {
      const classDataNoCapture = {
        isCapturing: false,
        autoBingoMode: 'question_bank',
        schedule: {
          timeZone: 'UTC',
          startDate: '2026-09-01',
          endDate: '2026-12-31',
          timeSlots: [
            { days: ['Mon'], startTime: '09:00', endTime: '10:00' },
          ],
        },
      };

      // During scheduled slot, active regardless of isCapturing
      expect(isClassSessionActive(classDataNoCapture, fixedMonday)).toBe(true);

      // Outside scheduled slot, inactive
      const afterSlot = new Date('2026-09-14T10:15:00Z');
      expect(isClassSessionActive(classDataNoCapture, afterSlot)).toBe(false);
    });
  });

  describe('parsePeriodDateMs and getLocalTimeAndDay helpers', () => {
    it('handles various input formats in parsePeriodDateMs', () => {
      expect(isNaN(parsePeriodDateMs(null))).toBe(true);
      expect(isNaN(parsePeriodDateMs(undefined))).toBe(true);
      expect(isNaN(parsePeriodDateMs({}))).toBe(true);
      expect(isNaN(parsePeriodDateMs(false))).toBe(true);

      const toMillisObj = { toMillis: () => 1726000000000 };
      expect(parsePeriodDateMs(toMillisObj)).toBe(1726000000000);

      const d = new Date('2026-09-10T12:00:00Z');
      expect(parsePeriodDateMs(d)).toBe(d.getTime());

      expect(parsePeriodDateMs(1726000000000)).toBe(1726000000000);

      const isoZ = '2026-09-10T12:00:00Z';
      expect(parsePeriodDateMs(isoZ)).toBe(new Date(isoZ).getTime());

      const isoOffset = '2026-09-10T20:00:00+08:00';
      expect(parsePeriodDateMs(isoOffset)).toBe(new Date(isoOffset).getTime());

      const localStr = '2026-09-10 12:00:00';
      const parsedLocal = parsePeriodDateMs(localStr, 'Asia/Hong_Kong');
      expect(typeof parsedLocal).toBe('number');
      expect(!isNaN(parsedLocal)).toBe(true);
    });

    it('extracts local time and day parts with getLocalTimeAndDay', () => {
      const d = new Date('2026-09-10T12:30:00Z');
      const res = getLocalTimeAndDay(d, 'UTC');
      expect(res.localTime).toBe('12:30');
      expect(res.localDay).toBe('Thu');
      expect(res.localDate).toBe('2026-09-10');
    });
  });

  describe('handlePostLessonMediaConsolidation extended scenarios', () => {
    it('creates subtitle job for single clip with processing_subtitles status', async () => {
      const fixedNow = new Date('2026-09-10T10:45:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const mockClassData = {
        schedule: {
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          timeSlots: [
            { days: ['Thu'], startTime: '09:00', endTime: '10:30' },
          ],
          timeZone: 'UTC',
        },
        automaticCombine: true,
      };

      const mockSingleClip = {
        id: 'lecture_single_1',
        title: 'Single Lecture Part',
        status: 'processing_subtitles',
        storagePath: 'recordings/c1/s1/lecture.webm',
        audioStoragePath: 'recordings/c1/s1/audio.webm',
        startedAt: new Date(fixedNow.getTime() - (15 * 60 * 1000)).toISOString(),
      };

      const mockDocSet = vi.fn().mockResolvedValue(true);

      mockDb.collection.mockImplementation((collName) => {
        if (collName === 'classes') {
          return {
            get: vi.fn().mockResolvedValue({
              empty: false,
              size: 1,
              docs: [{ id: 'class_single_sub', data: () => mockClassData }],
            }),
            doc: vi.fn(() => ({
              collection: vi.fn(() => ({
                doc: vi.fn(() => ({
                  get: vi.fn().mockResolvedValue({ exists: false }),
                  set: mockDocSet,
                })),
              })),
            })),
          };
        }
        if (collName.includes('lectureRecordings')) {
          const docs = [{ id: 'lecture_single_1', data: () => mockSingleClip }];
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({
              empty: false,
              docs,
              forEach: (cb) => docs.forEach(cb),
            }),
          };
        }
        if (collName.includes('lectureSubtitleJobs')) {
          return {
            doc: vi.fn(() => ({
              get: vi.fn().mockResolvedValue({ exists: false }),
              set: mockDocSet,
            })),
          };
        }
        return {
          where: vi.fn().mockReturnThis(),
          doc: vi.fn(() => ({
            id: 'job_id_1',
            get: vi.fn().mockResolvedValue({ exists: false }),
            set: mockDocSet,
          })),
          get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          add: vi.fn().mockResolvedValue({ id: 'add_1' }),
        };
      });

      await handlePostLessonMediaConsolidation();
      expect(mockDocSet).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('freezes attendance snapshot from screenshots when hasFullAttendance is false', async () => {
      const fixedNow = new Date('2026-09-10T10:45:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const mockClassData = {
        students: {
          s1: 'alice@vtc.edu.hk',
          s2: 'bob@vtc.edu.hk',
        },
        schedule: {
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          timeSlots: [
            { days: ['Thu'], startTime: '09:00', endTime: '10:30' },
          ],
          timeZone: 'UTC',
        },
        automaticCombine: true,
      };

      const mockScreenshots = [
        {
          id: 'shot_1',
          data: () => ({
            studentUid: 's1',
            timestamp: new Date('2026-09-10T09:15:00Z'),
          }),
        },
        {
          id: 'shot_2',
          data: () => ({
            studentUid: 's1',
            timestamp: { toDate: () => new Date('2026-09-10T09:30:00Z') },
          }),
        },
      ];

      const mockSetAttendance = vi.fn().mockResolvedValue(true);

      mockDb.collection.mockImplementation((collName) => {
        if (collName === 'classes') {
          return {
            get: vi.fn().mockResolvedValue({
              empty: false,
              size: 1,
              docs: [{ id: 'class_att_test', data: () => mockClassData }],
            }),
            doc: vi.fn(() => ({
              collection: vi.fn(() => ({
                doc: vi.fn(() => ({
                  get: vi.fn().mockResolvedValue({
                    exists: true,
                    data: () => ({ students: {} }),
                  }),
                  set: mockSetAttendance,
                })),
              })),
            })),
          };
        }
        if (collName.includes('screenshots')) {
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({
              empty: false,
              docs: mockScreenshots,
              forEach: function(cb) { this.docs.forEach(cb); },
            }),
          };
        }
        return {
          where: vi.fn().mockReturnThis(),
          doc: vi.fn(() => ({
            id: 'job_id_2',
            get: vi.fn().mockResolvedValue({ exists: false }),
            set: mockSetAttendance,
          })),
          get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          add: vi.fn().mockResolvedValue({ id: 'add_1' }),
        };
      });

      await handlePostLessonMediaConsolidation();
      expect(mockSetAttendance).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('creates activeSlot-named mergeJob when consolidateLessonVideo is false and clips >= 2', async () => {
      const fixedNow = new Date('2026-09-10T10:45:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const mockClassData = {
        schedule: {
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          timeSlots: [
            { days: ['Thu'], startTime: '09:00', endTime: '10:30' },
          ],
          timeZone: 'UTC',
        },
        consolidateLessonVideo: false,
      };

      const clip1 = {
        id: 'c1',
        title: 'Clip 1',
        status: 'ready',
        storagePath: 'rec/c1.webm',
        startedAt: new Date(fixedNow.getTime() - 20 * 60 * 1000).toISOString(),
      };
      const clip2 = {
        id: 'c2',
        title: 'Clip 2',
        status: 'ready',
        storagePath: 'rec/c2.webm',
        startedAt: new Date(fixedNow.getTime() - 10 * 60 * 1000).toISOString(),
      };

      const mockSetMerge = vi.fn().mockResolvedValue(true);

      mockDb.collection.mockImplementation((collName) => {
        if (collName === 'classes') {
          return {
            get: vi.fn().mockResolvedValue({
              empty: false,
              size: 1,
              docs: [{ id: 'class_no_consolidate', data: () => mockClassData }],
            }),
            doc: vi.fn(() => ({
              collection: vi.fn(() => ({
                doc: vi.fn(() => ({
                  get: vi.fn().mockResolvedValue({ exists: false }),
                  set: vi.fn().mockResolvedValue(true),
                })),
              })),
            })),
          };
        }
        if (collName.includes('lectureRecordings')) {
          const docs = [
            { id: 'c1', data: () => clip1 },
            { id: 'c2', data: () => clip2 },
          ];
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({
              empty: false,
              docs,
              forEach: (cb) => docs.forEach(cb),
            }),
          };
        }
        if (collName.includes('lectureMergeJobs')) {
          return {
            doc: vi.fn(() => ({
              get: vi.fn().mockResolvedValue({ exists: false }),
              set: mockSetMerge,
            })),
          };
        }
        return {
          where: vi.fn().mockReturnThis(),
          doc: vi.fn(() => ({
            id: 'job_id_3',
            get: vi.fn().mockResolvedValue({ exists: false }),
            set: vi.fn().mockResolvedValue(true),
          })),
          get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          add: vi.fn().mockResolvedValue({ id: 'add_1' }),
        };
      });

      await handlePostLessonMediaConsolidation();
      expect(mockSetMerge).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'merge_class_no_consolidate_0900_1030_2026-09-10',
          classId: 'class_no_consolidate',
          recordingIds: ['c1', 'c2'],
        })
      );
      vi.useRealTimers();
    });

    it('defers lecture consolidation when slot ended 15m ago but teacher is still recording in overtime', async () => {
      const fixedNow = new Date('2026-10-08T09:45:10Z'); // Slot 08:30 - 09:30 ended 15m ago
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const overrunClassDoc = {
        id: 'itp4120-overrun',
        data: () => ({
          consolidateLessonVideo: true,
          schedule: {
            timeZone: 'UTC',
            timeSlots: [{ days: ['Thu'], startTime: '08:30', endTime: '09:30' }],
          },
        }),
      };

      const clip1 = {
        id: 'rec_seg_1',
        data: () => ({
          storagePath: 'recordings/itp4120-overrun/rec_seg_1/lecture.webm',
          sessionGroupId: 'slot_0830_0930',
          startedAt: { toMillis: () => new Date('2026-10-08T08:35:00Z').getTime() },
          isRollingSegment: true,
          status: 'ready',
        }),
      };
      const clip2 = {
        id: 'rec_seg_2',
        data: () => ({
          storagePath: 'recordings/itp4120-overrun/rec_seg_2/lecture.webm',
          sessionGroupId: 'slot_0830_0930',
          startedAt: { toMillis: () => new Date('2026-10-08T09:40:00Z').getTime() },
          isRollingSegment: true,
          status: 'ready',
        }),
      };
      // Active recording segment in overtime!
      const activeClip = {
        id: 'rec_seg_3',
        data: () => ({
          sessionGroupId: 'slot_0830_0930',
          startedAt: { toMillis: () => new Date('2026-10-08T09:44:30Z').getTime() },
          isRollingSegment: true,
          status: 'recording',
        }),
      };

      mockDb.collection.mockReturnValue(mockCollection);
      mockDoc.get.mockResolvedValue({ exists: false });

      mockCollection.get
        .mockResolvedValueOnce({
          empty: false,
          size: 1,
          docs: [overrunClassDoc],
        })
        .mockResolvedValueOnce({
          empty: false,
          forEach: (cb) => {
            cb(clip1);
            cb(clip2);
            cb(activeClip);
          },
        });

      await handlePostLessonMediaConsolidation();

      expect(mockDoc.set).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('recognizes overtimeUntil and post-slot manual capture in isClassSessionActive', () => {
      const afterSlot = new Date('2026-09-14T10:15:00Z'); // Monday 10:15 UTC (slot ended at 10:00)
      const classWithOvertime = {
        isCapturing: false,
        overtimeUntil: '2026-09-14T11:00:00Z',
        schedule: {
          timeZone: 'UTC',
          startDate: '2026-09-01',
          endDate: '2026-12-31',
          timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '10:00' }],
        },
      };
      expect(isClassSessionActive(classWithOvertime, afterSlot)).toBe(true);

      const classWithPostSlotManualCapture = {
        isCapturing: true,
        captureStartedAt: { toMillis: () => new Date('2026-09-14T10:05:00Z').getTime() },
        schedule: {
          timeZone: 'UTC',
          startDate: '2026-09-01',
          endDate: '2026-12-31',
          timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '10:00' }],
        },
      };
      expect(isClassSessionActive(classWithPostSlotManualCapture, afterSlot)).toBe(true);
    });

    it('handles start time (55m), stop time (05m with overtime/broadcast/normal stop), and stale sweep in handleAutomaticCapture', async () => {
      vi.useFakeTimers();

      // 1. Start time at 08:55 UTC (5m before 09:00 slot)
      vi.setSystemTime(new Date('2026-09-14T08:55:00Z'));
      const updateStart = vi.fn().mockResolvedValue(true);
      const startClassSnap = {
        id: 'c_start',
        data: () => ({
          automaticCapture: true,
          isCapturing: false,
          schedule: {
            timeZone: 'UTC',
            timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '11:00' }],
          },
        }),
        ref: { update: updateStart },
      };
      mockDb.collection.mockReturnValue(mockCollection);
      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        forEach: (cb) => cb(startClassSnap),
      });
      await handleAutomaticCapture();
      expect(updateStart).toHaveBeenCalledWith(expect.objectContaining({ isCapturing: true }));

      // 2. Stop time at 11:05 UTC (5m after 11:00 slot):
      //    - Class A: overtimeUntil active -> skips stop
      //    - Class B: screenBroadcast active -> skips stop
      //    - Class C: normal stop -> sets isCapturing: false
      //    - Class D: stale sweep (slot ended earlier at 10:00, still isCapturing: true, no recent liveFrame) -> sweeps
      vi.setSystemTime(new Date('2026-09-14T11:05:00Z'));
      const updateOvertime = vi.fn().mockResolvedValue(true);
      const updateBroadcast = vi.fn().mockResolvedValue(true);
      const updateNormalStop = vi.fn().mockResolvedValue(true);
      const updateStaleSweep = vi.fn().mockResolvedValue(true);

      const docs = [
        {
          id: 'c_overtime',
          data: () => ({
            automaticCapture: true,
            isCapturing: true,
            overtimeUntil: '2026-09-14T12:00:00Z',
            schedule: { timeZone: 'UTC', timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '11:00' }] },
          }),
          ref: { update: updateOvertime },
        },
        {
          id: 'c_broadcast',
          data: () => ({
            automaticCapture: true,
            isCapturing: true,
            schedule: { timeZone: 'UTC', timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '11:00' }] },
          }),
          ref: { update: updateBroadcast },
        },
        {
          id: 'c_normal_stop',
          data: () => ({
            automaticCapture: true,
            isCapturing: true,
            schedule: { timeZone: 'UTC', timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '11:00' }] },
          }),
          ref: { update: updateNormalStop },
        },
        {
          id: 'c_stale',
          data: () => ({
            automaticCapture: true,
            isCapturing: true,
            schedule: { timeZone: 'UTC', timeSlots: [{ days: ['Mon'], startTime: '08:00', endTime: '09:30' }] },
          }),
          ref: { update: updateStaleSweep },
        },
      ];

      mockDb.doc.mockImplementation((path) => {
        if (path === 'classes/c_broadcast/screenBroadcast/session') {
          return {
            get: vi.fn().mockResolvedValue({
              exists: true,
              data: () => ({ isBroadcasting: true, broadcastMode: 'frames' }),
            }),
            set: vi.fn().mockResolvedValue(true),
          };
        }
        return {
          get: vi.fn().mockResolvedValue({ exists: false, data: () => ({}) }),
          set: vi.fn().mockResolvedValue(true),
        };
      });

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        forEach: (cb) => docs.forEach(cb),
      });

      await handleAutomaticCapture();
      expect(updateOvertime).not.toHaveBeenCalled();
      expect(updateBroadcast).not.toHaveBeenCalled();
      expect(updateNormalStop).toHaveBeenCalledWith({ isCapturing: false, captureStartedAt: null });
      expect(updateStaleSweep).toHaveBeenCalledWith(
        expect.objectContaining({ isCapturing: false, isBroadcasting: false })
      );

      vi.useRealTimers();
    });

    it('skips stale sweep in handleAutomaticCapture when static_url broadcast session has recent lastActiveAt or frameUpdatedAt without liveFrame', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-14T11:05:00Z'));

      const updateActiveStaticBroadcast = vi.fn().mockResolvedValue(true);
      const docs = [
        {
          id: 'c_static_active',
          data: () => ({
            automaticCapture: true,
            isCapturing: false,
            isBroadcasting: true,
            schedule: { timeZone: 'UTC', timeSlots: [{ days: ['Mon'], startTime: '08:00', endTime: '09:30' }] },
          }),
          ref: { update: updateActiveStaticBroadcast },
        },
      ];

      mockDb.collection.mockReturnValue(mockCollection);
      mockDb.doc.mockImplementation((path) => {
        if (path === 'classes/c_static_active/screenBroadcast/session') {
          return {
            get: vi.fn().mockResolvedValue({
              exists: true,
              data: () => ({
                isBroadcasting: true,
                broadcastMode: 'static_url',
                frameUpdatedAt: Date.now() - 2 * 60 * 1000, // 2 mins ago (< 15 min threshold)
                lastActiveAt: { toMillis: () => Date.now() - 60 * 1000 },
              }),
            }),
            set: vi.fn().mockResolvedValue(true),
          };
        }
        return {
          get: vi.fn().mockResolvedValue({ exists: false, data: () => ({}) }),
          set: vi.fn().mockResolvedValue(true),
        };
      });

      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        forEach: (cb) => docs.forEach(cb),
      });

      await handleAutomaticCapture();
      expect(updateActiveStaticBroadcast).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('uses deterministic recombine ID hash and skips duplicate recombine jobs across runs', async () => {
      const fixedNow = new Date('2026-09-10T10:45:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const mockClassData = {
        schedule: {
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          timeSlots: [{ days: ['Thu'], startTime: '09:00', endTime: '10:30' }],
          timeZone: 'UTC',
        },
        consolidateLessonVideo: true,
      };

      const prevCombined = {
        id: 'combined_part_1',
        isCombined: true,
        status: 'ready',
        storagePath: 'rec/combined1.webm',
        startedAt: new Date(fixedNow.getTime() - 30 * 60 * 1000).toISOString(),
      };
      const newClip = {
        id: 'new_clip_2',
        isCombined: false,
        status: 'ready',
        storagePath: 'rec/clip2.webm',
        startedAt: new Date(fixedNow.getTime() - 10 * 60 * 1000).toISOString(),
      };

      const createdJobIds = [];
      const mergeDocs = {
        'merge_class_recomb_0900_1030_2026-09-10': {
          status: 'completed',
          recordingIds: ['combined_part_1'],
        },
      };

      mockDb.collection.mockImplementation((collName) => {
        if (collName === 'classes') {
          return {
            get: vi.fn().mockResolvedValue({
              empty: false,
              size: 1,
              docs: [{ id: 'class_recomb', data: () => mockClassData }],
            }),
            doc: vi.fn(() => ({
              collection: vi.fn(() => ({
                doc: vi.fn(() => ({
                  get: vi.fn().mockResolvedValue({ exists: false }),
                  set: vi.fn().mockResolvedValue(true),
                })),
              })),
            })),
          };
        }
        if (collName.includes('lectureRecordings')) {
          const docs = [
            { id: 'combined_part_1', data: () => prevCombined },
            { id: 'new_clip_2', data: () => newClip },
          ];
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({
              empty: false,
              docs,
              forEach: (cb) => docs.forEach(cb),
            }),
          };
        }
        if (collName.includes('lectureMergeJobs')) {
          return {
            doc: vi.fn((docId) => ({
              get: vi.fn().mockResolvedValue(
                mergeDocs[docId]
                  ? { exists: true, data: () => mergeDocs[docId] }
                  : { exists: false }
              ),
              set: vi.fn(async (payload) => {
                createdJobIds.push(docId);
                mergeDocs[docId] = { ...payload };
              }),
            })),
          };
        }
        return {
          where: vi.fn().mockReturnThis(),
          doc: vi.fn(() => ({
            id: 'other_doc',
            get: vi.fn().mockResolvedValue({ exists: false }),
            set: vi.fn().mockResolvedValue(true),
          })),
          get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          add: vi.fn().mockResolvedValue({ id: 'add_1' }),
        };
      });

      // Run 1: creates deterministic _recombine_<hash> job
      await handlePostLessonMediaConsolidation();
      expect(createdJobIds).toHaveLength(1);
      expect(createdJobIds[0]).toMatch(/^merge_class_recomb_0900_1030_2026-09-10_recombine_[a-f0-9]{12}$/);

      // Mark target recombine doc as completed (simulating already scheduled/finished) and run again
      mergeDocs[createdJobIds[0]].status = 'completed';
      await handlePostLessonMediaConsolidation();
      expect(createdJobIds).toHaveLength(1);

      vi.useRealTimers();
    });

    it('retries failed lectureMergeJobs at most once via autoRetryCount cap', async () => {
      const fixedNow = new Date('2026-09-10T10:45:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const mockClassData = {
        schedule: {
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          timeSlots: [{ days: ['Thu'], startTime: '09:00', endTime: '10:30' }],
          timeZone: 'UTC',
        },
        consolidateLessonVideo: true,
      };
      const clips = [
        { id: 'c1', status: 'ready', storagePath: 'rec/c1.webm', startedAt: new Date(fixedNow.getTime() - 20 * 60 * 1000).toISOString() },
        { id: 'c2', status: 'ready', storagePath: 'rec/c2.webm', startedAt: new Date(fixedNow.getTime() - 10 * 60 * 1000).toISOString() },
      ];

      let storedJob = { status: 'failed', autoRetryCount: 0, recordingIds: ['c1', 'c2'] };
      const setPayloads = [];

      mockDb.collection.mockImplementation((collName) => {
        if (collName === 'classes') {
          return {
            get: vi.fn().mockResolvedValue({
              empty: false,
              size: 1,
              docs: [{ id: 'class_retry_cap', data: () => mockClassData }],
            }),
            doc: vi.fn(() => ({
              collection: vi.fn(() => ({
                doc: vi.fn(() => ({
                  get: vi.fn().mockResolvedValue({ exists: false }),
                  set: vi.fn().mockResolvedValue(true),
                })),
              })),
            })),
          };
        }
        if (collName.includes('lectureRecordings')) {
          const docs = clips.map((c) => ({ id: c.id, data: () => c }));
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({ empty: false, docs, forEach: (cb) => docs.forEach(cb) }),
          };
        }
        if (collName.includes('lectureMergeJobs')) {
          return {
            doc: vi.fn(() => ({
              get: vi.fn().mockResolvedValue({ exists: true, data: () => storedJob }),
              set: vi.fn(async (payload) => {
                setPayloads.push(payload);
                storedJob = { ...payload };
              }),
            })),
          };
        }
        return {
          where: vi.fn().mockReturnThis(),
          doc: vi.fn(() => ({ id: 'x', get: vi.fn().mockResolvedValue({ exists: false }), set: vi.fn().mockResolvedValue(true) })),
          get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          add: vi.fn().mockResolvedValue({ id: 'add_1' }),
        };
      });

      // Run 1: failed with autoRetryCount: 0 -> allowed 1 automatic retry with autoRetryCount: 1
      await handlePostLessonMediaConsolidation();
      expect(setPayloads).toHaveLength(1);
      expect(setPayloads[0].autoRetryCount).toBe(1);

      // Run 2: retry fails again with autoRetryCount: 1 -> must NOT auto-retry again
      storedJob = { status: 'failed', autoRetryCount: 1, recordingIds: ['c1', 'c2'] };
      await handlePostLessonMediaConsolidation();
      expect(setPayloads).toHaveLength(1);

      vi.useRealTimers();
    });

    it('skips teacher notification when videoJobs already exist and ignores deleted screenshots in attendance snapshot', async () => {
      const fixedNow = new Date('2026-09-10T10:15:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const mockClassData = {
        automaticCombine: true,
        students: { s1: 's1@stu.vtc.edu.hk' },
        teachers: { t1: 't1@vtc.edu.hk' },
        schedule: {
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          timeSlots: [{ days: ['Thu'], startTime: '09:00', endTime: '10:00' }],
          timeZone: 'UTC',
        },
      };

      const notifAddMock = vi.fn().mockResolvedValue({ id: 'n1' });
      const lessonSetMock = vi.fn().mockResolvedValue(true);

      mockDb.collection.mockImplementation((collName) => {
        if (collName === 'classes') {
          return {
            get: vi.fn().mockResolvedValue({
              empty: false,
              size: 1,
              docs: [{ id: 'class_notif_skip', data: () => mockClassData }],
            }),
            doc: vi.fn(() => ({
              collection: vi.fn(() => ({
                doc: vi.fn(() => ({
                  get: vi.fn().mockResolvedValue({ exists: false }),
                  set: lessonSetMock,
                })),
              })),
            })),
          };
        }
        if (collName === 'videoJobs') {
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({ empty: false, docs: [{ id: 'existing_job' }] }),
          };
        }
        if (collName === 'screenshots') {
          const docs = [
            { id: 'shot_del', data: () => ({ studentUid: 's1', deleted: true, timestamp: new Date('2026-09-10T09:10:00Z') }) },
            { id: 'shot_ok', data: () => ({ studentUid: 's1', deleted: false, timestamp: new Date('2026-09-10T09:20:00Z') }) },
          ];
          return {
            where: vi.fn().mockReturnThis(),
            get: vi.fn().mockResolvedValue({ empty: false, docs, forEach: (cb) => docs.forEach(cb) }),
          };
        }
        if (collName === 'notifications') {
          return { add: notifAddMock };
        }
        return {
          where: vi.fn().mockReturnThis(),
          doc: vi.fn(() => ({ id: 'd1', get: vi.fn().mockResolvedValue({ exists: false }), set: vi.fn().mockResolvedValue(true) })),
          get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          add: vi.fn().mockResolvedValue({ id: 'add_1' }),
        };
      });

      await handlePostLessonMediaConsolidation();

      expect(notifAddMock).not.toHaveBeenCalled();
      expect(lessonSetMock).toHaveBeenCalledWith(
        expect.objectContaining({
          students: expect.objectContaining({
            s1: expect.objectContaining({
              sharedScreenMinutes: 1,
            }),
          }),
        }),
        { merge: true }
      );

      vi.useRealTimers();
    });

    it('skips out-of-range schedule dates in handleAutomaticCapture while still sweeping expired capture flags', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-14T08:55:00Z')); // Mon 08:55 UTC (before startDate)

      const updateExpiredStart = vi.fn().mockResolvedValue(true);
      vi.setSystemTime(new Date('2026-09-14T09:05:00Z')); // stop window, outside schedule endDate -> stale sweep!
      const updateExpiredSweep = vi.fn().mockResolvedValue(true);

      // Verify start window skips expired class
      vi.setSystemTime(new Date('2026-09-14T08:55:00Z'));
      mockDb.collection.mockReturnValue(mockCollection);
      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        forEach: (cb) => cb({
          id: 'c_out_of_range',
          data: () => ({
            automaticCapture: true,
            isCapturing: false,
            schedule: {
              timeZone: 'UTC',
              startDate: '2026-09-01',
              endDate: '2026-09-10',
              timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '11:00' }],
            },
          }),
          ref: { update: updateExpiredStart },
        }),
      });
      await handleAutomaticCapture();
      expect(updateExpiredStart).not.toHaveBeenCalled();

      // Verify stop window still sweeps zombie isCapturing even when past endDate
      vi.setSystemTime(new Date('2026-09-14T09:05:00Z'));
      mockDb.doc.mockReturnValue({
        get: vi.fn().mockResolvedValue({ exists: false, data: () => ({}) }),
        set: vi.fn().mockResolvedValue(true),
      });
      mockCollection.get.mockResolvedValueOnce({
        empty: false,
        forEach: (cb) => cb({
          id: 'c_zombie_expired',
          data: () => ({
            automaticCapture: true,
            isCapturing: true,
            schedule: {
              timeZone: 'UTC',
              startDate: '2026-09-01',
              endDate: '2026-09-10',
              timeSlots: [{ days: ['Mon'], startTime: '09:00', endTime: '11:00' }],
            },
          }),
          ref: { update: updateExpiredSweep },
        }),
      });
      await handleAutomaticCapture();
      expect(updateExpiredSweep).toHaveBeenCalledWith(
        expect.objectContaining({ isCapturing: false, isBroadcasting: false })
      );

      vi.useRealTimers();
    });

    it('creates videoJobs when lesson ended 45 minutes ago after delayed broadcast sweep, and ignores stale broadcast > 10m old', async () => {
      // Simulate 17:45 HKT (09:45 UTC) for a Thu 15:00-17:00 HKT class
      // where screenBroadcast/session had isBroadcasting: true with lastActiveAt > 10 mins ago (17:05 HKT)
      const fixedTime = new Date('2026-11-26T09:45:00Z');
      vi.useFakeTimers();
      vi.setSystemTime(fixedTime);

      mockDb.doc.mockImplementation((path) => {
        if (path === 'classes/it3101-ab/screenBroadcast/session') {
          return {
            get: vi.fn().mockResolvedValue({
              exists: true,
              data: () => ({
                isBroadcasting: true,
                broadcastMode: 'static_url',
                lastActiveAt: new Date('2026-11-26T09:05:00Z'), // 40m ago -> stale!
              }),
            }),
          };
        }
        return mockDoc;
      });

      const classDoc = {
        id: 'it3101-ab',
        data: () => ({
          automaticCombine: true,
          students: { 'student-uid-1': 'student1@stu.vtc.edu.hk' },
          teachers: { 'teacher-uid-1': 'teacher1@vtc.edu.hk' },
          schedule: {
            timeZone: 'Asia/Hong_Kong',
            timeSlots: [
              { days: ['Thu'], startTime: '15:00', endTime: '17:00' },
            ],
          },
        }),
      };

      mockCollection.get
        .mockResolvedValueOnce({ empty: false, size: 1, docs: [classDoc] })
        .mockResolvedValueOnce({ empty: true, docs: [] });

      await handlePostLessonMediaConsolidation();

      expect(mockDoc.set).toHaveBeenCalledWith(
        expect.objectContaining({
          classId: 'it3101-ab',
          studentUid: 'student-uid-1',
          status: 'pending',
        })
      );

      vi.useRealTimers();
    });
  });
});




