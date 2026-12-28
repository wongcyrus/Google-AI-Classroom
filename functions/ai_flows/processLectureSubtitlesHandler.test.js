import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockDocGet,
  mockClassDocGet,
  mockMetaDocGet,
  mockDocUpdate,
  mockDocSet,
  mockDocRef,
  mockCollectionGet,
  mockCollectionRef,
  mockSave,
  mockDownload,
  mockUpload,
  mockDelete,
  mockSetMetadata,
  mockGetMetadata,
  mockExists,
  mockGetSignedUrl,
  mockFile,
  mockBucket,
  mockGenerateWithResilience,
  mockLogJob,
} = vi.hoisted(() => {
  const mockDocGet = vi.fn();
  const mockClassDocGet = vi.fn();
  const mockMetaDocGet = vi.fn();
  const mockDocUpdate = vi.fn();
  const mockDocSet = vi.fn().mockResolvedValue();
  const mockDocRef = vi.fn((path = '') => {
    const strPath = String(path || '');
    if (strPath.endsWith('/metadata/ai')) {
      return {
        get: mockMetaDocGet,
        update: mockDocUpdate,
        set: mockDocSet,
      };
    }
    if (/^classes\/[^/]+$/.test(strPath)) {
      return {
        get: mockClassDocGet,
        update: mockDocUpdate,
        set: mockDocSet,
        collection: () => ({
          doc: () => ({
            get: mockMetaDocGet,
            update: mockDocUpdate,
            set: mockDocSet,
          }),
        }),
      };
    }
    return {
      get: mockDocGet,
      update: mockDocUpdate,
      set: mockDocSet,
    };
  });
  const mockCollectionGet = vi.fn();
  const mockCollectionRef = vi.fn((colName = '') => ({
    get: mockCollectionGet,
    doc: vi.fn((docId = '') => {
      if (colName === 'classes') {
        return mockDocRef(`classes/${docId}`);
      }
      return mockDocRef(`${colName}/${docId}`);
    }),
  }));
  const mockSave = vi.fn().mockResolvedValue();
  const mockDownload = vi.fn().mockResolvedValue();
  const mockUpload = vi.fn().mockResolvedValue();
  const mockDelete = vi.fn().mockResolvedValue();
  const mockSetMetadata = vi.fn().mockResolvedValue();
  const mockGetMetadata = vi.fn().mockResolvedValue([{ size: 1048576, metadata: {} }]);
  const mockExists = vi.fn().mockResolvedValue([true]);
  const mockGetSignedUrl = vi.fn().mockResolvedValue(['https://signed.url/file']);
  const mockFile = vi.fn(() => ({
    save: mockSave,
    download: mockDownload,
    delete: mockDelete,
    setMetadata: mockSetMetadata,
    getMetadata: mockGetMetadata,
    exists: mockExists,
    getSignedUrl: mockGetSignedUrl,
  }));
  const mockBucket = vi.fn(() => ({
    name: 'test-bucket',
    file: mockFile,
    upload: mockUpload,
  }));
  const mockGenerateWithResilience = vi.fn();
  const mockLogJob = vi.fn().mockResolvedValue('ai_job_id');

  return {
    mockDocGet,
    mockClassDocGet,
    mockMetaDocGet,
    mockDocUpdate,
    mockDocSet,
    mockDocRef,
    mockCollectionGet,
    mockCollectionRef,
    mockSave,
    mockDownload,
    mockUpload,
    mockDelete,
    mockSetMetadata,
    mockGetMetadata,
    mockExists,
    mockGetSignedUrl,
    mockFile,
    mockBucket,
    mockGenerateWithResilience,
    mockLogJob,
  };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    doc: mockDocRef,
    collection: mockCollectionRef,
  }),
  FieldValue: {
    serverTimestamp: () => 'MOCK_TIMESTAMP',
  },
}));

vi.mock('firebase-admin/storage', () => ({
  getStorage: () => ({
    bucket: mockBucket,
  }),
}));

vi.mock('firebase-functions/v2/https', () => ({
  onCall: (opts, handler) => handler || opts,
  HttpsError: class HttpsError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('firebase-functions/v2/firestore', () => ({
  onDocumentCreated: (opts, handler) => handler || opts,
}));

vi.mock('./analysisFlows.js', () => ({
  generateWithResilience: mockGenerateWithResilience,
}));

vi.mock('./jobLogger.js', () => ({
  logJob: mockLogJob,
}));

vi.mock('./cost.js', () => ({
  assertAllowedAiModel: vi.fn((m, fallback = 'gemini-3.5-flash-lite') => m || fallback),
  calculateCost: vi.fn(() => 0.042),
  estimateCost: vi.fn(() => 0.01),
  extractUsageTokens: vi.fn((res) => {
    const u = res?.usage || res?.usageMetadata || res?.raw?.usageMetadata || res || {};
    const inputTokens = u.promptTokenCount ?? u.inputTokens ?? u.promptTokens ?? 0;
    const outputTokens = u.candidatesTokenCount ?? u.outputTokens ?? u.completionTokens ?? 0;
    const thoughtsTokens = u.thoughtsTokens ?? u.thoughtsTokenCount ?? 0;
    return {
      inputTokens,
      outputTokens,
      thoughtsTokens,
      totalTokens: u.totalTokens ?? u.totalTokenCount ?? (inputTokens + outputTokens + thoughtsTokens),
    };
  }),
}));

import {
  processLectureSubtitles,
  processLectureSubtitleJob,
  handleReconcileLectureRecordings,
} from './processLectureSubtitles.js';

const teacherAuth = { uid: 'teacher_1', token: { email: 'teacher_1@vtc.edu.hk', role: 'teacher', email_verified: true } };

describe('processLectureSubtitles Callable Cloud Function Handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClassDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ ownerUid: 'teacher_1', isLectureSubtitlesEnabled: true, aiQuota: 100 }),
    });
    mockMetaDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ aiUsedQuota: 0 }),
    });
  });

  it('rejects unauthenticated callers and teachers from other classes', async () => {
    await expect(
      processLectureSubtitles({ auth: null, data: { classId: 'c1', sessionId: 's1' } })
    ).rejects.toMatchObject({ code: 'unauthenticated' });

    await expect(
      processLectureSubtitles({
        auth: { uid: 'other_teacher', token: { role: 'teacher', email: 'other@vtc.edu.hk', email_verified: true } },
        data: { classId: 'c1', sessionId: 's1' },
      })
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('throws invalid-argument error if classId or sessionId is missing', async () => {
    await expect(processLectureSubtitles({ auth: teacherAuth, data: { sessionId: 's1' } })).rejects.toMatchObject({
      code: 'invalid-argument',
    });
    await expect(processLectureSubtitles({ auth: teacherAuth, data: { classId: 'c1' } })).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });

  it('throws not-found error if session document does not exist', async () => {
    mockDocGet.mockResolvedValueOnce({ exists: false });

    await expect(
      processLectureSubtitles({ auth: teacherAuth, data: { classId: 'c1', sessionId: 's1' } })
    ).rejects.toMatchObject({
      code: 'not-found',
    });
  });

  it('throws invalid-argument error if session document has no storagePath', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ title: 'Test Session' }),
    });

    await expect(
      processLectureSubtitles({ auth: teacherAuth, data: { classId: 'c1', sessionId: 's1' } })
    ).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });

  it('processes lecture subtitles successfully, saves VTT/SRT, and updates session to ready', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'React Fundamentals',
        topic: 'Hooks',
        storagePath: 'recordings/c1/s1/lecture.webm',
      }),
    });

    const mockAiResponse = {
      response: {
        usage: { promptTokens: 1000, completionTokens: 200 },
        text: JSON.stringify({
          chapters: [{ timeSeconds: 0, title: 'Introduction' }],
          segments: [
            {
              start: 1.0,
              end: 5.0,
              original: 'Hello class',
              translations: {
                en: 'Hello class',
                'zh-Hant': '同學們好',
              },
            },
          ],
        }),
      },
      modelUsed: 'gemini-3.8-flash',
    };

    mockGenerateWithResilience.mockResolvedValueOnce(mockAiResponse);

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
        targetLanguages: ['en', 'zh-Hant'],
      },
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe('ready');
    expect(result.chapters).toHaveLength(1);
    expect(result.vttUrls).toHaveProperty('en');
    expect(result.srtUrls).toHaveProperty('zh-Hant');

    // Verify storage saves were called for each language
    expect(mockSave).toHaveBeenCalled();

    // Verify Firestore updates
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        segmentCount: 1,
        aiCost: 0.042,
        aiModelUsed: 'gemini-3.8-flash',
      })
    );

    expect(mockLogJob).toHaveBeenCalledWith(
      expect.objectContaining({
        classId: 'c1',
        status: 'completed',
      })
    );
  });

  it('processes lecture subtitles prioritizing audioStoragePath when available', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'React Fundamentals',
        storagePath: 'recordings/c1/s1/lecture.webm',
        audioStoragePath: 'recordings/c1/s1/lecture_audio.webm',
      }),
    });

    const mockAiResponse = {
      response: {
        usage: { promptTokens: 300, completionTokens: 80 },
        text: JSON.stringify({
          chapters: [{ timeSeconds: 0, title: 'Audio Intro' }],
          segments: [
            {
              start: 0.5,
              end: 3.0,
              original: 'Audio track transcription',
              translations: { en: 'Audio track transcription' },
            },
          ],
        }),
      },
      modelUsed: 'gemini-3.8-flash',
    };

    mockGenerateWithResilience.mockResolvedValueOnce(mockAiResponse);

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
        targetLanguages: ['en'],
      },
    });

    expect(result.success).toBe(true);
    // Verify Gemini was called with the pure audio URI
    expect(mockGenerateWithResilience).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.arrayContaining([
          expect.objectContaining({ media: { url: 'gs://test-bucket/recordings/c1/s1/lecture_audio_normalized.mp3', contentType: 'audio/mpeg' } }),
        ]),
      }),
      expect.any(String)
    );

    // Verify transcriptionSource is stamped in Firestore
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'generating_subtitles',
        transcriptionSource: 'audio_only',
      })
    );
  });

  it('handles JSON parse errors and marks status as subtitles_failed', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'React Fundamentals',
        storagePath: 'recordings/c1/s1/lecture.webm',
      }),
    });

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: 'This is not valid JSON at all!',
      },
      modelUsed: 'gemini-3.8-flash',
    });

    await expect(
      processLectureSubtitles({
        auth: teacherAuth,
        data: {
          classId: 'c1',
          sessionId: 's1',
          transcriptionMode: 'flash_lite',
        },
      })
    ).rejects.toMatchObject({
      code: 'internal',
    });

    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'subtitles_failed',
      })
    );

    expect(mockLogJob).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
      })
    );
  });

  it('processes long audio with single-pass whole-audio ingestion via gemini-3.8-flash', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Full 1-Hour Lecture',
        storagePath: 'recordings/c1/s1/lecture.webm',
        audioStoragePath: 'recordings/c1/s1/lecture_audio.webm',
        durationSeconds: 3600,
      }),
    });

    const mockAiResponse = {
      response: {
        usage: { promptTokens: 3500, completionTokens: 1200 },
        text: JSON.stringify({
          chapters: [
            { timeSeconds: 0, title: 'Introduction & Setup' },
            { timeSeconds: 1800, title: 'Deep Dive Architecture' },
          ],
          segments: [
            {
              start: 1.0,
              end: 4.5,
              original: '今日我哋會講 Cloud Architecture。',
              translations: {
                en: 'Today we will discuss Cloud Architecture.',
                'zh-Hant': '今天我們將討論雲端架構。',
                'zh-Hans': '今天我们将讨论云端架构。',
              },
            },
            {
              start: 5.0,
              end: 9.0,
              original: '請確保已經登入 GCP Console。',
              translations: {
                en: 'Please ensure you are logged into GCP Console.',
                'zh-Hant': '請確保已經登入 GCP 控制台。',
                'zh-Hans': '请确保已经登录 GCP 控制台。',
              },
            },
          ],
        }),
      },
      modelUsed: 'gemini-3.8-flash',
    };

    mockGenerateWithResilience.mockResolvedValueOnce(mockAiResponse);

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
        targetLanguages: ['en', 'zh-Hant', 'zh-Hans'],
      },
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe('ready');
    expect(result.chapters).toHaveLength(2);
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        segmentCount: 2,
        aiModelUsed: 'gemini-3.8-flash',
      })
    );
    expect(mockGenerateWithResilience).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          thinkingConfig: { thinkingBudget: 0 },
          maxOutputTokens: 65536,
        }),
        prompt: expect.arrayContaining([
          expect.objectContaining({ media: { url: 'gs://test-bucket/recordings/c1/s1/lecture_audio_normalized.mp3', contentType: 'audio/mpeg' } }),
        ]),
      }),
      'gemini-3.8-flash'
    );
  });

  it('translates missing languages in batches when master cues lack target translations', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Database Systems',
        storagePath: 'recordings/c1/s1/lecture.webm',
        audioStoragePath: 'recordings/c1/s1/lecture_audio.webm',
        durationSeconds: 600,
      }),
    });

    // Primary AI response contains segments with only original text (missing zh-Hans)
    const mockPrimaryResponse = {
      response: {
        usage: { promptTokens: 1000, completionTokens: 150 },
        text: JSON.stringify({
          chapters: [
            { timeSeconds: 0, title: 'Intro' },
            { timeSeconds: 300, title: 'Trade-offs' },
          ],
          segments: [
            {
              start: 0.5,
              end: 3.5,
              original: 'SQL vs NoSQL trade-offs',
              translations: {
                en: 'SQL vs NoSQL trade-offs',
                'zh-Hant': 'SQL 與 NoSQL 的權衡',
              },
            },
          ],
        }),
      },
      modelUsed: 'gemini-3.5-flash-lite',
    };

    // Translation fallback response providing zh-Hans
    const mockTranslationResponse = {
      response: {
        usage: { promptTokens: 100, completionTokens: 40 },
        text: JSON.stringify([
          {
            'zh-Hans': 'SQL 与 NoSQL 的权衡',
          },
        ]),
      },
      modelUsed: 'gemini-3.5-flash-lite',
    };

    mockGenerateWithResilience
      .mockResolvedValueOnce(mockPrimaryResponse)
      .mockResolvedValueOnce(mockTranslationResponse);

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
        targetLanguages: ['en', 'zh-Hant', 'zh-Hans'],
      },
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe('ready');
    expect(mockGenerateWithResilience).toHaveBeenCalledTimes(2);
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        segmentCount: 1,
      })
    );
  });

  it('synthesizes YouTube chapters when AI model output lacks chapters', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Microservices Design',
        storagePath: 'recordings/c1/s1/lecture.webm',
        audioStoragePath: 'recordings/c1/s1/lecture_audio.webm',
        durationSeconds: 1200,
      }),
    });

    // Primary response with empty chapters array
    const mockPrimaryResponse = {
      response: {
        usage: { promptTokens: 800, completionTokens: 100 },
        text: JSON.stringify({
          chapters: [],
          segments: [
            {
              start: 0.0,
              end: 10.0,
              original: 'First topic overview',
              translations: { en: 'First topic overview' },
            },
            {
              start: 600.0,
              end: 610.0,
              original: 'Docker containers',
              translations: { en: 'Docker containers' },
            },
          ],
        }),
      },
      modelUsed: 'gemini-3.5-flash-lite',
    };

    // Chapter fallback synthesis response
    const mockChapterResponse = {
      response: {
        usage: { promptTokens: 200, completionTokens: 50 },
        text: JSON.stringify({
          chapters: [
            { timeSeconds: 0, title: 'Introduction' },
            { timeSeconds: 600, title: 'Containers Deep Dive' },
          ],
        }),
      },
      modelUsed: 'gemini-3.5-flash-lite',
    };

    mockGenerateWithResilience
      .mockResolvedValueOnce(mockPrimaryResponse)
      .mockResolvedValueOnce(mockChapterResponse);

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
        targetLanguages: ['en'],
      },
    });

    expect(result.success).toBe(true);
    expect(result.chapters).toHaveLength(2);
    expect(result.chapters[1].title).toBe('Containers Deep Dive');
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        chapters: expect.arrayContaining([
          expect.objectContaining({ timeSeconds: 600, title: 'Containers Deep Dive' }),
        ]),
      })
    );
  });

  it('skips subtitle processing when isLectureSubtitlesEnabled is false on class document', async () => {
    // 1. Session doc
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Lecture 1',
        storagePath: 'recordings/c1/s1/lecture.webm',
      }),
    });

    // 2. Class doc with subtitles disabled
    mockClassDocGet.mockResolvedValue({
      exists: true,
      data: () => ({
        ownerUid: 'teacher_1',
        isLectureSubtitlesEnabled: false,
      }),
    });

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
      },
    });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('subtitles_disabled_by_class_policy');
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        subtitlesDisabled: true,
      })
    );
  });

  it('fetches sttPromptId and translationPromptId from prompts collection', async () => {
    // 1. Session doc
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Prompt IDs Test',
        storagePath: 'recordings/c1/s1/lecture.webm',
        normalizedAudioStoragePath: 'recordings/c1/s1/lecture_audio_normalized.mp3',
      }),
    });

    // 2. Class doc
    mockClassDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ ownerUid: 'teacher_1', isLectureSubtitlesEnabled: true, aiQuota: 100 }),
    });

    // 3. sttPrompt doc
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ name: 'Custom Technical STT', promptText: 'Transcribe technical terms verbatim.', owner: 'teacher_1', accessLevel: 'private' }),
    });

    // 4. translationPrompt doc
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ name: 'Cantonese Colloquial', promptText: 'Translate into idiomatic Cantonese.', owner: 'teacher_1', accessLevel: 'private' }),
    });

    mockExists.mockResolvedValue([true]);
    mockGetMetadata.mockResolvedValue([{ size: 5000, metadata: {} }]);

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        usage: { promptTokens: 100, completionTokens: 50 },
        text: JSON.stringify({
          chapters: [{ timeSeconds: 0, title: 'Introduction' }],
          segments: [{ start: 0, end: 5, original: 'Technical hello', translations: { en: 'Technical hello' } }],
        }),
      },
      modelUsed: 'gemini-3.8-flash',
    });

    const result = await processLectureSubtitles({
      auth: teacherAuth,
      data: {
        classId: 'c1',
        sessionId: 's1',
        sttPromptId: 'stt_p1',
        translationPromptId: 'trans_p1',
        targetLanguages: ['en'],
      },
    });

    expect(result.success).toBe(true);
    expect(mockDocUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        subtitlesPromptName: 'Custom Technical STT',
        sttPromptName: 'Custom Technical STT',
        translationPromptName: 'Cantonese Colloquial',
      })
    );
  });

  it('blocks subtitle generation when class AI quota is exhausted', async () => {
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Quota Exceeded Lecture',
        storagePath: 'recordings/c1/s1/lecture.webm',
      }),
    });
    mockClassDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ ownerUid: 'teacher_1', isLectureSubtitlesEnabled: true, aiQuota: 5 }),
    });
    mockMetaDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ aiUsedQuota: 5 }),
    });

    await expect(
      processLectureSubtitles({
        auth: teacherAuth,
        data: { classId: 'c1', sessionId: 's1' },
      })
    ).rejects.toMatchObject({ code: 'resource-exhausted' });
    expect(mockLogJob).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'blocked-by-quota', jobType: 'lectureSubtitles' })
    );
  });
});


describe('handleReconcileLectureRecordings Function Handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClassDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ ownerUid: 'teacher_1', isLectureSubtitlesEnabled: true, aiQuota: 100 }),
    });
    mockMetaDocGet.mockResolvedValue({
      exists: true,
      data: () => ({ aiUsedQuota: 0 }),
    });
  });

  it('throws invalid-argument if classId is missing', async () => {
    await expect(handleReconcileLectureRecordings({})).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });

  it('scans candidate recordings and reconciles missing videoUrl from Cloud Storage', async () => {
    const mockUpdate = vi.fn().mockResolvedValue();
    mockCollectionGet.mockResolvedValueOnce({
      docs: [
        {
          id: 'rec_candidate_1',
          data: () => ({
            status: 'recording',
            startedAt: { toMillis: () => 1700000000000 },
          }),
          ref: {
            update: mockUpdate,
          },
        },
        {
          id: 'rec_already_ready',
          data: () => ({
            status: 'ready',
            videoUrl: 'https://video.url',
            vttUrls: { original: 'https://vtt.url' },
          }),
          ref: {
            update: vi.fn(),
          },
        },
      ],
    });

    mockExists.mockResolvedValue([true]);
    mockGetMetadata.mockResolvedValue([
      {
        size: 52428800,
        metadata: {
          durationSeconds: '120',
          firebaseStorageDownloadTokens: 'token_abc',
        },
      },
    ]);

    const result = await handleReconcileLectureRecordings({ classId: 'c1' });

    expect(result.success).toBe(true);
    expect(result.reconciledCount).toBe(1);
    expect(result.reconciledSessions[0].sessionId).toBe('rec_candidate_1');
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        durationSeconds: 120,
        fileSize: 52428800,
      })
    );
    expect(mockDocSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'pending',
        classId: 'c1',
        sessionId: 'rec_candidate_1',
        source: 'reconcile',
      }),
      { merge: true }
    );
    expect(mockGenerateWithResilience).not.toHaveBeenCalled();
  });

  it('handleReconcileLectureRecordings generates download tokens for video and audio when missing', async () => {
    const mockUpdate = vi.fn().mockResolvedValue();

    mockCollectionGet.mockResolvedValueOnce({
      docs: [
        {
          id: 'rec_no_tokens',
          data: () => ({
            status: 'recording',
            storagePath: 'recordings/c1/rec_no_tokens/lecture.webm',
            audioStoragePath: 'recordings/c1/rec_no_tokens/lecture_audio.webm',
          }),
          ref: {
            update: mockUpdate,
          },
        },
      ],
    });

    mockExists.mockResolvedValue([true]);
    mockGetMetadata.mockResolvedValue([
      {
        size: 10000,
        contentType: 'video/webm',
        metadata: {
          hasCuesIndex: 'true',
          // no firebaseStorageDownloadTokens
        },
      },
    ]);

    const result = await handleReconcileLectureRecordings({ classId: 'c1', triggerSubtitles: false });

    expect(result.success).toBe(true);
    expect(mockSetMetadata).toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        videoUrl: expect.stringContaining('alt=media&token='),
        audioUrl: expect.stringContaining('alt=media&token='),
      })
    );
  });

  it('handleReconcileLectureRecordings rejects missing classId', async () => {
    await expect(handleReconcileLectureRecordings({})).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });

  it('handleReconcileLectureRecordings marks stale recording as interrupted if no media found after 2+ hours', async () => {
    const mockUpdate = vi.fn().mockResolvedValue();
    const twoHoursAndHalfAgo = Date.now() - (2.5 * 3600 * 1000);

    mockCollectionGet.mockResolvedValueOnce({
      docs: [
        {
          id: 'rec_stale_1',
          data: () => ({
            status: 'recording',
            startedAt: { toMillis: () => twoHoursAndHalfAgo },
          }),
          ref: {
            update: mockUpdate,
          },
        },
      ],
    });

    mockExists.mockResolvedValue([false]);

    const result = await handleReconcileLectureRecordings({ classId: 'c1' });

    expect(result.success).toBe(true);
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'interrupted',
        interruptedReason: expect.stringContaining('No media files found in Cloud Storage'),
      })
    );
  });

  describe('processLectureSubtitleJob Firestore Trigger', () => {
    it('ignores job if snapshot is null or status is not pending', async () => {
      await processLectureSubtitleJob({ data: null, params: { jobId: 'j1' } });

      const notPendingSnap = {
        data: () => ({ status: 'processing' }),
        ref: { update: vi.fn() },
      };
      await processLectureSubtitleJob({ data: notPendingSnap, params: { jobId: 'j2' } });

      expect(notPendingSnap.ref.update).not.toHaveBeenCalled();
    });

    it('processes pending job and marks status completed', async () => {
      const mockJobUpdate = vi.fn().mockResolvedValue();
      const mockJobRef = { update: mockJobUpdate };

      const jobSnap = {
        ref: mockJobRef,
        data: () => ({
          status: 'pending',
          classId: 'c1',
          sessionId: 's1',
          storagePath: 'recordings/c1/s1/audio.webm',
        }),
      };

      // Mock session doc
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          title: 'AI Lecture',
          subtitlesDisabled: false,
        }),
      });

      // Mock audio file
      mockExists.mockResolvedValue([true]);
      mockGetMetadata.mockResolvedValue([{ size: 5000, metadata: {} }]);
      mockGenerateWithResilience.mockResolvedValue({
        response: {
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          text: JSON.stringify({
            chapters: [{ timeSeconds: 0, title: 'Intro' }],
            segments: [{ start: 0, end: 2, original: 'Hello', translations: { en: 'Hello' } }],
          }),
        },
        modelUsed: 'gemini-3.8-flash',
      });

      await processLectureSubtitleJob({ data: jobSnap, params: { jobId: 'j_proc' } });

      expect(mockJobUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'processing' })
      );
      expect(mockJobUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed' })
      );
    });

    it('handles job execution failure and marks status failed', async () => {
      const mockJobUpdate = vi.fn().mockResolvedValue();
      const mockJobRef = { update: mockJobUpdate };

      const jobSnap = {
        ref: mockJobRef,
        data: () => ({
          status: 'pending',
          classId: 'c1',
          sessionId: 's_err',
        }),
      };

      // Session not found causes error
      mockDocGet.mockResolvedValueOnce({
        exists: false,
      });

      await processLectureSubtitleJob({ data: jobSnap, params: { jobId: 'j_err' } });

      expect(mockJobUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed' })
      );
    });
  });
});

