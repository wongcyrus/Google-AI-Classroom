import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockDocGet = vi.fn();
const mockDocUpdate = vi.fn().mockResolvedValue(true);
const mockDocSet = vi.fn().mockResolvedValue(true);
const mockCollectionWhereGet = vi.fn().mockResolvedValue({ docs: [] });
const mockCollectionGet = vi.fn().mockResolvedValue({ docs: [] });

vi.mock('./firebase.js', () => ({}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    projectId: 'it114115-dev-2026',
    doc: (path) => ({
      path,
      get: () => mockDocGet(path),
      update: (data) => mockDocUpdate(path, data),
      set: (data, opts) => mockDocSet(path, data, opts),
    }),
    collection: (path) => ({
      get: () => mockCollectionGet(path),
      where: () => ({
        get: () => mockCollectionWhereGet(path),
      }),
    }),
  }),
  FieldValue: {
    serverTimestamp: () => 'MOCK_SERVER_TIMESTAMP',
    delete: () => 'FIELD_DELETED',
  },
}));

vi.mock('firebase-admin/storage', () => ({
  getStorage: () => ({
    app: { options: { storageBucket: 'test-bucket.firebasestorage.app' } },
    bucket: () => ({ name: 'test-bucket.firebasestorage.app' }),
  }),
}));

const mockGenerateWithResilience = vi.fn();
vi.mock('./analysisFlows.js', () => ({
  generateWithResilience: (...args) => mockGenerateWithResilience(...args),
}));

vi.mock('./jobLogger.js', () => ({
  logJob: vi.fn().mockResolvedValue(true),
}));

const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'msg-123' });
const mockCreateTransport = vi.fn(() => ({
  sendMail: (...args) => mockSendMail(...args),
}));

vi.mock('nodemailer', () => ({
  default: {
    createTransport: (...args) => mockCreateTransport(...args),
  },
}));

import {
  formatSecondsToMmSs,
  parseTimestampToSeconds,
  offsetTranscriptTimestamps,
  isLongClipTranscriptTruncated,
  resolveAudioMimeType,
  reconcileMeetingRosterResults,
  handlePrepareProjectLogQuestions,
  handleEvaluateSupervisorPerformance,
  handleAnalyzeProjectMeeting,
  analyzeProjectMeeting,
  generateMeetingEmailHtml,
  handleEmailProjectMeetingReport,
  emailProjectMeetingReport,
  handleBatchEmailProjectMeetingReports,
  batchEmailProjectMeetingReports,
  handleGetStudentProjectRecords,
} from './projectMeetingFlows.js';

describe('projectMeetingFlows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('detects prematurely truncated transcripts on 20-minute (1200s) clips', () => {
    expect(isLongClipTranscriptTruncated('[00:10] Speaker 1: Short clip.', 180)).toBe(false);
    // 20-min (1200s) clip that stopped at [03:15] (195s < 540s) due to a silence pause
    const cutEarly =
      '[00:05] Speaker 1: Welcome to our 20-minute project supervision meeting.\n[01:40] Speaker 2: I am presenting the database schema and API routes today.\n[03:15] Speaker 1: Let me check your code.';
    expect(isLongClipTranscriptTruncated(cutEarly, 1200)).toBe(true);
    // 20-min (1200s) clip that continued through [18:45] (1125s >= 540s)
    const full20Min = `${cutEarly}\n[12:30] Speaker 3: Here is my frontend demo.\n[18:45] Speaker 1: Great job everyone, see you next week.`;
    expect(isLongClipTranscriptTruncated(full20Min, 1200)).toBe(false);
  });

  it('formats and shifts multi-clip timestamps accurately', () => {
    expect(formatSecondsToMmSs(125)).toBe('02:05');
    expect(parseTimestampToSeconds('[02:05]')).toBe(125);
    const shifted = offsetTranscriptTimestamps(
      '[00:10] Speaker 1: Welcome back to Part 2.\n[01:20] Speaker 2: Here is the backend demo.',
      300
    );
    expect(shifted).toContain('[05:10] Speaker 1: Welcome back to Part 2.');
    expect(shifted).toContain('[06:20] Speaker 2: Here is the backend demo.');
  });

  it('resolves audio MIME types for Android WebM and iOS Safari M4A/MP4', () => {
    expect(resolveAudioMimeType('clip_1.webm')).toBe('audio/webm');
    expect(resolveAudioMimeType('clip_1.m4a')).toBe('audio/mp4');
    expect(resolveAudioMimeType('clip_1.mp3')).toBe('audio/mpeg');
    expect(resolveAudioMimeType('clip_1.bin', 'audio/mp4; codecs=mp4a.40.2')).toBe('audio/mp4');
  });

  it('reconciles roster attendance honoring 1-tap voiceAnchors, Student PC screenClips, and manual supervisor overrides', () => {
    const members = [
      { uid: 'stu_1', email: 'alice@stu.vtc.edu.hk', name: 'Alice Chan', role: 'Leader' },
      { uid: 'stu_2', email: 'bob@stu.vtc.edu.hk', name: 'Bob Lee', role: 'Member' },
      { uid: 'stu_3', email: 'charlie@stu.vtc.edu.hk', name: 'Charlie Wong', role: 'Member' },
    ];

    const { attendanceRecord, studentContributions } = reconcileMeetingRosterResults({
      members,
      existingAttendance: [
        { uid: 'stu_3', email: 'charlie@stu.vtc.edu.hk', status: 'late', teacherVerified: true },
      ],
      aiAttendance: [
        {
          uid: 'stu_1',
          email: 'alice@stu.vtc.edu.hk',
          name: 'Alice Chan',
          status: 'present',
          speakingContribution: 'high',
          evidence: '[00:35] Presented React UI.',
          firstHeardTimestamp: '00:35',
        },
      ],
      aiContributions: [
        {
          email: 'alice@stu.vtc.edu.hk',
          workCompleted: ['Built ProjectMeetingsView UI'],
          currentChallenges: ['CSS responsive layout'],
          actionItemsNextWeek: ['Add unit tests'],
          aiContributionAssessment: 'Strong progress.',
          timestamps: ['00:35'],
        },
      ],
      // Bob didn't get matched by AI name, but Supervisor tapped Speaking Now AND Bob shared his PC screen!
      voiceAnchors: [
        { timeSeconds: 140, timestamp: '02:20', studentUid: 'stu_2', email: 'bob@stu.vtc.edu.hk', name: 'Bob Lee' },
      ],
      screenClips: [
        { studentUid: 'stu_2', studentEmail: 'bob@stu.vtc.edu.hk', studentName: 'Bob Lee', label: 'Part 2 — Bob PC' },
      ],
    });

    expect(attendanceRecord).toHaveLength(3);
    const alice = attendanceRecord.find((a) => a.uid === 'stu_1');
    const bob = attendanceRecord.find((a) => a.uid === 'stu_2');
    const charlie = attendanceRecord.find((a) => a.uid === 'stu_3');

    expect(alice.status).toBe('present');
    expect(bob.status).toBe('present');
    expect(bob.teacherVerified).toBe(true);
    expect(bob.evidence).toContain('02:20');
    expect(charlie.status).toBe('late');
    expect(charlie.teacherVerified).toBe(true);

    const bobContrib = studentContributions.find((c) => c.uid === 'stu_2');
    expect(bobContrib.timestamps).toContain('02:20');
  });

  it('executes Two-Stage gemini-3.5-transcribe diarization + gemini-3.8-flash reasoning across grouped audioClips', async () => {
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/it114115') {
        return { exists: true, data: () => ({ ownerUid: 'teacher_1', aiQuota: 100 }) };
      }
      if (path === 'classes/it114115/projectMeetings/m_wk5') {
        return {
          exists: true,
          data: () => ({
            groupId: 'grp_1',
            groupName: 'Group 1 - AI Smart Inventory',
            weekNumber: 5,
            title: 'Week 5 Progress Review',
            supervisorEmail: 'cywong@vtc.edu.hk',
            supervisorName: 'Dr. Wong',
            audioClips: [
              {
                clipId: 'c1',
                label: 'Part 1',
                storagePath: 'projectMeetings/it114115/grp_1/m_wk5/clip_1.webm',
                durationSeconds: 120,
                mimeType: 'audio/webm',
                presenterStudentName: 'Alice Chan',
              },
              {
                clipId: 'c2',
                label: 'Part 2',
                storagePath: 'projectMeetings/it114115/grp_1/m_wk5/clip_2.m4a',
                durationSeconds: 180,
                mimeType: 'audio/mp4',
                presenterStudentName: 'Bob Lee',
              },
            ],
            voiceAnchors: [
              { timeSeconds: 15, timestamp: '00:15', studentUid: 'stu_1', email: 'alice@stu.vtc.edu.hk', name: 'Alice Chan', clipIndex: 0 },
            ],
            screenClips: [
              { studentUid: 'stu_1', studentEmail: 'alice@stu.vtc.edu.hk', studentName: 'Alice Chan', label: 'Alice PC Screen', durationSeconds: 115 },
            ],
          }),
        };
      }
      if (path === 'classes/it114115/projectGroups/grp_1') {
        return {
          exists: true,
          data: () => ({
            name: 'Group 1 - AI Smart Inventory',
            projectTopic: 'Edge Vision Tracker',
            supervisorEmail: 'cywong@vtc.edu.hk',
            supervisorName: 'Dr. Wong',
            members: [
              { uid: 'stu_1', email: 'alice@stu.vtc.edu.hk', name: 'Alice Chan', role: 'Leader' },
              { uid: 'stu_2', email: 'bob@stu.vtc.edu.hk', name: 'Bob Lee', role: 'Member' },
            ],
          }),
        };
      }
      return { exists: false };
    });

    // Stage 1 Clip 1 (gemini-3.5-transcribe)
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '[00:00] Speaker 1: Let us start Week 5.\n[00:15] Speaker 2: I am Alice, I completed the Firestore rules.',
        usage: { inputTokens: 300, outputTokens: 80 },
      },
      modelUsed: 'gemini-3.5-transcribe',
    });

    // Stage 1 Clip 2 (gemini-3.5-transcribe)
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '[00:10] Speaker 3: I am Bob, I built the PC screen recorder hook.',
        usage: { inputTokens: 350, outputTokens: 70 },
      },
      modelUsed: 'gemini-3.5-transcribe',
    });

    // Stage 2 Reasoning (gemini-3.8-flash)
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify({
          attendanceRecord: [
            {
              uid: 'stu_1',
              email: 'alice@stu.vtc.edu.hk',
              name: 'Alice Chan',
              status: 'present',
              speakingContribution: 'high',
              evidence: '[00:15] Completed Firestore security rules.',
              firstHeardTimestamp: '00:15',
            },
            {
              uid: 'stu_2',
              email: 'bob@stu.vtc.edu.hk',
              name: 'Bob Lee',
              status: 'present',
              speakingContribution: 'high',
              evidence: '[02:10] Built PC screen recorder hook.',
              firstHeardTimestamp: '02:10',
            },
          ],
          keyInsights: {
            executiveSummary: 'Both Alice and Bob delivered their assigned Week 5 modules on schedule.',
            overallGroupProgress: 'ahead',
            keyDecisions: ['Use Firestore activeMeetingCaptures for dual-device sync'],
            blockersAndRisks: [],
            supervisorFeedback: ['Ready for next week prototype demo'],
          },
          studentContributions: [
            {
              uid: 'stu_1',
              email: 'alice@stu.vtc.edu.hk',
              name: 'Alice Chan',
              workCompleted: ['Firestore security rules for projectGroups and projectMeetings'],
              currentChallenges: [],
              actionItemsNextWeek: ['Prepare integration test'],
              aiContributionAssessment: 'Excellent delivery.',
              timestamps: ['00:15'],
            },
            {
              uid: 'stu_2',
              email: 'bob@stu.vtc.edu.hk',
              name: 'Bob Lee',
              workCompleted: ['Student PC screen recorder hook'],
              currentChallenges: [],
              actionItemsNextWeek: ['Add WebM duration header injection'],
              aiContributionAssessment: 'Solid technical implementation.',
              timestamps: ['02:10'],
            },
          ],
          transcriptSegments: [
            { startTime: '00:00', endTime: '00:14', speaker: 'Supervisor (Dr. Wong)', text: 'Let us start Week 5.' },
            { startTime: '00:15', endTime: '01:55', speaker: 'Alice Chan', text: 'I completed the Firestore rules.' },
            { startTime: '02:10', endTime: '04:50', speaker: 'Bob Lee', text: 'I built the PC screen recorder hook.' },
          ],
        }),
        usage: { inputTokens: 900, outputTokens: 450 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    const result = await handleAnalyzeProjectMeeting({
      classId: 'it114115',
      meetingId: 'm_wk5',
      auth: { uid: 'teacher_1', token: { email: 'cywong@vtc.edu.hk', role: 'teacher', email_verified: true } },
    });

    expect(result.success).toBe(true);
    expect(result.aiModelUsed).toBe('gemini-3.5-transcribe + gemini-3.8-flash');
    expect(result.attendanceRecord).toHaveLength(2);
    expect(result.keyInsights.overallGroupProgress).toBe('ahead');
    expect(result.studentContributions[0].workCompleted[0]).toContain('Firestore security rules');
    expect(result.studentContributions[1].workCompleted[0]).toContain('Student PC screen recorder');
    expect(mockGenerateWithResilience).toHaveBeenCalledTimes(3);
  });

  it('supports pre-meeting AI Log Audit & Fake-Log Challenge Question generation (mode === "prepare_log_questions")', async () => {
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/it114115') {
        return { exists: true, data: () => ({ ownerUid: 'teacher_1', aiQuota: 100 }) };
      }
      return { exists: false };
    });
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify({
          preMeetingLogAudit: [
            {
              studentId: '990000101',
              email: '990000101@stu.vtc.edu.hk',
              name: 'Chan Tai Man',
              logQualityStatus: 'suspected_ai_fake',
              logQualityScore: 4,
              logAuditSummary: 'Sudden jump from writing "done" to claiming full Flask backend, RBAC, and mock AI chatbot.',
              challengeQuestions: [
                'Open your Flask route file right now and explain how the Doctor/Patient RBAC check works line by line.',
                'Which database table stores the chatbot history, and what bug did you hit while connecting it?',
              ],
            },
          ],
        }),
        usage: { inputTokens: 450, outputTokens: 210 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    const res = await handleAnalyzeProjectMeeting({
      classId: 'it114115',
      mode: 'prepare_log_questions',
      groupId: 'grp_a11',
      groupName: 'A11',
      weekNumber: 8,
      weeklyLogs: [
        {
          studentId: '990000101',
          email: '990000101@stu.vtc.edu.hk',
          studentName: 'Chan Tai Man',
          isDoingSomething: true,
          workDone: 'Completed frontend and backend integration using Flask. Implemented real-time dashboards, history pages, mock AI chatbot, and basic role-based access control (Doctor/Patient).',
          nextPlan: 'Deploy',
          priorHistory: [
            { weekNumber: 6, isDoingSomething: true, workDone: 'done', nextPlan: 'do website' },
            { weekNumber: 7, isDoingSomething: true, workDone: 'done', nextPlan: 'do website' },
          ],
        },
      ],
      auth: { uid: 'teacher_1', token: { email: 'cywong@vtc.edu.hk', role: 'teacher', email_verified: true } },
    });

    expect(res.success).toBe(true);
    expect(res.mode).toBe('prepare_log_questions');
    expect(res.preMeetingLogAudit).toHaveLength(1);
    expect(res.preMeetingLogAudit[0].logQualityStatus).toBe('suspected_ai_fake');
    expect(res.preMeetingLogAudit[0].challengeQuestions).toHaveLength(2);
  });

  it('handles edge cases in timestamp parsing, offsetting, truncation detection, and audio MIME types', () => {
    expect(parseTimestampToSeconds(95.8)).toBe(95);
    expect(parseTimestampToSeconds(null)).toBe(0);
    expect(parseTimestampToSeconds('invalid:ts')).toBe(0);
    expect(parseTimestampToSeconds('[01:02:05]')).toBe(3725);
    expect(parseTimestampToSeconds('45')).toBe(45);

    expect(offsetTranscriptTimestamps('', 100)).toBe('');
    expect(offsetTranscriptTimestamps('[00:10] Hello', 0)).toBe('[00:10] Hello');

    expect(isLongClipTranscriptTruncated('Too short', 600)).toBe(true);
    expect(isLongClipTranscriptTruncated('A'.repeat(150), 600)).toBe(false);

    expect(resolveAudioMimeType('clip.wav')).toBe('audio/wav');
    expect(resolveAudioMimeType('clip.ogg')).toBe('audio/ogg');
    expect(resolveAudioMimeType('clip.opus')).toBe('audio/ogg');
    expect(resolveAudioMimeType('clip.mp4')).toBe('audio/mp4');
  });

  it('validates arguments, markdown fences, JSON fallback, and meetingId persistence in handlePrepareProjectLogQuestions', async () => {
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/c1') {
        return { exists: true, data: () => ({ ownerUid: 'teacher_1', aiQuota: 100 }) };
      }
      return { exists: false };
    });
    await expect(handlePrepareProjectLogQuestions({ classId: '' })).rejects.toThrow(/classId/);
    await expect(handlePrepareProjectLogQuestions({ classId: 'c1', weeklyLogs: [] })).rejects.toThrow(/weeklyLogs/);

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '```json\n{"preMeetingLogAudit":[{"studentId":"1","logQualityStatus":"genuine","logQualityScore":9}]}\n```',
        usage: { promptTokenCount: 100, candidatesTokenCount: 50 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    const res1 = await handlePrepareProjectLogQuestions({
      classId: 'c1',
      meetingId: 'm1',
      weeklyLogs: [{ studentName: 'Alice', isDoingSomething: false, submitted: false, inactiveReason: 'Holiday' }],
    });
    expect(res1.preMeetingLogAudit).toHaveLength(1);
    expect(mockDocSet).toHaveBeenCalledWith(
      'classes/c1/projectMeetings/m1',
      expect.objectContaining({ preMeetingLogAudit: res1.preMeetingLogAudit }),
      { merge: true }
    );

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '```\nNOT_VALID_JSON\n```',
        usage: {},
      },
      modelUsed: 'gemini-3.8-flash',
    });

    const res2 = await handlePrepareProjectLogQuestions({
      classId: 'c1',
      weeklyLogs: [{ studentName: 'Bob', isDoingSomething: true, workDone: 'API' }],
    });
    expect(res2.preMeetingLogAudit).toEqual([]);
  });

  it('handles prior week context, long-clip truncation fallback, JSON parse fallback, and error recovery in handleAnalyzeProjectMeeting', async () => {
    await expect(handleAnalyzeProjectMeeting({ classId: 'c1', meetingId: '' })).rejects.toThrow(/required/);

    mockDocGet.mockResolvedValueOnce({ exists: false });
    await expect(handleAnalyzeProjectMeeting({ classId: 'c1', meetingId: 'missing' })).rejects.toThrow(/not found/);

    mockDocGet.mockResolvedValueOnce({ exists: true, data: () => ({ groupId: '' }) });
    await expect(handleAnalyzeProjectMeeting({ classId: 'c1', meetingId: 'no_audio' })).rejects.toThrow(
      /No voice recording clips/
    );

    // Full run with legacy audioStoragePath, prior week meetings, long-clip fallback, and non-JSON Stage 2 response
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/c1') {
        return { exists: true, data: () => ({ ownerUid: 'teacher_1', aiQuota: 100 }) };
      }
      if (path === 'classes/c1/projectMeetings/m_long') {
        return {
          exists: true,
          data: () => ({
            groupId: 'g1',
            weekNumber: 6,
            audioStoragePath: 'projectMeetings/c1/g1/m_long/clip_long.webm',
            durationSeconds: 1200,
            weeklyLogs: [
              {
                studentName: 'Alice',
                email: 'alice@stu.vtc.edu.hk',
                isDoingSomething: true,
                workDone: 'Built UI',
                priorHistory: [{ weekNumber: 5, workDone: 'Setup' }],
              },
            ],
          }),
        };
      }
      if (path === 'classes/c1/projectGroups/g1') {
        return {
          exists: true,
          data: () => ({
            name: 'Group 1',
            members: [{ uid: 'u1', email: 'alice@stu.vtc.edu.hk', name: 'Alice' }],
          }),
        };
      }
      return { exists: false };
    });

    mockCollectionWhereGet.mockResolvedValueOnce({
      docs: [
        {
          id: 'm_prev',
          data: () => ({
            weekNumber: 5,
            status: 'ready',
            studentContributions: [
              { name: 'Alice', email: 'alice@stu.vtc.edu.hk', actionItemsNextWeek: ['Finish login page'] },
            ],
          }),
        },
      ],
    });

    // Stage 1 initial truncated transcript on 1200s clip
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        message: { content: [{ text: '[00:05] Speaker 1: Short cut off.' }] },
        usage: { promptTokenCount: 100, candidatesTokenCount: 20 },
      },
      modelUsed: 'gemini-3.5-transcribe',
    });

    // Stage 1 long-clip recovery via gemini-3.8-flash
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '[00:05] Speaker 1: Full recovered transcript from start to [19:30] end of meeting.',
        usage: { promptTokenCount: 200, candidatesTokenCount: 100 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    // Stage 2 returns non-JSON text inside code fence to exercise fallback wrapper
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '```\nNon-JSON summary text from reasoning model\n```',
        usage: { promptTokenCount: 300, candidatesTokenCount: 80 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    const res = await handleAnalyzeProjectMeeting({
      classId: 'c1',
      meetingId: 'm_long',
      auth: { uid: 't1', token: { email: 't1@vtc.edu.hk', role: 'teacher', email_verified: true } },
    });
    expect(res.success).toBe(true);
    expect(res.keyInsights.executiveSummary).toContain('Non-JSON summary text');

    // Pipeline error handling branch
    mockGenerateWithResilience.mockRejectedValueOnce(new Error('Vertex quota exceeded'));
    await expect(
      handleAnalyzeProjectMeeting({
        classId: 'c1',
        meetingId: 'm_long',
        auth: { uid: 't1', token: { email: 't1@vtc.edu.hk', role: 'teacher', email_verified: true } },
      })
    ).rejects.toThrow(/Vertex quota exceeded/);
  });

  it('skips 0-byte or corrupted audio clips and returns empty_audio without calling Gemini', async () => {
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/c1') {
        return {
          exists: true,
          data: () => ({ teacherEmails: ['t1@vtc.edu.hk'] }),
        };
      }
      if (path === 'classes/c1/projectMeetings/m_empty_clip') {
        return {
          exists: true,
          data: () => ({
            groupId: 'grp_a04',
            weekNumber: 11,
            audioClips: [
              { clipId: 'c1', storagePath: 'projectMeetings/c1/grp_a04/m_empty_clip/voice_empty.webm', durationSeconds: 1, fileSize: 0 },
            ],
          }),
        };
      }
      return { exists: false };
    });

    const res = await handleAnalyzeProjectMeeting({
      classId: 'c1',
      meetingId: 'm_empty_clip',
      auth: { uid: 't1', token: { email: 't1@vtc.edu.hk', role: 'teacher', email_verified: true } },
    });

    expect(res.success).toBe(false);
    expect(res.reason).toBe('empty_audio');
    expect(mockDocUpdate).toHaveBeenCalledWith(
      'classes/c1/projectMeetings/m_empty_clip',
      expect.objectContaining({
        status: 'analysis_failed',
        analysisError: expect.stringContaining('Audio recording is empty (0 bytes)'),
      })
    );
    // Crucial: Vertex AI / Gemini was never called with corrupted data!
    expect(mockGenerateWithResilience).not.toHaveBeenCalled();
  });

  it('enforces authentication and teacher/supervisor authorization in analyzeProjectMeeting callable', async () => {
    await expect(analyzeProjectMeeting.run({ auth: null, data: {} })).rejects.toThrow(/Authentication is required/);

    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ teacherEmails: ['other@vtc.edu.hk'], ownerUid: 'owner_1' }),
    });
    await expect(
      analyzeProjectMeeting.run({
        auth: { uid: 'stu_1', token: { email: 'stu@stu.vtc.edu.hk', role: 'student' } },
        data: { classId: 'c1', meetingId: 'm1' },
      })
    ).rejects.toThrow(/Only class teachers and project supervisors/);

    // Rejects teacher from another class
    mockDocGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ teacherEmails: ['other@vtc.edu.hk'], ownerUid: 'owner_1' }),
    });
    await expect(
      analyzeProjectMeeting.run({
        auth: { uid: 'intruder_teacher', token: { email: 'intruder@vtc.edu.hk', role: 'teacher' } },
        data: { classId: 'c1', meetingId: 'm1' },
      })
    ).rejects.toThrow(/Only class teachers and project supervisors/);

    // Blocks when class AI quota is exhausted
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/c_quota') return { exists: true, data: () => ({ ownerUid: 't_q', aiQuota: 5 }) };
      if (path === 'classes/c_quota/metadata/ai') return { exists: true, data: () => ({ aiUsedQuota: 5 }) };
      if (path === 'classes/c_quota/projectMeetings/m_q') {
        return { exists: true, data: () => ({ audioClips: [{ storagePath: 'projectMeetings/c_quota/g1/m_q/a.webm' }] }) };
      }
      return { exists: false };
    });
    await expect(
      analyzeProjectMeeting.run({
        auth: { uid: 't_q', token: { role: 'teacher', email_verified: true } },
        data: { classId: 'c_quota', meetingId: 'm_q' },
      })
    ).rejects.toThrow(/Monthly AI quota exceeded/);

    // Authorized via class teacherEmails
    mockDocGet.mockImplementation(async (path) => {
      if (path === 'classes/c1') {
        return {
          exists: true,
          data: () => ({ teacherEmails: ['cosup@vtc.edu.hk'] }),
        };
      }
      return { exists: false };
    });
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: { text: JSON.stringify({ preMeetingLogAudit: [] }), usage: {} },
      modelUsed: 'gemini-3.8-flash',
    });

    const okRes = await analyzeProjectMeeting.run({
      auth: { uid: 'cosup_1', token: { email: 'cosup@vtc.edu.hk', role: 'teacher', email_verified: true } },
      data: {
        classId: 'c1',
        mode: 'prepare_log_questions',
        weeklyLogs: [{ studentName: 'Alice', isDoingSomething: true, workDone: 'Done API' }],
      },
    });
    expect(okRes.success).toBe(true);
  });

  describe('emailProjectMeetingReport and HTML generation', () => {
    it('generates HTML email report containing scores, attendance, and feedback', () => {
      const html = generateMeetingEmailHtml({
        meeting: {
          weekNumber: 10,
          title: 'Sprint Review',
          meetingDate: '2026-11-01T10:00:00Z',
          supervisorName: 'Dr. Alan Turing',
          keyInsights: { weeklyGroupFeedback: 'Group is making steady progress' },
        },
        group: {
          name: 'Group A10',
          projectTopic: 'AI Classroom Assistant',
        },
        student: {
          name: 'Alice Wong',
          email: 'alice@stu.vtc.edu.hk',
        },
        attendance: {
          status: 'late',
        },
        contribution: {
          realWorkScore: 9,
          logQualityScore: 8,
          weeklyFeedback: 'Excellent architecture diagrams and Dockerfile setup.',
          challengeQuestions: ['How will container scaling be handled?'],
          workCompleted: ['Configured Docker Compose', 'Integrated Auth'],
          actionItemsNextWeek: ['Deploy to Cloud Run'],
        },
      });

      expect(html).toContain('Week 10');
      expect(html).toContain('Sprint Review');
      expect(html).toContain('Group A10');
      expect(html).toContain('AI Classroom Assistant');
      expect(html).toContain('Alice Wong');
      expect(html).toContain('Dr. Alan Turing');
      expect(html).toContain('🕒 Late');
      expect(html).toContain('Real Work Score: 9/10');
      expect(html).toContain('Log Quality Score: 8/10');
      expect(html).toContain('Excellent architecture diagrams and Dockerfile setup.');
      expect(html).toContain('How will container scaling be handled?');
      expect(html).toContain('Configured Docker Compose');
      expect(html).toContain('Deploy to Cloud Run');
      expect(html).toContain('Group is making steady progress');
      expect(html).toContain('/student/records');
    });

    it('rejects handleEmailProjectMeetingReport when SMTP_PASSWORD is not configured', async () => {
      const origPass = process.env.SMTP_PASSWORD;
      delete process.env.SMTP_PASSWORD;

      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1/projectMeetings/m1') {
          return {
            exists: true,
            data: () => ({ groupId: 'grp_1', weekNumber: 10 }),
          };
        }
        return { exists: false };
      });

      await expect(
        handleEmailProjectMeetingReport({
          classId: 'c1',
          meetingId: 'm1',
          auth: { uid: 'sup_1', token: { email: 'sup@vtc.edu.hk', role: 'teacher', email_verified: true } },
        })
      ).rejects.toThrow(/SMTP password is not configured/);

      if (origPass) process.env.SMTP_PASSWORD = origPass;
    });

    it('dispatches emails via nodemailer and records dispatch in meeting doc', async () => {
      process.env.SMTP_PASSWORD = 'mock-app-password';

      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1/projectMeetings/m1') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_1',
              weekNumber: 10,
              title: 'Sprint Review',
              attendanceRecord: [{ email: 'bob@stu.vtc.edu.hk', status: 'present' }],
              studentContributions: [{ email: 'bob@stu.vtc.edu.hk', realWorkScore: 9, weeklyFeedback: 'Great job!' }],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_1') {
          return {
            exists: true,
            data: () => ({
              name: 'Group A10',
              members: [{ name: 'Bob', email: 'bob@stu.vtc.edu.hk' }],
            }),
          };
        }
        return { exists: false };
      });

      const res = await handleEmailProjectMeetingReport({
        classId: 'c1',
        meetingId: 'm1',
        auth: { uid: 'teacher_1', token: { email: 'teacher@vtc.edu.hk', role: 'teacher', email_verified: true } },
      });

      expect(res.success).toBe(true);
      expect(res.count).toBe(1);
      expect(mockCreateTransport).toHaveBeenCalled();
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'bob@stu.vtc.edu.hk',
          subject: expect.stringContaining('Week 10'),
        })
      );
      expect(mockDocUpdate).toHaveBeenCalledWith(
        'classes/c1/projectMeetings/m1',
        expect.objectContaining({
          emailDispatch: expect.objectContaining({
            recipients: ['bob@stu.vtc.edu.hk'],
            totalSent: 1,
          }),
        })
      );

      delete process.env.SMTP_PASSWORD;
    });

    it('enforces authentication and authorization in emailProjectMeetingReport callable', async () => {
      await expect(emailProjectMeetingReport.run({ auth: null, data: {} })).rejects.toThrow(/User must be authenticated/);

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ teacherEmails: ['teacher@vtc.edu.hk'], ownerUid: 'teacher_1' }),
      });

      await expect(
        emailProjectMeetingReport.run({
          auth: { uid: 'stu_1', token: { email: 'stu@stu.vtc.edu.hk', role: 'student' } },
          data: { classId: 'c1', meetingId: 'm1' },
        })
      ).rejects.toThrow(/Only teachers and project supervisors can email meeting reports/);
    });

    it('executes handleBatchEmailProjectMeetingReports across all meetings in an academic week', async () => {
      process.env.SMTP_PASSWORD = 'mock-password';

      // Mock meetings query for week 8
      mockCollectionWhereGet.mockResolvedValueOnce({
        docs: [
          {
            id: 'm_wk8_a',
            data: () => ({
              groupId: 'grp_a',
              groupName: 'Group Alpha',
              weekNumber: 8,
              status: 'ready',
              members: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', name: 'User 1' }],
            }),
          },
          {
            id: 'm_wk8_b',
            data: () => ({
              groupId: 'grp_b',
              groupName: 'Group Beta',
              weekNumber: 8,
              status: 'ready',
              members: [{ uid: 'u2', email: 'u2@stu.vtc.edu.hk', name: 'User 2' }],
            }),
          },
        ],
      });

      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1/projectMeetings/m_wk8_a') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_a',
              weekNumber: 8,
              groupName: 'Group Alpha',
              attendanceRecord: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', status: 'present' }],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_a') {
          return {
            exists: true,
            data: () => ({
              name: 'Group Alpha',
              members: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', name: 'User 1' }],
            }),
          };
        }
        if (path === 'classes/c1/projectMeetings/m_wk8_b') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_b',
              weekNumber: 8,
              groupName: 'Group Beta',
              attendanceRecord: [{ uid: 'u2', email: 'u2@stu.vtc.edu.hk', status: 'present' }],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_b') {
          return {
            exists: true,
            data: () => ({
              name: 'Group Beta',
              members: [{ uid: 'u2', email: 'u2@stu.vtc.edu.hk', name: 'User 2' }],
            }),
          };
        }
        return { exists: false };
      });

      const batchRes = await handleBatchEmailProjectMeetingReports({
        classId: 'c1',
        weekNumber: 8,
        customNote: 'Great sprint review this week!',
      });

      expect(batchRes.success).toBe(true);
      expect(batchRes.totalMeetingsProcessed).toBe(2);
      expect(batchRes.totalDelivered).toBe(2);
      expect(batchRes.results).toHaveLength(2);

      delete process.env.SMTP_PASSWORD;
    });

    it('sanitizes audio download URLs, falls back to gemini-3.8-flash on empty transcribe text, and deletes needsReanalysis', async () => {
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1') {
          return { exists: true, data: () => ({ ownerUid: 'teacher_1', aiQuota: 100 }) };
        }
        if (path === 'classes/c1/projectMeetings/m_moved') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_a04',
              weekNumber: 10,
              needsReanalysis: true,
              audioClips: [
                {
                  clipId: 'c_moved_1',
                  label: 'Part 1',
                  storagePath: 'https://firebasestorage.googleapis.com/v0/b/test-bucket.firebasestorage.app/o/projectMeetings%2Fc1%2Fgrp_a04%2Fm_moved%2Fvoice_c1.webm?alt=media&token=xyz',
                  durationSeconds: 180,
                  mimeType: 'audio/webm',
                },
              ],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_a04') {
          return {
            exists: true,
            data: () => ({
              name: 'Group A04',
              members: [{ uid: 'stu_4', email: 'stu4@stu.vtc.edu.hk', name: 'Student 4' }],
            }),
          };
        }
        return { exists: false };
      });

      // Transcribe model returns empty text (e.g. low-volume or silence filter)
      mockGenerateWithResilience.mockResolvedValueOnce({
        response: { text: '', usage: { promptTokenCount: 50, candidatesTokenCount: 0 } },
        modelUsed: 'gemini-3.5-transcribe',
      });

      // Fallback model gemini-3.8-flash captures the voice successfully
      mockGenerateWithResilience.mockResolvedValueOnce({
        response: { text: '[00:05] Speaker 1 (Student 4): We completed the backend module.', usage: { promptTokenCount: 100, candidatesTokenCount: 40 } },
        modelUsed: 'gemini-3.8-flash',
      });

      // Stage 2 reasoning analysis
      mockGenerateWithResilience.mockResolvedValueOnce({
        response: {
          text: JSON.stringify({
            attendanceRecord: [{ uid: 'stu_4', email: 'stu4@stu.vtc.edu.hk', status: 'present', speakingContribution: 'high' }],
            keyInsights: { executiveSummary: 'Backend module demonstrated successfully.', overallGroupProgress: 'on_track' },
            studentContributions: [{ uid: 'stu_4', email: 'stu4@stu.vtc.edu.hk', workCompleted: ['Backend module'] }],
            transcriptSegments: [{ startTime: '00:05', endTime: '00:20', speaker: 'Student 4', text: 'We completed the backend module.' }],
          }),
          usage: { promptTokenCount: 150, candidatesTokenCount: 80 },
        },
        modelUsed: 'gemini-3.8-flash',
      });

      const res = await handleAnalyzeProjectMeeting({
        classId: 'c1',
        meetingId: 'm_moved',
        auth: { uid: 'teacher_1', token: { email: 'teacher@vtc.edu.hk', role: 'teacher', email_verified: true } },
      });

      expect(res.success).toBe(true);
      expect(res.keyInsights.executiveSummary).toContain('Backend module demonstrated');
      expect(mockDocUpdate).toHaveBeenCalledWith(
        'classes/c1/projectMeetings/m_moved',
        expect.objectContaining({
          status: 'ready',
          needsReanalysis: 'FIELD_DELETED',
        })
      );
    });

    it('processes meetings containing photo artifacts and mobile camera demo video clips while maintaining full backward compatibility', async () => {
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1') {
          return { exists: true, data: () => ({ ownerUid: 'teacher_1', aiQuota: 100 }) };
        }
        if (path === 'classes/c1/projectMeetings/m_multimodal') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_a04',
              groupName: 'Group A04',
              weekNumber: 10,
              audioClips: [
                {
                  clipId: 'voice_1',
                  label: 'Part 1 Voice',
                  storagePath: 'projectMeetings/c1/grp_a04/m_multimodal/voice_1.m4a',
                  durationSeconds: 120,
                  mimeType: 'audio/mp4',
                },
              ],
              screenClips: [
                {
                  clipId: 'demo_1',
                  type: 'mobile_camera',
                  label: 'Mobile Demo (Alex)',
                  storagePath: 'projectMeetings/c1/grp_a04/m_multimodal/videos/demo_1.mp4',
                  durationSeconds: 45,
                  mimeType: 'video/mp4',
                  studentName: 'Alex',
                  studentEmail: 'alex@stu.vtc.edu.hk',
                },
              ],
              photos: [
                {
                  photoId: 'photo_1',
                  label: 'Whiteboard ERD',
                  caption: 'Database schema with 6 collections',
                  storagePath: 'projectMeetings/c1/grp_a04/m_multimodal/photos/photo_1.jpg',
                  studentName: 'Alex',
                },
              ],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_a04') {
          return {
            exists: true,
            data: () => ({
              name: 'Group A04',
              projectTopic: 'IoT Monitoring',
              members: [{ uid: 'alex_1', name: 'Alex', email: 'alex@stu.vtc.edu.hk' }],
            }),
          };
        }
        return { exists: false };
      });

      // Mock Stage 1: voice clip STT
      mockGenerateWithResilience.mockResolvedValueOnce({
        response: { text: '[00:10] Speaker 1 (Alex): Explaining IoT gateway setup.', usage: {} },
        modelUsed: 'gemini-3.5-transcribe',
      });
      // Mock Stage 1: mobile camera demo clip audio STT
      mockGenerateWithResilience.mockResolvedValueOnce({
        response: { text: '[00:05] Alex: Demonstrating ESP32 sensor circuit.', usage: {} },
        modelUsed: 'gemini-3.8-flash',
      });
      // Mock Stage 2: reasoning with multimodal photo and demo clip
      mockGenerateWithResilience.mockResolvedValueOnce({
        response: {
          text: JSON.stringify({
            attendanceRecord: [{ name: 'Alex', status: 'present', speakingContribution: 'high' }],
            keyInsights: { executiveSummary: 'Alex demonstrated IoT gateway and breadboard.' },
            studentContributions: [
              {
                name: 'Alex',
                realWorkScore: 9,
                logQualityScore: 9,
                weeklyFeedback: 'Great prototype demo.',
              },
            ],
            transcriptSegments: [],
          }),
          usage: {},
        },
        modelUsed: 'gemini-3.8-flash',
      });

      const res = await handleAnalyzeProjectMeeting({
        classId: 'c1',
        meetingId: 'm_multimodal',
        auth: { uid: 'teacher_1', token: { email: 'teacher@vtc.edu.hk', role: 'teacher', email_verified: true } },
      });

      expect(res.success).toBe(true);
      expect(mockDocUpdate).toHaveBeenCalledWith(
        'classes/c1/projectMeetings/m_multimodal',
        expect.objectContaining({
          rawDiarizedTranscript: expect.stringContaining('=== Demonstration Video: Mobile Demo (Alex)'),
          status: 'ready',
          needsReanalysis: 'FIELD_DELETED',
        })
      );
      expect(mockDocUpdate).toHaveBeenCalledWith(
        'classes/c1/projectMeetings/m_multimodal',
        expect.objectContaining({
          rawDiarizedTranscript: expect.stringContaining('Demonstrating ESP32 sensor circuit.'),
        })
      );
      expect(res.studentContributions[0].realWorkScore).toBe(9);
    });

    it('enforces authentication and authorization in batchEmailProjectMeetingReports callable', async () => {
      // 1. Unauthenticated
      await expect(
        batchEmailProjectMeetingReports.run({ auth: null, data: {} })
      ).rejects.toThrow(/User must be authenticated/);

      // 2. Unauthorized student
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ teacherEmails: ['teacher@vtc.edu.hk'], teachers: {} }),
      });
      await expect(
        batchEmailProjectMeetingReports.run({
          auth: { uid: 'stu_1', token: { email: 'stu@stu.vtc.edu.hk', role: 'student' } },
          data: { classId: 'c1', weekNumber: 8 },
        })
      ).rejects.toThrow(/Only teachers and project supervisors can email meeting reports/);

      // Rejects cross-teacher belonging to another class
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ teacherEmails: ['owner@vtc.edu.hk'], ownerUid: 'owner_1' }),
      });
      await expect(
        batchEmailProjectMeetingReports.run({
          auth: { uid: 'other_teacher', token: { email: 'other@vtc.edu.hk', role: 'teacher' } },
          data: { classId: 'c1', weekNumber: 8 },
        })
      ).rejects.toThrow(/Only teachers and project supervisors can email meeting reports/);

      // 3. Authorized via class teacherUid
      process.env.SMTP_PASSWORD = 'password123';
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1') {
          return {
            exists: true,
            data: () => ({ teacherUid: 'supervisor_1' }),
          };
        }
        if (path === 'classes/c1/projectMeetings/m_wk8_1') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_1',
              weekNumber: 8,
              groupName: 'Group 1',
              attendanceRecord: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', status: 'present' }],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_1') {
          return {
            exists: true,
            data: () => ({
              name: 'Group 1',
              members: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', name: 'User 1' }],
            }),
          };
        }
        return { exists: false };
      });

      mockCollectionWhereGet.mockResolvedValueOnce({
        docs: [
          {
            id: 'm_wk8_1',
            data: () => ({
              groupId: 'grp_1',
              weekNumber: 8,
              groupName: 'Group 1',
              attendanceRecord: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', status: 'present' }],
            }),
          },
        ],
      });

      const callRes = await batchEmailProjectMeetingReports.run({
        auth: { uid: 'supervisor_1', token: { email: 'supervisor@vtc.edu.hk', role: 'teacher', email_verified: true } },
        data: { classId: 'c1', weekNumber: 8 },
      });
      expect(callRes.success).toBe(true);
      expect(callRes.totalDelivered).toBe(1);

      delete process.env.SMTP_PASSWORD;
    });

    it('handles filters, empty targets, and per-meeting catch errors in handleBatchEmailProjectMeetingReports', async () => {
      process.env.SMTP_PASSWORD = 'password123';

      // 1. Returns empty summary if no meetings found
      mockCollectionWhereGet.mockResolvedValueOnce({ docs: [] });
      const emptyRes = await handleBatchEmailProjectMeetingReports({ classId: 'c1', weekNumber: 12 });
      expect(emptyRes.totalMeetingsProcessed).toBe(0);
      expect(emptyRes.totalDelivered).toBe(0);

      // 2. Filters by onlyAnalyzed: true and meetingIds: [...]
      mockCollectionWhereGet.mockResolvedValueOnce({
        docs: [
          {
            id: 'm_analyzed',
            data: () => ({
              groupId: 'grp_a',
              weekNumber: 8,
              analyzedAt: '2026-11-05T00:00:00Z',
              attendanceRecord: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', status: 'present' }],
            }),
          },
          {
            id: 'm_unanalyzed',
            data: () => ({
              groupId: 'grp_b',
              weekNumber: 8,
            }),
          },
        ],
      });

      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1/projectMeetings/m_analyzed') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_a',
              weekNumber: 8,
              analyzedAt: '2026-11-05T00:00:00Z',
              attendanceRecord: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', status: 'present' }],
            }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_a') {
          return {
            exists: true,
            data: () => ({
              name: 'Group A',
              members: [{ uid: 'u1', email: 'u1@stu.vtc.edu.hk', name: 'User 1' }],
            }),
          };
        }
        return { exists: false };
      });

      const filteredRes = await handleBatchEmailProjectMeetingReports({
        classId: 'c1',
        weekNumber: 8,
        onlyAnalyzed: true,
        meetingIds: ['m_analyzed'],
      });
      expect(filteredRes.success).toBe(true);
      expect(filteredRes.totalMeetingsProcessed).toBe(1);

      // 3. Handles error in single meeting dispatch without crashing the entire batch
      mockCollectionWhereGet.mockResolvedValueOnce({
        docs: [
          {
            id: 'm_broken',
            data: () => ({
              groupId: 'grp_missing',
              weekNumber: 8,
            }),
          },
        ],
      });

      // Group doc does not exist -> handleEmailProjectMeetingReport throws
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1/projectMeetings/m_broken') {
          return {
            exists: true,
            data: () => ({
              groupId: 'grp_missing',
              weekNumber: 8,
            }),
          };
        }
        return { exists: false };
      });

      const brokenRes = await handleBatchEmailProjectMeetingReports({
        classId: 'c1',
        weekNumber: 8,
      });
      expect(brokenRes.success).toBe(false);
      expect(brokenRes.errors).toHaveLength(1);
      expect(brokenRes.results[0].success).toBe(false);

      delete process.env.SMTP_PASSWORD;
    });

    it('handles edge cases in handleEmailProjectMeetingReport and emailProjectMeetingReport authorization', async () => {
      // 1. Missing classId or meetingId throws invalid-argument
      await expect(
        handleEmailProjectMeetingReport({ classId: '', meetingId: '' })
      ).rejects.toThrow(/Missing required classId or meetingId/);

      // 2. Meeting document not found throws not-found
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(
        handleEmailProjectMeetingReport({ classId: 'c1', meetingId: 'm_nonexistent' })
      ).rejects.toThrow(/Meeting m_nonexistent not found/);

      // 3. Group has no recipient members throws failed-precondition
      process.env.SMTP_PASSWORD = 'password123';
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1/projectMeetings/m_no_members') {
          return {
            exists: true,
            data: () => ({ groupId: 'grp_empty', weekNumber: 1 }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_empty') {
          return {
            exists: true,
            data: () => ({ name: 'Empty Group', members: [] }),
          };
        }
        return { exists: false };
      });

      await expect(
        handleEmailProjectMeetingReport({ classId: 'c1', meetingId: 'm_no_members' })
      ).rejects.toThrow(/No matching authorized group member/);

      // 4. Authorization via cData.teachers[uid] or cData.ownerUid in emailProjectMeetingReport callable
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/c1') {
          return {
            exists: true,
            data: () => ({ teachers: { teacher_owner: { name: 'Owner Teacher' } }, ownerUid: 'teacher_owner' }),
          };
        }
        if (path === 'classes/c1/projectMeetings/m_auth_test') {
          return {
            exists: true,
            data: () => ({ groupId: 'grp_test', weekNumber: 2 }),
          };
        }
        if (path === 'classes/c1/projectGroups/grp_test') {
          return {
            exists: true,
            data: () => ({
              name: 'Test Group',
              members: [{ uid: 'stu_1', email: 'stu1@stu.vtc.edu.hk', name: 'Student 1' }],
            }),
          };
        }
        return { exists: false };
      });

      const authCallableRes = await emailProjectMeetingReport.run({
        auth: { uid: 'teacher_owner', token: { email: 'owner@vtc.edu.hk', role: 'teacher', email_verified: true } },
        data: { classId: 'c1', meetingId: 'm_auth_test' },
      });
      expect(authCallableRes.success).toBe(true);
      expect(authCallableRes.count).toBe(1);

      delete process.env.SMTP_PASSWORD;
    });
  });

  describe('handleGetStudentProjectRecords', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('rejects unauthenticated and non-enrolled callers', async () => {
      await expect(
        handleGetStudentProjectRecords({ classId: 'c1', auth: null })
      ).rejects.toThrow(/authenticated/);

      await expect(
        handleGetStudentProjectRecords({ classId: '', auth: { uid: 's1' } })
      ).rejects.toThrow(/classId/);

      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(
        handleGetStudentProjectRecords({ classId: 'missing', auth: { uid: 's1' } })
      ).rejects.toThrow(/not found/);

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          students: { other_uid: 'other@stu.vtc.edu.hk' },
          studentEmails: ['other@stu.vtc.edu.hk'],
        }),
      });
      await expect(
        handleGetStudentProjectRecords({
          classId: 'c1',
          auth: { uid: 'intruder', token: { email: 'intruder@stu.vtc.edu.hk' } },
        })
      ).rejects.toThrow(/not enrolled/);
    });

    it('returns group, meetings, and weekly logs scoped exclusively to caller without teammate PII', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          students: {
            stu_alice: 'alice@stu.vtc.edu.hk',
            stu_bob: 'bob@stu.vtc.edu.hk',
          },
          studentEmails: ['alice@stu.vtc.edu.hk', 'bob@stu.vtc.edu.hk'],
        }),
      });

      mockCollectionGet.mockImplementation(async (colPath) => {
        if (colPath.endsWith('/projectGroups')) {
          return {
            docs: [
              {
                id: 'grp_10',
                data: () => ({
                  name: 'Group A10',
                  projectTopic: 'AI Classroom Assistant',
                  supervisorName: 'Dr. Alan Turing',
                  supervisorEmail: 'turing@vtc.edu.hk',
                  members: [
                    { uid: 'stu_alice', email: 'alice@stu.vtc.edu.hk', name: 'Alice Chan', role: 'Leader' },
                    { uid: 'stu_bob', email: 'bob@stu.vtc.edu.hk', name: 'Bob Lee', role: 'Member' },
                  ],
                }),
              },
              {
                id: 'grp_other',
                data: () => ({
                  name: 'Group B99',
                  members: [{ uid: 'stu_carol', email: 'carol@stu.vtc.edu.hk', name: 'Carol Secret' }],
                }),
              },
            ],
          };
        }
        if (colPath.endsWith('/projectMeetings')) {
          return {
            docs: [
              {
                id: 'mtg_10',
                data: () => ({
                  groupId: 'grp_10',
                  groupName: 'Group A10',
                  weekNumber: 10,
                  title: 'Architecture Review',
                  meetingDate: '2026-11-01T10:00:00Z',
                  supervisorName: 'Dr. Alan Turing',
                  rawDiarizedTranscript: 'Alice Chan and Bob Lee secret transcript',
                  transcriptSegments: [{ speaker: 'Bob Lee', text: 'secret' }],
                  minutesMarkdown: 'Contains Bob Lee PII',
                  weeklyLogs: [{ email: 'bob@stu.vtc.edu.hk', secret: true }],
                  voiceAnchors: { stu_bob: 'anchor_secret' },
                  keyInsights: {
                    overallGroupProgress: 'on_track',
                    executiveSummary: 'Good architecture progress.',
                    weeklyGroupFeedback: 'Keep writing tests.',
                    supervisorFeedback: ['Private note'],
                  },
                  attendanceRecord: [
                    { uid: 'stu_alice', email: 'alice@stu.vtc.edu.hk', name: 'Alice Chan', status: 'late', evidence: 'Joined at 02:15' },
                    { uid: 'stu_bob', email: 'bob@stu.vtc.edu.hk', name: 'Bob Lee', status: 'absent', evidence: 'Bob was absent' },
                  ],
                  studentContributions: [
                    { uid: 'stu_alice', email: 'alice@stu.vtc.edu.hk', realWorkScore: 9, supervisorFeedback: 'Solid PRs' },
                    { uid: 'stu_bob', email: 'bob@stu.vtc.edu.hk', realWorkScore: 2, supervisorFeedback: 'Bob did poorly' },
                  ],
                  audioClips: [{ id: 'a1', label: 'Part 1', downloadUrl: 'https://example.com/a1.m4a', uploaderEmail: 'bob@stu.vtc.edu.hk' }],
                }),
              },
              {
                id: 'mtg_other',
                data: () => ({
                  groupId: 'grp_other',
                  weekNumber: 10,
                  attendanceRecord: [{ email: 'carol@stu.vtc.edu.hk', status: 'present' }],
                }),
              },
            ],
          };
        }
        if (colPath.endsWith('/projectStudentProfiles')) {
          return {
            docs: [
              {
                id: 'alice@stu.vtc.edu.hk',
                data: () => ({
                  email: 'alice@stu.vtc.edu.hk',
                  name: 'Alice Chan',
                  weeklyLogEntries: [{ weekNumber: 10, qualityScore: 9 }],
                }),
              },
              {
                id: 'bob@stu.vtc.edu.hk',
                data: () => ({
                  email: 'bob@stu.vtc.edu.hk',
                  name: 'Bob Lee',
                  weeklyLogEntries: [{ weekNumber: 10, qualityScore: 1, explanation: 'Bob secret log' }],
                }),
              },
            ],
          };
        }
        return { docs: [] };
      });

      const res = await handleGetStudentProjectRecords({
        classId: 'c1',
        auth: { uid: 'stu_alice', token: { email: 'alice@stu.vtc.edu.hk', role: 'student', email_verified: true } },
      });

      expect(res.myProjectGroup).toEqual({
        id: 'grp_10',
        name: 'Group A10',
        projectTopic: 'AI Classroom Assistant',
        supervisorName: 'Dr. Alan Turing',
        supervisorEmail: 'turing@vtc.edu.hk',
        coSupervisorEmails: [],
        teamSize: 2,
        members: [
          { id: 'me', role: 'Leader', isMe: true },
          { id: 'teammate_2', role: 'Member', isMe: false },
        ],
      });

      expect(res.myProjectMeetings).toHaveLength(1);
      expect(res.myProjectMeetings[0].attendanceRecord).toHaveLength(1);
      expect(res.myProjectMeetings[0].attendanceRecord[0].status).toBe('late');
      expect(res.myProjectMeetings[0].studentContributions).toHaveLength(1);
      expect(res.myProjectMeetings[0].studentContributions[0].realWorkScore).toBe(9);
      expect(res.myProjectProfile).toEqual({
        id: 'me',
        weeklyLogEntries: [{ weekNumber: 10, qualityScore: 9 }],
      });

      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain('bob@stu.vtc.edu.hk');
      expect(serialized).not.toContain('Bob Lee');
      expect(serialized).not.toContain('stu_bob');
      expect(serialized).not.toContain('carol@stu.vtc.edu.hk');
      expect(serialized).not.toContain('Carol Secret');
      expect(serialized).not.toContain('secret transcript');
      expect(serialized).not.toContain('Bob did poorly');
      expect(serialized).not.toContain('Bob secret log');
      expect(serialized).not.toContain('Contains Bob Lee PII');
      expect(serialized).not.toContain('anchor_secret');
    });

    it('evaluates teacher/supervisor performance via Gemini and persists evaluation to supervisorEvaluations', async () => {
      mockDocGet.mockImplementation(async (path) => {
        if (path === 'classes/it114115-fyp-2627') {
          return {
            exists: true,
            data: () => ({
              teacherEmails: ['kcheung@vtc.edu.hk'],
              aiQuota: 50,
            }),
          };
        }
        return { exists: false };
      });

      mockCollectionGet.mockImplementation(async (colPath) => {
        if (colPath === 'classes/it114115-fyp-2627/projectGroups') {
          return {
            docs: [
              {
                id: 'grp_a01',
                data: () => ({
                  id: 'grp_a01',
                  name: 'A01',
                  projectTopic: 'AI Baby Health Assistant',
                  supervisorEmail: 'kcheung@vtc.edu.hk',
                  supervisorName: 'Kitson Cheung',
                  members: [{ uid: 's1', name: 'Alice', email: 'alice@stu.vtc.edu.hk' }],
                }),
              },
            ],
          };
        }
        if (colPath === 'classes/it114115-fyp-2627/projectMeetings') {
          return {
            docs: [
              {
                id: 'mtg_a01_w11',
                data: () => ({
                  id: 'mtg_a01_w11',
                  groupId: 'grp_a01',
                  groupName: 'A01',
                  weekNumber: 11,
                  supervisorEmail: 'kcheung@vtc.edu.hk',
                  supervisorName: 'Kitson Cheung',
                  analyzedAt: '2026-11-12T04:00:00Z',
                  audioClips: [
                    {
                      clipId: 'c1',
                      durationSeconds: 1140,
                      recordedByEmail: 'kcheung@vtc.edu.hk',
                    },
                  ],
                  keyInsights: {
                    overallGroupProgress: 'on_track',
                    supervisorFeedback: ['Implement RAG grounding with Hong Kong health guidelines'],
                    keyDecisions: ['Adopt Vertex AI multimodal pipeline'],
                    blockersAndRisks: ['Privacy policy compliance'],
                  },
                  studentContributions: [
                    {
                      uid: 's1',
                      actionItemsNextWeek: ['Complete RAG ingestion script', 'Add privacy auto-delete'],
                    },
                  ],
                  attendanceRecord: [{ uid: 's1', status: 'present' }],
                  transcriptSegments: [
                    {
                      startTime: '02:10',
                      endTime: '04:00',
                      speaker: 'Supervisor',
                      text: 'Make sure your RAG vector store cites official Department of Health infant growth charts and deletes raw baby photos after inference.',
                    },
                  ],
                }),
              },
            ],
          };
        }
        return { docs: [] };
      });

      mockGenerateWithResilience.mockResolvedValueOnce({
        response: {
          text: JSON.stringify({
            instructionAndAdviceScore: 9.2,
            groupManagementScore: 8.8,
            overallScore: 9.0,
            coachingStyle: 'active_technical_mentor',
            executiveVerdict:
              'Kitson Cheung provides highly specific architectural guidance on RAG grounding and privacy compliance while assigning clear student deliverables.',
            strengths: ['Concrete RAG and privacy architecture guidance for Group A01'],
            managementGaps: [],
            usefulInstructionsEvidence: [
              {
                groupName: 'A01',
                weekNumber: 11,
                timestamp: '02:10',
                quoteOrSummary:
                  'Advised citing official Department of Health charts and deleting raw photos.',
              },
            ],
            groupEvaluations: [
              {
                groupName: 'A01',
                instructionQuality: 'high',
                managementQuality: 'high',
                verdict: 'Strong technical mentoring and clear task tracking.',
              },
            ],
          }),
          usage: { inputTokens: 800, outputTokens: 250 },
        },
        modelUsed: 'gemini-3.8-flash',
      });

      const res = await handleAnalyzeProjectMeeting({
        classId: 'it114115-fyp-2627',
        mode: 'evaluate_supervisor_performance',
        supervisorEmail: 'kcheung@vtc.edu.hk',
        supervisorName: 'Kitson Cheung',
        weekFilter: 'all',
        auth: { uid: 't_1', token: { email: 'kcheung@vtc.edu.hk', role: 'teacher' } },
      });

      expect(res.success).toBe(true);
      expect(res.mode).toBe('evaluate_supervisor_performance');
      expect(res.evaluation.instructionAndAdviceScore).toBe(9.2);
      expect(res.evaluation.groupManagementScore).toBe(8.8);
      expect(res.evaluation.overallScore).toBe(9);
      expect(res.evaluation.coachingStyle).toBe('active_technical_mentor');
      expect(res.evaluation.usefulInstructionsEvidence).toHaveLength(1);
      expect(mockDocSet).toHaveBeenCalledWith(
        'classes/it114115-fyp-2627/supervisorEvaluations/kcheung@vtc.edu.hk',
        expect.objectContaining({
          supervisorName: 'Kitson Cheung',
          instructionAndAdviceScore: 9.2,
          groupManagementScore: 8.8,
          overallScore: 9,
        }),
        { merge: true }
      );
    });
  });
});
