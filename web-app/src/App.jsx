import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { auth, db, appCheck } from './firebase-config';
import { onAuthStateChanged, onIdTokenChanged, signOut } from 'firebase/auth';
import { doc, getDoc, onSnapshot } from "firebase/firestore";
import { BrowserRouter as Router, Routes, Route, Navigate, NavLink, Link, useLocation, useParams } from 'react-router-dom';
import { subscribeDocShared } from './utils/sharedFirestoreListeners';

import ChangePasswordModal from './components/ChangePasswordModal';
import PasskeyPairModal from './components/passkey/PasskeyPairModal';
import UnsupportedBrowserNotice from './components/UnsupportedBrowserNotice';
import { isGoogleChrome, getBrowserName, isMobileDevice, isHandheldPhone } from './utils/browserDetection';
import { deriveRoleFromEmail } from './utils/domainConfig';
import { getAccountDisplayLabel, setPrivacyMode } from './utils/studentDisplayUtils';
import { ACTIVE_SESSION_EVENT, hasActiveClassroomSession } from './utils/clientSessionGuard';
import './App.css';
import hkiitLogo from './assets/HKIIT_logo_RGB_horizontal.jpg';

// Failsafe lazy import: if a dynamic chunk fails to fetch due to a new deployment, auto-reload once
const lazyWithRetry = (componentImport) =>
  lazy(async () => {
    const pageHasBeenForceRefreshed = JSON.parse(
      window.sessionStorage.getItem('page-has-been-force-refreshed') || 'false'
    );

    try {
      const component = await componentImport();
      window.sessionStorage.setItem('page-has-been-force-refreshed', 'false');
      return component;
    } catch (error) {
      if (!pageHasBeenForceRefreshed) {
        window.sessionStorage.setItem('page-has-been-force-refreshed', 'true');
        window.location.reload();
        return { default: () => null };
      }
      throw error;
    }
  });

// Lazy-loaded route components
const AuthComponent = lazyWithRetry(() => import('./components/AuthComponent'));
const TeacherView = lazyWithRetry(() => import('./components/TeacherView'));
const StudentView = lazyWithRetry(() => import('./components/StudentView'));
const ClassManagement = lazyWithRetry(() => import('./components/ClassManagement'));
const PromptManagement = lazyWithRetry(() => import('./components/PromptManagement'));
const ClassView = lazyWithRetry(() => import('./components/ClassView'));
const StudentRecordsView = lazyWithRetry(() => import('./components/StudentRecordsView'));
const PublicLiveView = lazyWithRetry(() => import('./components/public/PublicLiveView'));
const PasskeyPairView = lazyWithRetry(() => import('./components/passkey/PasskeyPairView'));
const PasskeyVerifyView = lazyWithRetry(() => import('./components/passkey/PasskeyVerifyView'));
const LecturePasskeyVerifyView = lazyWithRetry(() => import('./components/passkey/LecturePasskeyVerifyView'));
const PasskeyMobileLoginView = lazyWithRetry(() => import('./components/passkey/PasskeyMobileLoginView'));
const PasskeyEnforcementGate = lazyWithRetry(() => import('./components/passkey/PasskeyEnforcementGate'));
const PresentationView = lazyWithRetry(() => import('./components/PresentationView'));

const App = () => {
  const [user, setUser] = useState(null);
  const [role, setRole] = useState(null);
  const [loading, setLoading] = useState(true);
  const [unsupportedStudentBrowser, setUnsupportedStudentBrowser] = useState(false);
  const [detectedBrowser, setDetectedBrowser] = useState('');
  const [unverifiedUser, setUnverifiedUser] = useState(null);
  const [staleBuildInfo, setStaleBuildInfo] = useState(null);
  const pendingIdleReloadRef = useRef(null);

  // Global remote client refresh: listens to system_config/clientControl.forceReloadBefore
  useEffect(() => {
    const buildTs = typeof __APP_BUILD_TIMESTAMP__ !== 'undefined' ? Number(__APP_BUILD_TIMESTAMP__) : 0;
    if (!buildTs || !db) return;

    const tryAutoReload = (targetTs, reason) => {
      const markerKey = 'client-force-reloaded-for';
      const markerVal = String(targetTs);
      try {
        if (window.sessionStorage.getItem(markerKey) === markerVal) {
          return false;
        }
        window.sessionStorage.setItem(markerKey, markerVal);
      } catch {
        // Ignore sessionStorage errors in restricted contexts
      }
      console.info(`[App] Remote refresh (${reason}) triggered (build ${buildTs} < ${targetTs}). Reloading...`);
      window.location.reload();
      return true;
    };

    const handleSessionChange = (event) => {
      const isNowActive = Boolean(event?.detail?.active);
      if (!isNowActive && pendingIdleReloadRef.current) {
        const targetTs = pendingIdleReloadRef.current;
        pendingIdleReloadRef.current = null;
        tryAutoReload(targetTs, 'idle-after-session');
      }
    };

    window.addEventListener(ACTIVE_SESSION_EVENT, handleSessionChange);

    const controlRef = doc(db, 'system_config', 'clientControl');
    const unsub = onSnapshot(controlRef, (snap) => {
      if (!snap.exists()) {
        pendingIdleReloadRef.current = null;
        setStaleBuildInfo(null);
        return;
      }
      const data = snap.data() || {};
      const forceReloadBefore = Number(data.forceReloadBefore || 0);
      if (!forceReloadBefore || buildTs >= forceReloadBefore) {
        pendingIdleReloadRef.current = null;
        setStaleBuildInfo(null);
        return;
      }

      const mode = ['prompt', 'force_idle', 'force_now'].includes(data.mode) ? data.mode : 'prompt';
      const customMessage = typeof data.message === 'string' ? data.message.trim() : '';

      const alreadyReloadedThisTab = (() => {
        try {
          return window.sessionStorage.getItem('client-force-reloaded-for') === String(forceReloadBefore);
        } catch {
          return false;
        }
      })();

      if (mode === 'force_now') {
        pendingIdleReloadRef.current = null;
        if (tryAutoReload(forceReloadBefore, 'force_now')) return;
        if (alreadyReloadedThisTab) {
          setStaleBuildInfo(null);
          return;
        }
      } else if (mode === 'force_idle') {
        if (!hasActiveClassroomSession()) {
          pendingIdleReloadRef.current = null;
          if (tryAutoReload(forceReloadBefore, 'force_idle')) return;
          if (alreadyReloadedThisTab) {
            setStaleBuildInfo(null);
            return;
          }
        } else {
          pendingIdleReloadRef.current = forceReloadBefore;
        }
      } else {
        pendingIdleReloadRef.current = null;
      }

      setStaleBuildInfo({
        forceReloadBefore,
        mode,
        message: customMessage,
        waitingForIdle: mode === 'force_idle' && hasActiveClassroomSession(),
      });
    }, (err) => {
      console.debug('[App] clientControl listener note:', err?.message || err);
    });

    return () => {
      unsub();
      window.removeEventListener(ACTIVE_SESSION_EVENT, handleSessionChange);
    };
  }, []);

  useEffect(() => {
    const authObserver = onIdTokenChanged || onAuthStateChanged;
    const unsubscribe = authObserver(auth, async (currentUser) => {
      if (currentUser && currentUser.emailVerified) {
        setUnverifiedUser(null);
        let idTokenResult = await currentUser.getIdTokenResult();
        if (!idTokenResult.claims.role) {
          idTokenResult = await currentUser.getIdTokenResult(true);
        }
        const resolvedRole = idTokenResult.claims.role || deriveRoleFromEmail(currentUser.email) || 'student';

        // Enforce Google Chrome strictly for desktop students; allow standard mobile browsers for mobile student companion
        if (resolvedRole === 'student' && !isGoogleChrome() && !isMobileDevice()) {
          const browserName = getBrowserName();
          console.warn(`[BrowserEnforcement] Desktop student account ${currentUser.email} attempted login on non-Chrome browser (${browserName}). Forcing logout.`);
          setDetectedBrowser(browserName);
          setUnsupportedStudentBrowser(true);
          try {
            await signOut(auth);
          } catch (err) {
            console.error('Error signing out non-Chrome student:', err);
          }
          setUser(null);
          setRole(null);
          setLoading(false);
          return;
        }

        setUser(currentUser);
        setRole(resolvedRole);
      } else {
        if (currentUser && !currentUser.emailVerified) {
          setUnverifiedUser(currentUser);
        } else {
          setUnverifiedUser(null);
        }
        setUser(null);
        setRole(null);
      }
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  const handleLogout = () => {
    setPrivacyMode(true);
    return signOut(auth);
  };

  if (loading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh', flexDirection: 'column', gap: '1rem', color: '#64748b' }}>
        <div style={{ width: '40px', height: '40px', border: '3px solid #e2e8f0', borderTopColor: '#4f46e5', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        <span>Loading workspace...</span>
      </div>
    );
  }

  if (unsupportedStudentBrowser) {
    return (
      <UnsupportedBrowserNotice
        detectedBrowser={detectedBrowser}
        onBackToLogin={() => setUnsupportedStudentBrowser(false)}
      />
    );
  }

  return (
    <Router>
      {staleBuildInfo && (
        <div
          role="status"
          style={{
            background: '#1e40af',
            color: '#ffffff',
            padding: '8px 16px',
            fontSize: '0.85rem',
            fontWeight: 600,
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <span>
            🔄 {staleBuildInfo.message || 'A new version of Classroom Assistant is available.'}
            {staleBuildInfo.waitingForIdle ? ' (Will auto-refresh after your active session ends)' : ''}
          </span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              background: '#ffffff',
              color: '#1e40af',
              border: 'none',
              borderRadius: '6px',
              padding: '4px 10px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Refresh Now
          </button>
          <button
            type="button"
            onClick={() => setStaleBuildInfo(null)}
            style={{
              background: 'transparent',
              color: '#dbeafe',
              border: '1px solid rgba(255,255,255,0.4)',
              borderRadius: '6px',
              padding: '4px 10px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Later
          </button>
        </div>
      )}
      <AppShell
        user={user}
        role={role}
        handleLogout={handleLogout}
        unverifiedUser={unverifiedUser}
        setUnsupportedStudentBrowser={setUnsupportedStudentBrowser}
        setUser={setUser}
        setRole={setRole}
      />
    </Router>
  );
};

const StudentPreviewPage = ({ user }) => {
  const { classId } = useParams();
  const [previewMode, setPreviewMode] = useState('desktop');

  return (
    <div className="student-preview-page-container" style={{ minHeight: '100vh', background: '#f8fafc' }}>
      <StudentView
        user={user}
        previewClassId={classId}
        isPreviewMode={true}
        forceViewMode={previewMode}
        onViewModeToggle={() => setPreviewMode((m) => (m === 'desktop' ? 'mobile' : 'desktop'))}
      />
    </div>
  );
};

const AppShell = ({
  user,
  role,
  handleLogout,
  unverifiedUser,
  setUnsupportedStudentBrowser,
  setUser,
  setRole
}) => {
  const location = useLocation();
  const [studentViewMode, setStudentViewMode] = useState(() => {
    // Physical handheld phones must always use the mobile student companion
    if (isHandheldPhone()) return 'mobile';
    try {
      const stored = localStorage.getItem('student_view_mode');
      if (stored === 'mobile' || stored === 'desktop') return stored;
    } catch {}
    return isMobileDevice() ? 'mobile' : 'desktop';
  });

  const isStudentMobileActive = Boolean(
    user &&
    role === 'student' &&
    location.pathname === '/student' &&
    studentViewMode === 'mobile'
  );

  const isPublicLiveActive = location.pathname.startsWith('/live/');
  const isPasskeyRoute = location.pathname.startsWith('/pair-phone') ||
    location.pathname.startsWith('/verify-passkey') ||
    location.pathname.startsWith('/lecture-verify') ||
    location.pathname.startsWith('/mobile-login');
  const isStudentPreviewRoute = location.pathname.startsWith('/preview/student/');
  const isMinimalView = isStudentMobileActive || isPublicLiveActive || isPasskeyRoute || isStudentPreviewRoute;

  return (
    <div className={`app-container ${isStudentMobileActive ? 'in-student-mobile-view' : ''} ${isPublicLiveActive ? 'in-public-live-view' : ''} ${isPasskeyRoute ? 'in-passkey-view' : ''} ${isStudentPreviewRoute ? 'in-student-preview-view' : ''}`}>
      {user && !isMinimalView && <MainHeader onLogout={handleLogout} user={user} role={role} />}
      <main className="main-content">
        <Suspense fallback={
          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '60vh', flexDirection: 'column', gap: '0.75rem', color: '#64748b' }}>
            <div style={{ width: '32px', height: '32px', border: '3px solid #e2e8f0', borderTopColor: '#4f46e5', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
            <span style={{ fontSize: '0.9rem' }}>Loading view...</span>
          </div>
        }>
          <Routes>
            <Route path="/login" element={!user ? <AuthComponent unverifiedUser={unverifiedUser} /> : <Navigate to={`/${role || 'student'}`} replace />} />
            <Route path="/teacher" element={user && role === 'teacher' ? <TeacherView user={user} /> : <Navigate to="/login" />} />
            <Route
              path="/student"
              element={
                user && role === 'student' ? (
                  (isGoogleChrome() || isMobileDevice()) ? (
                    <PasskeyEnforcementGate user={user} role={role}>
                      <StudentView
                        user={user}
                        onViewModeChange={setStudentViewMode}
                      />
                    </PasskeyEnforcementGate>
                  ) : (
                    <UnsupportedBrowserNotice
                      onBackToLogin={() => {
                        signOut(auth);
                        setUser(null);
                        setRole(null);
                      }}
                    />
                  )
                ) : (
                  <Navigate to="/login" />
                )
              }
            />
            <Route
              path="/student/records"
              element={
                user && role === 'student' ? (
                  <PasskeyEnforcementGate user={user} role={role}>
                    <StudentRecordsView user={user} />
                  </PasskeyEnforcementGate>
                ) : (
                  <Navigate to="/login" />
                )
              }
            />
            <Route path="/class-management" element={user && role === 'teacher' ? <ClassManagement user={user} /> : <Navigate to="/login" />} />
            <Route path="/mailbox" element={<Navigate to="/teacher" replace />} />
            <Route path="/mailbox/*" element={<Navigate to="/teacher" replace />} />
            <Route path="/manage-prompts" element={user && role === 'teacher' ? <PromptManagement /> : <Navigate to="/login" />} />
            <Route path="/presentation" element={<PresentationView />} />
            <Route path="/class/:classId" element={user && role === 'teacher' ? <ClassView user={user} /> : <Navigate to="/login" />} />
            <Route path="/preview/student/:classId" element={user && role === 'teacher' ? <StudentPreviewPage user={user} /> : <Navigate to="/login" />} />
            <Route path="/live/:classId" element={<PublicLiveView />} />
            <Route path="/pair-phone" element={<PasskeyPairView />} />
            <Route path="/verify-passkey" element={<PasskeyVerifyView />} />
            <Route path="/lecture-verify" element={<LecturePasskeyVerifyView />} />
            <Route path="/mobile-login" element={<PasskeyMobileLoginView />} />
            <Route path="*" element={<Navigate to="/login" />} />
          </Routes>
        </Suspense>
      </main>
      {!isMinimalView && (
        <footer className="app-footer">
          <p>
            Made with ❤️ by{' '}
            <a
              href="https://www.vtc.edu.hk/admission/en/programme/it114115-higher-diploma-in-cloud-and-data-centre-administration/"
              target="_blank"
              rel="noopener noreferrer"
              className="footer-link"
            >
              Higher Diploma in Cloud and Data Centre Administration
            </a>
          </p>
        </footer>
      )}
    </div>
  );
};

const MainHeader = ({ onLogout, user, role }) => {
  const location = useLocation();
  const [className, setClassName] = useState('');
  const [showProfileMenu, setShowProfileMenu] = useState(false);
  const [showChangePwdModal, setShowChangePwdModal] = useState(false);
  const [showPasskeyModal, setShowPasskeyModal] = useState(false);
  const [pairedDevice, setPairedDevice] = useState(null);
  const menuRef = useRef(null);
  const isClassPage = location.pathname.startsWith('/class/');

  useEffect(() => {
    if (!user?.uid) return;
    const unsub = subscribeDocShared(
      db,
      ['studentPasskeys', user.uid],
      (snap) => {
        try {
          if (snap && typeof snap.exists === 'function' && snap.exists()) {
            const data = typeof snap.data === 'function' ? snap.data() : snap;
            if (data?.credentialID || data?.deviceModel) {
              setPairedDevice(data.deviceModel || 'Mobile Device');
            } else {
              setPairedDevice(null);
            }
          } else {
            setPairedDevice(null);
          }
        } catch {
          setPairedDevice(null);
        }
      },
      (err) => console.error('[MainHeader] Passkey listener error:', err),
      () => doc(db, 'studentPasskeys', user.uid)
    );
    return () => unsub();
  }, [user?.uid]);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setShowProfileMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    let classId = null;
    if (isClassPage) {
      const pathParts = location.pathname.split('/');
      if (pathParts.length > 2) {
        classId = pathParts[2];
      }
    }

    if (classId) {
      const classRef = role === 'teacher'
        ? doc(db, "classes", classId)
        : doc(db, "classes", classId, "studentConfig", "public");
      getDoc(classRef).then(docSnap => {
        if (docSnap.exists()) {
          setClassName(docSnap.data().name || classId);
        } else {
          setClassName(classId);
        }
      }).catch(() => setClassName(classId));
    }
  }, [location.pathname, isClassPage, role]);



  return (
    <>
      <header className="main-header">
        <div className="header-left">
          <Link to={role === 'teacher' ? '/teacher' : '/student'} className="brand-link">
            <img src={hkiitLogo} alt="HKIIT Logo" className="header-logo-img" />
            <div className="header-title-wrapper">
              <span className="header-title">Google AI Classroom</span>
              <span className="header-subtitle">Intelligent Teaching Assistant</span>
            </div>
          </Link>
        </div>

        {role === 'teacher' && (
          <nav className="teacher-main-nav">
            <NavLink to="/teacher" end>
              <span>📊 Dashboard</span>
            </NavLink>
            <NavLink to="/manage-prompts">
              <span>💡 AI Prompts</span>
            </NavLink>
          </nav>
        )}

        {role === 'student' && (
          <nav className="student-main-nav">
            <NavLink to="/student" end>
              <span>🎥 Live Session</span>
            </NavLink>
            <NavLink to="/student/records">
              <span>📋 My Records</span>
            </NavLink>
          </nav>
        )}

        <div className="header-right" ref={menuRef}>
          <button
            type="button"
            className="user-profile-trigger"
            onClick={() => setShowProfileMenu(!showProfileMenu)}
            aria-expanded={showProfileMenu}
            aria-haspopup="menu"
            title="Account Menu"
          >
            <div className="user-badge">
              <span className="user-email-text">{getAccountDisplayLabel(user, role)}</span>
              <span className="user-role-pill">{role}</span>
            </div>
            <span className={`dropdown-arrow ${showProfileMenu ? 'open' : ''}`} aria-hidden="true">▾</span>
          </button>

          {showProfileMenu && (
            <div className="user-profile-menu" role="menu">
              <div className="profile-menu-header">
                <span className="profile-menu-email">{getAccountDisplayLabel(user, role)}</span>
                <span className="profile-menu-role">{role === 'teacher' ? '👨‍🏫 Teacher' : '🧑‍🎓 Student'}</span>
              </div>
              <div className="profile-menu-divider" />
              <button 
                type="button"
                className="profile-menu-item"
                onClick={() => {
                  setShowProfileMenu(false);
                  setShowPasskeyModal(true);
                }}
              >
                <span className="menu-item-icon">📱</span>
                <span>{pairedDevice ? `Passkey Phone (${pairedDevice})` : 'Pair Phone (Passkey)'}</span>
              </button>
              <div className="profile-menu-divider" />
              <button 
                type="button"
                className="profile-menu-item"
                onClick={() => {
                  setShowProfileMenu(false);
                  setShowChangePwdModal(true);
                }}
              >
                <span className="menu-item-icon">🔑</span>
                <span>Change Password</span>
              </button>
              <div className="profile-menu-divider" />
              <button 
                type="button"
                className="profile-menu-item profile-menu-logout"
                onClick={() => {
                  setShowProfileMenu(false);
                  onLogout();
                }}
              >
                <span className="menu-item-icon">🚪</span>
                <span>Sign Out</span>
              </button>
            </div>
          )}
        </div>
      </header>

      <ChangePasswordModal 
        show={showChangePwdModal} 
        onClose={() => setShowChangePwdModal(false)} 
      />

      {showPasskeyModal && (
        <PasskeyPairModal 
          show={showPasskeyModal} 
          onClose={() => setShowPasskeyModal(false)} 
          user={user}
          role={role}
        />
      )}

      {/* Dynamic Context Breadcrumb for subpages */}
      {role === 'teacher' && location.pathname !== '/teacher' && (
        <div className="breadcrumb-bar">
          <Link to="/teacher">Dashboard</Link>
          <span className="breadcrumb-separator">/</span>
          {isClassPage ? (
            <>
              <span className="breadcrumb-current">Class: {className || 'Loading...'}</span>
            </>
          ) : location.pathname.startsWith('/class-management') ? (
            <span className="breadcrumb-current">Class Management</span>
          ) : location.pathname.startsWith('/manage-prompts') ? (
            <span className="breadcrumb-current">Prompt Management</span>
          ) : location.pathname.startsWith('/presentation') ? (
            <span className="breadcrumb-current">Presentation Deck</span>
          ) : null}
        </div>
      )}
    </>
  );
};

export default App;

