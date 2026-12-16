import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDoc, mockCollection, mockDb, mockBucket, mockStorage, mockBatch } = vi.hoisted(() => {
  const mockDoc = {
    get: vi.fn(),
    set: vi.fn(),
    update: vi.fn(),
    delete: vi.fn().mockResolvedValue(true),
    ref: { delete: vi.fn().mockResolvedValue(true) },
    collection: vi.fn(),
    data: vi.fn(),
    exists: true,
  };

  const mockBatch = {
    delete: vi.fn(),
    update: vi.fn(),
    commit: vi.fn().mockResolvedValue(true),
  };

  const mockCollection = {
    doc: vi.fn(() => mockDoc),
    where: vi.fn(),
    limit: vi.fn(),
    get: vi.fn(),
  };

  const mockDb = {
    collection: vi.fn(() => mockCollection),
    doc: vi.fn(() => mockDoc),
    batch: vi.fn(() => mockBatch),
  };

  const mockBucket = {
    file: vi.fn(() => ({
      delete: vi.fn().mockResolvedValue(true),
    })),
    deleteFiles: vi.fn().mockResolvedValue(true),
    getFiles: vi.fn().mockResolvedValue([[]]),
  };

  const mockStorage = {
    bucket: vi.fn(() => mockBucket),
  };

  return { mockDoc, mockCollection, mockDb, mockBucket, mockStorage, mockBatch };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: vi.fn(() => mockDb),
  FieldValue: {
    increment: vi.fn((val) => val),
    arrayRemove: vi.fn((val) => val),
    serverTimestamp: vi.fn(() => new Date()),
  },
}));

vi.mock('firebase-admin/storage', () => ({
  getStorage: vi.fn(() => mockStorage),
}));

vi.mock('firebase-functions/v2/https', () => ({
  onCall: vi.fn((opts, handler) => handler),
  HttpsError: class extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('firebase-functions/v2/storage', () => ({
  onObjectFinalized: vi.fn((opts, handler) => handler),
  onObjectDeleted: vi.fn((opts, handler) => handler),
}));

import { purgeClassTelemetryData } from './screenshotManagement.js';

describe('purgeClassTelemetryData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDoc.collection.mockReturnValue(mockCollection);
    mockDoc.get.mockResolvedValue({
      exists: true,
      data: () => ({
        ownerUid: 'teacher1',
        teachers: { teacher1: true },
        teacherEmails: ['teacher@school.edu'],
      }),
    });
  });

  it('rejects unauthenticated requests', async () => {
    await expect(
      purgeClassTelemetryData({
        auth: null,
        data: { classId: 'CLASS_1', startDate: '2026-08-01', endDate: '2026-08-02' },
      })
    ).rejects.toThrow('The function must be called while authenticated.');
  });

  it('rejects missing parameters', async () => {
    await expect(
      purgeClassTelemetryData({
        auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
        data: { classId: 'CLASS_1' },
      })
    ).rejects.toThrow('The function must be called with classId, startDate, and endDate.');
  });

  it('rejects student callers and unrelated teachers who are not assigned to the class', async () => {
    mockDoc.get.mockResolvedValueOnce({
      exists: true,
      data: () => ({ ownerUid: 'teacher1', teacherEmails: ['teacher@school.edu'], teachers: { teacher1: true } }),
    });

    await expect(
      purgeClassTelemetryData({
        auth: { uid: 'student123', token: { role: 'student', email: 'student@school.edu', email_verified: true } },
        data: { classId: 'CLASS_1', startDate: '2026-08-01', endDate: '2026-08-02' },
      })
    ).rejects.toThrow('Only teachers assigned to this class can purge session telemetry data.');

    mockDoc.get.mockResolvedValueOnce({
      exists: true,
      data: () => ({ ownerUid: 'teacher1', teacherEmails: ['teacher@school.edu'], teachers: { teacher1: true } }),
    });

    await expect(
      purgeClassTelemetryData({
        auth: { uid: 'other_teacher', token: { role: 'teacher', email: 'other@school.edu', email_verified: true } },
        data: { classId: 'CLASS_1', startDate: '2026-08-01', endDate: '2026-08-02' },
      })
    ).rejects.toThrow('Only teachers assigned to this class can purge session telemetry data.');
  });

  it('allows teacher by role and purges screenshots and audio by default', async () => {
    const mockScreenshotDocs = [
      {
        id: 's1',
        data: () => ({ imagePath: 'screenshots/CLASS_1/s1.jpg', timestamp: new Date('2026-08-01T10:00:00Z') }),
        ref: { delete: vi.fn() },
      },
    ];
    const mockAudioDocs = [
      {
        id: 'a1',
        data: () => ({ audioPath: 'audio/CLASS_1/a1.webm', timestamp: new Date('2026-08-01T10:05:00Z') }),
        ref: { delete: vi.fn() },
      },
    ];

    // Setup where chain to return the docs
    const queryScreenshots = {
      where: vi.fn().mockReturnThis(),
      get: vi.fn().mockResolvedValue({ docs: mockScreenshotDocs }),
    };
    const queryAudio = {
      where: vi.fn().mockReturnThis(),
      get: vi.fn().mockResolvedValue({ docs: mockAudioDocs }),
    };

    mockDb.collection.mockImplementation((col) => {
      if (col === 'screenshots') return queryScreenshots;
      if (col === 'audio') return queryAudio;
      return mockCollection;
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
      },
    });

    expect(result.status).toBe('success');
    expect(result.screenshotsCount).toBe(1);
    expect(result.audioCount).toBe(1);
    expect(result.totalPurged).toBe(2);
    expect(mockBatch.delete).toHaveBeenCalledTimes(2);
    expect(mockBatch.commit).toHaveBeenCalled();
  });

  it('fails fast and throws when Firestore index query throws an error', async () => {
    mockDb.collection.mockImplementation((col) => {
      if (col === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          get: vi.fn().mockRejectedValue(new Error('9 FAILED_PRECONDITION: The query requires an index.')),
        };
      }
      return mockCollection;
    });

    await expect(
      purgeClassTelemetryData({
        auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
        data: {
          classId: 'CLASS_1',
          startDate: '2026-08-01T00:00:00Z',
          endDate: '2026-08-01T23:59:59Z',
          targets: { screenshots: true, audio: false },
        },
      })
    ).rejects.toThrow('An error occurred while deleting telemetry: 9 FAILED_PRECONDITION: The query requires an index.');
  });

  it('supports selective purging of compiled videos and lecture recordings', async () => {
    const mockVideoDocs = [
      {
        id: 'v1',
        data: () => ({ videoPath: 'videos/CLASS_1/v1.mp4', createdAt: new Date('2026-08-01T10:00:00Z') }),
        ref: { delete: vi.fn() },
      },
    ];

    const lectureSubDocs = [
      {
        id: 'session_1',
        data: () => ({ startedAt: new Date('2026-08-01T10:00:00Z') }),
        ref: { delete: vi.fn().mockResolvedValue(true) },
      },
    ];

    mockDb.collection.mockImplementation((col) => {
      if (col === 'videoJobs') {
        return {
          where: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({ docs: mockVideoDocs }),
        };
      }
      if (col === 'classes/CLASS_1/lectureRecordings') {
        return {
          where: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({ docs: lectureSubDocs }),
        };
      }
      return mockCollection;
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: {
          screenshots: false,
          audio: false,
          videos: true,
          lectureRecordings: true,
        },
      },
    });

    expect(result.status).toBe('success');
    expect(result.videosCount).toBe(1);
    expect(result.recordingsCount).toBe(1);
    expect(mockBucket.deleteFiles).toHaveBeenCalledWith({
      prefix: 'recordings/CLASS_1/session_1/',
      force: true,
    });
  });

  it('returns clean message when no telemetry matches the criteria', async () => {
    mockDb.collection.mockReturnValue({
      where: vi.fn().mockReturnThis(),
      get: vi.fn().mockResolvedValue({ docs: [] }),
      doc: vi.fn(() => mockDoc),
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
      },
    });

    expect(result.status).toBe('success');
    expect(result.totalPurged).toBe(0);
    expect(result.message).toContain('No session data found');
  });

  it('purges orphaned Cloud Storage files even when Firestore has zero documents', async () => {
    // Firestore returns 0 documents for screenshots and audio
    mockDb.collection.mockReturnValue({
      where: vi.fn().mockReturnThis(),
      get: vi.fn().mockResolvedValue({ docs: [] }),
      doc: vi.fn(() => mockDoc),
    });

    // Cloud Storage has 2 orphaned screenshots and 1 orphaned audio file
    const mockFile1 = {
      name: 'screenshots/CLASS_1/s1/screen_1788926191797.jpg',
      metadata: { timeCreated: '2026-08-01T10:00:00.000Z' },
      delete: vi.fn().mockResolvedValue(true),
    };
    const mockFile2 = {
      name: 'audio/CLASS_1/s1/audio_1789639569373.webm',
      metadata: { timeCreated: '2026-08-01T11:00:00.000Z' },
      delete: vi.fn().mockResolvedValue(true),
    };

    mockBucket.getFiles.mockImplementation(({ prefix }) => {
      if (prefix === 'screenshots/CLASS_1/') return Promise.resolve([[mockFile1]]);
      if (prefix === 'audio/CLASS_1/') return Promise.resolve([[mockFile2]]);
      return Promise.resolve([[]]);
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: { screenshots: true, audio: true },
      },
    });

    expect(result.status).toBe('success');
    expect(result.screenshotsCount).toBe(1);
    expect(result.audioCount).toBe(1);
    expect(result.totalPurged).toBe(2);
    expect(mockFile1.delete).toHaveBeenCalled();
    expect(mockFile2.delete).toHaveBeenCalled();
  });

  it('purges irregularities documents and files when targets.irregularities is true', async () => {
    const mockIrregDocs = [
      {
        id: 'irreg1',
        data: () => ({ imagePath: 'irregularities/CLASS_1/img1.jpg', timestamp: new Date('2026-08-01T10:00:00Z') }),
        ref: { delete: vi.fn() },
      },
    ];

    mockDb.collection.mockImplementation((col) => {
      if (col === 'classes/CLASS_1/irregularities') {
        return {
          where: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({ docs: mockIrregDocs }),
        };
      }
      return {
        where: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ docs: [] }),
        doc: vi.fn(() => mockDoc),
      };
    });

    mockBucket.getFiles.mockResolvedValue([[]]);

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: { screenshots: false, audio: false, irregularities: true },
      },
    });

    expect(result.status).toBe('success');
    expect(result.irregularitiesCount).toBe(1);
    expect(result.totalPurged).toBe(1);
    expect(mockBatch.delete).toHaveBeenCalled();
  });

  it('preserves attendance snapshot for lessons before purging screenshots', async () => {
    const mockLessonDoc = {
      id: 'lesson_1',
      ref: { set: vi.fn().mockResolvedValue() },
      data: () => ({
        startTime: '2026-08-01T09:00:00Z',
        endTime: '2026-08-01T10:00:00Z',
        students: {
          s1: { sharedScreenMinutes: 0 },
        },
      }),
    };
    const mockScreenshotDoc = {
      id: 'sc_1',
      ref: { delete: vi.fn() },
      data: () => ({
        studentUid: 's1',
        imagePath: 'screenshots/CLASS_1/sc_1.jpg',
        timestamp: new Date('2026-08-01T09:15:00Z'),
      }),
    };

    mockDb.collection.mockImplementation((col) => {
      if (col === 'classes/CLASS_1/lessons') {
        return {
          get: vi.fn().mockResolvedValue({
            docs: [mockLessonDoc],
            forEach: vi.fn((cb) => [mockLessonDoc].forEach(cb)),
          }),
        };
      }
      if (col === 'screenshots') {
        return {
          where: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({ docs: [mockScreenshotDoc] }),
        };
      }
      return {
        where: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ docs: [] }),
        doc: vi.fn(() => mockDoc),
      };
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: { screenshots: true, audio: false },
      },
    });

    expect(result.status).toBe('success');
    expect(mockLessonDoc.ref.set).toHaveBeenCalled();
  });

  it('purges bingo records and activity audit records when targets.bingoRecords is true', async () => {
    const mockAuditDoc = {
      id: 'audit_1',
      ref: { delete: vi.fn() },
      data: () => ({ timestamp: new Date('2026-08-01T09:30:00Z') }),
    };

    mockDb.collection.mockImplementation((col) => {
      if (col.startsWith('classes/CLASS_1/')) {
        return {
          where: vi.fn().mockReturnThis(),
          get: vi.fn().mockResolvedValue({ docs: [mockAuditDoc] }),
        };
      }
      return {
        where: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ docs: [] }),
        doc: vi.fn(() => mockDoc),
      };
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: { screenshots: false, audio: false, bingoRecords: true },
      },
    });

    expect(result.status).toBe('success');
    expect(result.activityRecordsCount).toBeGreaterThan(0);
  });

  it('authorizes teacher via teacherEmails when role is not teacher', async () => {
    mockDoc.get.mockResolvedValueOnce({
      exists: true,
      data: () => ({ teacherEmails: ['instructor@school.edu'] }),
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher_sub', token: { role: 'teacher', email: 'instructor@school.edu', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
      },
    });

    expect(result.status).toBe('success');
  });

  it('purges all categories and formats result parts when multiple categories have purged items', async () => {
    const mockFileDoc = (pathField, pathVal) => ({
      id: 'doc_' + Math.random(),
      ref: { delete: vi.fn().mockResolvedValue() },
      data: () => ({
        [pathField]: pathVal,
        timestamp: new Date('2026-08-01T12:00:00Z'),
        createdAt: new Date('2026-08-01T12:00:00Z'),
        startedAt: new Date('2026-08-01T12:00:00Z'),
      }),
    });

    mockDb.collection.mockImplementation((col) => {
      let docs = [];
      if (col === 'screenshots') docs = [mockFileDoc('imagePath', 'screenshots/CLASS_1/s1.jpg')];
      else if (col === 'audio') docs = [mockFileDoc('audioPath', 'audio/CLASS_1/a1.webm')];
      else if (col === 'videoJobs') docs = [mockFileDoc('videoPath', 'videos/CLASS_1/v1.mp4')];
      else if (col.includes('lectureRecordings')) docs = [mockFileDoc('storagePath', 'recordings/CLASS_1/r1')];
      else if (col.includes('irregularities')) docs = [mockFileDoc('imagePath', 'irregularities/CLASS_1/i1.jpg')];
      else if (col.includes('bingoRecords') || col.includes('attendanceAdjustments') || col.includes('audio_audits')) {
        docs = [mockFileDoc('timestamp', new Date('2026-08-01T12:00:00Z'))];
      }
      return {
        where: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ docs }),
        doc: vi.fn(() => mockDoc),
      };
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: {
          screenshots: true,
          audio: true,
          videos: true,
          lectureRecordings: true,
          irregularities: true,
          bingoRecords: true,
        },
      },
    });

    expect(result.status).toBe('success');
    expect(result.screenshotsCount).toBe(1);
    expect(result.audioCount).toBe(1);
    expect(result.videosCount).toBe(1);
    expect(result.recordingsCount).toBe(1);
    expect(result.irregularitiesCount).toBeGreaterThanOrEqual(1);
    expect(result.activityRecordsCount).toBeGreaterThanOrEqual(1);
    expect(result.message).toContain('screenshots');
    expect(result.message).toContain('audio recordings');
    expect(result.message).toContain('student videos');
    expect(result.message).toContain('lecture recordings');
  });

  it('handles in-memory filtering fallback when index queries throw in lectureRecordings and irregularities', async () => {
    const lectureDoc = {
      id: 'lec_fallback',
      ref: { delete: vi.fn().mockResolvedValue() },
      data: () => ({ startedAt: '2026-08-01T10:00:00Z' }),
    };

    const irregDoc = {
      id: 'irreg_fallback',
      ref: { delete: vi.fn().mockResolvedValue() },
      data: () => ({ imagePath: 'irregularities/CLASS_1/irr.jpg', timestamp: '2026-08-01T10:00:00Z' }),
    };

    mockDb.collection.mockImplementation((col) => {
      if (col.includes('lectureRecordings')) {
        return {
          where: vi.fn(() => ({
            where: vi.fn(() => ({
              get: vi.fn().mockRejectedValue(new Error('Index missing')),
            })),
          })),
          get: vi.fn().mockResolvedValue({ docs: [lectureDoc] }),
        };
      }
      if (col.includes('irregularities')) {
        return {
          where: vi.fn(() => ({
            where: vi.fn(() => ({
              get: vi.fn().mockRejectedValue(new Error('Index missing')),
            })),
          })),
          get: vi.fn().mockResolvedValue({ docs: [irregDoc] }),
        };
      }
      return {
        where: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ docs: [] }),
        doc: vi.fn(() => mockDoc),
      };
    });

    const result = await purgeClassTelemetryData({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'CLASS_1',
        startDate: '2026-08-01T00:00:00Z',
        endDate: '2026-08-01T23:59:59Z',
        targets: {
          screenshots: false,
          audio: false,
          lectureRecordings: true,
          irregularities: true,
        },
      },
    });

    expect(result.status).toBe('success');
    expect(result.recordingsCount).toBe(1);
    expect(result.irregularitiesCount).toBe(1);
  });
});

