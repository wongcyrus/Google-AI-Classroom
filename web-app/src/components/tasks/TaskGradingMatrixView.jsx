import React, { useState, useMemo, useEffect, useRef } from 'react';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import { getStorage, ref, getDownloadURL } from 'firebase/storage';
import { httpsCallable } from 'firebase/functions';
import { db, functions } from '../../firebase-config';
import StudentBadge from '../common/StudentBadge';
import { exportTaskGradingToExcel } from '../../utils/exportUtils';
import { getStudentDisplayName, getStudentProfile, maskStudentEmail, maskStudentName, formatSafeStudentLabel, isPrivacyModeActive } from '../../utils/studentDisplayUtils';
import { toSafeDriveUrl, openSafeExternalUrl, TRUSTED_GOOGLE_DRIVE_HOSTS } from '../../utils/safeUrl';
import { useGoogleDrive } from '../../hooks/useGoogleDrive';
import DriveBackupProgressModal from '../DriveBackupProgressModal';
import './tasks.css';

const TaskGradingMatrixView = ({
  task,
  classId,
  className = '',
  lessons = [],
  submissions = [],
  enrolledStudents = [],
  studentProfiles = {},
  onBack,
  onSaveOverride,
  onTriggerEvaluation,
}) => {
  const {
    isConnected: isGdriveConnected,
    connect: connectGdrive,
    baseFolderName,
    backupTaskVideosToDrive,
  } = useGoogleDrive();

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [selectedSubmission, setSelectedSubmission] = useState(null);
  const [isExporting, setIsExporting] = useState(false);

  // Override edit states
  const [editingStudentUid, setEditingStudentUid] = useState(null);
  const [manualScoreInput, setManualScoreInput] = useState('');
  const [teacherCommentInput, setTeacherCommentInput] = useState('');
  const [evaluatingUids, setEvaluatingUids] = useState(new Set());
  const [isGradingAll, setIsGradingAll] = useState(false);
  const [selectedGradingModel, setSelectedGradingModel] = useState(task?.model || 'gemini-3.8-flash');

  // Google Drive & Video states
  const [videoJobs, setVideoJobs] = useState([]);
  const [showBackupModal, setShowBackupModal] = useState(false);
  const [backupModalState, setBackupModalState] = useState({
    status: 'uploading',
    completedCount: 0,
    totalCount: 0,
    currentFileName: '',
    overallPercentage: 0,
    currentPercentage: 0,
    isAborted: false,
    error: null,
  });
  const backupAbortControllerRef = useRef(null);

  // Video preview player state
  const [previewVideoUrl, setPreviewVideoUrl] = useState(null);
  const [previewVideoTitle, setPreviewVideoTitle] = useState('');
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);

  // Retroactive extraction modal state
  const [showRetroactiveModal, setShowRetroactiveModal] = useState(false);
  const [retroTargetStudentUid, setRetroTargetStudentUid] = useState(null);
  const [isExtractingRetro, setIsExtractingRetro] = useState(false);
  const [retroExtractionResult, setRetroExtractionResult] = useState(null);
  const toLocalDateTimeInput = (val) => {
    if (!val) return '';
    const d = val.toDate ? val.toDate() : new Date(val);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const [retroConfig, setRetroConfig] = useState({
    sessionDate: task?.retroactiveConfig?.sessionDate || toLocalDateTimeInput(new Date()).slice(0, 10),
    windowType: task?.retroactiveConfig?.windowType || 'relative_offset',
    startMinute: task?.retroactiveConfig?.startMinute ?? 0,
    durationMinutes: task?.retroactiveConfig?.durationMinutes ?? 30,
    startTime: toLocalDateTimeInput(task?.retroactiveConfig?.startTime),
    endTime: toLocalDateTimeInput(task?.retroactiveConfig?.endTime),
  });

  const handleOpenRetroactiveModal = (studentUid = null) => {
    setRetroTargetStudentUid(studentUid);
    setRetroExtractionResult(null);
    setShowRetroactiveModal(true);
  };

  const handleExecuteRetroactiveExtraction = async () => {
    if (!classId || !task?.id) return;
    setIsExtractingRetro(true);
    setRetroExtractionResult(null);
    try {
      const extractFn = httpsCallable(functions, 'extractRetroactiveTaskSubmissions');
      const res = await extractFn({
        classId,
        taskId: task.id,
        windowType: retroConfig.windowType,
        startOffsetSeconds: (Number(retroConfig.startMinute) || 0) * 60,
        endOffsetSeconds: ((Number(retroConfig.startMinute) || 0) + (Number(retroConfig.durationMinutes) || 30)) * 60,
        startTime: retroConfig.startTime ? new Date(retroConfig.startTime).toISOString() : null,
        endTime: retroConfig.endTime ? new Date(retroConfig.endTime).toISOString() : null,
        sessionDate: retroConfig.sessionDate || null,
        studentUids: retroTargetStudentUid ? [retroTargetStudentUid] : null,
      });
      const data = res.data || {};
      setRetroExtractionResult({
        success: true,
        message: `Extraction complete! Processed ${data.processedCount || 0} student(s), ${data.absentCount || 0} absent. AI grading queued.`,
        data,
      });
    } catch (err) {
      console.error('Retroactive extraction failed:', err);
      setRetroExtractionResult({
        success: false,
        message: err.message || 'Failed to extract submissions from class videos.',
      });
    } finally {
      setIsExtractingRetro(false);
    }
  };

  // Subscribe to completed videoJobs for this task
  useEffect(() => {
    if (!classId || !task?.id) return;
    try {
      const q = query(
        collection(db, 'videoJobs'),
        where('classId', '==', classId),
        where('taskId', '==', task.id)
      );
      const unsubscribe = onSnapshot(q, (snapshot) => {
        const jobs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        setVideoJobs(jobs);
      }, (err) => {
        console.warn('Could not query videoJobs for task:', err);
      });
      return () => unsubscribe();
    } catch (e) {
      console.warn('videoJobs subscription error:', e);
    }
  }, [classId, task?.id]);

  // Map enrolled students to submission status
  const enrichedSubmissions = useMemo(() => {
    const subMap = new Map();
    submissions.forEach((sub) => {
      if (sub.studentUid) subMap.set(sub.studentUid, sub);
      if (sub.id) subMap.set(sub.id, sub);
      const subEmail = (sub.email || sub.studentEmail || '').toLowerCase();
      if (subEmail) subMap.set(subEmail, sub);
    });

    const seenUids = new Set();
    const seenEmails = new Set();

    const buildRow = (email, explicitUid, subObj) => {
      const normalizedEmail = email ? email.toLowerCase() : '';
      const rawProfile =
        (studentProfiles && studentProfiles[normalizedEmail]) ||
        (studentProfiles && studentProfiles[email]) ||
        {};
      const profile = getStudentProfile(email, studentProfiles) || {};
      const uid =
        subObj?.studentUid ||
        subObj?.id ||
        explicitUid ||
        rawProfile.uid ||
        profile.uid ||
        email;
      const sub =
        subObj ||
        subMap.get(uid) ||
        (normalizedEmail ? subMap.get(normalizedEmail) : null) ||
        (email ? subMap.get(email) : null) ||
        {};

      const resolvedUid = sub.studentUid || sub.id || uid;
      const resolvedEmail = email || sub.email || sub.studentEmail || resolvedUid;
      const normalizedResolvedEmail = resolvedEmail ? resolvedEmail.toLowerCase() : '';

      if (resolvedUid) seenUids.add(resolvedUid);
      if (normalizedResolvedEmail) seenEmails.add(normalizedResolvedEmail);

      const displayName = getStudentDisplayName(resolvedEmail, studentProfiles);

      // Match video job
      const matchedJob = videoJobs.find(
        (v) =>
          (v.studentUid === resolvedUid ||
            (normalizedResolvedEmail && v.studentEmail?.toLowerCase() === normalizedResolvedEmail)) &&
          (v.status === 'completed' || v.videoPath || v.videoUrl)
      );

      const videoPath =
        sub.compiledVideoPath ||
        sub.latestAttempt?.compiledVideoPath ||
        matchedJob?.videoPath ||
        null;
      const videoUrl =
        sub.videoUrl || sub.latestAttempt?.videoUrl || matchedJob?.videoUrl || null;
      const driveWebViewLink =
        sub.driveWebViewLink ||
        sub.latestAttempt?.driveWebViewLink ||
        matchedJob?.driveWebViewLink ||
        null;
      const driveFolderPath = sub.driveFolderPath || matchedJob?.driveFolderPath || null;
      const hasVideo = Boolean(videoPath || videoUrl || matchedJob);

      const durationSeconds =
        sub.durationSeconds ||
        sub.duration ||
        sub.latestAttempt?.durationSeconds ||
        sub.latestAttempt?.duration ||
        sub.evaluation?.durationSeconds ||
        matchedJob?.duration ||
        0;

      return {
        ...sub,
        studentUid: resolvedUid,
        email: resolvedEmail,
        displayName: displayName || (isPrivacyModeActive() ? maskStudentEmail(resolvedEmail) : resolvedEmail),
        cohort: profile.studentClass || profile.cohort || 'Default',
        programme: profile.programme || '',
        status: sub.status || 'missing',
        attemptsCount: sub.attemptsCount || 0,
        effectiveScore:
          typeof sub.teacherOverride?.manualScore === 'number'
            ? sub.teacherOverride.manualScore
            : typeof sub.effectiveScore === 'number'
            ? sub.effectiveScore
            : sub.evaluation?.finalScore ?? null,
        durationSeconds,
        videoPath,
        videoUrl,
        driveWebViewLink,
        driveFolderPath,
        hasVideo,
        matchedJobId: matchedJob?.id,
      };
    };

    const rows = enrolledStudents.map((emailOrObj) => {
      const email = typeof emailOrObj === 'string' ? emailOrObj : emailOrObj?.email;
      const explicitUid =
        typeof emailOrObj === 'object' ? emailOrObj?.uid || emailOrObj?.id : null;
      return buildRow(email, explicitUid, null);
    });

    // Also include any submissions from students not present in enrolledStudents
    submissions.forEach((sub) => {
      const sUid = sub.studentUid || sub.id;
      const sEmail = (sub.email || sub.studentEmail || '').toLowerCase();
      if ((sUid && seenUids.has(sUid)) || (sEmail && seenEmails.has(sEmail))) {
        return;
      }
      rows.push(buildRow(sub.email || sub.studentEmail, sUid, sub));
    });

    return rows;
  }, [enrolledStudents, submissions, studentProfiles, videoJobs]);

  const filteredSubmissions = useMemo(() => {
    return enrichedSubmissions.filter((s) => {
      const matchesSearch =
        !searchTerm ||
        s.displayName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
        s.email?.toLowerCase().includes(searchTerm.toLowerCase()) ||
        s.cohort?.toLowerCase().includes(searchTerm.toLowerCase());

      const matchesStatus =
        statusFilter === 'all' ||
        (statusFilter === 'evaluated' && s.status === 'evaluated') ||
        (statusFilter === 'in_progress' && (
          s.status === 'in_progress' ||
          s.status === 'awaiting_class_video' ||
          s.status === 'compiling' ||
          s.status === 'compiling_complete' ||
          s.status === 'evaluating' ||
          evaluatingUids.has(s.studentUid)
        )) ||
        (statusFilter === 'missing' && (s.status === 'missing' || s.status === 'not_started'));

      return matchesSearch && matchesStatus;
    });
  }, [enrichedSubmissions, searchTerm, statusFilter, evaluatingUids]);

  // High-level statistics
  const stats = useMemo(() => {
    const total = enrichedSubmissions.length;
    const evaluated = enrichedSubmissions.filter((s) => s.status === 'evaluated');
    const evaluatedCount = evaluated.length;
    const avgScore =
      evaluatedCount > 0
        ? Math.round(
            evaluated.reduce((acc, curr) => acc + (Number(curr.effectiveScore) || 0), 0) /
              evaluatedCount
          )
        : 0;

    const totalSeconds = evaluated.reduce((acc, curr) => acc + (curr.durationSeconds || 0), 0);
    const avgDurationMins = evaluatedCount > 0 ? Math.round(totalSeconds / evaluatedCount / 60) : 0;

    return { total, evaluatedCount, avgScore, avgDurationMins };
  }, [enrichedSubmissions]);

  const handleExportExcel = async () => {
    setIsExporting(true);
    try {
      await exportTaskGradingToExcel(task, enrichedSubmissions);
    } catch (err) {
      console.error('Failed to export task results to Excel:', err);
      alert('Failed to export Excel report: ' + err.message);
    } finally {
      setIsExporting(false);
    }
  };

  const handleTriggerSingleEvaluation = async (sub) => {
    if (!onTriggerEvaluation) return;
    setEvaluatingUids((prev) => new Set(prev).add(sub.studentUid));
    try {
      const defaultTaskModel = task?.model || 'gemini-3.8-flash';
      if (selectedGradingModel && selectedGradingModel !== defaultTaskModel) {
        await onTriggerEvaluation(sub.studentUid, sub.attemptsCount || 1, undefined, selectedGradingModel);
      } else {
        await onTriggerEvaluation(sub.studentUid, sub.attemptsCount || 1);
      }
    } catch (err) {
      alert(`Evaluation failed for ${sub.displayName}: ` + (err.message || err));
    } finally {
      setEvaluatingUids((prev) => {
        const next = new Set(prev);
        next.delete(sub.studentUid);
        return next;
      });
    }
  };

  const handleGradeAllPending = async () => {
    if (!onTriggerEvaluation) return;
    const pendingSubs = enrichedSubmissions.filter(
      (sub) =>
        sub.status === 'compiling_complete' ||
        (sub.attemptsCount > 0 &&
          sub.status !== 'evaluated' &&
          sub.status !== 'evaluating' &&
          !evaluatingUids.has(sub.studentUid))
    );

    if (pendingSubs.length === 0) {
      alert('No pending student submissions waiting for evaluation.');
      return;
    }

    if (
      !window.confirm(
        `Queue Gemini AI evaluation for ${pendingSubs.length} student submission(s)? Tasks will run safely through the Cloud Tasks rate-limited queue.`
      )
    ) {
      return;
    }

    setIsGradingAll(true);
    let queuedCount = 0;
    for (const sub of pendingSubs) {
      setEvaluatingUids((prev) => new Set(prev).add(sub.studentUid));
      try {
        const defaultTaskModel = task?.model || 'gemini-3.8-flash';
        if (selectedGradingModel && selectedGradingModel !== defaultTaskModel) {
          await onTriggerEvaluation(sub.studentUid, sub.attemptsCount || 1, undefined, selectedGradingModel);
        } else {
          await onTriggerEvaluation(sub.studentUid, sub.attemptsCount || 1);
        }
        queuedCount++;
      } catch (err) {
        console.warn(`Failed to queue evaluation for ${sub.displayName}:`, err);
      }
    }
    setIsGradingAll(false);
    alert(`Successfully queued ${queuedCount} submission(s) for Gemini grading.`);
  };

  const handleStartEditOverride = (sub) => {
    setEditingStudentUid(sub.studentUid);
    setManualScoreInput(sub.teacherOverride?.manualScore ?? sub.effectiveScore ?? '');
    setTeacherCommentInput(sub.teacherOverride?.teacherComment || '');
  };

  const handleSaveOverride = async (studentUid) => {
    if (!onSaveOverride) return;
    await onSaveOverride(studentUid, {
      ...(enrichedSubmissions.find((s) => s.studentUid === studentUid)?.teacherOverride || {}),
      manualScore: manualScoreInput === '' ? null : Number(manualScoreInput),
      teacherComment: teacherCommentInput.trim(),
    });
    setEditingStudentUid(null);
  };

  // Resolve complete rubric steps for a submission (merging task.rubricSteps + AI stepResults + teacher stepOverrides)
  const resolveRubricSteps = (sub) => {
    const evalSteps = sub?.evaluation?.stepResults || sub?.evaluation?.rubricScores || [];
    const stepOverrides = sub?.teacherOverride?.stepOverrides || {};
    const taskRubric = Array.isArray(task?.rubricSteps) ? task.rubricSteps : [];

    if (taskRubric.length > 0) {
      return taskRubric.map((rStep, idx) => {
        const stepNum = Number(rStep.stepNumber ?? idx + 1);
        const maxPoints = Number(rStep.points ?? rStep.weight ?? 0);
        const matchedEval =
          evalSteps.find((s) => Number(s?.stepNumber) === stepNum) ||
          evalSteps.find(
            (s) =>
              s?.title &&
              rStep.title &&
              String(s.title).trim().toLowerCase() === String(rStep.title).trim().toLowerCase()
          ) ||
          evalSteps[idx] ||
          {};
        const override = stepOverrides[stepNum] || stepOverrides[String(stepNum)] || null;
        const scoreAwarded =
          override?.scoreAwarded !== undefined && override?.scoreAwarded !== null && override?.scoreAwarded !== ''
            ? Number(override.scoreAwarded)
            : matchedEval.scoreAwarded !== undefined && matchedEval.scoreAwarded !== null
            ? Number(matchedEval.scoreAwarded)
            : 0;
        const status =
          override?.status ||
          matchedEval.status ||
          (maxPoints > 0 && scoreAwarded >= maxPoints
            ? 'completed'
            : scoreAwarded > 0
            ? 'partial'
            : 'missing');

        return {
          stepNumber: stepNum,
          title: rStep.title || matchedEval.title || `Step ${stepNum}`,
          description: rStep.description || '',
          expectedEvidence: matchedEval.expectedEvidence || rStep.expectedEvidence || '',
          gradingCriteria: matchedEval.gradingCriteria || rStep.gradingCriteria || '',
          maxPoints,
          scoreAwarded,
          status,
          timestampInVideo: matchedEval.timestampInVideo || matchedEval.timestamp || null,
          evidenceObserved: matchedEval.evidenceObserved || matchedEval.evidence || '',
          feedback:
            override?.teacherFeedback ||
            matchedEval.feedback ||
            matchedEval.rationale ||
            matchedEval.explanation ||
            '',
          aiFeedback: matchedEval.feedback || matchedEval.rationale || '',
          teacherFeedback: override?.teacherFeedback || '',
          hasOverride: Boolean(override),
        };
      });
    }

    return evalSteps.map((s, idx) => {
      const stepNum = Number(s.stepNumber ?? idx + 1);
      const override = stepOverrides[stepNum] || stepOverrides[String(stepNum)] || null;
      const maxPoints = Number(s.maxPoints ?? s.points ?? 0);
      const scoreAwarded =
        override?.scoreAwarded !== undefined && override?.scoreAwarded !== null && override?.scoreAwarded !== ''
          ? Number(override.scoreAwarded)
          : Number(s.scoreAwarded ?? 0);
      return {
        stepNumber: stepNum,
        title: s.title || `Step ${stepNum}`,
        description: s.description || '',
        expectedEvidence: s.expectedEvidence || '',
        gradingCriteria: s.gradingCriteria || '',
        maxPoints,
        scoreAwarded,
        status:
          override?.status ||
          s.status ||
          (maxPoints > 0 && scoreAwarded >= maxPoints
            ? 'completed'
            : scoreAwarded > 0
            ? 'partial'
            : 'missing'),
        timestampInVideo: s.timestampInVideo || s.timestamp || null,
        evidenceObserved: s.evidenceObserved || '',
        feedback: override?.teacherFeedback || s.feedback || '',
        aiFeedback: s.feedback || '',
        teacherFeedback: override?.teacherFeedback || '',
        hasOverride: Boolean(override),
      };
    });
  };

  // Inspect Modal Rubric Editing State
  const [isEditingModalRubric, setIsEditingModalRubric] = useState(false);
  const [modalStepEdits, setModalStepEdits] = useState({});
  const [modalTeacherComment, setModalTeacherComment] = useState('');
  const [isSavingModalOverride, setIsSavingModalOverride] = useState(false);
  const previewVideoRef = useRef(null);
  const [previewVideoSeekSeconds, setPreviewVideoSeekSeconds] = useState(null);

  const activeSelectedSubmission = useMemo(() => {
    if (!selectedSubmission) return null;
    return (
      enrichedSubmissions.find((s) => s.studentUid === selectedSubmission.studentUid) ||
      selectedSubmission
    );
  }, [selectedSubmission, enrichedSubmissions]);

  const handleOpenInspectModal = (sub) => {
    setSelectedSubmission(sub);
    setIsEditingModalRubric(false);
    const steps = resolveRubricSteps(sub);
    const initialEdits = {};
    steps.forEach((st) => {
      initialEdits[st.stepNumber] = {
        scoreAwarded: st.scoreAwarded,
        teacherFeedback: st.teacherFeedback || st.feedback || '',
      };
    });
    setModalStepEdits(initialEdits);
    setModalTeacherComment(sub.teacherOverride?.teacherComment || '');
  };

  const handleModalStepChange = (stepNumber, field, value) => {
    setModalStepEdits((prev) => ({
      ...prev,
      [stepNumber]: {
        ...(prev[stepNumber] || {}),
        [field]: value,
      },
    }));
  };

  const handleSaveModalRubricOverride = async () => {
    if (!onSaveOverride || !activeSelectedSubmission) return;
    setIsSavingModalOverride(true);
    try {
      const steps = resolveRubricSteps(activeSelectedSubmission);
      const stepOverrides = {};
      let sumScore = 0;

      steps.forEach((st) => {
        const edit = modalStepEdits[st.stepNumber] || {};
        const rawScore =
          edit.scoreAwarded !== undefined && edit.scoreAwarded !== ''
            ? Number(edit.scoreAwarded)
            : st.scoreAwarded;
        const maxPts = st.maxPoints || Number(task.maxScore) || 100;
        const clampedScore = Math.max(0, Math.min(maxPts, Number.isFinite(rawScore) ? rawScore : 0));
        sumScore += clampedScore;
        stepOverrides[st.stepNumber] = {
          scoreAwarded: clampedScore,
          maxPoints: st.maxPoints,
          status:
            st.maxPoints > 0 && clampedScore >= st.maxPoints
              ? 'completed'
              : clampedScore > 0
              ? 'partial'
              : 'missing',
          teacherFeedback: (edit.teacherFeedback ?? '').trim(),
        };
      });

      const finalManualScore = Math.min(Number(task.maxScore) || 100, Math.round(sumScore * 100) / 100);
      await onSaveOverride(activeSelectedSubmission.studentUid, {
        manualScore: finalManualScore,
        teacherComment: modalTeacherComment.trim(),
        stepOverrides,
      });
      setIsEditingModalRubric(false);
    } finally {
      setIsSavingModalOverride(false);
    }
  };

  const parseTimestampToSeconds = (tsStr) => {
    if (!tsStr || typeof tsStr !== 'string') return 0;
    const parts = tsStr.split(':').map(Number);
    if (parts.some(isNaN)) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  };

  const readyVideosCount = useMemo(() => {
    return enrichedSubmissions.filter((s) => s.hasVideo || s.status === 'compiling_complete' || s.status === 'evaluated').length;
  }, [enrichedSubmissions]);

  const handleBackupAllTaskVideos = async () => {
    if (!isGdriveConnected) {
      await connectGdrive();
      return;
    }

    const readySubs = enrichedSubmissions.filter(s => s.hasVideo || s.status === 'compiling_complete' || s.status === 'evaluated');
    if (readySubs.length === 0) {
      alert('No student task videos are compiled and ready for backup yet.');
      return;
    }

    setShowBackupModal(true);
    setBackupModalState({
      status: 'uploading',
      completedCount: 0,
      totalCount: readySubs.length,
      currentFileName: '',
      overallPercentage: 0,
      currentPercentage: 0,
      isAborted: false,
      error: null,
    });

    backupAbortControllerRef.current = new AbortController();

    const summary = await backupTaskVideosToDrive({
      classId,
      className: className || classId,
      task,
      submissions: readySubs,
      videoJobs,
      baseFolder: baseFolderName,
      abortSignal: backupAbortControllerRef.current.signal,
      onBatchProgress: ({ index, total, studentEmail, percentage, status, error }) => {
        const overallPct = Math.round(((index + (percentage / 100)) / total) * 100);
        setBackupModalState(prev => ({
          ...prev,
          completedCount: index + (status === 'success' ? 1 : 0),
          totalCount: total,
          currentFileName: `${studentEmail}`,
          overallPercentage: overallPct,
          currentPercentage: percentage,
          error: error || null,
        }));
      },
    });

    setBackupModalState(prev => ({
      ...prev,
      status: summary?.aborted ? 'cancelled' : 'completed',
      overallPercentage: 100,
    }));
  };

  const handleBackupSingleVideo = async (sub) => {
    if (!isGdriveConnected) {
      await connectGdrive();
      return;
    }

    setShowBackupModal(true);
    const isPrivacy = isPrivacyModeActive();
    const safeSubTitle = sub.displayName || (isPrivacy ? maskStudentEmail(sub.email) : sub.email);
    setBackupModalState({
      status: 'uploading',
      completedCount: 0,
      totalCount: 1,
      currentFileName: safeSubTitle,
      overallPercentage: 0,
      currentPercentage: 0,
      isAborted: false,
      error: null,
    });

    backupAbortControllerRef.current = new AbortController();

    const summary = await backupTaskVideosToDrive({
      classId,
      className: className || classId,
      task,
      submissions: [sub],
      videoJobs,
      baseFolder: baseFolderName,
      abortSignal: backupAbortControllerRef.current.signal,
      onBatchProgress: ({ percentage, status, error }) => {
        setBackupModalState(prev => ({
          ...prev,
          completedCount: status === 'success' ? 1 : 0,
          totalCount: 1,
          currentFileName: safeSubTitle,
          overallPercentage: percentage,
          currentPercentage: percentage,
          error: error || null,
        }));
      },
    });

    setBackupModalState(prev => ({
      ...prev,
      status: summary?.aborted ? 'cancelled' : 'completed',
      overallPercentage: 100,
    }));
  };

  const handlePlayPreview = async (sub, seekToSeconds = null) => {
    setPreviewVideoSeekSeconds(seekToSeconds);
    const isPrivacy = isPrivacyModeActive();
    const previewTitle = `${formatSafeStudentLabel(sub.displayName, sub.email, { privacyMode: isPrivacy })} - Attempt Video`;
    if (sub.driveWebViewLink && !sub.videoUrl && !sub.videoPath) {
      openSafeExternalUrl(sub.driveWebViewLink, { allowedHosts: TRUSTED_GOOGLE_DRIVE_HOSTS });
      return;
    }

    if (sub.videoUrl) {
      setPreviewVideoTitle(previewTitle);
      setPreviewVideoUrl(sub.videoUrl);
      return;
    }

    if (!sub.videoPath) {
      if (sub.driveWebViewLink) {
        openSafeExternalUrl(sub.driveWebViewLink, { allowedHosts: TRUSTED_GOOGLE_DRIVE_HOSTS });
      }
      return;
    }

    try {
      setIsLoadingPreview(true);
      setPreviewVideoTitle(previewTitle);
      const storage = getStorage();
      const videoRef = ref(storage, sub.videoPath);
      const url = await getDownloadURL(videoRef);
      setPreviewVideoUrl(url);
    } catch (err) {
      console.error('Could not load video preview URL:', err);
      alert('Unable to load video preview: ' + err.message);
    } finally {
      setIsLoadingPreview(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Header & Navigation */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-white p-6 rounded-2xl shadow-sm border border-gray-200">
        <div>
          <button
            onClick={onBack}
            className="text-xs font-semibold text-blue-600 hover:underline flex items-center gap-1 mb-2"
          >
            ← Back to Tasks List
          </button>
          <h2 className="text-2xl font-black text-gray-900 flex items-center gap-2">
            <span>📊</span> {task.title || 'Task Grading Matrix'}
          </h2>
          <p className="text-xs text-gray-500 mt-1 max-w-2xl">
            {task.description || 'Hands-on practical assignment'} • Max Score: {task.maxScore || 100} pts
          </p>
          <div className="flex items-center gap-2 mt-2">
            <span className="text-[11px] text-blue-700 bg-blue-50 px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 border border-blue-200">
              <span>📁 Drive Destination:</span>
              <span className="font-mono font-medium">
                {baseFolderName || 'Classroom Archives'} / {className || classId} / Tasks / {task.title || 'Task'}
              </span>
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={() => handleOpenRetroactiveModal(null)}
            className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-sm rounded-xl shadow-md flex items-center gap-2 transition-all"
            title="Slice and evaluate submissions from student class videos"
          >
            <span>✂️</span>
            <span>Retroactive Slicing</span>
          </button>
          <button
            onClick={handleBackupAllTaskVideos}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm rounded-xl shadow-md flex items-center gap-2 transition-all"
            title={`Backup task videos to Google Drive folder: ${baseFolderName || 'Classroom Archives'} / ${className || classId} / Tasks / ${task.title || 'Task'}`}
          >
            <span>☁️</span>
            <span>
              {isGdriveConnected
                ? `Backup Task Videos (${readyVideosCount})`
                : 'Connect Drive & Backup'}
            </span>
          </button>
          {onTriggerEvaluation && (
            <div className="flex items-center gap-2">
              <select
                aria-label="Grading AI Model"
                value={selectedGradingModel}
                onChange={(e) => setSelectedGradingModel(e.target.value)}
                className="px-3 py-2 border border-purple-300 rounded-xl bg-white text-gray-900 text-xs font-bold focus:ring-2 focus:ring-purple-500 shadow-sm"
                title="Select Gemini model for practical task video grading"
              >
                <option value="gemini-4-argon">🧠 Gemini 4 Argon (Flagship)</option>
                <option value="gemini-3.8-flash">✨ Gemini 3.8 Flash (Recommended)</option>
                <option value="gemini-3.5-flash-lite">⚡ Gemini 3.5 Flash-Lite (Fast)</option>
              </select>
              <button
                onClick={handleGradeAllPending}
                disabled={isGradingAll}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white font-bold text-sm rounded-xl shadow-md flex items-center gap-2 transition-all disabled:opacity-50"
                title="Queue all pending completed submissions for Gemini grading"
              >
                <span>{isGradingAll ? '⏳' : '🤖'}</span>
                <span>{isGradingAll ? 'Queueing...' : 'Grade All Pending'}</span>
              </button>
            </div>
          )}
          <button
            onClick={handleExportExcel}
            disabled={isExporting}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm rounded-xl shadow-md flex items-center gap-2 transition-all disabled:opacity-50"
          >
            <span>{isExporting ? '⏳' : '📥'}</span>
            <span>Export to Excel (.xlsx)</span>
          </button>
        </div>
      </div>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
          <span className="text-xs font-bold text-gray-500 uppercase">Submissions</span>
          <div className="text-2xl font-black text-gray-900 mt-1">
            {stats.evaluatedCount} / {stats.total}
          </div>
          <span className="text-[11px] text-gray-500">
            {stats.total > 0 ? Math.round((stats.evaluatedCount / stats.total) * 100) : 0}% Completion
          </span>
        </div>

        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
          <span className="text-xs font-bold text-gray-500 uppercase">Class Average</span>
          <div className="text-2xl font-black text-blue-600 mt-1">
            {stats.avgScore} <span className="text-sm font-normal text-gray-500">/ {task.maxScore || 100}</span>
          </div>
          <span className="text-[11px] text-gray-500">Evaluated by Gemini 3.8 Flash</span>
        </div>

        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
          <span className="text-xs font-bold text-gray-500 uppercase">Avg Duration</span>
          <div className="text-2xl font-black text-purple-600 mt-1">
            {stats.avgDurationMins} <span className="text-sm font-normal text-gray-500">mins</span>
          </div>
          <span className="text-[11px] text-gray-500">Active screen time</span>
        </div>

        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
          <span className="text-xs font-bold text-gray-500 uppercase">Rubric Milestones</span>
          <div className="text-2xl font-black text-amber-600 mt-1">
            {task.rubricSteps?.length || 0}
          </div>
          <span className="text-[11px] text-gray-500">Verification checkpoints</span>
        </div>
      </div>

      {/* Filters and Search */}
      <div className="flex flex-col sm:flex-row gap-3 items-center justify-between bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
        <div className="w-full sm:w-72">
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search student, email, cohort..."
            className="w-full px-3 py-1.5 border border-gray-300 rounded-lg bg-white text-gray-900 text-sm focus:ring-2 focus:ring-blue-500"
          />
        </div>
        <div className="flex gap-2">
          {['all', 'evaluated', 'in_progress', 'missing'].map((st) => (
            <button
              key={st}
              onClick={() => setStatusFilter(st)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold capitalize transition-colors ${
                statusFilter === st
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              {st.replace('_', ' ')}
            </button>
          ))}
        </div>
      </div>

      {/* Roster & Grading Table */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-gray-50 border-b border-gray-200 text-xs font-bold text-gray-700 uppercase">
            <tr>
              <th className="py-3 px-4">Student</th>
              <th className="py-3 px-3">Cohort</th>
              <th className="py-3 px-3">Status</th>
              <th className="py-3 px-3">Attempts</th>
              <th className="py-3 px-3">Duration</th>
              <th className="py-3 px-3">Rubric Breakdown & Explanation</th>
              <th className="py-3 px-3">Video / Drive</th>
              <th className="py-3 px-4 text-right">Score</th>
              <th className="py-3 px-3 text-center">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {filteredSubmissions.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-8 text-center text-gray-400">
                  No submissions matching current filter.
                </td>
              </tr>
            ) : (
              filteredSubmissions.map((sub) => {
                const isEditing = editingStudentUid === sub.studentUid;
                const evalData = sub.evaluation || {};
                const resolvedSteps = resolveRubricSteps(sub);
                const completedStepsCount = resolvedSteps.filter((s) => s.status === 'completed').length;
                const totalSteps = resolvedSteps.length;

                return (
                  <tr key={sub.studentUid} className="hover:bg-gray-50/50 transition-colors">
                    <td className="py-3 px-4">
                      <StudentBadge
                        student={{
                          email: sub.email,
                          displayName: sub.displayName,
                          studentName: sub.displayName,
                          studentClass: sub.cohort,
                          programme: sub.programme,
                        }}
                        profileMap={studentProfiles}
                      />
                    </td>
                    <td className="py-3 px-3 text-xs text-gray-600 font-mono">{sub.cohort}</td>
                    <td className="py-3 px-3">
                      {(() => {
                        const isEvaluating = evaluatingUids.has(sub.studentUid) || sub.status === 'evaluating';
                        if (isEvaluating) {
                          return (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 animate-pulse">
                              <span>🤖</span> Evaluating...
                            </span>
                          );
                        }
                        if (sub.status === 'compiling' || sub.status === 'awaiting_class_video') {
                          return (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-purple-100 text-purple-800 animate-pulse">
                              <span>⚙️</span> {sub.status === 'awaiting_class_video' ? 'Awaiting Class Video...' : 'Compiling Video...'}
                            </span>
                          );
                        }
                        if (sub.status === 'compiling_complete') {
                          return (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-100 text-indigo-800">
                              <span>🎬</span> Ready to Grade
                            </span>
                          );
                        }
                        if (sub.status === 'evaluated') {
                          return (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-green-100 text-green-800">
                              ✅ Evaluated
                            </span>
                          );
                        }
                        if (sub.status === 'in_progress') {
                          return (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 animate-pulse">
                              ⏳ In Progress
                            </span>
                          );
                        }
                        return (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-gray-100 text-gray-600">
                            ❌ Missing
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-3 px-3 text-xs text-gray-700">
                      {sub.attemptsCount || 0}
                    </td>
                    <td className="py-3 px-3 text-xs text-gray-600 font-mono">
                      {sub.durationSeconds ? `${Math.round(sub.durationSeconds / 60)}m` : '-'}
                    </td>
                    <td className="py-3 px-3 max-w-xs">
                      {totalSteps > 0 && sub.status === 'evaluated' ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center gap-1.5">
                            <div className="w-16 bg-gray-200 h-2 rounded-full overflow-hidden">
                              <div
                                className="bg-green-500 h-full rounded-full"
                                style={{ width: `${Math.round((completedStepsCount / totalSteps) * 100)}%` }}
                              />
                            </div>
                            <span className="text-[11px] font-semibold text-gray-700">
                              {completedStepsCount}/{totalSteps}
                            </span>
                          </div>
                          <div
                            className="flex flex-wrap gap-1"
                            title={evalData.overallSummary || ''}
                          >
                            {resolvedSteps.map((st) => (
                              <span
                                key={st.stepNumber}
                                title={`Step ${st.stepNumber}: ${st.title} (${st.scoreAwarded}/${st.maxPoints} pts)${st.feedback ? ` — ${st.feedback}` : ''}`}
                                className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                  st.status === 'completed'
                                    ? 'bg-green-50 text-green-800 border-green-200'
                                    : st.status === 'partial'
                                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                                    : 'bg-red-50 text-red-700 border-red-200'
                                }`}
                              >
                                S{st.stepNumber}: {st.scoreAwarded}
                                {st.maxPoints > 0 ? `/${st.maxPoints}` : ''}
                              </span>
                            ))}
                          </div>
                          {sub.teacherOverride?.teacherComment && (
                            <p
                              className="text-[11px] text-purple-700 truncate max-w-[260px]"
                              title={sub.teacherOverride.teacherComment}
                            >
                              ✏️ {sub.teacherOverride.teacherComment}
                            </p>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs text-gray-400">-</span>
                      )}
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {sub.hasVideo && (
                          <button
                            type="button"
                            onClick={() => handlePlayPreview(sub)}
                            disabled={isLoadingPreview}
                            className="px-2 py-0.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded text-[11px] font-semibold flex items-center gap-1 transition-colors"
                            title="Preview student attempt screencast"
                          >
                            <span>▶️</span> Watch
                          </button>
                        )}
                        {toSafeDriveUrl(sub.driveWebViewLink) ? (
                          <a
                            href={toSafeDriveUrl(sub.driveWebViewLink)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200 rounded text-[11px] font-bold"
                            title={`Backed up in Google Drive: ${sub.driveFolderPath || ''}`}
                          >
                            <span>📁</span> Drive ↗
                          </a>
                        ) : sub.hasVideo ? (
                          <button
                            type="button"
                            onClick={() => handleBackupSingleVideo(sub)}
                            className="px-2 py-0.5 bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200 rounded text-[11px] font-medium transition-colors"
                            title="Backup student video to Google Drive"
                          >
                            ☁️ Backup
                          </button>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <span className="text-[11px] text-gray-400">No video</span>
                            <button
                              type="button"
                              onClick={() => handleOpenRetroactiveModal(sub.studentUid)}
                              className="px-1.5 py-0.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded text-[10px] font-bold"
                              title="Slice clip from this student's class video"
                            >
                              ✂️ Slice
                            </button>
                          </div>
                        )}
                        {sub.hasVideo && (
                          <button
                            type="button"
                            onClick={() => handleOpenRetroactiveModal(sub.studentUid)}
                            className="px-1.5 py-0.5 text-gray-400 hover:text-amber-700 text-[11px] rounded"
                            title="Re-slice attempt from class video"
                          >
                            ✂️
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right">
                      {isEditing ? (
                        <div className="flex flex-col items-end gap-1">
                          <div className="flex items-center justify-end gap-1">
                            <input
                              type="number"
                              min="0"
                              max={task.maxScore || 100}
                              value={manualScoreInput}
                              onChange={(e) => setManualScoreInput(e.target.value)}
                              className="w-16 px-1.5 py-0.5 text-right font-bold text-sm border rounded bg-white text-gray-900 border-gray-300"
                            />
                            <button
                              onClick={() => handleSaveOverride(sub.studentUid)}
                              className="p-1 bg-green-600 text-white rounded text-xs"
                              title="Save"
                            >
                              ✓
                            </button>
                            <button
                              onClick={() => setEditingStudentUid(null)}
                              className="p-1 bg-gray-400 text-white rounded text-xs"
                              title="Cancel"
                            >
                              ×
                            </button>
                          </div>
                          <input
                            type="text"
                            value={teacherCommentInput}
                            onChange={(e) => setTeacherCommentInput(e.target.value)}
                            placeholder="Teacher comment / rationale..."
                            className="w-36 px-1.5 py-0.5 text-[11px] border rounded bg-white text-gray-800 border-gray-300"
                          />
                        </div>
                      ) : (
                        <div className="group/score flex items-center justify-end gap-1.5">
                          <span
                            className={`font-black text-sm ${
                              sub.effectiveScore !== null && sub.effectiveScore !== undefined
                                ? sub.effectiveScore >= (task.maxScore || 100) * 0.8
                                  ? 'text-green-600'
                                  : sub.effectiveScore >= (task.maxScore || 100) * 0.5
                                  ? 'text-amber-600'
                                  : 'text-red-600'
                                : 'text-gray-400'
                            }`}
                          >
                            {sub.effectiveScore !== null && sub.effectiveScore !== undefined
                              ? `${sub.effectiveScore}`
                              : '-'}
                          </span>
                          {sub.teacherOverride?.manualScore !== undefined && (
                            <span className="text-[10px] text-purple-600 font-bold" title="Teacher Override">
                              ✏️
                            </span>
                          )}
                          <button
                            onClick={() => handleStartEditOverride(sub)}
                            className="opacity-0 group-hover/score:opacity-100 text-gray-400 hover:text-blue-600 text-xs transition-opacity"
                            title="Override score"
                          >
                            ✎
                          </button>
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        {evaluatingUids.has(sub.studentUid) || sub.status === 'evaluating' ? (
                          <span className="text-xs text-amber-600 font-bold flex items-center gap-1">
                            <span className="animate-spin">⏳</span>
                            <span className="text-[11px]">Grading...</span>
                          </span>
                        ) : (sub.status === 'compiling' || sub.status === 'awaiting_class_video') ? (
                          <span className="text-xs text-purple-500 font-semibold flex items-center gap-1">
                            <span className="animate-spin">⚙️</span>
                            <span className="text-[11px]">{sub.status === 'awaiting_class_video' ? 'Awaiting Video...' : 'Compiling...'}</span>
                          </span>
                        ) : sub.status === 'compiling_complete' ? (
                          <button
                            onClick={() => handleTriggerSingleEvaluation(sub)}
                            className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold transition-all shadow-sm flex items-center gap-1"
                            title="Grade with Gemini"
                          >
                            <span>🤖</span> Grade
                          </button>
                        ) : (
                          <>
                            <button
                              onClick={() => handleOpenInspectModal(sub)}
                              disabled={sub.status !== 'evaluated'}
                              className="px-2 py-1 text-xs font-semibold text-blue-600 hover:text-blue-800 hover:underline disabled:opacity-30 disabled:no-underline"
                            >
                              Inspect 🔍
                            </button>
                            {sub.status === 'evaluated' && onTriggerEvaluation && (
                              <button
                                onClick={() => handleTriggerSingleEvaluation(sub)}
                                title="Re-grade submission with Gemini"
                                className="p-1 text-gray-400 hover:text-amber-600 rounded text-xs transition-colors"
                              >
                                🔄
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Submission Detail Modal */}
      {activeSelectedSubmission && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-60 backdrop-blur-sm p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col border border-gray-200">
            <div className="px-6 py-4 border-b border-gray-200 flex justify-between items-center bg-gray-50 rounded-t-2xl">
              <div>
                <h3 className="font-bold text-gray-900 flex items-center gap-2">
                  <span>🧑‍🎓</span> {formatSafeStudentLabel(activeSelectedSubmission.displayName, activeSelectedSubmission.email)}
                </h3>
                <p className="text-xs text-gray-500">
                  Attempt {activeSelectedSubmission.attemptsCount} • Final Score: {activeSelectedSubmission.effectiveScore} /{' '}
                  {task.maxScore || 100}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedSubmission(null)}
                className="task-btn-close"
                aria-label="Close modal"
                title="Close"
              >
                ✕
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4">
              {/* Overall Summary */}
              <div className="p-4 bg-blue-50 rounded-xl border border-blue-200">
                <span className="text-xs font-bold text-blue-900 uppercase">
                  AI Assessment Summary
                </span>
                <p className="text-sm text-blue-950 mt-1">
                  {activeSelectedSubmission.evaluation?.overallSummary || 'No summary available.'}
                </p>
              </div>

              {/* Teacher Override Comment if present */}
              {activeSelectedSubmission.teacherOverride?.teacherComment && !isEditingModalRubric && (
                <div className="p-4 bg-purple-50 rounded-xl border border-purple-200">
                  <span className="text-xs font-bold text-purple-900 uppercase">
                    ✏️ Instructor Feedback / Override Rationale
                  </span>
                  <p className="text-sm text-purple-950 mt-1">
                    {activeSelectedSubmission.teacherOverride.teacherComment}
                  </p>
                </div>
              )}

              {/* Video & Google Drive Cloud Backup Status */}
              <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <span className="text-xs font-bold text-gray-700 uppercase flex items-center gap-1.5">
                    <span>🎬</span> Student Attempt Video
                  </span>
                  {activeSelectedSubmission.driveWebViewLink ? (
                    <div className="text-xs text-green-700 mt-1 flex items-center gap-1">
                      <span>✅ Backed up to Google Drive:</span>
                      <span className="font-mono text-[11px] text-gray-600 truncate max-w-xs">{activeSelectedSubmission.driveFolderPath}</span>
                    </div>
                  ) : activeSelectedSubmission.hasVideo ? (
                    <div className="text-xs text-amber-700 mt-1">
                      ⚠️ Video compiled in Cloud Storage, not yet backed up to Drive
                    </div>
                  ) : (
                    <div className="text-xs text-gray-500 mt-1">
                      No video recording found for this attempt.
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {activeSelectedSubmission.hasVideo && (
                    <button
                      type="button"
                      onClick={() => handlePlayPreview(activeSelectedSubmission)}
                      className="px-3 py-1.5 bg-gray-800 hover:bg-gray-900 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors"
                    >
                      <span>▶️</span> Watch Screencast
                    </button>
                  )}
                  {toSafeDriveUrl(activeSelectedSubmission.driveWebViewLink) ? (
                    <a
                      href={toSafeDriveUrl(activeSelectedSubmission.driveWebViewLink)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold flex items-center gap-1.5"
                    >
                      <span>📁</span> View in Drive ↗
                    </a>
                  ) : activeSelectedSubmission.hasVideo ? (
                    <button
                      type="button"
                      onClick={() => handleBackupSingleVideo(activeSelectedSubmission)}
                      className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold flex items-center gap-1.5"
                    >
                      <span>☁️</span> Backup to Drive
                    </button>
                  ) : null}
                </div>
              </div>

              {/* Strengths and Deviations / Errors */}
              {(activeSelectedSubmission.evaluation?.strengths?.length > 0 ||
                activeSelectedSubmission.evaluation?.deviationsOrErrors?.length > 0) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {activeSelectedSubmission.evaluation?.strengths?.length > 0 && (
                    <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl">
                      <span className="text-xs font-bold text-emerald-900 uppercase block mb-1">
                        ✨ Observed Strengths
                      </span>
                      <ul className="list-disc list-inside text-xs text-emerald-900 space-y-1">
                        {activeSelectedSubmission.evaluation.strengths.map((str, i) => (
                          <li key={i}>{str}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {activeSelectedSubmission.evaluation?.deviationsOrErrors?.length > 0 && (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl">
                      <span className="text-xs font-bold text-amber-900 uppercase block mb-1">
                        ⚠️ Deviations & Errors
                      </span>
                      <ul className="list-disc list-inside text-xs text-amber-900 space-y-1">
                        {activeSelectedSubmission.evaluation.deviationsOrErrors.map((err, i) => (
                          <li key={i}>{err}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Step By Step Rubric Mark Breakdown & Explanations */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-bold text-gray-800">
                    Rubric Milestones Evaluation
                  </h4>
                  {onSaveOverride && (
                    <button
                      type="button"
                      onClick={() => setIsEditingModalRubric((prev) => !prev)}
                      className="px-3 py-1 bg-purple-100 hover:bg-purple-200 text-purple-900 border border-purple-300 rounded-lg text-xs font-bold transition-colors"
                    >
                      {isEditingModalRubric ? 'Cancel Rubric Edit' : '✏️ Edit Rubric Marks & Explanations'}
                    </button>
                  )}
                </div>

                {resolveRubricSteps(activeSelectedSubmission).map((step, idx) => {
                  const editState = modalStepEdits[step.stepNumber] || {};
                  return (
                    <div
                      key={idx}
                      className="p-3.5 bg-gray-50 border border-gray-200 rounded-xl space-y-2"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-bold text-gray-900">
                              Step {step.stepNumber}: {step.title}
                            </span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                step.status === 'completed'
                                  ? 'bg-green-100 text-green-800'
                                  : step.status === 'partial'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-red-100 text-red-800'
                              }`}
                            >
                              {step.status}
                            </span>
                            {step.timestampInVideo && (
                              <button
                                type="button"
                                onClick={() =>
                                  handlePlayPreview(
                                    activeSelectedSubmission,
                                    parseTimestampToSeconds(step.timestampInVideo)
                                  )
                                }
                                className="text-[10px] text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-200 px-1.5 py-0.5 rounded font-mono"
                                title="Watch video at this step's timestamp"
                              >
                                ⏱️ {step.timestampInVideo}
                              </button>
                            )}
                          </div>

                          {(step.description || step.expectedEvidence || step.gradingCriteria) && (
                            <div className="text-[11px] text-gray-500 space-y-0.5">
                              {step.description && <p>Rubric Requirement: {step.description}</p>}
                              {step.expectedEvidence && (
                                <p className="font-mono text-[10px] text-gray-600">
                                  Expected Proof: {step.expectedEvidence}
                                </p>
                              )}
                              {step.gradingCriteria && (
                                <p className="text-[10px] text-gray-600">
                                  Marking Criteria: {step.gradingCriteria}
                                </p>
                              )}
                            </div>
                          )}

                          {step.evidenceObserved && (
                            <p className="text-xs text-slate-700 bg-white px-2.5 py-1.5 rounded border border-slate-200">
                              <span className="font-semibold text-slate-900">Observed Evidence: </span>
                              {step.evidenceObserved}
                            </p>
                          )}

                          <p className="text-xs text-gray-700">
                            <span className="font-semibold text-gray-900">Explanation: </span>
                            {step.feedback || 'No detailed explanation provided.'}
                          </p>
                        </div>

                        <div className="text-right whitespace-nowrap">
                          <span className="font-bold text-sm text-gray-900">
                            {step.maxPoints > 0
                              ? `${step.scoreAwarded} / ${step.maxPoints} pts`
                              : `${step.scoreAwarded} pts`}
                          </span>
                        </div>
                      </div>

                      {isEditingModalRubric && (
                        <div className="pt-2 mt-2 border-t border-gray-200 grid grid-cols-1 sm:grid-cols-4 gap-2 items-center bg-white p-2.5 rounded-lg">
                          <div>
                            <label className="block text-[10px] font-bold text-gray-600 uppercase">
                              Step Marks {step.maxPoints > 0 ? `(/ ${step.maxPoints})` : ''}
                            </label>
                            <input
                              type="number"
                              min="0"
                              max={step.maxPoints || task.maxScore || 100}
                              value={editState.scoreAwarded ?? step.scoreAwarded}
                              onChange={(e) =>
                                handleModalStepChange(step.stepNumber, 'scoreAwarded', e.target.value)
                              }
                              className="w-full px-2 py-1 border border-gray-300 rounded text-xs font-bold text-gray-900 bg-white"
                            />
                          </div>
                          <div className="sm:col-span-3">
                            <label className="block text-[10px] font-bold text-gray-600 uppercase">
                              Step Explanation / Feedback Override
                            </label>
                            <input
                              type="text"
                              value={editState.teacherFeedback ?? step.feedback ?? ''}
                              onChange={(e) =>
                                handleModalStepChange(step.stepNumber, 'teacherFeedback', e.target.value)
                              }
                              placeholder="Explain why marks were awarded or deducted for this step..."
                              className="w-full px-2 py-1 border border-gray-300 rounded text-xs text-gray-900 bg-white"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {isEditingModalRubric && (
                  <div className="p-3.5 bg-purple-50 border border-purple-200 rounded-xl space-y-2">
                    <label className="block text-xs font-bold text-purple-900">
                      Overall Instructor Comment / Summary Rationale
                    </label>
                    <textarea
                      rows={2}
                      value={modalTeacherComment}
                      onChange={(e) => setModalTeacherComment(e.target.value)}
                      placeholder="Overall feedback for the student across all rubric steps..."
                      className="w-full px-3 py-1.5 border border-purple-300 rounded-lg text-xs bg-white text-gray-900"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={handleSaveModalRubricOverride}
                        disabled={isSavingModalOverride}
                        className="px-4 py-1.5 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-xs font-bold shadow-sm disabled:opacity-50"
                      >
                        {isSavingModalOverride ? 'Saving...' : '💾 Save Rubric Breakdown & Score'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="p-4 border-t border-gray-200 flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedSubmission(null)}
                className="task-btn-cancel"
              >
                <span>✕</span>
                <span>Close</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Google Drive Batch/Single Backup Modal */}
      {showBackupModal && (
        <DriveBackupProgressModal
          isOpen={showBackupModal}
          title={`Backing Up Task Videos: ${task.title || 'Practical Task'}`}
          baseFolderName={baseFolderName || 'Classroom Archives'}
          status={backupModalState.status}
          completedCount={backupModalState.completedCount}
          totalCount={backupModalState.totalCount}
          currentFileName={backupModalState.currentFileName}
          overallPercentage={backupModalState.overallPercentage}
          currentPercentage={backupModalState.currentPercentage}
          isAborted={backupModalState.isAborted}
          error={backupModalState.error}
          onCancel={() => {
            if (backupAbortControllerRef.current) {
              backupAbortControllerRef.current.abort();
            }
            setBackupModalState(prev => ({ ...prev, isAborted: true, status: 'cancelled' }));
          }}
          onClose={() => setShowBackupModal(false)}
        />
      )}

      {/* Video Preview Modal */}
      {previewVideoUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl max-w-3xl w-full p-4 overflow-hidden shadow-2xl flex flex-col">
            <div className="flex items-center justify-between pb-3 border-b border-gray-200">
              <h3 className="font-bold text-gray-900 text-sm flex items-center gap-2">
                <span>🎬</span> {previewVideoTitle || 'Student Attempt Video'}
              </h3>
              <button
                onClick={() => setPreviewVideoUrl(null)}
                className="text-gray-400 hover:text-gray-700 text-lg font-bold px-2"
              >
                ✕
              </button>
            </div>
            <div className="py-4 bg-black rounded-xl overflow-hidden mt-2 flex items-center justify-center">
              <video
                ref={previewVideoRef}
                src={previewVideoUrl}
                controls
                autoPlay
                onLoadedMetadata={() => {
                  if (previewVideoSeekSeconds && previewVideoRef.current) {
                    previewVideoRef.current.currentTime = previewVideoSeekSeconds;
                  }
                }}
                className="max-h-[60vh] w-full object-contain"
              />
            </div>
            <div className="flex justify-end pt-3">
              <button
                onClick={() => setPreviewVideoUrl(null)}
                className="px-4 py-1.5 bg-gray-200 hover:bg-gray-300 text-gray-800 rounded-lg text-xs font-semibold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Retroactive Extraction Modal */}
      {showRetroactiveModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 overflow-hidden shadow-2xl flex flex-col space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-gray-200">
              <div>
                <h3 className="font-bold text-gray-900 text-base flex items-center gap-2">
                  <span>✂️</span> Retroactive Submissions Slicing & Grading
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  {retroTargetStudentUid
                    ? `Slicing for student: ${retroTargetStudentUid}`
                    : 'Extracting clips for all students enrolled in this session'}
                </p>
              </div>
              <button
                onClick={() => setShowRetroactiveModal(false)}
                className="text-gray-400 hover:text-gray-700 text-lg font-bold px-2"
              >
                ✕
              </button>
            </div>

            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800 space-y-1">
              <span className="font-bold block">💡 Stream-Copy Slicing Architecture</span>
              <p>
                Clips are sliced directly from existing completed class screencasts in seconds. Once sliced, Gemini 3.8 Flash automated rubric grading will run automatically for all processed submissions.
              </p>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Class Session Date
                </label>
                <input
                  type="date"
                  value={retroConfig.sessionDate}
                  onChange={(e) => setRetroConfig(prev => ({ ...prev, sessionDate: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white text-gray-900 focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Window Extraction Mode
                </label>
                <div className="flex items-center gap-4 text-xs">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="retro-modal-window-type"
                      value="relative_offset"
                      checked={retroConfig.windowType === 'relative_offset'}
                      onChange={() => setRetroConfig(prev => ({ ...prev, windowType: 'relative_offset' }))}
                      className="text-amber-600 focus:ring-amber-500"
                    />
                    <span>Relative Lesson Offset (Minutes)</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="retro-modal-window-type"
                      value="absolute_time"
                      checked={retroConfig.windowType === 'absolute_time'}
                      onChange={() => setRetroConfig(prev => ({ ...prev, windowType: 'absolute_time' }))}
                      className="text-amber-600 focus:ring-amber-500"
                    />
                    <span>Clock Time Window</span>
                  </label>
                </div>
              </div>

              {retroConfig.windowType === 'relative_offset' ? (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">
                      Start Minute into Class
                    </label>
                    <input
                      type="number"
                      min="0"
                      max="300"
                      value={retroConfig.startMinute}
                      onChange={(e) => setRetroConfig(prev => ({ ...prev, startMinute: Number(e.target.value) }))}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white text-gray-900 focus:ring-2 focus:ring-amber-500"
                      placeholder="e.g. 20"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">
                      Duration (Minutes)
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="300"
                      value={retroConfig.durationMinutes}
                      onChange={(e) => setRetroConfig(prev => ({ ...prev, durationMinutes: Number(e.target.value) }))}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white text-gray-900 focus:ring-2 focus:ring-amber-500"
                      placeholder="e.g. 30"
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">
                      Start Time
                    </label>
                    <input
                      type="datetime-local"
                      value={retroConfig.startTime}
                      onChange={(e) => setRetroConfig(prev => ({ ...prev, startTime: e.target.value }))}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white text-gray-900 focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">
                      End Time
                    </label>
                    <input
                      type="datetime-local"
                      value={retroConfig.endTime}
                      onChange={(e) => setRetroConfig(prev => ({ ...prev, endTime: e.target.value }))}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white text-gray-900 focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                </div>
              )}

              {/* Status / Results feedback */}
              {isExtractingRetro && (
                <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl flex items-center gap-2 text-xs text-blue-800 font-semibold">
                  <span className="animate-spin text-sm">⏳</span>
                  <span>Slicing student class videos and triggering AI evaluation... Please wait.</span>
                </div>
              )}

              {retroExtractionResult && (
                <div className={`p-3 rounded-xl border text-xs font-semibold ${
                  retroExtractionResult.success
                    ? 'bg-green-50 border-green-200 text-green-800'
                    : 'bg-red-50 border-red-200 text-red-800'
                }`}>
                  {retroExtractionResult.success ? '✅ ' : '❌ '}
                  {retroExtractionResult.message}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
              <button
                type="button"
                onClick={() => setShowRetroactiveModal(false)}
                className="px-4 py-2 border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-xl text-xs font-bold transition-colors"
              >
                Close
              </button>
              <button
                type="button"
                onClick={handleExecuteRetroactiveExtraction}
                disabled={isExtractingRetro}
                className="px-5 py-2 bg-gradient-to-r from-amber-600 to-amber-700 hover:from-amber-700 hover:to-amber-800 text-white rounded-xl text-xs font-bold shadow-md flex items-center gap-2 transition-all disabled:opacity-50"
              >
                <span>{isExtractingRetro ? '⏳' : '✂️'}</span>
                <span>{isExtractingRetro ? 'Slicing...' : 'Start Slicing & AI Grading'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TaskGradingMatrixView;
