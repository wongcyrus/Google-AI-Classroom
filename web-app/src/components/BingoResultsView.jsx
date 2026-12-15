import React, { useState, useEffect, useMemo, useRef } from 'react';
import NativeDialog from './NativeDialog';
import { collection, onSnapshot, doc, getDoc, query, where, limit } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, functions } from '../firebase-config';
import { exportToExcel } from '../utils/exportUtils';
import { getStudentDisplayName, getStudentProfile, maskStudentEmail, maskStudentName, isPrivacyModeActive } from '../utils/studentDisplayUtils';
import { extractClassStudentEmails, fetchStudentDirectoryByEmails } from '../utils/studentDirectoryUtils';
import { chunkArray } from '../utils/firestoreBatchUtils';
import './BingoResultsView.css';

/**
 * Normalizes Firestore timestamps into milliseconds.
 */
function getTimestampMillis(record) {
  if (record.issuedAtMillis) return Number(record.issuedAtMillis);
  if (record.issuedAt?.toMillis) return record.issuedAt.toMillis();
  if (record.issuedAt?.seconds) return record.issuedAt.seconds * 1000;
  if (record.issuedAt instanceof Date) return record.issuedAt.getTime();
  if (typeof record.issuedAt === 'string') return new Date(record.issuedAt).getTime();
  return 0;
}

/**
 * Formats a timestamp into a human-readable string.
 */
function formatTime(millis, timezone) {
  if (!millis) return '—';
  try {
    const d = new Date(millis);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: timezone || undefined });
  } catch (e) {
    return new Date(millis).toLocaleTimeString();
  }
}

function formatDate(millis, timezone) {
  if (!millis) return '—';
  try {
    const d = new Date(millis);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: timezone || undefined });
  } catch (e) {
    return new Date(millis).toLocaleDateString();
  }
}

const OPTION_LABELS = ['A', 'B', 'C', 'D', 'E', 'F'];

export default function BingoResultsView({
  classId,
  className,
  startTime,
  endTime,
  lessons = [],
  selectedLesson = '',
  timezone,
  handleLessonChange,
  isModal = false,
  onClose,
  studentStatuses = [],
  classList = [],
  uidToEmailMap = null,
  externalProfiles = null,
}) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Filters
  const [selectedRoundId, setSelectedRoundId] = useState('latest');
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'ghost_absent' | 'passed' | 'failed_incorrect' | 'missed_timeout' | 'pending'
  const [searchQuery, setSearchQuery] = useState('');
  const [lightboxImg, setLightboxImg] = useState(null);
  const [overridingUids, setOverridingUids] = useState({});
  const [resettingUids, setResettingUids] = useState({});
  const [resetConfirmStudent, setResetConfirmStudent] = useState(null);
  const [registeredPasskeysMap, setRegisteredPasskeysMap] = useState({});
  const [actionFeedback, setActionFeedback] = useState(null);

  const handleTeacherOverride = async (bingoId, studentUid) => {
    if (!classId || !bingoId || !studentUid) return;
    setOverridingUids((prev) => ({ ...prev, [bingoId]: true }));
    try {
      const overrideFn = httpsCallable(functions, 'verifyInPersonAttendanceOverride');
      await overrideFn({
        classId,
        bingoId,
        studentUid,
      });
    } catch (err) {
      console.error('[BingoResultsView] Failed to verify student in-person:', err);
    } finally {
      setOverridingUids((prev) => ({ ...prev, [bingoId]: false }));
    }
  };

  const handleResetPasskey = async (studentUid, displayName) => {
    if (!studentUid) return;
    setResettingUids((prev) => ({ ...prev, [studentUid]: true }));
    try {
      const resetFn = httpsCallable(functions, 'resetStudentPasskey');
      await resetFn({
        studentUid,
        classId,
        reason: 'Phone replaced / re-pairing requested by teacher',
      });
      setActionFeedback({
        type: 'success',
        message: `Passkey for ${displayName || studentUid} has been reset. The student can now scan the pairing QR code on their PC to link their new phone.`,
      });
    } catch (err) {
      console.error('[BingoResultsView] Failed to reset student passkey:', err);
      setActionFeedback({
        type: 'error',
        message: `Failed to reset passkey: ${err.message || 'Unknown error'}`,
      });
    } finally {
      setResettingUids((prev) => ({ ...prev, [studentUid]: false }));
      setResetConfirmStudent(null);
    }
  };

  // Derive matched lesson and effective start/end timestamps from classroom schedule
  const matchedLesson = useMemo(() => {
    if (selectedLesson && lessons?.length) {
      return lessons.find((l) => l.start && l.start.toISOString() === selectedLesson);
    }
    return null;
  }, [selectedLesson, lessons]);

  const effectiveStart = useMemo(() => {
    if (matchedLesson?.start) return matchedLesson.start;
    if (startTime) {
      const d = new Date(startTime);
      return !isNaN(d.getTime()) ? d : null;
    }
    return null;
  }, [matchedLesson, startTime]);

  const effectiveEnd = useMemo(() => {
    if (matchedLesson?.end) return matchedLesson.end;
    if (endTime) {
      const d = new Date(endTime);
      return !isNaN(d.getTime()) ? d : null;
    }
    return null;
  }, [matchedLesson, endTime]);

  const [studentProfiles, setStudentProfiles] = useState(externalProfiles || {});
  const externalProfilesRef = useRef(externalProfiles);
  externalProfilesRef.current = externalProfiles;
  const baseClassProfilesRef = useRef({});

  useEffect(() => {
    if (!classId) return;
    let isCancelled = false;
    const fetchProfiles = async () => {
      try {
        const classRef = doc(db, 'classes', classId);
        const classSnap = await getDoc(classRef);
        if (isCancelled) return;
        const classData = classSnap.exists() ? (classSnap.data() || {}) : {};
        const baseProfiles = classData.studentProfiles || {};
        try {
          const dirProfiles = await fetchStudentDirectoryByEmails(db, extractClassStudentEmails(classData));
          if (isCancelled) return;
          baseClassProfilesRef.current = { ...dirProfiles, ...baseProfiles };
          setStudentProfiles({ ...baseClassProfilesRef.current, ...(externalProfilesRef.current || {}) });
        } catch {
          if (isCancelled) return;
          baseClassProfilesRef.current = { ...baseProfiles };
          setStudentProfiles({ ...baseClassProfilesRef.current, ...(externalProfilesRef.current || {}) });
        }
      } catch (err) {
        console.warn('Could not load studentProfiles for Bingo:', err);
      }
    };
    fetchProfiles();
    return () => {
      isCancelled = true;
    };
  }, [classId]);

  useEffect(() => {
    if (externalProfiles && Object.keys(externalProfiles).length > 0) {
      setStudentProfiles((prev) => ({
        ...baseClassProfilesRef.current,
        ...prev,
        ...externalProfiles,
      }));
    }
  }, [externalProfiles]);

  // Real-time Firestore subscription to classes/{classId}/bingoRecords
  useEffect(() => {
    if (!classId) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    const recordsRef = collection(db, 'classes', classId, 'bingoRecords');
    const unsubscribe = onSnapshot(
      recordsRef,
      (snapshot) => {
        const items = [];
        if (snapshot && typeof snapshot.forEach === 'function') {
          snapshot.forEach((docSnap) => {
            items.push({ id: docSnap.id, ...docSnap.data() });
          });
        }

        // Sort descending by timestamp (newest challenges first)
        items.sort((a, b) => getTimestampMillis(b) - getTimestampMillis(a));

        setRecords(items);
        setLoading(false);
      },
      (err) => {
        console.error('[BingoResultsView] Error subscribing to bingoRecords:', err);
        setError(`Failed to load Bingo records: ${err.message}`);
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, [classId]);

  const scopedPasskeyEmailsKey = useMemo(() => {
    const emailSet = new Set();
    records.forEach((r) => {
      if (typeof r?.studentEmail === 'string' && r.studentEmail.includes('@')) {
        emailSet.add(r.studentEmail.trim().toLowerCase());
      }
    });
    (studentStatuses || []).forEach((st) => {
      const em = st?.email || st?.studentEmail;
      if (typeof em === 'string' && em.includes('@')) {
        emailSet.add(em.trim().toLowerCase());
      }
    });
    (classList || []).forEach((item) => {
      if (typeof item === 'string' && item.includes('@')) {
        emailSet.add(item.trim().toLowerCase());
      } else if (item && typeof item === 'object') {
        const em = item.email || item.studentEmail;
        if (typeof em === 'string' && em.includes('@')) {
          emailSet.add(em.trim().toLowerCase());
        }
      }
    });
    if (uidToEmailMap && typeof uidToEmailMap === 'object') {
      Object.values(uidToEmailMap).forEach((em) => {
        if (typeof em === 'string' && em.includes('@')) {
          emailSet.add(em.trim().toLowerCase());
        }
      });
    }
    if (studentProfiles && typeof studentProfiles === 'object') {
      Object.keys(studentProfiles).forEach((em) => {
        if (typeof em === 'string' && em.includes('@')) {
          emailSet.add(em.trim().toLowerCase());
        }
      });
    }
    return Array.from(emailSet).sort().join('|');
  }, [records, studentStatuses, classList, uidToEmailMap, studentProfiles]);

  useEffect(() => {
    if (!scopedPasskeyEmailsKey) {
      setRegisteredPasskeysMap({});
      return;
    }

    const emails = scopedPasskeyEmailsKey.split('|').filter(Boolean);
    const chunks = chunkArray(emails, 30);
    const chunkResults = new Map();

    const rebuildMap = () => {
      const merged = {};
      chunkResults.forEach((chunkMap) => {
        Object.assign(merged, chunkMap);
      });
      setRegisteredPasskeysMap(merged);
    };

    const unsubs = chunks.map((chunk, idx) =>
      onSnapshot(
        query(collection(db, 'studentPasskeys'), where('studentEmail', 'in', chunk), limit(30)),
        (snapshot) => {
          const map = {};
          if (snapshot && typeof snapshot.forEach === 'function') {
            snapshot.forEach((d) => {
              const data = (typeof d?.data === 'function' ? d.data() : d?.data) || {};
              const email = (data.studentEmail || data.email || '').toLowerCase();
              const uid = data.studentUid || data.uid || d?.id;
              if (email) map[email] = { id: d?.id, ...data };
              if (uid) map[uid] = { id: d?.id, ...data };
            });
          } else if (Array.isArray(snapshot?.docs)) {
            snapshot.docs.forEach((d) => {
              const data = (typeof d?.data === 'function' ? d.data() : d?.data) || {};
              const email = (data.studentEmail || data.email || '').toLowerCase();
              const uid = data.studentUid || data.uid || d?.id;
              if (email) map[email] = { id: d?.id, ...data };
              if (uid) map[uid] = { id: d?.id, ...data };
            });
          }
          chunkResults.set(idx, map);
          rebuildMap();
        },
        (err) => {
          console.warn('[BingoResultsView] Notice fetching studentPasskeys:', err);
        }
      )
    );
    return () => {
      unsubs.forEach((u) => {
        if (typeof u === 'function') u();
      });
    };
  }, [scopedPasskeyEmailsKey]);

  // Filter raw records by the active lesson time window (with 15 min grace padding for early/late checks)
  const lessonFilteredRecords = useMemo(() => {
    if (!records.length) return [];
    if (!effectiveStart || !effectiveEnd) {
      return records;
    }

    const padStart = effectiveStart.getTime() - (15 * 60 * 1000);
    const padEnd = effectiveEnd.getTime() + (15 * 60 * 1000);

    return records.filter((r) => {
      const t = getTimestampMillis(r);
      return t >= padStart && t <= padEnd;
    });
  }, [records, effectiveStart, effectiveEnd]);

  // Group lesson-filtered records into distinct "Rounds" (dispatches to class or individuals)
  const rounds = useMemo(() => {
    if (!lessonFilteredRecords.length) return [];

    const map = new Map();
    lessonFilteredRecords.forEach((r) => {
      const millis = getTimestampMillis(r);
      // Group by question and 3-minute time window
      const bucket = Math.floor(millis / 180000);
      const roundKey = `${r.question || 'prompt'}_${bucket}`;

      if (!map.has(roundKey)) {
        map.set(roundKey, {
          id: roundKey,
          question: r.question || 'Quick Attendance Check',
          options: Array.isArray(r.options) ? r.options : [],
          correctIndex: r.correctIndex !== undefined ? r.correctIndex : null,
          questionSource: r.questionSource || 'question_bank',
          screenshotUrl: r.screenshotUrl || null,
          observedEvidence: r.observedEvidence || '',
          triggerType: r.triggerType || 'manual',
          timeLimitSeconds: r.timeLimitSeconds || 45,
          earliestMillis: millis,
          latestMillis: millis,
          records: [],
        });
      }

      const round = map.get(roundKey);
      round.records.push(r);
      if (millis < round.earliestMillis) round.earliestMillis = millis;
      if (millis > round.latestMillis) round.latestMillis = millis;
    });

    const roundList = Array.from(map.values());
    roundList.sort((a, b) => b.latestMillis - a.latestMillis);
    return roundList;
  }, [lessonFilteredRecords]);

  // Find active round object for display
  const activeRound = useMemo(() => {
    if (selectedRoundId === 'all') {
      return rounds.length > 0 ? rounds[0] : null;
    }
    if (selectedRoundId && selectedRoundId !== 'latest') {
      const found = rounds.find((rd) => rd.id === selectedRoundId);
      if (found) return found;
    }
    return rounds.length > 0 ? rounds[0] : null;
  }, [selectedRoundId, rounds]);

  // Filter records by selected round
  const recordsInScope = useMemo(() => {
    if (selectedRoundId === 'all') return lessonFilteredRecords;
    if (selectedRoundId === 'latest' || !selectedRoundId) {
      return rounds.length > 0 ? rounds[0].records : lessonFilteredRecords;
    }
    const targetRound = rounds.find((rd) => rd.id === selectedRoundId);
    return targetRound ? targetRound.records : (rounds.length > 0 ? rounds[0].records : lessonFilteredRecords);
  }, [selectedRoundId, rounds, lessonFilteredRecords]);

  // Helper to check live screen sharing for a student
  const getLiveScreenSharingStatus = (record) => {
    if (!studentStatuses || !studentStatuses.length) return null;
    const sUid = record.studentUid;
    const sEmail = (record.studentEmail || '').toLowerCase();

    const statusObj = studentStatuses.find((st) => {
      if (!st) return false;
      const stId = st.id || st.uid;
      const stEmail = (st.email || st.studentEmail || '').toLowerCase();
      if (sUid && stId === sUid) return true;
      if (sEmail && (stEmail === sEmail || stId === sEmail)) return true;
      return false;
    });

    if (!statusObj) return false;
    return Boolean(
      statusObj.isSharing ||
      (Array.isArray(statusObj.activeStreams) && statusObj.activeStreams.includes('screen')) ||
      statusObj.latestScreenPath
    );
  };

  // Map each record in recordsInScope with its round-level rank, points, and presence verification verdict
  const recordsWithRank = useMemo(() => {
    if (!recordsInScope.length) return [];

    const roundGroups = new Map();
    recordsInScope.forEach((r) => {
      const millis = getTimestampMillis(r);
      const bucket = Math.floor(millis / 180000);
      const rKey = r.roundId || `${r.question || 'prompt'}_${bucket}`;
      if (!roundGroups.has(rKey)) roundGroups.set(rKey, []);
      roundGroups.get(rKey).push(r);
    });

    const rankMap = new Map();
    roundGroups.forEach((groupRecords) => {
      const passed = groupRecords
        .filter((r) => r.result === 'passed')
        .sort((a, b) => Number(a.responseTimeSec ?? 999) - Number(b.responseTimeSec ?? 999));
      const incorrect = groupRecords
        .filter((r) => r.result === 'failed_incorrect')
        .sort((a, b) => Number(a.responseTimeSec ?? 999) - Number(b.responseTimeSec ?? 999));
      const timeout = groupRecords.filter((r) => r.result === 'missed_timeout');
      const pending = groupRecords.filter((r) => r.result === 'pending');

      const fullSorted = [...passed, ...incorrect, ...timeout, ...pending];
      fullSorted.forEach((r, idx) => {
        rankMap.set(r.id, {
          rank: r.result === 'passed' ? idx + 1 : (r.result === 'failed_incorrect' ? idx + 1 : null),
          points: r.pointsAwarded !== undefined ? r.pointsAwarded : (r.result === 'passed' ? 100 : 0),
        });
      });
    });

    return recordsInScope.map((r) => {
      const rankInfo = rankMap.get(r.id) || {};
      const isSharing = getLiveScreenSharingStatus(r);
      const isExpired = Date.now() > (r.expiresAtMillis || 0);

      let presenceVerdict = 'unknown';
      let presenceLabel = 'Active';

      if (isSharing === true) {
        if (r.result === 'missed_timeout' || (r.result === 'pending' && isExpired)) {
          presenceVerdict = 'ghost_absent';
          presenceLabel = '🚨 Ghost Present (AFK)';
        } else if (r.result === 'passed' || r.result === 'failed_incorrect') {
          presenceVerdict = 'verified_active';
          presenceLabel = '✅ Verified Active';
        } else {
          presenceVerdict = 'pending';
          presenceLabel = '⏳ In Progress';
        }
      } else if (isSharing === false) {
        if (r.result === 'passed' || r.result === 'failed_incorrect') {
          presenceVerdict = 'no_screen_active';
          presenceLabel = '⚠️ Answered (No Screen)';
        } else if (r.result === 'missed_timeout' || (r.result === 'pending' && isExpired)) {
          presenceVerdict = 'absent';
          presenceLabel = '❌ Absent / Offline';
        } else {
          presenceVerdict = 'pending';
          presenceLabel = '⏳ In Progress';
        }
      } else {
        if (r.result === 'passed') {
          presenceVerdict = 'passed';
          presenceLabel = '✅ Verified Present';
        } else if (r.result === 'failed_incorrect') {
          presenceVerdict = 'failed_incorrect';
          presenceLabel = '❌ Incorrect Choice';
        } else if (r.result === 'missed_timeout') {
          presenceVerdict = 'missed_timeout';
          presenceLabel = '⚠️ Timed Out';
        } else {
          presenceVerdict = 'pending';
          presenceLabel = '⏳ Pending';
        }
      }

      return {
        ...r,
        computedRank: r.rank || rankInfo.rank || null,
        computedPoints: r.pointsAwarded !== undefined ? r.pointsAwarded : (rankInfo.points || 0),
        isSharing,
        presenceVerdict,
        presenceLabel,
      };
    });
  }, [recordsInScope, studentStatuses]);

  // KPI Calculations across records in scope
  const kpiStats = useMemo(() => {
    const total = recordsWithRank.length;
    let passed = 0;
    let failedIncorrect = 0;
    let missedTimeout = 0;
    let pending = 0;
    let totalLatency = 0;
    let latencyCount = 0;
    let focusedCount = 0;
    let focusableCount = 0;
    let ghostAbsent = 0;
    let verifiedActive = 0;

    recordsWithRank.forEach((r) => {
      if (r.result === 'passed') passed += 1;
      else if (r.result === 'failed_incorrect') failedIncorrect += 1;
      else if (r.result === 'missed_timeout') missedTimeout += 1;
      else pending += 1;

      if (r.presenceVerdict === 'ghost_absent') ghostAbsent += 1;
      if (r.presenceVerdict === 'verified_active') verifiedActive += 1;

      if (r.responseTimeSec !== null && r.responseTimeSec !== undefined) {
        totalLatency += Number(r.responseTimeSec);
        latencyCount += 1;
      }

      if (r.windowFocused !== undefined && r.windowFocused !== null) {
        focusableCount += 1;
        if (r.windowFocused) focusedCount += 1;
      }
    });

    const passRate = total > 0 ? Math.round((passed / total) * 100) : 0;
    const timeoutRate = total > 0 ? Math.round((missedTimeout / total) * 100) : 0;
    const avgLatency = latencyCount > 0 ? (totalLatency / latencyCount).toFixed(1) : '—';
    const focusRate = focusableCount > 0 ? Math.round((focusedCount / focusableCount) * 100) : null;

    return {
      total,
      passed,
      failedIncorrect,
      missedTimeout,
      pending,
      ghostAbsent,
      verifiedActive,
      passRate,
      timeoutRate,
      avgLatency,
      focusRate,
    };
  }, [recordsWithRank]);

  const [activeTab, setActiveTab] = useState('responses'); // 'responses' | 'leaderboard'

  // Round Podium: Top 3 fastest correct responders for activeRound
  const roundPodium = useMemo(() => {
    if (!activeRound?.records?.length) return [];
    return activeRound.records
      .filter((r) => r.result === 'passed' && r.responseTimeSec !== null && r.responseTimeSec !== undefined)
      .sort((a, b) => Number(a.responseTimeSec) - Number(b.responseTimeSec))
      .slice(0, 3)
      .map((r, idx) => ({
        ...r,
        podiumRank: idx + 1,
        displayName: getStudentDisplayName(r.studentEmail || '', studentProfiles),
      }));
  }, [activeRound, studentProfiles]);

  // Speed metrics for active round
  const roundSpeedMetrics = useMemo(() => {
    if (!activeRound?.records?.length) return null;
    const passedLatencies = activeRound.records
      .filter((r) => r.result === 'passed' && r.responseTimeSec !== null && r.responseTimeSec !== undefined)
      .map((r) => Number(r.responseTimeSec))
      .sort((a, b) => a - b);

    if (!passedLatencies.length) return null;
    const fastest = passedLatencies[0].toFixed(2);
    const slowest = passedLatencies[passedLatencies.length - 1].toFixed(2);
    const median = (
      passedLatencies.length % 2 === 1
        ? passedLatencies[Math.floor(passedLatencies.length / 2)]
        : (passedLatencies[passedLatencies.length / 2 - 1] + passedLatencies[passedLatencies.length / 2]) / 2
    ).toFixed(2);

    return { fastest, median, slowest, count: passedLatencies.length };
  }, [activeRound]);

  // Cumulative Class Leaderboard across all lessonFilteredRecords
  const cumulativeLeaderboard = useMemo(() => {
    if (!lessonFilteredRecords.length) return [];

    const studentMap = new Map();
    lessonFilteredRecords.forEach((r) => {
      const email = (r.studentEmail || '').toLowerCase();
      const uid = r.studentUid || email;
      if (!uid) return;

      if (!studentMap.has(uid)) {
        studentMap.set(uid, {
          studentUid: uid,
          studentEmail: email,
          total: 0,
          passed: 0,
          failed: 0,
          timeout: 0,
          latencies: [],
          totalPoints: 0,
        });
      }

      const st = studentMap.get(uid);
      st.total += 1;
      if (r.result === 'passed') {
        st.passed += 1;
        if (r.responseTimeSec !== null && r.responseTimeSec !== undefined) {
          st.latencies.push(Number(r.responseTimeSec));
        }
        st.totalPoints += r.pointsAwarded !== undefined ? Number(r.pointsAwarded) : 100;
      } else if (r.result === 'failed_incorrect') {
        st.failed += 1;
      } else if (r.result === 'missed_timeout') {
        st.timeout += 1;
      }
    });

    const list = Array.from(studentMap.values()).map((st) => {
      const passRate = st.total > 0 ? Math.round((st.passed / st.total) * 100) : 0;
      const avgLatency = st.latencies.length > 0
        ? (st.latencies.reduce((a, b) => a + b, 0) / st.latencies.length).toFixed(2)
        : '—';
      const fastest = st.latencies.length > 0 ? Math.min(...st.latencies).toFixed(2) : '—';
      return {
        ...st,
        passRate,
        avgLatency,
        fastest,
        displayName: getStudentDisplayName(st.studentEmail, studentProfiles),
        profile: getStudentProfile(st.studentEmail, studentProfiles),
      };
    });

    list.sort((a, b) => {
      if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
      if (b.passed !== a.passed) return b.passed - a.passed;
      const latA = a.avgLatency !== '—' ? Number(a.avgLatency) : 999;
      const latB = b.avgLatency !== '—' ? Number(b.avgLatency) : 999;
      return latA - latB;
    });

    return list.map((item, idx) => ({ ...item, overallRank: idx + 1 }));
  }, [lessonFilteredRecords, studentProfiles]);

  // Apply search and status tab filters to student rows
  const filteredRecords = useMemo(() => {
    return recordsWithRank.filter((r) => {
      if (statusFilter !== 'all') {
        if (statusFilter === 'ghost_absent' && r.presenceVerdict !== 'ghost_absent') {
          return false;
        }
        if (statusFilter === 'verified_active' && r.presenceVerdict !== 'verified_active') {
          return false;
        }
        if (statusFilter !== 'ghost_absent' && statusFilter !== 'verified_active' && r.result !== statusFilter) {
          return false;
        }
      }
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        const email = (r.studentEmail || '').toLowerCase();
        const uid = (r.studentUid || '').toLowerCase();
        const prof = getStudentProfile(email || uid, studentProfiles);
        const name = (prof.studentName || '').toLowerCase();
        if (!email.includes(query) && !uid.includes(query) && !name.includes(query)) {
          return false;
        }
      }
      return true;
    });
  }, [recordsWithRank, statusFilter, searchQuery, studentProfiles]);

  const pendingInPersonClaims = useMemo(() => {
    return filteredRecords.filter((r) => r.inPersonClaim && r.result !== 'passed');
  }, [filteredRecords]);

  // CSV Export Handler
  const handleExportCsv = () => {
    if (!filteredRecords.length) return;

    const headers = [
      'Rank',
      'Challenge ID',
      'Date',
      'Time',
      'Lesson Period',
      'Student Name',
      'Student Email',
      'Class / Cohort',
      'Programme',
      'Student UID',
      'Screen Sharing',
      'Presence Verdict',
      'Verification Method',
      'Question',
      'Question Source',
      'Correct Answer',
      'Student Selected Option',
      'Result Status',
      'Response Time (s)',
      'Points Awarded',
      'Window Focused',
      'Strike Number',
      'Trigger Type',
    ];

    const lessonLabel = matchedLesson
      ? `${matchedLesson.start.toLocaleDateString()} (${matchedLesson.start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${matchedLesson.end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
      : 'All Lessons';

    const rows = filteredRecords.map((r) => {
      const millis = getTimestampMillis(r);
      const dateStr = formatDate(millis, timezone);
      const timeStr = formatTime(millis, timezone);

      const email = r.studentEmail || '';
      const prof = getStudentProfile(email, studentProfiles);
      const displayName = getStudentDisplayName(email, studentProfiles);

      const options = Array.isArray(r.options) ? r.options : [];
      const correctText = r.correctIndex !== null && r.correctIndex !== undefined && options[r.correctIndex]
        ? `${OPTION_LABELS[r.correctIndex] || r.correctIndex}: ${options[r.correctIndex]}`
        : 'N/A';

      const studentText = r.selectedIndex !== null && r.selectedIndex !== undefined && options[r.selectedIndex]
        ? `${OPTION_LABELS[r.selectedIndex] || r.selectedIndex}: ${options[r.selectedIndex]}`
        : (r.selectedOptionText || (r.result === 'missed_timeout' ? 'Timed Out' : 'Pending'));

      const verificationMethod = r.passkeyVerified
        ? 'Mobile Passkey'
        : r.inPersonVerified
          ? 'Teacher Podium Override'
          : r.result === 'passed'
            ? 'Active Answer'
            : (r.inPersonClaim ? 'In-Person Claim' : 'None');

      return [
        r.computedRank !== null && r.computedRank !== undefined ? r.computedRank : '',
        r.id || '',
        dateStr,
        timeStr,
        lessonLabel,
        displayName,
        email,
        prof.studentClass || '',
        prof.programme || '',
        r.studentUid || '',
        r.isSharing === true ? 'Active' : (r.isSharing === false ? 'Off' : 'N/A'),
        r.presenceLabel || r.result || '',
        verificationMethod,
        r.question || '',
        r.questionSource || '',
        correctText,
        studentText,
        r.result || 'pending',
        r.responseTimeSec !== null && r.responseTimeSec !== undefined ? r.responseTimeSec : '',
        r.computedPoints !== null && r.computedPoints !== undefined ? r.computedPoints : 0,
        r.windowFocused ? 'Yes' : 'No',
        r.strikeNumber || 1,
        r.triggerType || '',
      ];
    });

    const dateSuffix = effectiveStart ? formatDate(effectiveStart.getTime(), timezone).replace(/[^a-zA-Z0-9]/g, '_') : 'all';
    const filename = `bingo-report-${classId}-${dateSuffix}.xlsx`;
    exportToExcel(headers, rows, filename);
  };

  return (
    <div className={`bingo-results-container ${isModal ? 'is-modal-view' : ''}`} data-testid="bingo-results-view">
      {/* Header */}
      <div className="bingo-results-header">
        <div className="bingo-results-titles">
          <h2>
            <span>🎲</span> Classroom Bingo Presence Report
            <span className="bingo-live-indicator">
              <span className="bingo-live-dot"></span>
              LIVE SYNC
            </span>
          </h2>
          <p>
            {className || classId} • Review dispatched presence checks, compare answers against students' choices, and track attendance strikes.
          </p>
        </div>

        <div className="bingo-results-actions">
          <button
            type="button"
            className="bingo-btn-export"
            onClick={handleExportCsv}
            disabled={!filteredRecords.length}
            title="Download Excel spreadsheet of current Bingo results"
          >
            <span>⬇️</span> Export Excel
          </button>
          {isModal && onClose && (
            <button
              type="button"
              className="bingo-btn-export"
              onClick={onClose}
              style={{ background: '#f1f5f9' }}
            >
              ✕ Close
            </button>
          )}
        </div>
      </div>

      {/* Lesson & Schedule Scope Banner */}
      <div className="bingo-lesson-banner" data-testid="bingo-lesson-banner">
        <div className="bingo-lesson-info">
          <span className="bingo-lesson-icon">📅</span>
          <div>
            <div className="bingo-lesson-title">
              <strong>Lesson Period: </strong>
              {matchedLesson ? (
                <span className="bingo-lesson-active-tag">
                  {matchedLesson.start.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })} ({matchedLesson.start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - {matchedLesson.end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})
                </span>
              ) : effectiveStart && effectiveEnd ? (
                <span className="bingo-lesson-active-tag">
                  {formatDate(effectiveStart.getTime(), timezone)} ({formatTime(effectiveStart.getTime(), timezone)} - {formatTime(effectiveEnd.getTime(), timezone)})
                </span>
              ) : (
                <span className="bingo-lesson-all-tag">All Recorded Sessions (Cumulative)</span>
              )}
            </div>
            <div className="bingo-lesson-meta">
              {lessonFilteredRecords.length} student {lessonFilteredRecords.length === 1 ? 'response' : 'responses'} across {rounds.length} {rounds.length === 1 ? 'challenge' : 'challenges'}
              {records.length > lessonFilteredRecords.length && (
                <span className="bingo-lesson-total-note"> ({records.length} total recorded across all dates)</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Error Banner */}
      {error && (
        <div style={{ padding: '12px 16px', background: '#fee2e2', color: '#991b1b', borderRadius: '8px', fontSize: '0.86rem' }}>
          ⚠️ {error}
        </div>
      )}

      {/* Loading State */}
      {loading && !records.length && (
        <div className="bingo-empty-state">
          <div className="bingo-empty-icon">⏳</div>
          <h3 className="bingo-empty-title">Loading Bingo Challenges...</h3>
          <p className="bingo-empty-desc">Connecting to real-time verification feed for {classId}.</p>
        </div>
      )}

      {/* Empty State - No records at all in the database */}
      {!loading && !records.length && (
        <div className="bingo-empty-state">
          <div className="bingo-empty-icon">🎯</div>
          <h3 className="bingo-empty-title">No Bingo Challenges Recorded Yet</h3>
          <p className="bingo-empty-desc">
            No presence challenges have been dispatched for this class. Trigger an attention check from the <strong>Live Monitor</strong> or enable <strong>Auto-Dispatch Bingo</strong>.
          </p>
        </div>
      )}

      {/* Empty State - Records exist, but none in selected lesson */}
      {!loading && records.length > 0 && lessonFilteredRecords.length === 0 && (
        <div className="bingo-empty-card" data-testid="bingo-lesson-empty">
          <div className="bingo-empty-icon">📅</div>
          <h3 className="bingo-empty-title">No Bingo Checks Recorded in this Lesson</h3>
          <p className="bingo-empty-desc">
            No presence challenges were dispatched during the selected lesson window
            {matchedLesson ? ` (${matchedLesson.start.toLocaleDateString()} ${matchedLesson.start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${matchedLesson.end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : ''}.
          </p>
          <p style={{ marginTop: '0.5rem', color: '#64748b', fontSize: '0.85rem' }}>
            There are {records.length} total verification records available in other class sessions.
          </p>
          {handleLessonChange && selectedLesson && (
            <button
              type="button"
              className="bingo-btn-reset-lesson"
              onClick={() => handleLessonChange({ target: { value: '' } })}
            >
              🌐 View All Lessons (All History)
            </button>
          )}
        </div>
      )}

      {/* Main Content Area */}
      {lessonFilteredRecords.length > 0 && (
        <>
          {/* KPI Summary Grid */}
          <div className="bingo-kpi-grid">
            <div className="bingo-kpi-card kpi-total">
              <span className="bingo-kpi-label">📋 Total Challenged</span>
              <span className="bingo-kpi-value">{kpiStats.total}</span>
              <span className="bingo-kpi-sub">
                Across <strong>{rounds.length}</strong> round{rounds.length !== 1 ? 's' : ''}
              </span>
            </div>

            <div className="bingo-kpi-card kpi-passed">
              <span className="bingo-kpi-label">✅ Verified Present</span>
              <span className="bingo-kpi-value">{kpiStats.passed}</span>
              <span className="bingo-kpi-sub">
                <strong>{kpiStats.passRate}%</strong> correct answers
              </span>
            </div>

            <div className="bingo-kpi-card kpi-incorrect">
              <span className="bingo-kpi-label">❌ Incorrect Choice</span>
              <span className="bingo-kpi-value">{kpiStats.failedIncorrect}</span>
              <span className="bingo-kpi-sub">
                Physically present • <strong>No deduction</strong>
              </span>
            </div>

            <div className="bingo-kpi-card kpi-timeout">
              <span className="bingo-kpi-label">⚠️ Timed Out / AFK</span>
              <span className="bingo-kpi-value">{kpiStats.missedTimeout}</span>
              <span className="bingo-kpi-sub">
                <strong>{kpiStats.timeoutRate}%</strong> strike rate
              </span>
            </div>

            <div className="bingo-kpi-card kpi-latency">
              <span className="bingo-kpi-label">⚡ Avg Latency</span>
              <span className="bingo-kpi-value">{kpiStats.avgLatency}{kpiStats.avgLatency !== '—' ? 's' : ''}</span>
              <span className="bingo-kpi-sub">Response speed</span>
            </div>

            {studentStatuses && studentStatuses.length > 0 && (
              <>
                <div className="bingo-kpi-card kpi-ghost" data-testid="kpi-ghost-absent">
                  <span className="bingo-kpi-label">🚨 Ghost Attendees</span>
                  <span className="bingo-kpi-value">{kpiStats.ghostAbsent}</span>
                  <span className="bingo-kpi-sub">
                    Screen active • <strong>AFK / Timed Out</strong>
                  </span>
                </div>
                <div className="bingo-kpi-card kpi-verified-active">
                  <span className="bingo-kpi-label">🛡️ Verified Active</span>
                  <span className="bingo-kpi-value">{kpiStats.verifiedActive}</span>
                  <span className="bingo-kpi-sub">Screen + Answer active</span>
                </div>
              </>
            )}

            {kpiStats.focusRate !== null && (
              <div className="bingo-kpi-card kpi-focus">
                <span className="bingo-kpi-label">🖥️ OS Window Focus</span>
                <span className="bingo-kpi-value">{kpiStats.focusRate}%</span>
                <span className="bingo-kpi-sub">Browser active</span>
              </div>
            )}
          </div>

          {/* Question & Answer Showcase Card */}
          {activeRound && (
            <div className="bingo-qa-card">
              <div className="bingo-qa-header">
                <div className="bingo-qa-title-row">
                  <span className={`bingo-qa-badge source-${activeRound.questionSource}`}>
                    {activeRound.questionSource === 'teacher_screen' ? '🖥️ Teacher Screen Vision' :
                     activeRound.questionSource === 'student_screen' ? '💻 Student Screen Vision' :
                     activeRound.questionSource === 'mobile_passkey' ? '📱 Mobile Passkey Biometric' :
                     activeRound.questionSource === 'lecture_passkey_qr' ? '📽️ Lecture Hall Dynamic QR' :
                     '📚 Question Bank'}
                  </span>
                  <span className="bingo-qa-timestamp">
                    Issued: {formatDate(activeRound.latestMillis, timezone)} at {formatTime(activeRound.latestMillis, timezone)} ({activeRound.timeLimitSeconds}s timer)
                  </span>
                </div>
              </div>

              <div className="bingo-qa-question-box">
                <p className="bingo-qa-question-text">{activeRound.question}</p>
              </div>

              {/* Options Grid OR Biometric Passkey Info */}
              {activeRound.questionSource === 'mobile_passkey' || activeRound.questionSource === 'lecture_passkey_qr' ? (
                <div style={{ background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: '0.75rem', padding: '1rem', display: 'flex', alignItems: 'center', gap: '0.75rem', margin: '0.5rem 0' }}>
                  <span style={{ fontSize: '1.75rem' }}>{activeRound.questionSource === 'lecture_passkey_qr' ? '📽️' : '🔐'}</span>
                  <div>
                    <div style={{ fontWeight: 700, color: '#5b21b6', fontSize: '0.95rem' }}>
                      {activeRound.questionSource === 'lecture_passkey_qr'
                        ? 'Lecture Hall Dynamic Rotating QR Biometric Check-In'
                        : 'Biometric WebAuthn Attendance Challenge'}
                    </div>
                    <div style={{ fontSize: '0.85rem', color: '#6d28d9', marginTop: '0.2rem' }}>
                      {activeRound.questionSource === 'lecture_passkey_qr'
                        ? 'Students scanned the dynamic rotating QR code on the lecture screen using their paired smartphone with native Face ID / Fingerprint verification.'
                        : 'Physical hardware biometric touch (Face ID, Touch ID, or Android Fingerprint) on student\'s paired smartphone. Students are ranked by reaction speed (fastest response latency).'}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="bingo-qa-options-grid">
                  {activeRound.options.map((opt, idx) => {
                    const isCorrect = idx === activeRound.correctIndex;
                    return (
                      <div
                        key={idx}
                        className={`bingo-qa-option-card ${isCorrect ? 'is-correct' : ''}`}
                      >
                        <span className="bingo-qa-option-tag">{OPTION_LABELS[idx] || (idx + 1)}</span>
                        <span className="bingo-qa-option-text">{opt}</span>
                        {isCorrect && (
                          <span className="bingo-qa-correct-pill">
                            ✓ Correct Answer
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* AI Vision Evidence & Lightbox Preview */}
              {(activeRound.screenshotUrl || activeRound.observedEvidence) && (
                <div className="bingo-qa-evidence-box">
                  {activeRound.screenshotUrl && (
                    <img
                      src={activeRound.screenshotUrl}
                      alt="Captured Vision Reference"
                      className="bingo-qa-evidence-img"
                      title="Click to view full screenshot"
                      onClick={() => setLightboxImg(activeRound.screenshotUrl)}
                    />
                  )}
                  <div>
                    <strong>AI Observed Evidence:</strong> {activeRound.observedEvidence || 'Generated from active presentation visual context.'}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* View Mode Toggle: Round Challenges vs Cumulative Class Leaderboard */}
          <div className="bingo-view-mode-toggle" data-testid="bingo-view-mode-toggle">
            <button
              type="button"
              className={`bingo-view-btn ${activeTab === 'responses' ? 'active' : ''}`}
              onClick={() => setActiveTab('responses')}
              data-testid="tab-responses"
            >
              🎯 Round Challenges ({filteredRecords.length})
            </button>
            <button
              type="button"
              className={`bingo-view-btn ${activeTab === 'leaderboard' ? 'active' : ''}`}
              onClick={() => setActiveTab('leaderboard')}
              data-testid="tab-leaderboard"
            >
              🏆 Cumulative Class Leaderboard ({cumulativeLeaderboard.length})
            </button>
          </div>

          {activeTab === 'responses' ? (
            <>
              {/* Filtering Toolbar */}
              <div className="bingo-toolbar">
                <div className="bingo-toolbar-left">
                  {/* Round Selector */}
                  <div className="bingo-round-select-wrapper">
                    <label htmlFor="bingo-round-select" className="bingo-round-select-label">
                      Filter Round:
                    </label>
                    <select
                      id="bingo-round-select"
                      className="bingo-round-select"
                      value={selectedRoundId === 'latest' && rounds.length > 0 ? rounds[0].id : selectedRoundId}
                      onChange={(e) => setSelectedRoundId(e.target.value)}
                    >
                      {rounds.map((rd, i) => (
                        <option key={rd.id} value={rd.id}>
                          {i === 0 ? '⚡ (Latest) ' : ''}#{rounds.length - i}: {rd.question.slice(0, 32)}... ({rd.records.length} students, {formatTime(rd.latestMillis, timezone)})
                        </option>
                      ))}
                      <option value="all">🌐 All Challenges ({lessonFilteredRecords.length} records)</option>
                    </select>
                  </div>

                  {/* Student Search */}
                  <input
                    type="text"
                    placeholder="🔍 Search student email or UID..."
                    className="bingo-search-input"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>

                {/* Status Filter Tabs */}
                <div className="bingo-status-tabs">
                  <button
                    type="button"
                    className={`bingo-tab-btn ${statusFilter === 'all' ? 'active' : ''}`}
                    onClick={() => setStatusFilter('all')}
                  >
                    All ({recordsInScope.length})
                  </button>
                  <button
                    type="button"
                    className={`bingo-tab-btn ${statusFilter === 'passed' ? 'active' : ''}`}
                    onClick={() => setStatusFilter('passed')}
                  >
                    Passed ({kpiStats.passed})
                  </button>
                  <button
                    type="button"
                    className={`bingo-tab-btn ${statusFilter === 'failed_incorrect' ? 'active' : ''}`}
                    onClick={() => setStatusFilter('failed_incorrect')}
                  >
                    Incorrect ({kpiStats.failedIncorrect})
                  </button>
                  <button
                    type="button"
                    className={`bingo-tab-btn ${statusFilter === 'missed_timeout' ? 'active' : ''}`}
                    onClick={() => setStatusFilter('missed_timeout')}
                  >
                    Timed Out ({kpiStats.missedTimeout})
                  </button>
                  {studentStatuses && studentStatuses.length > 0 && kpiStats.ghostAbsent > 0 && (
                    <button
                      type="button"
                      className={`bingo-tab-btn tab-ghost ${statusFilter === 'ghost_absent' ? 'active' : ''}`}
                      onClick={() => setStatusFilter('ghost_absent')}
                      data-testid="tab-ghost-absent"
                    >
                      🚨 Ghost Present ({kpiStats.ghostAbsent})
                    </button>
                  )}
                  {studentStatuses && studentStatuses.length > 0 && (
                    <button
                      type="button"
                      className={`bingo-tab-btn tab-verified ${statusFilter === 'verified_active' ? 'active' : ''}`}
                      onClick={() => setStatusFilter('verified_active')}
                      data-testid="tab-verified-active"
                    >
                      🛡️ Verified Active ({kpiStats.verifiedActive})
                    </button>
                  )}
                  {kpiStats.pending > 0 && (
                    <button
                      type="button"
                      className={`bingo-tab-btn ${statusFilter === 'pending' ? 'active' : ''}`}
                      onClick={() => setStatusFilter('pending')}
                    >
                      Pending ({kpiStats.pending})
                    </button>
                  )}
                </div>
              </div>

              {/* Action Feedback Banner */}
              {actionFeedback && (
                <div
                  className={`bingo-action-feedback ${actionFeedback.type}`}
                  data-testid="bingo-action-feedback"
                >
                  <span>{actionFeedback.message}</span>
                  <button
                    type="button"
                    onClick={() => setActionFeedback(null)}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: 700, fontSize: '0.9rem' }}
                    aria-label="Dismiss feedback"
                  >
                    ✕
                  </button>
                </div>
              )}

              {/* In-Person Claims Alert Banner */}
              {pendingInPersonClaims && pendingInPersonClaims.length > 0 && (
                <div
                  className="bingo-inperson-claims-card"
                  data-testid="pending-inperson-claims-card"
                  style={{
                    background: '#fffbeb',
                    border: '2px solid #f59e0b',
                    borderRadius: '0.875rem',
                    padding: '1rem 1.25rem',
                    marginBottom: '1rem',
                    boxShadow: '0 4px 12px rgba(245, 158, 11, 0.12)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <span style={{ fontSize: '1.4rem' }}>🙋</span>
                      <h4 style={{ margin: 0, color: '#92400e', fontSize: '1.05rem', fontWeight: 700 }}>
                        Pending In-Person Podium Claims ({pendingInPersonClaims.length})
                      </h4>
                    </div>
                    <span style={{ fontSize: '0.78rem', color: '#b45309', background: '#fef3c7', padding: '0.2rem 0.6rem', borderRadius: '1rem', fontWeight: 600 }}>
                      Action Required
                    </span>
                  </div>
                  <p style={{ margin: '0 0 0.75rem 0', fontSize: '0.85rem', color: '#78350f', lineHeight: 1.4 }}>
                    The following students have reported phone battery or hardware issues and are waiting at your podium for manual verification:
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {pendingInPersonClaims.map((claim) => {
                      const email = claim.studentEmail || '';
                      const name = getStudentDisplayName(email, studentProfiles);
                      const isProcessing = Boolean(overridingUids[claim.id]);
                      return (
                        <div
                          key={claim.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            background: '#ffffff',
                            padding: '0.6rem 0.875rem',
                            borderRadius: '0.5rem',
                            border: '1px solid #fde68a',
                          }}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column' }}>
                            <span style={{ fontWeight: 600, color: '#1e293b', fontSize: '0.9rem' }}>{name}</span>
                            <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
                              {email} • Claimed at {formatTime(claim.inPersonClaimedAt ? getTimestampMillis({ issuedAt: claim.inPersonClaimedAt }) : getTimestampMillis(claim), timezone)}
                            </span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <button
                              type="button"
                              onClick={() => setResetConfirmStudent({
                                studentUid: claim.studentUid,
                                displayName: name,
                                email,
                              })}
                              disabled={Boolean(resettingUids[claim.studentUid])}
                              data-testid={`btn-podium-reset-passkey-${claim.studentUid}`}
                              style={{
                                background: '#fff',
                                color: '#b91c1c',
                                border: '1px solid #fca5a5',
                                borderRadius: '0.5rem',
                                padding: '0.45rem 0.75rem',
                                fontSize: '0.82rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                              title="Reset student passkey if phone was replaced"
                            >
                              {resettingUids[claim.studentUid] ? 'Resetting...' : '🔄 Reset Passkey'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleTeacherOverride(claim.id, claim.studentUid)}
                              disabled={isProcessing}
                              data-testid={`btn-verify-inperson-${claim.studentUid}`}
                              style={{
                                background: '#10b981',
                                color: '#ffffff',
                                border: 'none',
                                borderRadius: '0.5rem',
                                padding: '0.45rem 0.85rem',
                                fontSize: '0.85rem',
                                fontWeight: 600,
                                cursor: isProcessing ? 'not-allowed' : 'pointer',
                                opacity: isProcessing ? 0.7 : 1,
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.35rem',
                              }}
                            >
                              {isProcessing ? 'Verifying...' : '✅ Verify In-Person'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Student Response Table */}
              <div className="bingo-table-wrapper">
                <table className="bingo-table">
                  <thead>
                    <tr>
                      <th style={{ width: '70px', textAlign: 'center' }}>Rank</th>
                      <th>Student</th>
                      {studentStatuses && studentStatuses.length > 0 && (
                        <>
                          <th style={{ width: '110px', textAlign: 'center' }}>Screen Share</th>
                          <th>Presence Verdict</th>
                        </>
                      )}
                      <th>Chosen Answer</th>
                      <th>Result</th>
                      <th>Latency</th>
                      <th>Points</th>
                      <th>Window Focus</th>
                      <th>Strike</th>
                      <th>Time</th>
                      <th style={{ width: '130px', textAlign: 'center' }}>Podium Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRecords.length === 0 ? (
                      <tr>
                        <td colSpan={studentStatuses && studentStatuses.length > 0 ? 12 : 10} style={{ textAlign: 'center', padding: '24px', color: '#64748b' }}>
                          No student records match the active filters.
                        </td>
                      </tr>
                    ) : (
                      filteredRecords.map((r) => {
                        const millis = getTimestampMillis(r);
                        const options = Array.isArray(r.options) ? r.options : [];
                        const isSelected = r.selectedIndex !== null && r.selectedIndex !== undefined;
                        const optTag = isSelected ? OPTION_LABELS[r.selectedIndex] || r.selectedIndex : null;
                        const optText = isSelected ? options[r.selectedIndex] : r.selectedOptionText;

                        return (
                          <tr key={r.id}>
                            {/* Rank */}
                            <td style={{ textAlign: 'center', fontWeight: 800 }}>
                              {r.computedRank === 1 ? '🥇 #1' :
                               r.computedRank === 2 ? '🥈 #2' :
                               r.computedRank === 3 ? '🥉 #3' :
                               r.computedRank ? `#${r.computedRank}` : '—'}
                            </td>

                            {/* Student */}
                            <td>
                              {(() => {
                                const email = r.studentEmail || '';
                                const prof = getStudentProfile(email, studentProfiles);
                                const displayName = getStudentDisplayName(email, studentProfiles);
                                return (
                                  <div className="bingo-student-cell">
                                    <span className="bingo-student-email" style={{ fontWeight: 600 }}>{displayName || email || 'Unknown Student'}</span>
                                    {(prof.studentClass || prof.programme) && (
                                      <span style={{ fontSize: '0.7rem', background: '#e2e8f0', color: '#475569', padding: '1px 5px', borderRadius: '3px', alignSelf: 'flex-start' }}>
                                        {[prof.studentClass, prof.programme].filter(Boolean).join(' • ')}
                                      </span>
                                    )}
                                  </div>
                                );
                              })()}
                            </td>

                            {/* Live Screen Sharing & Presence Verdict */}
                            {studentStatuses && studentStatuses.length > 0 && (
                              <>
                                <td style={{ textAlign: 'center' }}>
                                  <span className={`bingo-screen-badge ${r.isSharing ? 'sharing-active' : 'sharing-off'}`}>
                                    {r.isSharing ? '📺 Sharing' : '📵 Off'}
                                  </span>
                                </td>
                                <td>
                                  <span className={`bingo-verdict-badge verdict-${r.presenceVerdict}`}>
                                    {r.presenceLabel}
                                  </span>
                                </td>
                              </>
                            )}

                            {/* Chosen Answer */}
                            <td>
                              {r.questionSource === 'mobile_passkey' || r.questionSource === 'lecture_passkey_qr' ? (
                                r.passkeyVerified ? (
                                  <span style={{ fontSize: '0.84rem', color: '#6d28d9', fontWeight: 600 }}>
                                    {r.questionSource === 'lecture_passkey_qr' ? '📽️ Lecture QR Biometric Verified' : '📱 Biometric Passkey Verified'}
                                  </span>
                                ) : r.inPersonVerified ? (
                                  <span style={{ fontSize: '0.84rem', color: '#0369a1', fontWeight: 600 }}>
                                    🙋 Verified In-Person ({r.verifiedByTeacherEmail?.split('@')[0] || 'Teacher'})
                                  </span>
                                ) : r.inPersonClaim ? (
                                  <span style={{ fontSize: '0.84rem', color: '#b45309', fontWeight: 600 }}>
                                    🙋 Student at Podium (Phone Issue)
                                  </span>
                                ) : (
                                  <span style={{ fontSize: '0.84rem', color: '#64748b', fontStyle: 'italic' }}>
                                    📱 Awaiting QR Scan / Face ID...
                                  </span>
                                )
                              ) : isSelected ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <span style={{
                                    width: '20px',
                                    height: '20px',
                                    borderRadius: '50%',
                                    background: r.result === 'passed' ? '#dcfce7' : '#fee2e2',
                                    color: r.result === 'passed' ? '#15803d' : '#b91c1c',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    fontSize: '0.72rem',
                                    fontWeight: 700,
                                  }}>
                                    {optTag}
                                  </span>
                                  <span style={{ fontSize: '0.84rem', color: '#0f172a' }}>
                                    {optText}
                                  </span>
                                </div>
                              ) : r.result === 'missed_timeout' ? (
                                <span style={{ color: '#b91c1c', fontStyle: 'italic', fontSize: '0.82rem' }}>
                                  ⏱️ No answer (Countdown expired)
                                </span>
                              ) : (
                                <span style={{ color: '#64748b', fontStyle: 'italic', fontSize: '0.82rem' }}>
                                  ⏳ Pending response...
                                </span>
                              )}
                            </td>

                            {/* Result Badge */}
                            <td>
                              <span className={`bingo-badge badge-${r.result} ${r.passkeyVerified ? 'badge-passkey' : ''} ${r.inPersonVerified ? 'badge-in-person' : ''} ${r.inPersonClaim && r.result !== 'passed' ? 'badge-in-person-claim' : ''}`}>
                                {r.passkeyVerified && '📱 Passkey Verified'}
                                {r.inPersonVerified && '✅ Teacher In-Person'}
                                {!r.passkeyVerified && !r.inPersonVerified && r.result === 'passed' && '✅ Verified Present'}
                                {r.inPersonClaim && r.result !== 'passed' && '🙋 In-Person Claim'}
                                {r.result === 'failed_incorrect' && '❌ Incorrect Choice'}
                                {r.result === 'missed_timeout' && '⚠️ Timed Out'}
                                {r.result === 'pending' && !r.inPersonClaim && '⏳ In Progress'}
                              </span>
                            </td>

                            {/* Latency */}
                            <td>
                              {r.responseTimeSec !== null && r.responseTimeSec !== undefined ? (
                                <span style={{ fontWeight: 600, color: r.responseTimeSec > 35 ? '#ea580c' : '#0f172a' }}>
                                  {Number(r.responseTimeSec).toFixed(1)}s
                                </span>
                              ) : (
                                <span style={{ color: '#94a3b8' }}>—</span>
                              )}
                            </td>

                            {/* Points */}
                            <td>
                              <span style={{
                                fontSize: '0.82rem',
                                fontWeight: 700,
                                color: r.result === 'passed' ? '#16a34a' : (r.result === 'failed_incorrect' ? '#dc2626' : '#64748b'),
                                background: r.result === 'passed' ? '#dcfce7' : (r.result === 'failed_incorrect' ? '#fee2e2' : '#f1f5f9'),
                                padding: '2px 8px',
                                borderRadius: '9999px',
                              }}>
                                {r.result === 'passed' ? `+${r.computedPoints || 100} pts` : `${r.computedPoints || 0} pts`}
                              </span>
                            </td>

                            {/* Window Focus */}
                            <td>
                              {r.windowFocused !== undefined && r.windowFocused !== null ? (
                                <span className={`bingo-focus-indicator ${r.windowFocused ? 'focused' : 'unfocused'}`}>
                                  {r.windowFocused ? '🖥️ Focused' : '❌ Unfocused'}
                                </span>
                              ) : (
                                <span style={{ color: '#94a3b8' }}>—</span>
                              )}
                            </td>

                            {/* Strike */}
                            <td>
                              <span className={`bingo-strike-pill strike-${r.strikeNumber || 1}`}>
                                {r.strikeNumber === 2 ? '🚨 Strike 2 (Deduction)' : 'Strike 1'}
                              </span>
                            </td>

                            {/* Time */}
                            <td style={{ whiteSpace: 'nowrap', color: '#64748b', fontSize: '0.8rem' }}>
                              {formatDate(millis, timezone)} {formatTime(millis, timezone)}
                            </td>

                            {/* Podium Action */}
                            <td style={{ textAlign: 'center' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' }}>
                                {r.result === 'passed' ? (
                                  <span style={{ fontSize: '0.78rem', color: '#16a34a', fontWeight: 600 }}>
                                    {r.passkeyVerified ? '📱 Verified' : (r.inPersonVerified ? '✅ In-Person' : '✅ Verified')}
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleTeacherOverride(r.id, r.studentUid)}
                                    disabled={Boolean(overridingUids[r.id])}
                                    data-testid={`btn-row-override-${r.studentUid}`}
                                    style={{
                                      background: r.inPersonClaim ? '#f59e0b' : '#3b82f6',
                                      color: '#ffffff',
                                      border: 'none',
                                      borderRadius: '0.375rem',
                                      padding: '4px 8px',
                                      fontSize: '0.75rem',
                                      fontWeight: 600,
                                      cursor: overridingUids[r.id] ? 'not-allowed' : 'pointer',
                                      opacity: overridingUids[r.id] ? 0.6 : 1,
                                      whiteSpace: 'nowrap',
                                    }}
                                    title="Verify student in person at instructor podium"
                                  >
                                    {overridingUids[r.id] ? 'Verifying...' : (r.inPersonClaim ? '🙋 Verify In-Person' : 'Podium Override')}
                                  </button>
                                )}
                                {(() => {
                                  const passkey = registeredPasskeysMap[r.studentUid] || registeredPasskeysMap[(r.studentEmail || '').toLowerCase()];
                                  if (passkey) {
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const studentEmail = r.studentEmail || '';
                                          const studentName = getStudentDisplayName(studentEmail, studentProfiles);
                                          setResetConfirmStudent({
                                            studentUid: r.studentUid,
                                            displayName: studentName || r.studentUid,
                                            email: studentEmail,
                                          });
                                        }}
                                        disabled={Boolean(resettingUids[r.studentUid])}
                                        data-testid={`btn-reset-passkey-${r.studentUid}`}
                                        className="btn-reset-passkey"
                                        title={`Registered on ${passkey.deviceModel || 'Mobile Device'}. Click to unlink.`}
                                      >
                                        {resettingUids[r.studentUid] ? 'Resetting...' : '🔄 Reset Passkey'}
                                      </button>
                                    );
                                  }
                                  return (
                                    <span
                                      style={{
                                        fontSize: '0.68rem',
                                        color: '#b45309',
                                        background: '#fef3c7',
                                        border: '1px solid #fde68a',
                                        padding: '1px 5px',
                                        borderRadius: '4px',
                                        fontWeight: 600,
                                        whiteSpace: 'nowrap',
                                      }}
                                      title="Student has not registered a passkey on their mobile device yet"
                                    >
                                      ⏳ No Passkey
                                    </span>
                                  );
                                })()}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <>
              {/* Round Speed & Accuracy Podium */}
              {roundPodium.length > 0 && (
                <div className="bingo-podium-card" data-testid="bingo-podium-card">
                  <div className="bingo-podium-header">
                    <span className="bingo-podium-title">⚡ Round Speed & Accuracy Podium</span>
                    {roundSpeedMetrics && (
                      <div className="bingo-podium-benchmarks">
                        <span>⚡ Fastest: <strong>{roundSpeedMetrics.fastest}s</strong></span>
                        <span>📊 Median: <strong>{roundSpeedMetrics.median}s</strong></span>
                        <span>⏱️ Slowest Correct: <strong>{roundSpeedMetrics.slowest}s</strong></span>
                      </div>
                    )}
                  </div>
                  <div className="bingo-podium-grid">
                    {roundPodium.map((pod, idx) => (
                      <div key={pod.id} className={`bingo-podium-step step-${idx + 1}`} data-testid={`podium-step-${idx + 1}`}>
                        <div className="podium-badge">
                          {idx === 0 ? '🥇 1st' : idx === 1 ? '🥈 2nd' : '🥉 3rd'}
                        </div>
                        <div className="podium-avatar">
                          {idx === 0 ? '👑' : idx === 1 ? '⭐' : '✨'}
                        </div>
                        <div className="podium-student-name" title={pod.displayName}>
                          {pod.displayName}
                        </div>
                        <div className="podium-stats">
                          <span className="podium-speed">⚡ {pod.responseTimeSec}s</span>
                          <span className="podium-points">+{pod.computedPoints || 100} pts</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Cumulative Class Leaderboard */}
              <div className="bingo-table-wrapper" data-testid="bingo-cumulative-leaderboard">
              <table className="bingo-table">
                <thead>
                  <tr>
                    <th style={{ width: '80px', textAlign: 'center' }}>Rank</th>
                    <th>Student</th>
                    <th>Cohort / Programme</th>
                    <th>Total Score</th>
                    <th>Checks Passed</th>
                    <th>Accuracy</th>
                    <th>Fastest Speed</th>
                    <th>Avg Speed</th>
                  </tr>
                </thead>
                <tbody>
                  {cumulativeLeaderboard.length === 0 ? (
                    <tr>
                      <td colSpan="8" style={{ textAlign: 'center', padding: '24px', color: '#64748b' }}>
                        No student leaderboard records available.
                      </td>
                    </tr>
                  ) : (
                    cumulativeLeaderboard.map((st) => (
                      <tr key={st.studentUid}>
                        <td style={{ textAlign: 'center', fontWeight: 800, fontSize: '1rem' }}>
                          {st.overallRank === 1 ? '🥇 #1' :
                           st.overallRank === 2 ? '🥈 #2' :
                           st.overallRank === 3 ? '🥉 #3' :
                           `#${st.overallRank}`}
                        </td>
                        <td>
                          <div className="bingo-student-cell">
                            <span className="bingo-student-email" style={{ fontWeight: 600 }}>
                              {st.displayName}
                            </span>
                          </div>
                        </td>
                        <td>
                          <span style={{ fontSize: '0.8rem', color: '#475569' }}>
                            {[st.profile?.studentClass, st.profile?.programme].filter(Boolean).join(' • ') || '—'}
                          </span>
                        </td>
                        <td>
                          <span style={{
                            fontSize: '0.92rem',
                            fontWeight: 800,
                            color: '#7e22ce',
                            background: '#faf5ff',
                            padding: '3px 10px',
                            borderRadius: '9999px',
                            border: '1px solid #e9d5ff',
                          }}>
                            ⭐ {st.totalPoints} pts
                          </span>
                        </td>
                        <td>
                          <strong>{st.passed}</strong> / {st.total}
                        </td>
                        <td>
                          <span style={{
                            fontWeight: 700,
                            color: st.passRate >= 80 ? '#16a34a' : (st.passRate >= 50 ? '#d97706' : '#dc2626')
                          }}>
                            {st.passRate}%
                          </span>
                        </td>
                        <td style={{ fontWeight: 700, color: '#2563eb' }}>
                          {st.fastest !== '—' ? `${st.fastest}s` : '—'}
                        </td>
                        <td style={{ fontWeight: 600, color: '#475569' }}>
                          {st.avgLatency !== '—' ? `${st.avgLatency}s` : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
        </>
      )}

      {/* Lightbox Modal for AI Vision Screenshots */}
      {lightboxImg && (
        <div className="bingo-lightbox-overlay" onClick={() => setLightboxImg(null)}>
          <div className="bingo-lightbox-box" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="bingo-lightbox-close"
              onClick={() => setLightboxImg(null)}
            >
              ✕ Close
            </button>
            <img src={lightboxImg} alt="Enlarged Vision Screenshot" />
          </div>
        </div>
      )}

      {/* Confirmation Modal for Passkey Reset (Phone Replacement) */}
      {resetConfirmStudent && (
        <NativeDialog
          isOpen={true}
          onClose={() => setResetConfirmStudent(null)}
          closeOnBackdropClick={false}
          className="modal-overlay"
          ariaLabel="Confirm Passkey Reset"
        >
          <div
            className="modal-card"
            data-testid="modal-reset-passkey-confirm"
            style={{
              background: '#ffffff',
              borderRadius: '12px',
              padding: '24px',
              maxWidth: '440px',
              width: '100%',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.2)',
              border: '1px solid #e2e8f0',
            }}
          >
            <h3 style={{ margin: '0 0 12px 0', fontSize: '1.2rem', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '8px' }}>
              🔄 Reset Student Passkey
            </h3>
            <p style={{ margin: '0 0 8px 0', fontSize: '0.9rem', color: '#334155' }}>
              Unlink physical mobile device for <strong>{isPrivacyModeActive() ? maskStudentName(resetConfirmStudent.displayName) : resetConfirmStudent.displayName}</strong> ({isPrivacyModeActive() ? maskStudentEmail(resetConfirmStudent.email) : resetConfirmStudent.email})?
            </p>
            <div style={{ backgroundColor: '#fef2f2', border: '1px solid #fee2e2', borderRadius: '8px', padding: '12px', margin: '12px 0', fontSize: '0.82rem', color: '#991b1b', lineHeight: 1.4 }}>
              <strong>⚠️ Phone Replacement Mode:</strong> This will revoke the hardware lock for the student's old phone. The student will be able to scan the pairing QR code on their Lab PC to bind their new phone.
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '18px' }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setResetConfirmStudent(null)}
                data-testid="btn-cancel-reset-passkey"
                style={{ padding: '8px 14px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleResetPasskey(resetConfirmStudent.studentUid, resetConfirmStudent.displayName)}
                disabled={Boolean(resettingUids[resetConfirmStudent.studentUid])}
                data-testid="btn-confirm-reset-passkey"
                style={{
                  padding: '8px 14px',
                  borderRadius: '6px',
                  border: 'none',
                  background: '#dc2626',
                  color: '#fff',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {resettingUids[resetConfirmStudent.studentUid] ? 'Resetting...' : 'Confirm Reset & Unlink'}
              </button>
            </div>
          </div>
        </NativeDialog>
      )}
    </div>
  );
}
