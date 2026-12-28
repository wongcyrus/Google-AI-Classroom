import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockDocGet,
  mockDocRef,
  mockJobUpdate,
  mockCollection,
  mockBucketFile,
  mockBucketUpload,
  mockBucket,
  mockSharpInstance,
  mockFfmpegCommand,
  mockFfprobe,
  mockBatch,
  mockBatchDelete,
  mockBatchCommit,
  setFfmpegShouldFail,
} = vi.hoisted(() => {
  const mockDocGet = vi.fn();
  const mockDocRef = vi.fn(() => ({
    get: mockDocGet,
  }));
  const mockJobUpdate = vi.fn().mockResolvedValue();
  const mockCollection = vi.fn();
  const mockBatchDelete = vi.fn();
  const mockBatchCommit = vi.fn().mockResolvedValue();
  const mockBatch = vi.fn(() => ({
    delete: mockBatchDelete,
    commit: mockBatchCommit,
  }));

  const mockBucketFile = vi.fn(() => ({
    download: vi.fn().mockResolvedValue(),
  }));
  const mockBucketUpload = vi.fn().mockResolvedValue();
  const mockBucket = vi.fn(() => ({
    file: mockBucketFile,
    upload: mockBucketUpload,
  }));

  const mockSharpInstance = {
    metadata: vi.fn().mockResolvedValue({ width: 2560, height: 1440 }),
    resize: vi.fn().mockReturnThis(),
    extend: vi.fn().mockReturnThis(),
    composite: vi.fn().mockReturnThis(),
    jpeg: vi.fn().mockReturnThis(),
    toFile: vi.fn().mockResolvedValue(),
  };

  let ffmpegShouldFail = false;
  const mockFfmpegCommand = {
    inputOptions: vi.fn().mockReturnThis(),
    outputOptions: vi.fn().mockReturnThis(),
    on: vi.fn(function (event, cb) {
      if (event === 'progress') {
        cb({ frames: 1 });
      } else if (event === 'end' && !ffmpegShouldFail) {
        setTimeout(cb, 5);
      } else if (event === 'error' && ffmpegShouldFail) {
        setTimeout(() => cb(new Error('ffmpeg killed'), '', 'Corrupt frames'), 5);
      }
      return this;
    }),
    save: vi.fn().mockReturnThis(),
  };

  const mockFfprobe = vi.fn((path, cb) => {
    cb(null, { format: { duration: 12.5, size: 1048576 } });
  });

  return {
    mockDocGet,
    mockDocRef,
    mockJobUpdate,
    mockCollection,
    mockBucketFile,
    mockBucketUpload,
    mockBucket,
    mockSharpInstance,
    mockFfmpegCommand,
    mockFfprobe,
    mockBatch,
    mockBatchDelete,
    mockBatchCommit,
    setFfmpegShouldFail: (val) => {
      ffmpegShouldFail = val;
    },
  };
});

vi.mock('fluent-ffmpeg', () => {
  const ffmpegFn = vi.fn(() => mockFfmpegCommand);
  ffmpegFn.setFfmpegPath = vi.fn();
  ffmpegFn.ffprobe = mockFfprobe;
  return { default: ffmpegFn };
});

vi.mock('ffmpeg-static', () => ({ default: '/usr/bin/ffmpeg' }));

vi.mock('sharp', () => ({
  default: vi.fn(() => mockSharpInstance),
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: mockCollection,
    batch: mockBatch,
  }),
}));

vi.mock('firebase-admin/storage', () => ({
  getStorage: () => ({
    bucket: mockBucket,
  }),
}));

vi.mock('firebase-functions/v2/firestore', () => ({
  onDocumentCreated: (opts, handler) => handler || opts,
}));

vi.mock('fs', () => {
  const renameMock = vi.fn().mockResolvedValue();
  const fsMock = {
    existsSync: vi.fn(() => true),
    statSync: vi.fn(() => ({ size: 1024 })),
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
    unlinkSync: vi.fn(),
    promises: {
      rename: renameMock,
    },
  };
  return {
    default: fsMock,
    ...fsMock,
  };
});

import { processVideoJob } from './processVideoJob.js';

describe('processVideoJob Cloud Function Execution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFfmpegShouldFail(false);
  });

  it('exits safely when event.data is missing', async () => {
    await processVideoJob({ data: null });
    expect(mockJobUpdate).not.toHaveBeenCalled();
  });

  it('aborts execution when job status is not pending', async () => {
    const mockSnap = {
      data: () => ({ jobId: 'j1', status: 'processing' }),
      ref: { update: mockJobUpdate },
    };
    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });
    expect(mockJobUpdate).not.toHaveBeenCalled();
  });

  it('marks job failed when no screenshots are found for the criteria', async () => {
    const mockSnap = {
      data: () => ({
        jobId: 'j2',
        status: 'pending',
        classId: 'c1',
        studentUid: 's1',
        studentEmail: 's1@test.com',
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({
              data: () => ({ schedule: { timeZone: 'Asia/Hong_Kong' } }),
            }),
          }),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: true,
            docs: [],
          }),
        };
      }
      return { doc: vi.fn() };
    });

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockJobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: 'No screenshots found in the selected time range.',
      })
    );
  });

  it('processes screenshots, runs sharp, ffmpeg, uploads video, and updates job to completed', async () => {
    const mockSnap = {
      data: () => ({
        jobId: 'j-success-123',
        status: 'pending',
        classId: 'c1',
        studentUid: 's1',
        studentEmail: 's1@test.com',
        channel: 'screen',
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({
              data: () => ({
                schedule: { timeZone: 'Asia/Hong_Kong' },
                examPeriods: [],
              }),
            }),
          }),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: false,
            docs: [
              {
                data: () => ({
                  imagePath: 'screenshots/c1/s1/img1.jpg',
                  channel: 'screen',
                  timestamp: { toDate: () => new Date('2026-09-19T09:15:00Z') },
                }),
              },
            ],
          }),
        };
      }
      return {
        doc: vi.fn().mockReturnValue({ set: vi.fn().mockResolvedValue() }),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ empty: true, docs: [] })
      };
    });

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockBucketUpload).toHaveBeenCalledWith(
      expect.stringContaining('j-success-123.mp4'),
      expect.objectContaining({
        destination: 'videos/c1/j-success-123.mp4',
      })
    );

    expect(mockJobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'completed',
        videoPath: 'videos/c1/j-success-123.mp4',
        duration: 12.5,
        size: 1048576,
      })
    );
  });

  it('catches and logs ffmpeg error when video rendering fails', async () => {
    const mockSnap = {
      data: () => ({
        jobId: 'j-err-123',
        status: 'pending',
        classId: 'c1',
        studentUid: 's1',
        studentEmail: 's1@test.com',
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({
              data: () => ({ schedule: { timeZone: 'UTC' } }),
            }),
          }),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: false,
            docs: [
              {
                data: () => ({
                  imagePath: 'screenshots/c1/s1/img1.jpg',
                  timestamp: { toDate: () => new Date('2026-09-19T09:15:00Z') },
                }),
              },
            ],
          }),
        };
      }
      return { doc: vi.fn() };
    });

    setFfmpegShouldFail(true);

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockJobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('ffmpeg failed to process video'),
      })
    );
    const failedUpdateCall = mockJobUpdate.mock.calls.find(([payload]) => payload?.status === 'failed')?.[0];
    expect(failedUpdateCall?.ffmpegError).toBeUndefined();
    expect(failedUpdateCall?.errorStack).toBeUndefined();
    expect(mockBatchDelete).not.toHaveBeenCalled();
    setFfmpegShouldFail(false);
  });

  it('handles failure before ffmpeg and records non-ffmpeg error message', async () => {
    const mockSnap = {
      data: () => ({
        jobId: 'j-dl-fail',
        status: 'pending',
        classId: 'c1',
        studentUid: 's1',
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn(() => ({
            get: vi.fn().mockResolvedValue({
              data: () => ({ schedule: { timeZone: 'UTC' } }),
            }),
          })),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: false,
            docs: [
              {
                data: () => ({
                  imagePath: 'screenshots/c1/s1/img1.jpg',
                  timestamp: { toDate: () => new Date('2026-09-19T09:15:00Z') },
                }),
              },
            ],
          }),
        };
      }
      return { doc: vi.fn() };
    });

    mockBucketFile.mockImplementationOnce(() => ({
      download: vi.fn().mockRejectedValue(new Error('Storage download network timeout')),
    }));

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockJobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: 'Storage download network timeout',
      })
    );
    const failedDlCall = mockJobUpdate.mock.calls.find(([payload]) => payload?.status === 'failed')?.[0];
    expect(failedDlCall?.ffmpegError).toBeUndefined();
    expect(failedDlCall?.errorStack).toBeUndefined();
  });

  it('purges unflagged routine screenshots when purgeScreenshotsAfterVideoCombine is enabled, while preserving flagged/irregularity evidence', async () => {
    const mockSnap = {
      data: () => ({
        jobId: 'j-purge-test',
        status: 'pending',
        classId: 'c1',
        studentUid: 's1',
        studentEmail: 's1@test.com',
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    const routineDoc1 = {
      ref: { path: 'screenshots/doc1' },
      data: () => ({
        imagePath: 'screenshots/c1/s1/img1.jpg',
        timestamp: { toDate: () => new Date('2026-09-19T09:10:00Z') },
      }),
    };

    const flaggedDocCheating = {
      ref: { path: 'screenshots/doc2_flagged' },
      data: () => ({
        imagePath: 'screenshots/c1/s1/img2_cheating.jpg',
        timestamp: { toDate: () => new Date('2026-09-19T09:20:00Z') },
        isFlagged: true,
        incidentId: 'inc_gaze_violation',
      }),
    };

    const routineDoc2 = {
      ref: { path: 'screenshots/doc3' },
      data: () => ({
        imagePath: 'screenshots/c1/s1/img3.jpg',
        timestamp: { toDate: () => new Date('2026-09-19T09:30:00Z') },
      }),
    };

    const mockLessonSet = vi.fn().mockResolvedValue();

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({
              data: () => ({
                schedule: { timeZone: 'Asia/Hong_Kong' },
                purgeScreenshotsAfterVideoCombine: true,
              }),
            }),
            collection: vi.fn().mockReturnValue({
              doc: vi.fn().mockReturnValue({
                set: mockLessonSet,
              }),
            }),
          }),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: false,
            docs: [routineDoc1, flaggedDocCheating, routineDoc2],
          }),
        };
      }
      return {
        doc: vi.fn().mockReturnValue({ set: vi.fn().mockResolvedValue() }),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ empty: true, docs: [] })
      };
    });

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockJobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'completed',
      })
    );

    // Verify bitmask was frozen into Firestore lessons collection
    expect(mockLessonSet).toHaveBeenCalledWith(
      expect.objectContaining({
        students: expect.objectContaining({
          s1: expect.objectContaining({
            sharedScreenMinutes: expect.any(Number),
            attendance: expect.any(Array),
          }),
        }),
      }),
      { merge: true }
    );

    // Only unflagged routine docs (routineDoc1, routineDoc2) should be deleted
    expect(mockBatchDelete).toHaveBeenCalledTimes(2);
    expect(mockBatchDelete).toHaveBeenCalledWith(routineDoc1.ref);
    expect(mockBatchDelete).toHaveBeenCalledWith(routineDoc2.ref);
    expect(mockBatchDelete).not.toHaveBeenCalledWith(flaggedDocCheating.ref);
    expect(mockBatchCommit).toHaveBeenCalled();
  });

  it('retains all screenshots when isTaskSubmission is true', async () => {
    const mockSnap = {
      data: () => ({
        jobId: 'j-keep-test',
        status: 'pending',
        classId: 'c1',
        taskId: 'task-1',
        attemptNumber: 1,
        studentUid: 's1',
        studentEmail: 's1@test.com',
        isTaskSubmission: true,
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    const routineDoc = {
      ref: { path: 'screenshots/doc1' },
      data: () => ({
        imagePath: 'screenshots/c1/s1/img1.jpg',
        timestamp: { toDate: () => new Date('2026-09-19T09:10:00Z') },
      }),
    };

    const attemptSetMock = vi.fn().mockResolvedValue();

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({
              data: () => ({
                schedule: { timeZone: 'Asia/Hong_Kong' },
              }),
            }),
            collection: vi.fn(() => ({
              doc: vi.fn(() => ({
                collection: vi.fn(() => ({
                  doc: vi.fn(() => ({
                    collection: vi.fn(() => ({
                      doc: vi.fn(() => ({
                        set: attemptSetMock,
                      })),
                    })),
                  })),
                })),
              })),
            })),
          }),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: false,
            docs: [routineDoc],
          }),
        };
      }
      return {
        doc: vi.fn().mockReturnValue({ set: vi.fn().mockResolvedValue() }),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ empty: true, docs: [] })
      };
    });

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockJobUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'completed',
      })
    );

    expect(mockBatchDelete).not.toHaveBeenCalled();
  });

  it('skips malformed screenshot docs missing paths, uses storagePath fallback, and cleans temp dir in finally', async () => {
    const fsModule = (await import('fs')).default;
    const mockSnap = {
      data: () => ({
        jobId: 'j-storagepath-fallback',
        status: 'pending',
        classId: 'c1',
        studentUid: 's1',
        studentEmail: 's1@test.com',
        startTime: new Date('2026-09-19T09:00:00Z'),
        endTime: new Date('2026-09-19T10:00:00Z'),
      }),
      ref: { update: mockJobUpdate },
    };

    const brokenShot = {
      id: 'broken_1',
      data: () => ({
        timestamp: { toDate: () => new Date('2026-09-19T09:05:00Z') },
        // neither imagePath nor storagePath
      }),
    };
    const storagePathOnlyShot = {
      id: 'valid_sp',
      data: () => ({
        storagePath: 'screenshots/c1/s1/fallback.jpg',
        timestamp: { toDate: () => new Date('2026-09-19T09:10:00Z') },
      }),
    };

    mockCollection.mockImplementation((name) => {
      if (name === 'classes') {
        return {
          doc: vi.fn(() => ({
            get: vi.fn().mockResolvedValue({ data: () => ({ schedule: { timeZone: 'UTC' } }) }),
          })),
        };
      }
      if (name === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({
            empty: false,
            docs: [brokenShot, storagePathOnlyShot],
          }),
        };
      }
      return {
        doc: vi.fn(() => ({ set: vi.fn().mockResolvedValue() })),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
      };
    });

    await processVideoJob({ params: { jobId: mockSnap.data().jobId }, data: mockSnap });

    expect(mockBucketFile).toHaveBeenCalledWith('screenshots/c1/s1/fallback.jpg');
    expect(mockJobUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(fsModule.rmSync).toHaveBeenCalledWith(
      expect.stringContaining('j-storagepath-fallback'),
      { recursive: true, force: true }
    );
  });
});
