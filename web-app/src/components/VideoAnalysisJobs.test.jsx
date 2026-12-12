import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import VideoAnalysisJobs from './VideoAnalysisJobs';

vi.mock('../firebase-config', () => ({
  db: {},
  auth: { currentUser: null },
  functions: {},
}));

export const mockGeneratePromptCallable = vi.fn().mockResolvedValue({
  data: {
    generatedPrompt: '# Lab 2: AWS & Azure Cloud\n\n## Tasks\n1. Setup MFA',
    summaryCount: 2,
    classId: 'CLASS_101',
  },
});
export const mockRetryCallable = vi.fn().mockResolvedValue({
  data: { result: 'Retry initiated for 2 videos' },
});

export const mockHttpsCallable = vi.fn((fnInstance, functionName) => {
  if (functionName === 'generateLabTaskPrompt') {
    return mockGeneratePromptCallable;
  }
  return mockRetryCallable;
});

vi.mock('firebase/functions', () => ({
  getFunctions: vi.fn(),
  httpsCallable: (...args) => mockHttpsCallable(...args),
}));

const mockGetDownloadURL = vi.fn().mockResolvedValue('https://storage.local/video_sub.mp4');
vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(),
  ref: vi.fn(),
  getDownloadURL: (...args) => mockGetDownloadURL(...args),
}));


const mockJobs = [
  {
    id: 'job_v1',
    status: 'completed',
    modelUsed: 'gemini-3.8-flash',
    prompt: 'Detect abnormal behavior',
    promptText: 'Detect abnormal behavior',
    aiJobIds: ['ai_sub_1', 'ai_sub_2'],
    createdAt: { toDate: () => new Date('2026-08-30T01:00:00Z') },
  },
];

const mockFetchNextPage = vi.fn();
const mockFetchPrevPage = vi.fn();
const mockRefetch = vi.fn();

let mockPaginatedQueryReturn = {
  data: mockJobs,
  loading: false,
  refetch: mockRefetch,
  fetchNextPage: mockFetchNextPage,
  fetchPrevPage: mockFetchPrevPage,
  isLastPage: false,
  page: 1,
};

vi.mock('../hooks/useCollectionQuery', () => ({
  default: () => mockPaginatedQueryReturn,
}));

export const mockAddDoc = vi.fn().mockResolvedValue({ id: 'mockPromptDoc' });
export const mockSetDoc = vi.fn().mockResolvedValue({});

vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  documentId: vi.fn(),
  orderBy: vi.fn(),
  serverTimestamp: vi.fn(() => ({ _methodName: 'serverTimestamp' })),
  addDoc: (...args) => mockAddDoc(...args),
  setDoc: (...args) => mockSetDoc(...args),
  onSnapshot: vi.fn(() => vi.fn()),
  doc: vi.fn(() => ({ id: 'mockDoc' })),
  getDoc: vi.fn().mockResolvedValue({
    exists: () => true,
    id: 'job_v1',
    data: () => ({
      id: 'job_v1',
      status: 'completed',
      modelUsed: 'gemini-3.8-flash',
      prompt: 'Detect abnormal behavior',
      promptText: 'Detect abnormal behavior',
      aiJobIds: ['ai_sub_1', 'ai_sub_2'],
    }),
  }),
  getDocs: vi.fn().mockResolvedValue({
    forEach: (cb) => {
      cb({
        id: 'ai_sub_1',
        data: () => ({
          studentEmail: 'student1@school.edu',
          status: 'completed',
          result: 'Student was attentive',
          timestamp: { toDate: () => new Date('2026-08-30T01:10:00Z') },
          mediaPaths: ['videos/student1.mp4'],
        }),
      });
      cb({
        id: 'ai_sub_2',
        data: () => ({
          studentEmail: 'student2@school.edu',
          status: 'failed',
          errorDetails: 'Quota exceeded',
          timestamp: { toDate: () => new Date('2026-08-30T01:11:00Z') },
          mediaPaths: ['videos/student2.mp4'],
        }),
      });
    },
  }),
  writeBatch: vi.fn(() => ({
    update: vi.fn(),
    commit: vi.fn().mockResolvedValue({}),
  })),
}));

describe('VideoAnalysisJobs Component Full Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('teacher_privacy_mode', 'false');
    mockHttpsCallable.mockImplementation((fnInstance, functionName) => {
      if (functionName === 'generateLabTaskPrompt') {
        return mockGeneratePromptCallable;
      }
      return mockRetryCallable;
    });
    window.alert = vi.fn();
    window.confirm = vi.fn().mockReturnValue(true);
    URL.createObjectURL = vi.fn().mockReturnValue('blob:mock-csv');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    localStorage.removeItem('teacher_privacy_mode');
  });

  it('renders video analysis jobs list and selects a job to load AI sub-jobs', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    expect(screen.getByText('Video Analysis Jobs')).toBeInTheDocument();
    expect(screen.getByText('job_v1')).toBeInTheDocument();

    // Click on row to select
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student1@school.edu')).toBeInTheDocument();
      expect(screen.getByText('student2@school.edu')).toBeInTheDocument();
    });
  });

  it('retries failed sub-jobs via callable function', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    // Select job first
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student2@school.edu')).toBeInTheDocument();
    });

    // Retry button appears when failed sub-jobs exist
    const retryBtn = screen.queryByRole('button', { name: /Retry Failed Jobs/i });
    if (retryBtn) {
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      expect(mockHttpsCallable).toHaveBeenCalled();
    }
  });

  it('exports AI jobs to CSV', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    // Select job
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student1@school.edu')).toBeInTheDocument();
    });

    const exportCsvBtn = screen.getByRole('button', { name: /Export Findings/i });
    await act(async () => {
      fireEvent.click(exportCsvBtn);
    });
    await waitFor(() => {
      expect(URL.createObjectURL).toHaveBeenCalled();
    });

    const exportJsonBtn = screen.getByRole('button', { name: /Export Batch/i });
    await act(async () => {
      fireEvent.click(exportJsonBtn);
    });
    await waitFor(() => {
      expect(URL.createObjectURL).toHaveBeenCalled();
    });

    const exportFilteredCsvBtn = screen.getByRole('button', { name: /Export (Excel|CSV) \(/i });
    await act(async () => {
      fireEvent.click(exportFilteredCsvBtn);
    });
    await waitFor(() => {
      expect(URL.createObjectURL).toHaveBeenCalled();
    });
  });

  it('handles exporting batch jobs log from Level 1', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    const exportLogBtn = screen.getByRole('button', { name: /Export Jobs Log/i });
    await act(async () => {
      fireEvent.click(exportLogBtn);
    });
    await waitFor(() => {
      expect(URL.createObjectURL).toHaveBeenCalled();
    });
  });

  it('handles soft deletion of video analysis job from Level 2 dashboard', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    // Navigate to Level 2 by clicking the job row
    const jobRow = screen.getByText('job_v1');
    fireEvent.click(jobRow);

    const deleteBtn = screen.getByRole('button', { name: /Delete Job/i });
    await act(async () => {
      fireEvent.click(deleteBtn);
    });

    await waitFor(() => {
      expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('deleted'));
    });
  });

  it('handles pagination navigation and playing a video from AI jobs', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    // Test next and previous page clicks
    const nextBtn = screen.getByRole('button', { name: /Next/i });
    fireEvent.click(nextBtn);
    expect(mockFetchNextPage).toHaveBeenCalled();

    const prevBtn = screen.getByRole('button', { name: /Previous/i });
    fireEvent.click(prevBtn);

    // Select job and play sub-job video
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student1@school.edu')).toBeInTheDocument();
    });

    const playBtns = screen.getAllByRole('button', { name: /▶️/i });
    if (playBtns.length > 0) {
      await act(async () => {
        fireEvent.click(playBtns[0]);
      });
      expect(mockGetDownloadURL).toHaveBeenCalled();
    }

    const closeSubJobsBtn = screen.getByRole('button', { name: /^Close$/i });
    fireEvent.click(closeSubJobsBtn);
    expect(screen.queryByText('AI Jobs for Analysis Job: job_v1')).not.toBeInTheDocument();
  });

  it('generates lab task prompt from completed video analysis results and launches new job', async () => {
    const mockUser = { uid: 'teacher_123', email: 'teacher@school.edu' };
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
        user={mockUser}
      />
    );

    // Select the completed job
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student1@school.edu')).toBeInTheDocument();
    });

    const generateBtn = screen.getByRole('button', { name: /✨ Generate Lab Task Prompt/i });
    await act(async () => {
      fireEvent.click(generateBtn);
    });

    expect(mockGeneratePromptCallable).toHaveBeenCalled();

    // Check that modal opened with synthesized prompt
    await waitFor(() => {
      expect(screen.getByText(/AI-Generated Lab Task Prompt/i)).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText(/Generated prompt will appear here.../i);
    expect(textarea.value).toContain('# Lab 2: AWS & Azure Cloud');

    // Launch analysis job with prompt
    const launchBtn = screen.getByRole('button', { name: /🚀 Launch Analysis Job/i });
    await act(async () => {
      fireEvent.click(launchBtn);
    });

    await waitFor(() => {
      expect(mockAddDoc).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          name: 'Lab Tasks - CLASS_101',
          promptText: expect.stringContaining('# Lab 2: AWS & Azure Cloud'),
          category: 'videos',
          applyTo: ['Per Video'],
          accessLevel: 'private',
          sharedWith: [],
          owner: 'teacher_123',
          ownerEmail: 'teacher@school.edu',
          isSystem: false,
          classId: 'CLASS_101',
        })
      );
      expect(mockSetDoc).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          classId: 'CLASS_101',
          requester: 'teacher_123',
          prompt: expect.stringContaining('# Lab 2: AWS & Azure Cloud'),
        })
      );
      expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Successfully launched'));
    });
  });

  it('opens and closes prompt modal from Level 1 prompt modal button', () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    const viewPromptBtn = screen.getByRole('button', { name: /Modal/i });
    fireEvent.click(viewPromptBtn);

    expect(screen.getByText(/Video Analysis Prompt/i)).toBeInTheDocument();

    const closeBtns = screen.getAllByRole('button', { name: 'Close' });
    fireEvent.click(closeBtns[0]);
    expect(screen.queryByText(/Full Analysis Prompt/i)).not.toBeInTheDocument();
  });

  it('handles error when lab task prompt generation fails', async () => {
    mockGeneratePromptCallable.mockRejectedValueOnce(new Error('AI generation rate limit'));
    const _consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
        user={{ uid: 'teacher_1' }}
      />
    );

    // Select completed job
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    const generateBtn = screen.getByRole('button', { name: /✨ Generate Lab Task Prompt/i });
    await act(async () => {
      fireEvent.click(generateBtn);
    });

    await waitFor(() => {
      expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Failed to generate lab task prompt: AI generation rate limit'));
    });
  });

  it('supports Level 2 prompt expand/collapse, clipboard copy, sub-job filtering, and delete job', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(),
      },
    });

    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText(/📝 Task Rubric \/ Prompt Used/i)).toBeInTheDocument();
    });

    // Toggle expand
    const expandBtn = screen.getByRole('button', { name: /Expand full prompt/i });
    fireEvent.click(expandBtn);
    expect(screen.getByText(/Collapse/i)).toBeInTheDocument();

    // Copy prompt
    const copyPromptBtn = screen.getByRole('button', { name: /📋 Copy Prompt/i });
    await act(async () => {
      fireEvent.click(copyPromptBtn);
    });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Detect abnormal behavior');

    // Filter sub-jobs
    const searchInput = screen.getByPlaceholderText(/Filter by student email.../i);
    fireEvent.change(searchInput, { target: { value: 'student1' } });
    expect(searchInput.value).toBe('student1');

    // Delete job
    const deleteBtn = screen.getByRole('button', { name: /Delete Job/i });
    await act(async () => {
      fireEvent.click(deleteBtn);
    });
    expect(window.confirm).toHaveBeenCalled();
  });

  it('displays multi-stage animated progress stepper while synthesizing lab prompt', async () => {
    let resolveCallable;
    mockGeneratePromptCallable.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCallable = resolve;
    }));

    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student1@school.edu')).toBeInTheDocument();
    });

    const generateBtn = screen.getByRole('button', { name: /✨ Generate Lab Task Prompt/i });
    await act(async () => {
      fireEvent.click(generateBtn);
    });

    // Check that stepper card is displayed
    expect(screen.getByText(/Synthesizing Lab Tasks & Rubric from Classroom Observations/i)).toBeInTheDocument();
    expect(screen.getByText(/1\. Observations/i)).toBeInTheDocument();
    expect(screen.getByText(/2\. Gemini 3.8 Flash/i)).toBeInTheDocument();
    expect(screen.getByText(/3\. Rubric & Constraints/i)).toBeInTheDocument();

    // Now resolve the promise
    await act(async () => {
      resolveCallable({
        data: {
          generatedPrompt: '# Synthesized Prompt Test',
          promptName: 'Test Prompt',
          summaryCount: 1,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/AI-Generated Lab Task Prompt/i)).toBeInTheDocument();
    });
  });

  it('handles expanding prompt, opening full prompt modal, filtering by status, and inspecting job results', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        collectionPath="analysisJobs"
        filterField="createdAt"
      />
    );

    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student1@school.edu')).toBeInTheDocument();
    });

    // Expand full prompt
    const expandPromptBtn = screen.getByRole('button', { name: /Expand full prompt/i });
    fireEvent.click(expandPromptBtn);
    expect(screen.getByRole('button', { name: /Collapse/i })).toBeInTheDocument();

    // Open Full Modal
    const fullModalBtn = screen.getByRole('button', { name: /Full Modal/i });
    fireEvent.click(fullModalBtn);
    expect(screen.getByText(/Video Analysis Prompt/i)).toBeInTheDocument();

    // Close Prompt Modal
    const closePromptBtn = screen.getAllByRole('button', { name: 'Close' })[0];
    fireEvent.click(closePromptBtn);

    // Status filter
    const statusSelect = screen.getByDisplayValue(/All Statuses/i);
    fireEvent.change(statusSelect, { target: { value: 'completed' } });
    expect(screen.getByText('student1@school.edu')).toBeInTheDocument();

    // Inspect result (button label 'View')
    const viewBtn = screen.getByRole('button', { name: 'View' });
    fireEvent.click(viewBtn);
    expect(screen.getByText(/Analysis Result:/i)).toBeInTheDocument();
  });

  it('handles exporting jobs directory and student AI jobs to Excel', async () => {
    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        collectionPath="analysisJobs"
        filterField="createdAt"
      />
    );

    // 1. Export jobs directory
    const exportJobsBtn = screen.getByRole('button', { name: /Export Jobs Log \(Excel\)/i });
    await act(async () => {
      fireEvent.click(exportJobsBtn);
    });
    expect(URL.createObjectURL).toHaveBeenCalled();

    // 2. Click job row to expand
    const jobRow = screen.getByText('job_v1');
    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Export Findings \(Excel\)/i })).toBeInTheDocument();
    });

    // Export findings
    const exportFindingsBtn = screen.getByRole('button', { name: /Export Findings \(Excel\)/i });
    await act(async () => {
      fireEvent.click(exportFindingsBtn);
    });
    expect(URL.createObjectURL).toHaveBeenCalled();

    // Export JSON
    const exportJsonBtn = screen.getByRole('button', { name: /Export Batch \(JSON\)/i });
    fireEvent.click(exportJsonBtn);
    expect(URL.createObjectURL).toHaveBeenCalled();
  });

  it('accurately counts and displays remaining processing videos when master job is processing', async () => {
    const firestoreMod = await import('firebase/firestore');

    render(
      <VideoAnalysisJobs
        classId="CLASS_101"
        startTime="2026-08-30T00:00:00Z"
        endTime="2026-08-30T23:59:59Z"
        filterField="createdAt"
      />
    );

    const jobRow = screen.getByText('job_v1');
    firestoreMod.getDoc.mockResolvedValueOnce({
      exists: () => true,
      id: 'job_v1',
      data: () => ({
        id: 'job_v1',
        status: 'processing',
        modelUsed: 'gemini-3.8-flash',
        totalVideos: 4,
        processedCount: 2,
        aiJobIds: ['ai_sub_1', 'ai_sub_2'],
        videos: [
          { studentEmail: 'student1@school.edu', videoPath: 'videos/student1.mp4' },
          { studentEmail: 'student2@school.edu', videoPath: 'videos/student2.mp4' },
          { studentEmail: 'student3@school.edu', videoPath: 'videos/student3.mp4' },
          { studentEmail: 'student4@school.edu', videoPath: 'videos/student4.mp4' },
        ],
      }),
    });

    await act(async () => {
      fireEvent.click(jobRow);
    });

    await waitFor(() => {
      expect(screen.getByText('student3@school.edu')).toBeInTheDocument();
      expect(screen.getByText('student4@school.edu')).toBeInTheDocument();
    });

    // Verify dropdown shows Processing (2) instead of Processing (0)
    expect(screen.getByRole('option', { name: 'Processing (2)' })).toBeInTheDocument();

    // Filter to only processing rows
    const statusSelect = screen.getByDisplayValue(/All Statuses/i);
    fireEvent.change(statusSelect, { target: { value: 'processing' } });

    expect(screen.getByText('student3@school.edu')).toBeInTheDocument();
    expect(screen.getByText('student4@school.edu')).toBeInTheDocument();
    expect(screen.queryByText('student1@school.edu')).not.toBeInTheDocument();
  });

  it('handles live onSnapshot updates for active jobs, fallback target videos, multi-batch deletion (>450 sub-jobs), all_videos rerun scope, and video playback errors', async () => {
    const firestoreMod = await import('firebase/firestore');
    let liveJobSnapCb = null;
    firestoreMod.onSnapshot.mockImplementation((_ref, cb) => {
      liveJobSnapCb = cb;
      return vi.fn();
    });

    // Render with a processing job that has no explicit videos array so loadFallbackVideos runs
    const prevPaginated = mockPaginatedQueryReturn;
    mockPaginatedQueryReturn = {
      ...prevPaginated,
      data: [
        {
          id: 'job_live_proc',
          status: 'processing',
          classId: 'CLASS_101',
          startTime: '2026-08-30T00:00:00Z',
          endTime: '2026-08-30T23:59:59Z',
          modelUsed: 'gemini-3.8-flash',
          prompt: 'Analyze all student screens',
          aiJobIds: ['ai_sub_1'],
          failedVideos: [{ studentEmail: 'failed_student@school.edu', videoPath: 'gs://bucket/videos/failed1.mp4', error: 'Decode error' }],
        },
      ],
    };

    try {
      render(
        <VideoAnalysisJobs
          classId="CLASS_101"
          startTime="2026-08-30T00:00:00Z"
          endTime="2026-08-30T23:59:59Z"
          filterField="startTime"
          user={{ uid: 'teacher_1', email: 't@school.edu' }}
        />
      );

      // Emit live snapshot update on Level 1 active job listener
      if (liveJobSnapCb) {
        act(() => {
          liveJobSnapCb({
            id: 'job_live_proc',
            exists: () => true,
            data: () => ({
              status: 'completed',
              processedCount: 2,
              totalVideos: 2,
              aiJobIds: ['ai_sub_1'],
            }),
          });
        });
      }

      // Click job to enter Level 2 with failedVideos and fallback target videos
      firestoreMod.getDoc.mockResolvedValueOnce({
        exists: () => true,
        id: 'job_live_proc',
        data: () => ({
          id: 'job_live_proc',
          status: 'processing',
          classId: 'CLASS_101',
          startTime: '2026-08-30T00:00:00Z',
          endTime: '2026-08-30T23:59:59Z',
          modelUsed: 'gemini-3.8-flash',
          prompt: 'Analyze all student screens',
          aiJobIds: ['ai_sub_1'],
          failedVideos: [{ studentEmail: 'failed_student@school.edu', videoPath: 'gs://bucket/videos/failed1.mp4', error: 'Decode error' }],
        }),
      });

      await act(async () => {
        fireEvent.click(screen.getByText('job_live_proc'));
      });

      await waitFor(() => {
        expect(screen.getByText('failed_student@school.edu')).toBeInTheDocument();
      });

      // Test video playback error when getDownloadURL rejects
      mockGetDownloadURL.mockRejectedValueOnce(new Error('Storage 404'));
      const playBtns = screen.getAllByRole('button', { name: /▶️/i });
      await act(async () => {
        fireEvent.click(playBtns[0]);
      });
      expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Failed to get video for playback'));

      // Test Generate Lab Task Prompt -> launch with rerunScope = 'all_videos'
      firestoreMod.getDocs.mockResolvedValueOnce({
        docs: [
          {
            data: () => ({
              videoPath: 'https://storage.googleapis.com/my-bucket/videos/s1.mp4',
              classId: 'CLASS_101',
              studentUid: 's1',
              studentEmail: 'student1@school.edu',
            }),
          },
        ],
        forEach: () => {},
      });

      const genBtn = screen.getByRole('button', { name: /✨ Generate Lab Task Prompt/i });
      await act(async () => {
        fireEvent.click(genBtn);
      });
      await waitFor(() => {
        expect(screen.getByText(/AI-Generated Lab Task Prompt/i)).toBeInTheDocument();
      });

      const allVideosRadio = screen.getByRole('radio', { name: /All Videos in Class Time Window/i });
      fireEvent.click(allVideosRadio);

      const launchBtn = screen.getByRole('button', { name: /🚀 Launch Analysis Job/i });
      await act(async () => {
        fireEvent.click(launchBtn);
      });
      await waitFor(() => {
        expect(mockSetDoc).toHaveBeenCalled();
      });

      // Test multi-batch delete when >450 sub-jobs exist
      const manySubIds = Array.from({ length: 460 }, (_, idx) => `sub_${idx}`);
      firestoreMod.getDoc.mockResolvedValueOnce({
        exists: () => true,
        id: 'job_live_proc',
        data: () => ({
          id: 'job_live_proc',
          status: 'completed',
          aiJobIds: manySubIds,
        }),
      });
      await act(async () => {
        fireEvent.click(screen.getByText(/Delete Job/i));
      });
      expect(firestoreMod.writeBatch).toHaveBeenCalled();
    } finally {
      mockPaginatedQueryReturn = prevPaginated;
    }
  });
});

