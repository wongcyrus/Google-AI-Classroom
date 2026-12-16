import { describe, it, expect, vi } from 'vitest';
import ffmpeg from 'fluent-ffmpeg';
import {
  executeMergeLectureRecordings,
  mergeLectureRecordings,
  processLectureMergeJob,
  ensureFfmpegPath,
  hasAudioStream,
  probeDurationSeconds,
} from './mergeLectureRecordings.js';

describe('mergeLectureRecordings Cloud Function', () => {
  const createMockDb = ({
    classExists = true,
    classData = {
      teachers: { 'teacher-1': 'teacher@vtc.edu.hk' },
      teacherUid: 'teacher-1',
    },
    recordings = [],
  } = {}) => {
    return {
      doc: vi.fn((path) => {
        if (path.startsWith('classes/')) {
          return {
            get: vi.fn().mockResolvedValue({
              exists: classExists,
              data: () => classData,
            }),
          };
        }
        return {
          get: vi.fn().mockResolvedValue({ exists: false }),
        };
      }),
      collection: vi.fn(() => ({
        doc: vi.fn((id) => {
          const rec = recordings.find((r) => r.id === id);
          return {
            get: vi.fn().mockResolvedValue({
              exists: !!rec,
              id: id,
              data: () => rec,
            }),
            set: vi.fn().mockResolvedValue({}),
            update: vi.fn().mockResolvedValue({}),
          };
        }),
        where: vi.fn(() => ({
          get: vi.fn().mockResolvedValue({
            docs: recordings.map((r) => ({
              id: r.id,
              data: () => r,
            })),
          }),
        })),
      })),
      batch: vi.fn(() => ({
        update: vi.fn(),
        commit: vi.fn().mockResolvedValue({}),
      })),
    };
  };

  const createMockStorage = () => {
    return {
      bucket: vi.fn(() => ({
        name: 'test-bucket',
        file: vi.fn(() => ({
          download: vi.fn().mockResolvedValue({}),
          delete: vi.fn().mockResolvedValue({}),
          exists: vi.fn().mockResolvedValue([true]),
          getMetadata: vi.fn().mockResolvedValue([{ size: 50000 }]),
        })),
        upload: vi.fn().mockResolvedValue({}),
      })),
    };
  };

  it('throws invalid-argument if classId is missing', async () => {
    await expect(
      executeMergeLectureRecordings({ classId: null, auth: { uid: 'teacher-1' } })
    ).rejects.toThrow(/classId is required/);
  });

  it('throws unauthenticated if caller is not authenticated', async () => {
    await expect(
      executeMergeLectureRecordings({ classId: 'CLASS-1', auth: null })
    ).rejects.toThrow(/User must be authenticated/);
  });

  it('throws permission-denied if caller is neither teacher nor admin', async () => {
    const db = createMockDb({
      classData: { teachers: { 'teacher-1': 'teacher@vtc.edu.hk' } },
    });
    await expect(
      executeMergeLectureRecordings(
        { classId: 'CLASS-1', auth: { uid: 'student-intruder', token: { role: 'student', email: 'student@stu.vtc.edu.hk', email_verified: true } } },
        { db }
      )
    ).rejects.toThrow(/Only teachers of this class can merge lecture recordings/);
  });

  it('throws permission-denied for another teacher not assigned to this class', async () => {
    const db = createMockDb({
      classData: { ownerUid: 'teacher-1', teachers: { 'teacher-1': 'teacher@vtc.edu.hk' }, teacherEmails: ['teacher@vtc.edu.hk'] },
    });
    await expect(
      executeMergeLectureRecordings(
        { classId: 'CLASS-1', auth: { uid: 'other-teacher', token: { role: 'teacher', email: 'other@vtc.edu.hk', email_verified: true } } },
        { db }
      )
    ).rejects.toThrow(/Only teachers of this class can merge lecture recordings/);
  });

  it('returns insufficient_clips if 0 valid clips exist to merge', async () => {
    const db = createMockDb({
      recordings: [],
    });
    const result = await executeMergeLectureRecordings(
      { classId: 'CLASS-1', sessionGroupId: 'grp_1', auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } } },
      { db }
    );
    expect(result.success).toBe(false);
    expect(result.reason).toBe('insufficient_clips');
  });

  it('returns single_valid_clip if only 1 clip exists to merge', async () => {
    const db = createMockDb({
      recordings: [
        { id: 'rec_1', storagePath: 'recordings/CLASS-1/rec_1/lecture.webm', startedAt: 1000 },
      ],
    });
    const result = await executeMergeLectureRecordings(
      { classId: 'CLASS-1', sessionGroupId: 'grp_1', auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } } },
      { db }
    );
    expect(result.success).toBe(false);
    expect(result.reason).toBe('single_valid_clip');
  });

  it('successfully merges multiple clips and writes combined record', async () => {
    const recordings = [
      {
        id: 'rec_1',
        storagePath: 'recordings/CLASS-1/rec_1/lecture.webm',
        audioStoragePath: 'recordings/CLASS-1/rec_1/audio.webm',
        startedAt: { toMillis: () => 1789957711308 },
        durationSeconds: 66,
      },
      {
        id: 'rec_2',
        storagePath: 'recordings/CLASS-1/rec_2/lecture.webm',
        startedAt: { toMillis: () => 1789957830040 },
        durationSeconds: 3116,
      },
    ];

    const db = createMockDb({ recordings });
    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(3182);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    // Mock fs operations for local temp files
    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_1', 'rec_2'],
        customTitle: 'Combined Full Lecture',
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    expect(result.combinedSessionId).toMatch(/^rec_combined_/);
    expect(result.durationSeconds).toBe(3182);
    expect(result.clipCount).toBe(2);
    expect(result.videoUrl).toContain('firebasestorage.googleapis.com');
    expect(result.normalizedAudioStoragePath).toContain('lecture_audio_normalized.mp3');
    expect(result.normalizedAudioUrl).toContain('lecture_audio_normalized.mp3');
  });

  it('ignores trailing interrupted segment and merges valid clips successfully', async () => {
    const recordings = [
      {
        id: 'rec_1',
        storagePath: 'recordings/CLASS-1/rec_1/lecture.webm',
        startedAt: { toMillis: () => 1789957711308 },
        durationSeconds: 60,
        status: 'ready',
      },
      {
        id: 'rec_2',
        storagePath: 'recordings/CLASS-1/rec_2/lecture.webm',
        startedAt: { toMillis: () => 1789957830040 },
        durationSeconds: 120,
        status: 'ready',
      },
      {
        id: 'rec_3_interrupted',
        storagePath: null,
        startedAt: { toMillis: () => 1789958000000 },
        status: 'recording',
      },
    ];

    const db = createMockDb({ recordings });
    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(180);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_1', 'rec_2', 'rec_3_interrupted'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    expect(result.clipCount).toBe(2);
    expect(result.ignoredIncompleteCount).toBe(1);
  });

  it('handles 1 valid clip and 1 incomplete clip gracefully by preserving valid clip and remarking crash interruption', async () => {
    const recordings = [
      {
        id: 'rec_1',
        storagePath: 'recordings/CLASS-1/rec_1/lecture.webm',
        startedAt: { toMillis: () => 1789957711308 },
        durationSeconds: 60,
        status: 'ready',
      },
      {
        id: 'rec_interrupted',
        storagePath: null,
        startedAt: { toMillis: () => 1789957000000 },
        status: 'recording',
      },
    ];

    const db = createMockDb({ recordings });
    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_1', 'rec_interrupted'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db }
    );

    expect(result.success).toBe(true);
    expect(result.combinedSessionId).toBe('rec_1');
    expect(result.hasMissingSegment).toBe(true);
    expect(result.interruptionRemarks).toMatch(/Recording interrupted/);
    expect(result.clipCount).toBe(1);
    expect(result.crashedClipsCount).toBe(1);
  });

  it('calculates gap between clips and stamps interruptionRemarks onto combined master lecture', async () => {
    const recordings = [
      {
        id: 'rec_part1',
        storagePath: 'recordings/CLASS-1/rec_part1/lecture.webm',
        startedAt: { toMillis: () => 1700000000000 },
        durationSeconds: 300,
      },
      {
        id: 'rec_part2',
        storagePath: 'recordings/CLASS-1/rec_part2/lecture.webm',
        startedAt: { toMillis: () => 1700000420000 }, // 120s gap
        durationSeconds: 600,
      },
    ];

    const db = createMockDb({ recordings });
    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(900);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_part1', 'rec_part2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    expect(result.hasMissingSegment).toBe(true);
    expect(result.lostDurationSeconds).toBe(120);
    expect(result.interruptionRemarks).toMatch(/gap between/);
  });

  it('prevents duplicate merge if all clips have already been merged into an existing session', async () => {
    const recordings = [
      {
        id: 'rec_1',
        storagePath: 'recordings/CLASS-1/rec_1/lecture.webm',
        mergedIntoSessionId: 'rec_combined_prev_full',
        startedAt: 1000,
      },
      {
        id: 'rec_2',
        storagePath: 'recordings/CLASS-1/rec_2/lecture.webm',
        mergedIntoSessionId: 'rec_combined_prev_full',
        startedAt: 2000,
      },
    ];

    const db = createMockDb({ recordings });
    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_1', 'rec_2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db }
    );

    expect(result.success).toBe(true);
    expect(result.alreadyMerged).toBe(true);
    expect(result.combinedSessionId).toBe('rec_combined_prev_full');
  });

  it('writes decoupled subtitle job to lectureSubtitleJobs collection upon successful merge', async () => {
    const recordings = [
      {
        id: 'rec_a',
        storagePath: 'recordings/CLASS-1/rec_a/lecture.webm',
        startedAt: { toMillis: () => 1700000000000 },
        durationSeconds: 100,
      },
      {
        id: 'rec_b',
        storagePath: 'recordings/CLASS-1/rec_b/lecture.webm',
        startedAt: { toMillis: () => 1700000100000 },
        durationSeconds: 200,
      },
    ];

    const subtitleJobSetSpy = vi.fn().mockResolvedValue({});
    const db = {
      ...createMockDb({ recordings }),
      collection: vi.fn((colName) => {
        if (colName === 'lectureSubtitleJobs') {
          return {
            doc: vi.fn(() => ({
              set: subtitleJobSetSpy,
            })),
          };
        }
        return createMockDb({ recordings }).collection(colName);
      }),
    };

    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(300);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_a', 'rec_b'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    expect(subtitleJobSetSpy).toHaveBeenCalledTimes(1);
    const jobPayload = subtitleJobSetSpy.mock.calls[0][0];
    expect(jobPayload.classId).toBe('CLASS-1');
    expect(jobPayload.sessionId).toBe(result.combinedSessionId);
    expect(jobPayload.status).toBe('pending');
    expect(jobPayload.audioStoragePath).toContain('lecture_audio_normalized.mp3');
  });

  it('does not delete segments if ffmpeg merge fails and preserves original source files', async () => {
    const recordings = [
      {
        id: 'rec_fail_1',
        storagePath: 'recordings/CLASS-1/rec_fail_1/lecture.webm',
        startedAt: { toMillis: () => 1700000000000 },
        durationSeconds: 60,
      },
      {
        id: 'rec_fail_2',
        storagePath: 'recordings/CLASS-1/rec_fail_2/lecture.webm',
        startedAt: { toMillis: () => 1700000060000 },
        durationSeconds: 60,
      },
    ];

    const deleteSpy = vi.fn().mockResolvedValue({});
    const storage = {
      bucket: vi.fn(() => ({
        name: 'test-bucket',
        file: vi.fn(() => ({
          download: vi.fn().mockResolvedValue({}),
          delete: deleteSpy,
        })),
        upload: vi.fn().mockResolvedValue({}),
      })),
    };

    const db = createMockDb({ recordings });
    const ffmpegRunner = vi.fn().mockRejectedValue(new Error('Fatal FFmpeg error on concat'));

    await expect(
      executeMergeLectureRecordings(
        {
          classId: 'CLASS-1',
          recordingIds: ['rec_fail_1', 'rec_fail_2'],
          auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
        },
        { db, storage, ffmpegRunner }
      )
    ).rejects.toThrow('Fatal FFmpeg error on concat');

    // Crucial: verify intermediate segment deletion was NOT called!
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('aborts segment deletion if integrity check fails when merged file is missing from storage', async () => {
    const recordings = [
      {
        id: 'rec_chk_1',
        storagePath: 'recordings/CLASS-1/rec_chk_1/lecture.webm',
        startedAt: { toMillis: () => 1700000000000 },
        durationSeconds: 60,
      },
      {
        id: 'rec_chk_2',
        storagePath: 'recordings/CLASS-1/rec_chk_2/lecture.webm',
        startedAt: { toMillis: () => 1700000060000 },
        durationSeconds: 60,
      },
    ];

    const deleteSpy = vi.fn().mockResolvedValue({});
    const storage = {
      bucket: vi.fn(() => ({
        name: 'test-bucket',
        upload: vi.fn().mockResolvedValue({}),
        file: vi.fn((path) => ({
          download: vi.fn().mockResolvedValue({}),
          exists: vi.fn().mockResolvedValue(path && path.includes('combined') ? [false] : [true]), // combined file reported missing!
          delete: deleteSpy,
        })),
      })),
    };

    const db = createMockDb({ recordings });
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    await expect(
      executeMergeLectureRecordings(
        {
          classId: 'CLASS-1',
          recordingIds: ['rec_chk_1', 'rec_chk_2'],
          auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
        },
        { db, storage, durationProber, ffmpegRunner }
      )
    ).rejects.toThrow(/Integrity check failed: merged video.*does not exist/);

    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('aborts segment deletion if integrity check fails when merged file is suspiciously small', async () => {
    const recordings = [
      {
        id: 'rec_chk_1',
        storagePath: 'recordings/CLASS-1/rec_chk_1/lecture.webm',
        startedAt: { toMillis: () => 1789957711308 },
        durationSeconds: 60,
      },
      {
        id: 'rec_chk_2',
        storagePath: 'recordings/CLASS-1/rec_chk_2/lecture.webm',
        startedAt: { toMillis: () => 1789957830040 },
        durationSeconds: 60,
      },
    ];

    const deleteSpy = vi.fn().mockResolvedValue({});
    const storage = {
      bucket: vi.fn(() => ({
        name: 'test-bucket',
        upload: vi.fn().mockResolvedValue({}),
        file: vi.fn((path) => ({
          download: vi.fn().mockResolvedValue({}),
          exists: vi.fn().mockResolvedValue([true]),
          getMetadata: vi.fn().mockResolvedValue(path && path.includes('combined') ? [{ size: 500 }] : [{ size: 50000 }]),
          delete: deleteSpy,
        })),
      })),
    };

    const db = createMockDb({ recordings });
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    await expect(
      executeMergeLectureRecordings(
        {
          classId: 'CLASS-1',
          recordingIds: ['rec_chk_1', 'rec_chk_2'],
          auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
        },
        { db, storage, durationProber, ffmpegRunner }
      )
    ).rejects.toThrow(/suspiciously small/);

    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('correctly tags combined recording as exam when session overlaps with class examPeriods', async () => {
    const recordings = [
      {
        id: 'rec_exam_1',
        storagePath: 'recordings/CLASS-1/rec_exam_1/lecture.webm',
        startedAt: { toMillis: () => new Date('2026-11-10T09:00:00Z').getTime() },
        durationSeconds: 60,
      },
      {
        id: 'rec_exam_2',
        storagePath: 'recordings/CLASS-1/rec_exam_2/lecture.webm',
        startedAt: { toMillis: () => new Date('2026-11-10T09:01:00Z').getTime() },
        durationSeconds: 60,
      },
    ];

    let combinedSavedData = null;
    const baseDb = createMockDb({
      recordings,
      classData: {
        teachers: { 'teacher-1': 'teacher@vtc.edu.hk' },
        schedule: { timeZone: 'UTC' },
        examPeriods: [
          { startDate: '2026-11-10T08:00:00Z', endDate: '2026-11-10T12:00:00Z' },
        ],
      },
    });

    const db = {
      ...baseDb,
      collection: vi.fn((name) => {
        const col = baseDb.collection(name);
        return {
          ...col,
          doc: vi.fn((docId) => {
            const docObj = col.doc(docId);
            return {
              ...docObj,
              set: (data) => {
                if (name.includes('lectureRecordings')) {
                  combinedSavedData = data;
                }
                return docObj.set(data);
              },
            };
          }),
        };
      }),
    };

    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_exam_1', 'rec_exam_2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    expect(combinedSavedData).toBeDefined();
    expect(combinedSavedData.isExam).toBe(true);
  });

  it('logs warning when writing lectureSubtitleJobs throws an error', async () => {
    const recordings = [
      {
        id: 'rec_sub_1',
        storagePath: 'recordings/CLASS-1/rec_sub_1/lecture.webm',
        startedAt: { toMillis: () => 1789957711308 },
        durationSeconds: 60,
      },
      {
        id: 'rec_sub_2',
        storagePath: 'recordings/CLASS-1/rec_sub_2/lecture.webm',
        startedAt: { toMillis: () => 1789957830040 },
        durationSeconds: 60,
      },
    ];

    const baseDb = createMockDb({ recordings });
    const db = {
      ...baseDb,
      collection: vi.fn((name) => {
        if (name === 'lectureSubtitleJobs') {
          return {
            doc: vi.fn(() => ({
              set: vi.fn().mockRejectedValue(new Error('Subtitle job write error')),
            })),
          };
        }
        return baseDb.collection(name);
      }),
    };

    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_sub_1', 'rec_sub_2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
  });

  it('falls back to re-encoding concat when fast stream-copy encounters error', async () => {
    const recordings = [
      {
        id: 'rec_fb_1',
        storagePath: 'recordings/CLASS-1/rec_fb_1/lecture.webm',
        startedAt: { toMillis: () => 1700000000000 },
        durationSeconds: 60,
      },
      {
        id: 'rec_fb_2',
        storagePath: 'recordings/CLASS-1/rec_fb_2/lecture.webm',
        startedAt: { toMillis: () => 1700000060000 },
        durationSeconds: 60,
      },
    ];

    const storage = createMockStorage();
    const db = createMockDb({ recordings });
    const durationProber = vi.fn().mockResolvedValue(120);

    let callCount = 0;
    const ffmpegRunner = vi.fn().mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // First stream copy attempt fails with non-monotonic DTS error
        return Promise.reject(new Error('Non-monotonic DTS in output stream'));
      }
      // Second attempt (fallback transcode) succeeds
      return Promise.resolve();
    });

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_fb_1', 'rec_fb_2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    // At least 3 ffmpeg calls: 1 (stream copy failed) + 2 (fallback transcode) + 3 (normalized mp3 extraction)
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it('synthesizes silent 48kHz MP3 fallback when source video has no audio track', async () => {
    const recordings = [
      {
        id: 'rec_noaudio_1',
        storagePath: 'recordings/CLASS-1/rec_noaudio_1/lecture.webm',
        startedAt: { toMillis: () => 1789957711000 },
        durationSeconds: 60,
        status: 'ready',
      },
      {
        id: 'rec_noaudio_2',
        storagePath: 'recordings/CLASS-1/rec_noaudio_2/lecture.webm',
        startedAt: { toMillis: () => 1789957771000 },
        durationSeconds: 60,
        status: 'ready',
      },
    ];

    const db = createMockDb({ recordings });
    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();
    const audioChecker = vi.fn().mockReturnValue(false);

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_noaudio_1', 'rec_noaudio_2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner, audioChecker }
    );

    expect(result.success).toBe(true);
    expect(result.clipCount).toBe(2);
    expect(result.normalizedAudioStoragePath).toContain('lecture_audio_normalized.mp3');
  });

  it('aligns and merges mixed clips when some clips have audio and others are muted/video-only', async () => {
    const recordings = [
      {
        id: 'rec_with_audio_1',
        storagePath: 'recordings/CLASS-1/rec_with_audio_1/lecture.webm',
        startedAt: { toMillis: () => 1789957711000 },
        durationSeconds: 60,
        status: 'ready',
      },
      {
        id: 'rec_muted_2',
        storagePath: 'recordings/CLASS-1/rec_muted_2/lecture.webm',
        startedAt: { toMillis: () => 1789957771000 },
        durationSeconds: 60,
        status: 'ready',
      },
    ];

    const db = createMockDb({ recordings });
    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();
    // First clip has audio, second clip is muted/video-only
    const audioChecker = vi.fn().mockImplementation((filePath) => {
      return String(filePath).includes('clip_0');
    });

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_with_audio_1', 'rec_muted_2'],
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner, audioChecker }
    );

    expect(result.success).toBe(true);
    expect(result.clipCount).toBe(2);
    expect(result.normalizedAudioStoragePath).toContain('lecture_audio_normalized.mp3');
  });

  it('computes and saves recordingSegmentsCount, actualRecordingSegments, sessionsCount and recordingAudit on combined master record', async () => {
    const recordings = [
      {
        id: 'rec_seg_1',
        segmentIndex: 1,
        sessionGroupId: 'grp_1',
        storagePath: 'recordings/CLASS-1/rec_seg_1/lecture.webm',
        startedAt: { toMillis: () => 1700000000000 },
        endedAt: { toMillis: () => 1700000060000 },
        durationSeconds: 60,
        fileSize: 10240,
      },
      {
        id: 'rec_seg_2',
        segmentIndex: 2,
        sessionGroupId: 'grp_1',
        storagePath: 'recordings/CLASS-1/rec_seg_2/lecture.webm',
        startedAt: { toMillis: () => 1700000060000 },
        endedAt: { toMillis: () => 1700000120000 },
        durationSeconds: 60,
        fileSize: 10400,
      },
    ];

    const masterSetSpy = vi.fn().mockResolvedValue({});
    const baseDb = createMockDb({ recordings });
    const db = {
      ...baseDb,
      collection: vi.fn((colName) => {
        const baseCol = baseDb.collection(colName);
        return {
          ...baseCol,
          doc: vi.fn((docId) => {
            const baseDoc = baseCol.doc(docId);
            return {
              ...baseDoc,
              set: (data) => {
                masterSetSpy(docId, data);
                return baseDoc.set(data);
              },
            };
          }),
        };
      }),
    };

    const storage = createMockStorage();
    const durationProber = vi.fn().mockResolvedValue(120);
    const ffmpegRunner = vi.fn().mockResolvedValue();

    const result = await executeMergeLectureRecordings(
      {
        classId: 'CLASS-1',
        recordingIds: ['rec_seg_1', 'rec_seg_2'],
        sessionGroupId: 'grp_1',
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      },
      { db, storage, durationProber, ffmpegRunner }
    );

    expect(result.success).toBe(true);
    expect(masterSetSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^rec_combined_/),
      expect.objectContaining({
        recordingSegmentsCount: 2,
        sessionsCount: 1,
        actualRecordingSegments: expect.arrayContaining([
          expect.objectContaining({
            segmentId: 'rec_seg_1',
            segmentIndex: 1,
            durationSeconds: 60,
            fileSizeBytes: 10240,
          }),
          expect.objectContaining({
            segmentId: 'rec_seg_2',
            segmentIndex: 2,
            durationSeconds: 60,
            fileSizeBytes: 10400,
          }),
        ]),
        recordingAudit: expect.objectContaining({
          totalSegments: 2,
          durationSeconds: 120,
          sessionsCount: 1,
          lostDurationSeconds: 0,
          hasMissingSegment: false,
        }),
      })
    );
  });

  describe('mergeLectureRecordings onCall and processLectureMergeJob triggers', () => {
    it('calls mergeLectureRecordings onCall wrapper', async () => {
      const handler = mergeLectureRecordings.run || mergeLectureRecordings;
      await expect(
        handler({
          data: { classId: 'non-existent' },
          auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
        })
      ).rejects.toThrow();
    });

    it('processes lectureMergeJob when status is not pending or snapshot is empty', async () => {
      const handler = processLectureMergeJob.run || processLectureMergeJob;
      // Empty snapshot
      await expect(handler({ data: null, params: { jobId: 'j1' } })).resolves.toBeUndefined();

      // Not pending
      const mockSnapNonPending = {
        data: () => ({ status: 'processing' }),
        ref: { update: vi.fn() },
      };
      await expect(handler({ data: mockSnapNonPending, params: { jobId: 'j1' } })).resolves.toBeUndefined();
      expect(mockSnapNonPending.ref.update).not.toHaveBeenCalled();
    });

    it('updates job status to failed when merge execution fails', async () => {
      const handler = processLectureMergeJob.run || processLectureMergeJob;
      const updateMock = vi.fn().mockResolvedValue();
      const mockSnap = {
        data: () => ({
          status: 'pending',
          classId: 'invalid-class',
          recordingIds: ['rec1', 'rec2'],
        }),
        ref: { update: updateMock },
      };

      await handler({ data: mockSnap, params: { jobId: 'job_fail_1' } });
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'processing' })
      );
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed' })
      );
    });

    it('returns insufficient_clips when no valid clips exist', async () => {
      const db = createMockDb({
        recordings: [
          { id: 'rec_invalid', status: 'recording', startedAt: null },
        ],
      });
      const result = await executeMergeLectureRecordings({
        classId: 'CLASS-1',
        sessionGroupId: 'grp_1',
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      }, { db });
      expect(result.success).toBe(false);
      expect(result.reason).toBe('insufficient_clips');
    });

    it('returns single_valid_clip when only 1 valid clip and no crashes occurred', async () => {
      const db = createMockDb({
        recordings: [
          { id: 'rec_single', status: 'ready', storagePath: 'recordings/CLASS-1/s1/lecture.webm', videoUrl: 'https://v', startedAt: { toMillis: () => 1000 } },
        ],
      });
      const result = await executeMergeLectureRecordings({
        classId: 'CLASS-1',
        sessionGroupId: 'grp_1',
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      }, { db });
      expect(result.success).toBe(false);
      expect(result.reason).toBe('single_valid_clip');
    });

    it('preserves surviving clip when 1 valid clip and 1 crashed clip exist', async () => {
      const db = createMockDb({
        recordings: [
          { id: 'rec_survivor', status: 'ready', storagePath: 'recordings/CLASS-1/s1/lecture.webm', videoUrl: 'https://v', startedAt: { toMillis: () => 2000 }, durationSeconds: 60 },
          { id: 'rec_crashed', status: 'recording', startedAt: { toMillis: () => 1000 } },
        ],
      });
      const result = await executeMergeLectureRecordings({
        classId: 'CLASS-1',
        sessionGroupId: 'grp_1',
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      }, { db });
      expect(result.success).toBe(true);
      expect(result.combinedSessionId).toBe('rec_survivor');
      expect(result.hasMissingSegment).toBe(true);
    });

    it('returns already_merged when all clips were already merged into the same session', async () => {
      const db = createMockDb({
        recordings: [
          { id: 'rec_m1', status: 'ready', storagePath: 'recordings/CLASS-1/s1/lecture.webm', videoUrl: 'https://v', startedAt: { toMillis: () => 1000 }, mergedIntoSessionId: 'sess_prev' },
          { id: 'rec_m2', status: 'ready', storagePath: 'recordings/CLASS-1/s2/lecture.webm', videoUrl: 'https://v', startedAt: { toMillis: () => 2000 }, mergedIntoSessionId: 'sess_prev' },
        ],
      });
      const result = await executeMergeLectureRecordings({
        classId: 'CLASS-1',
        sessionGroupId: 'grp_1',
        auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      }, { db });
      expect(result.success).toBe(true);
      expect(result.alreadyMerged).toBe(true);
      expect(result.combinedSessionId).toBe('sess_prev');
    });
  });

  describe('helper functions', () => {
    it('sets ffmpeg path idempotent', () => {
      expect(() => ensureFfmpegPath()).not.toThrow();
      expect(() => ensureFfmpegPath()).not.toThrow();
    });

    it('probes duration using ffmpeg ffprobe mock', async () => {
      const probeSpy = vi.spyOn(ffmpeg, 'ffprobe').mockImplementation((file, cb) => {
        if (file === 'valid.webm') return cb(null, { format: { duration: 120 } });
        if (file === 'string.webm') return cb(null, { format: { duration: '90.5' } });
        if (file === 'stream.webm') return cb(null, { streams: [{ codec_type: 'video', duration: 45 }] });
        return cb(new Error('probe failure'));
      });

      expect(await probeDurationSeconds('valid.webm')).toBe(120);
      expect(await probeDurationSeconds('string.webm')).toBe(90.5);
      expect(await probeDurationSeconds('stream.webm')).toBe(45);
      expect(await probeDurationSeconds('invalid.webm')).toBe(0);

      probeSpy.mockRestore();
    });

    it('detects audio stream using spawnSync result', () => {
      expect(hasAudioStream('/non/existent/file.webm')).toBe(false);
    });

    it('handles concat fallback, nested actualRecordingSegments/sourceRecordingIds, audioStoragePath deletion, and integrity gates', async () => {
      const recordings = [
        {
          id: 'rec_nested_1',
          storagePath: 'recordings/CLASS-1/rec_nested_1/lecture.webm',
          audioStoragePath: 'recordings/CLASS-1/rec_nested_1/audio.webm',
          startedAt: { toMillis: () => 1700000000000 },
          actualRecordingSegments: [{ segmentId: 's1', segmentIndex: 1, durationSeconds: 60 }],
          status: 'ready',
        },
        {
          id: 'rec_nested_2',
          storagePath: 'recordings/CLASS-1/rec_nested_2/lecture.webm',
          audioStoragePath: 'recordings/CLASS-1/rec_nested_2/audio.webm',
          startedAt: { toMillis: () => 1700000060000 },
          sourceRecordingIds: ['src_a', 'src_b'],
          status: 'ready',
        },
      ];

      const db = createMockDb({ recordings });
      const deleteSpy = vi.fn().mockResolvedValue();
      const storage = {
        bucket: () => ({
          name: 'test-bucket',
          upload: vi.fn().mockResolvedValue([{}]),
          file: () => ({
            download: vi.fn().mockResolvedValue(),
            exists: vi.fn().mockResolvedValue([true]),
            getMetadata: vi.fn().mockResolvedValue([{ size: 50000 }]),
            delete: deleteSpy,
          }),
        }),
      };

      let callIdx = 0;
      const ffmpegRunner = vi.fn().mockImplementation(async () => {
        callIdx += 1;
        // Fail first concat call to trigger re-encoding fallback
        if (callIdx === 1) throw new Error('stream copy failed');
      });
      const durationProber = vi.fn().mockResolvedValue(180);

      const res = await executeMergeLectureRecordings(
        {
          classId: 'CLASS-1',
          recordingIds: ['rec_nested_1', 'rec_nested_2'],
          auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
        },
        { db, storage, durationProber, ffmpegRunner }
      );
      expect(res.success).toBe(true);
      expect(deleteSpy).toHaveBeenCalled();

      // Integrity gate: destExists = false
      const badStorageMissing = {
        bucket: () => ({
          name: 'test-bucket',
          upload: vi.fn().mockResolvedValue([{}]),
          file: (p) => ({
            download: vi.fn().mockResolvedValue(),
            exists: vi.fn().mockResolvedValue([!p.includes('rec_combined_')]),
          }),
        }),
      };
      await expect(
        executeMergeLectureRecordings(
          {
            classId: 'CLASS-1',
            recordingIds: ['rec_nested_1', 'rec_nested_2'],
            auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
          },
          { db, storage: badStorageMissing, durationProber, ffmpegRunner: vi.fn().mockResolvedValue() }
        )
      ).rejects.toThrow(/Integrity check failed/);

      // Integrity gate: remoteSize < 1024
      const badStorageSmall = {
        bucket: () => ({
          name: 'test-bucket',
          upload: vi.fn().mockResolvedValue([{}]),
          file: () => ({
            download: vi.fn().mockResolvedValue(),
            exists: vi.fn().mockResolvedValue([true]),
            getMetadata: vi.fn().mockResolvedValue([{ size: 512 }]),
          }),
        }),
      };
      await expect(
        executeMergeLectureRecordings(
          {
            classId: 'CLASS-1',
            recordingIds: ['rec_nested_1', 'rec_nested_2'],
            auth: { uid: 'teacher-1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
          },
          { db, storage: badStorageSmall, durationProber, ffmpegRunner: vi.fn().mockResolvedValue() }
        )
      ).rejects.toThrow(/suspiciously small/);
    });
  });
});

