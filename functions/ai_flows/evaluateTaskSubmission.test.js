import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockClassGet = vi.fn();
const mockTaskGet = vi.fn();
const mockAttemptSet = vi.fn();
const mockSubmissionSet = vi.fn();
const mockAttemptsSnap = vi.fn();

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: vi.fn((colName) => {
      if (colName === 'classes') {
        return {
          doc: vi.fn(() => ({
            get: mockClassGet,
            collection: vi.fn((subCol) => {
              if (subCol === 'metadata') {
                return {
                  doc: vi.fn(() => ({
                    get: vi.fn().mockResolvedValue({ exists: false }),
                    set: vi.fn().mockResolvedValue(true),
                  })),
                };
              }
              if (subCol === 'tasks') {
                return {
                  doc: vi.fn(() => ({
                    get: mockTaskGet,
                    collection: vi.fn((subSubCol) => {
                      if (subSubCol === 'submissions') {
                        return {
                          doc: vi.fn(() => ({
                            set: mockSubmissionSet,
                            collection: vi.fn(() => ({
                              doc: vi.fn(() => ({
                                set: mockAttemptSet,
                              })),
                              get: mockAttemptsSnap,
                            })),
                          })),
                        };
                      }
                      return {};
                    }),
                  })),
                };
              }
              return {};
            }),
          })),
        };
      }
      return {};
    }),
    runTransaction: vi.fn(async (cb) => {
      const tx = {
        get: vi.fn((ref) => ref.get()),
        set: vi.fn((ref, data, opts) => ref.set(data, opts)),
      };
      return cb(tx);
    }),
  }),
}));

vi.mock('firebase-admin/storage', () => ({
  getStorage: () => ({
    bucket: () => ({
      name: 'test-bucket',
    }),
  }),
}));

const mockEnqueue = vi.fn().mockResolvedValue({ id: 'mock-task-id' });
const mockTaskQueue = vi.fn(() => ({
  enqueue: mockEnqueue,
}));
vi.mock('firebase-admin/functions', () => ({
  getFunctions: () => ({
    taskQueue: mockTaskQueue,
  }),
}));

const mockGenerateWithResilience = vi.fn();
vi.mock('./analysisFlows.js', () => ({
  generateWithResilience: (...args) => mockGenerateWithResilience(...args),
}));

vi.mock('./jobLogger.js', () => ({
  logJob: vi.fn().mockResolvedValue(true),
}));

import {
  handleEvaluateTaskSubmission,
  enqueueTaskEvaluation,
  evaluateTaskSubmissionTask,
  evaluateTaskSubmission,
} from './evaluateTaskSubmission.js';

describe('evaluateTaskSubmission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClassGet.mockResolvedValue({
      exists: true,
      data: () => ({ ownerUid: 'teacher_1', teachers: { teacher1: true } }),
    });
  });

  it('throws invalid-argument when required arguments are missing', async () => {
    await expect(handleEvaluateTaskSubmission({})).rejects.toThrow(/Missing required parameters/);
  });

  it('throws not-found when task doc does not exist', async () => {
    mockTaskGet.mockResolvedValueOnce({ exists: false });
    await expect(
      handleEvaluateTaskSubmission({ classId: 'c1', taskId: 't1', studentUid: 's1' })
    ).rejects.toThrow(/not found/i);
  });

  it('evaluates student submission and updates attempt and root submission records', async () => {
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Python Flask API',
        description: 'Build a GET /ping endpoint',
        maxScore: 100,
        rubricSteps: [
          { stepNumber: 1, title: 'Flask app created', points: 50 },
          { stepNumber: 2, title: 'Endpoint returns pong', points: 50 },
        ],
        constraints: {
          attempts: { scoringStrategy: 'highest' },
        },
      }),
    });

    const mockEvaluation = {
      finalScore: 100,
      maxScore: 100,
      completionPercentage: 100,
      overallSummary: 'Student completed all Flask steps flawlessly.',
      stepResults: [
        {
          stepNumber: 1,
          title: 'Flask app created',
          status: 'completed',
          timestampInVideo: '00:45',
          scoreAwarded: 50,
          feedback: 'Flask instantiated and app.py configured properly.',
        },
        {
          stepNumber: 2,
          title: 'Endpoint returns pong',
          status: 'completed',
          timestampInVideo: '01:30',
          scoreAwarded: 50,
          feedback: 'curl localhost:5000/ping returned {"message": "pong"}.',
        },
      ],
      strengths: ['Fast execution', 'Clean code style'],
      deviationsOrErrors: [],
    };

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify(mockEvaluation),
        usage: { inputTokens: 800, outputTokens: 250 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    mockAttemptsSnap.mockResolvedValueOnce([
      {
        id: '1',
        data: () => ({
          attemptNumber: 1,
          evaluation: { finalScore: 100 },
        }),
      },
    ]);

    const res = await handleEvaluateTaskSubmission({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 1,
    });

    expect(res.success).toBe(true);
    expect(res.effectiveScore).toBe(100);
    expect(res.evaluation.finalScore).toBe(100);
    expect(mockAttemptSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'evaluated',
      }),
      { merge: true }
    );
    expect(mockSubmissionSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'evaluated',
        effectiveScore: 100,
      }),
      { merge: true }
    );
  });

  it('marks attempt and submission status as evaluation_failed and does not assign fake 0 score when LLM returns invalid JSON', async () => {
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Task Fallback Test',
        maxScore: 100,
        rubricSteps: [{ stepNumber: 1, title: 'Step 1' }],
      }),
    });

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: 'This is invalid non-json string',
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    mockAttemptsSnap.mockResolvedValueOnce([]);

    const res = await handleEvaluateTaskSubmission({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 1,
    });

    expect(res.success).toBe(false);
    expect(res.status).toBe('evaluation_failed');
    expect(res.evaluation.finalScore).toBeNull();
    expect(res.evaluation.deviationsOrErrors).toContain('Model returned non-JSON output.');
    expect(mockAttemptSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'evaluation_failed',
      }),
      { merge: true }
    );
    expect(mockSubmissionSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'evaluation_failed',
      }),
      { merge: true }
    );
  });

  it('strips markdown code fence blocks and calculates scoring strategy = latest', async () => {
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Task Fences Test',
        maxScore: 100,
        constraints: { attempts: { scoringStrategy: 'latest' } },
      }),
    });

    const mockEval = {
      finalScore: 75,
      maxScore: 100,
      stepResults: [],
    };

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: '```json\n' + JSON.stringify(mockEval) + '\n```',
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    mockAttemptsSnap.mockResolvedValueOnce([
      { id: '1', data: () => ({ attemptNumber: 1, evaluation: { finalScore: 90 } }) },
      { id: '2', data: () => ({ attemptNumber: 2, evaluation: { finalScore: 75 } }) },
    ]);

    const res = await handleEvaluateTaskSubmission({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 2,
    });

    expect(res.success).toBe(true);
    expect(res.effectiveScore).toBe(75); // latest score
  });

  it('calculates scoring strategy = average and sorts attempts numerically', async () => {
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Task Average Strategy Test',
        maxScore: 100,
        constraints: { attempts: { scoringStrategy: 'average' } },
      }),
    });

    const mockEval = {
      finalScore: 90,
      maxScore: 100,
      stepResults: [],
    };

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify(mockEval),
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    // Return out of numeric order to verify numeric sorting
    mockAttemptsSnap.mockResolvedValueOnce([
      { id: '2', data: () => ({ attemptNumber: 2, status: 'evaluated', evaluation: { finalScore: 80 } }) },
      { id: '1', data: () => ({ attemptNumber: 1, status: 'evaluated', evaluation: { finalScore: 70 } }) },
      { id: '3', data: () => ({ attemptNumber: 3, status: 'evaluated', evaluation: { finalScore: 90 } }) },
    ]);

    const res = await handleEvaluateTaskSubmission({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 3,
    });

    expect(res.success).toBe(true);
    expect(res.effectiveScore).toBe(80); // (70 + 80 + 90) / 3 = 80
    expect(mockSubmissionSet).toHaveBeenCalledWith(
      expect.objectContaining({
        effectiveScore: 80,
        bestScore: 90,
        latestScore: 90,
        averageScore: 80,
      }),
      { merge: true }
    );
  });

  it('handles logJob error gracefully without failing submission evaluation', async () => {
    const { logJob } = await import('./jobLogger.js');
    vi.mocked(logJob).mockRejectedValueOnce(new Error('Log failure'));

    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Task Log Error Test',
        maxScore: 100,
      }),
    });

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify({ finalScore: 80, stepResults: [] }),
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    mockAttemptsSnap.mockResolvedValueOnce([]);

    const res = await handleEvaluateTaskSubmission({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 1,
    });

    expect(res.success).toBe(true);
  });

  it('evaluateTaskSubmission onCall handler validates authentication and delegates execution', async () => {
    const { evaluateTaskSubmission } = await import('./evaluateTaskSubmission.js');

    // Unauthenticated
    await expect(
      evaluateTaskSubmission.run
        ? evaluateTaskSubmission.run({ auth: null, data: {} })
        : evaluateTaskSubmission({ auth: null, data: {} })
    ).rejects.toThrow(/authenticated/);

    // Authenticated
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ title: 'OnCall Test Task', maxScore: 100 }),
    });

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify({ finalScore: 90, stepResults: [] }),
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    mockAttemptsSnap.mockResolvedValueOnce([]);

    const runFn = evaluateTaskSubmission.run || evaluateTaskSubmission;
    const res = await runFn({
      auth: { uid: 'teacher_1', token: { role: 'teacher', email_verified: true } },
      data: { classId: 'c1', taskId: 't1', studentUid: 's1', attemptNumber: 1, sync: true },
    });

    expect(res.success).toBe(true);
  });

  it('enqueueTaskEvaluation marks status evaluating and dispatches to Cloud Tasks queue', async () => {
    const res = await enqueueTaskEvaluation({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 1,
      compiledVideoPath: 'classes/c1/tasks/t1/submissions/s1/attempt_1.mp4',
    });

    expect(res.enqueued).toBe(true);
    expect(mockAttemptSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'evaluating' }),
      { merge: true }
    );
    expect(mockSubmissionSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'evaluating' }),
      { merge: true }
    );
    expect(mockTaskQueue).toHaveBeenCalledWith(
      expect.stringContaining('evaluateTaskSubmissionTask')
    );
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ classId: 'c1', taskId: 't1', studentUid: 's1' }),
      expect.objectContaining({ id: expect.stringContaining('eval-t1-s1-att1') })
    );
  });

  it('enqueueTaskEvaluation falls back gracefully if Cloud Tasks queue fails', async () => {
    mockTaskQueue.mockImplementationOnce(() => {
      throw new Error('Queue service unavailable');
    });

    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ title: 'Fallback Task', maxScore: 100 }),
    });
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify({ finalScore: 75, stepResults: [] }),
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });
    mockAttemptsSnap.mockResolvedValueOnce([]);

    const res = await enqueueTaskEvaluation({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 1,
      compiledVideoPath: 'classes/c1/tasks/t1/submissions/s1/test.mp4',
    });

    expect(res.enqueued).toBe(false);
    expect(res.fallbackExecuted).toBe(true);
  });

  it('evaluateTaskSubmissionTask handler delegates payload to handleEvaluateTaskSubmission', async () => {
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ title: 'Worker Task', maxScore: 100 }),
    });
    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify({ finalScore: 88, stepResults: [] }),
        usage: { inputTokens: 50, outputTokens: 20 },
      },
      modelUsed: 'gemini-3.8-flash',
    });
    mockAttemptsSnap.mockResolvedValueOnce([]);

    const workerFn = evaluateTaskSubmissionTask.run || evaluateTaskSubmissionTask;
    const res = await workerFn({
      data: {
        classId: 'c1',
        taskId: 't1',
        studentUid: 's1',
        attemptNumber: 1,
        compiledVideoPath: 'classes/c1/tasks/t1/submissions/s1/attempt_1.mp4',
      },
    });

    expect(res.success).toBe(true);
    expect(res.effectiveScore).toBe(88);
  });

  it('evaluateTaskSubmission callable handles sync=false (enqueue) and unauthenticated rejection', async () => {
    const callableFn = evaluateTaskSubmission.run || evaluateTaskSubmission;
    await expect(callableFn({ auth: null, data: {} })).rejects.toThrow(/authenticated/);

    const res = await callableFn({
      auth: { uid: 'teacher1', token: { role: 'teacher', email_verified: true } },
      data: {
        classId: 'c1',
        taskId: 't1',
        studentUid: 's1',
        sync: false,
      },
    });

    expect(res.success).toBe(true);
    expect(res.queued).toBe(true);
  });

  it('rejects callers who are not teachers assigned to the class', async () => {
    const callableFn = evaluateTaskSubmission.run || evaluateTaskSubmission;
    mockClassGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ ownerUid: 'other_teacher', teachers: {} }),
    });

    await expect(
      callableFn({
        auth: { uid: 'intruder_teacher', token: { role: 'teacher', email_verified: true } },
        data: { classId: 'c1', taskId: 't1', studentUid: 's1' },
      })
    ).rejects.toThrow(/Only teachers assigned to this class/);
  });

  it('reconciles omitted rubric steps, clamps step scores to maxPoints, and injects custom prompt templates', async () => {
    mockTaskGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        title: 'Kubernetes Lab',
        description: 'Deploy nginx pod and service',
        maxScore: 100,
        selectedPromptText: 'Evaluate {{taskDescription}} against steps: {{demoSteps}}',
        promptGuidelines: 'Deduct 10 marks if readinessProbe is missing.',
        rubricSteps: [
          {
            stepNumber: 1,
            title: 'Create Pod YAML',
            points: 40,
            expectedEvidence: 'pod.yaml in editor',
            gradingCriteria: 'Full marks for valid spec',
          },
          {
            stepNumber: 2,
            title: 'Expose Service',
            points: 60,
            expectedEvidence: 'kubectl expose output',
            gradingCriteria: '30 pts if port mismatch',
          },
        ],
      }),
    });

    // AI returns step 1 with an out-of-bounds score (55 > 40) and omits step 2 entirely
    const partialAiEval = {
      finalScore: 999,
      overallFeedback: 'Pod created, service was not exposed.',
      rubricScores: [
        {
          stepNumber: 1,
          criterion: 'Create Pod YAML',
          score: 55,
          status: 'completed',
          timestamp: '01:20',
          evidence: 'pod.yaml edited and applied',
          rationale: 'Pod YAML created properly.',
        },
      ],
    };

    mockGenerateWithResilience.mockResolvedValueOnce({
      response: {
        text: JSON.stringify(partialAiEval),
        usage: { inputTokens: 300, outputTokens: 120 },
      },
      modelUsed: 'gemini-3.8-flash',
    });

    mockAttemptsSnap.mockResolvedValueOnce([]);

    const res = await handleEvaluateTaskSubmission({
      classId: 'c1',
      taskId: 't1',
      studentUid: 's1',
      attemptNumber: 1,
    });

    // Verify custom prompt placeholders were interpolated and guidelines injected
    expect(mockGenerateWithResilience).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining('Deduct 10 marks if readinessProbe is missing.'),
          }),
        ]),
      }),
      'gemini-3.8-flash'
    );

    // Step 1 clamped to 40, Step 2 reconciled as missing with 0 pts -> finalScore = 40
    expect(res.evaluation.finalScore).toBe(40);
    expect(res.evaluation.overallSummary).toBe('Pod created, service was not exposed.');
    expect(res.evaluation.stepResults).toHaveLength(2);
    expect(res.evaluation.stepResults[0]).toEqual(
      expect.objectContaining({
        stepNumber: 1,
        title: 'Create Pod YAML',
        maxPoints: 40,
        scoreAwarded: 40,
        status: 'completed',
        evidenceObserved: 'pod.yaml edited and applied',
        feedback: 'Pod YAML created properly.',
      })
    );
    expect(res.evaluation.stepResults[1]).toEqual(
      expect.objectContaining({
        stepNumber: 2,
        title: 'Expose Service',
        maxPoints: 60,
        scoreAwarded: 0,
        status: 'missing',
      })
    );
  });
});

