import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AuthComponent from './AuthComponent';
import * as browserDetection from '../utils/browserDetection';
import { signInWithEmailAndPassword, createUserWithEmailAndPassword } from 'firebase/auth';

vi.mock('../firebase-config', () => ({
  auth: { currentUser: null },
  functions: {},
  db: {},
}));

vi.mock('firebase/functions', () => ({
  httpsCallable: vi.fn(() => vi.fn().mockResolvedValue({ data: { sessionId: 'mock-session-123' } })),
}));

vi.mock('firebase/firestore', () => ({
  doc: vi.fn(),
  onSnapshot: vi.fn((ref, cb) => () => {}),
}));

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,mockqr'),
  },
}));

vi.mock('firebase/auth', () => ({
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  sendEmailVerification: vi.fn().mockResolvedValue(),
  sendPasswordResetEmail: vi.fn().mockResolvedValue(),
  signOut: vi.fn().mockResolvedValue(),
}));

describe('AuthComponent Component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(browserDetection, 'isMobileDevice').mockReturnValue(true);
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(true);
  });

  it('renders login form and inputs correctly', () => {
    render(<AuthComponent />);
    expect(screen.getByLabelText(/Email Address/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Password/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign In/i })).toBeInTheDocument();
  });

  it('displays Chrome requirement warning if current desktop browser is not Chrome', () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    vi.spyOn(browserDetection, 'getBrowserName').mockReturnValue('Apple Safari');

    render(<AuthComponent />);

    expect(screen.getByText(/Students: Google Chrome Required/i)).toBeInTheDocument();
    expect(screen.getByText(/You are currently using Apple Safari/i)).toBeInTheDocument();
  });

  it('blocks student login on desktop non-Chrome browser with clear error message', async () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    vi.spyOn(browserDetection, 'getBrowserName').mockReturnValue('Mozilla Firefox');

    render(<AuthComponent />);

    fireEvent.click(screen.getByRole('tab', { name: /Email & Password/i }));

    fireEvent.change(screen.getByLabelText(/Email Address/i), {
      target: { value: 'student1@stu.vtc.edu.hk' }
    });
    fireEvent.change(screen.getByLabelText(/Password/i), {
      target: { value: 'password123' }
    });

    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(screen.getByText(/Google Chrome is strictly required for students/i)).toBeInTheDocument();
    });

    expect(signInWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it('allows student login when using Google Chrome', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    signInWithEmailAndPassword.mockResolvedValueOnce({ user: { uid: 'student1' } });

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), {
      target: { value: 'student1@stu.vtc.edu.hk' }
    });
    fireEvent.change(screen.getByLabelText(/Password/i), {
      target: { value: 'password123' }
    });

    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(signInWithEmailAndPassword).toHaveBeenCalledWith(
        expect.anything(),
        'student1@stu.vtc.edu.hk',
        'password123'
      );
    });
  });

  it('allows teacher login on any browser', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    signInWithEmailAndPassword.mockResolvedValueOnce({ user: { uid: 'teacher1' } });

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), {
      target: { value: 'teacher@vtc.edu.hk' }
    });
    fireEvent.change(screen.getByLabelText(/Password/i), {
      target: { value: 'teacherpass123' }
    });

    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(signInWithEmailAndPassword).toHaveBeenCalledWith(
        expect.anything(),
        'teacher@vtc.edu.hk',
        'teacherpass123'
      );
    });
  });

  it('prevents duplicate submissions and disables buttons while login is in progress', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    let resolveLogin;
    signInWithEmailAndPassword.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLogin = resolve;
    }));

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), {
      target: { value: 'teacher@vtc.edu.hk' }
    });
    fireEvent.change(screen.getByLabelText(/Password/i), {
      target: { value: 'teacherpass123' }
    });

    const submitBtn = screen.getByRole('button', { name: /Sign In/i });
    fireEvent.click(submitBtn);

    // Immediately shows Signing In... and is disabled
    expect(screen.getByRole('button', { name: /Signing In\.\.\./i })).toBeDisabled();
    expect(screen.getByLabelText(/Email Address/i)).toBeDisabled();
    expect(screen.getByLabelText(/Password/i)).toBeDisabled();

    // Spam click the button 3 more times while in-flight
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    // Must have only been called once!
    expect(signInWithEmailAndPassword).toHaveBeenCalledTimes(1);

    // Resolve login
    resolveLogin({ user: { uid: 'teacher1' } });
  });

  it('displays a friendly rate-limit message when auth/too-many-requests occurs', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    const error = new Error('Too many attempts');
    error.code = 'auth/too-many-requests';
    signInWithEmailAndPassword.mockRejectedValueOnce(error);

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), {
      target: { value: 'teacher@vtc.edu.hk' }
    });
    fireEvent.change(screen.getByLabelText(/Password/i), {
      target: { value: 'wrongpass' }
    });

    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(screen.getByText(/temporarily blocked by Firebase for security/i)).toBeInTheDocument();
    });

    // Button should be re-enabled after failure
    expect(screen.getByRole('button', { name: /Sign In/i })).not.toBeDisabled();
  });

  it('validates domain requirements for registration', () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    render(<AuthComponent />);

    // Try registering with non-vtc domain
    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'user@gmail.com' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Register/i }));
    expect(screen.getByText(/Only emails ending with @stu\.vtc\.edu\.hk or @vtc\.edu\.hk are allowed\./i)).toBeInTheDocument();
  });

  it('blocks student registration on desktop non-Chrome browser', () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    vi.spyOn(browserDetection, 'getBrowserName').mockReturnValue('Firefox');
    render(<AuthComponent />);

    fireEvent.click(screen.getByRole('tab', { name: /Email & Password/i }));

    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'student1@stu.vtc.edu.hk' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Register/i }));
    expect(screen.getByText(/Google Chrome is strictly required for students\. Detected: Firefox/i)).toBeInTheDocument();
    expect(createUserWithEmailAndPassword).not.toHaveBeenCalled();
  });

  it('allows student login on mobile device even if browser is not Chrome (e.g. Apple Safari)', async () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(true);
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    vi.spyOn(browserDetection, 'getBrowserName').mockReturnValue('Apple Safari');
    signInWithEmailAndPassword.mockResolvedValueOnce({
      user: { uid: 'student1', emailVerified: true, reload: vi.fn(), getIdTokenResult: vi.fn() }
    });

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), {
      target: { value: 'student1@stu.vtc.edu.hk' }
    });
    fireEvent.change(screen.getByLabelText(/Password/i), {
      target: { value: 'password123' }
    });

    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(signInWithEmailAndPassword).toHaveBeenCalledWith(
        expect.anything(),
        'student1@stu.vtc.edu.hk',
        'password123'
      );
    });
  });

  it('does not display desktop Chrome requirement warning on mobile devices', () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(true);
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    vi.spyOn(browserDetection, 'getBrowserName').mockReturnValue('Apple Safari');

    render(<AuthComponent />);

    expect(screen.queryByText(/Students: Google Chrome Required/i)).not.toBeInTheDocument();
  });

  it('allows registration on Chrome and sends verification email', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    createUserWithEmailAndPassword.mockResolvedValueOnce({
      user: { email: 'student1@stu.vtc.edu.hk' },
    });

    render(<AuthComponent />);
    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'student1@stu.vtc.edu.hk' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Register/i }));

    await waitFor(() => {
      expect(createUserWithEmailAndPassword).toHaveBeenCalled();
      expect(screen.getByText(/Registration successful\. A verification email has been sent/i)).toBeInTheDocument();
    });
  });

  it('handles forgot password workflow', async () => {
    const { sendPasswordResetEmail } = await import('firebase/auth');
    render(<AuthComponent />);

    // Click forgot password without email
    fireEvent.click(screen.getByRole('button', { name: /Forgot Password\?/i }));
    expect(screen.getByText(/Please enter your email address to reset your password\./i)).toBeInTheDocument();

    // With email
    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'teacher@vtc.edu.hk' } });
    fireEvent.click(screen.getByRole('button', { name: /Forgot Password\?/i }));

    await waitFor(() => {
      expect(sendPasswordResetEmail).toHaveBeenCalledWith(expect.anything(), 'teacher@vtc.edu.hk');
      expect(screen.getByText(/Password reset email sent\. Please check your inbox \(and Junk \/ Spam folder\)\./i)).toBeInTheDocument();
    });
  });

  it('handles resend verification email for unverified user prop', async () => {
    const { sendEmailVerification } = await import('firebase/auth');
    const mockUnverified = { email: 'student1@stu.vtc.edu.hk' };

    render(<AuthComponent unverifiedUser={mockUnverified} />);

    const resendBtn = screen.getByRole('button', { name: /Resend Verification Email/i });
    expect(resendBtn).toBeInTheDocument();

    fireEvent.click(resendBtn);
    await waitFor(() => {
      expect(sendEmailVerification).toHaveBeenCalledWith(mockUnverified);
      expect(screen.getByText(/A new verification email has been sent\. Please check your inbox \(and Junk \/ Spam folder\)\./i)).toBeInTheDocument();
    });
  });

  it('displays real-time role preview hint as user types email', () => {
    render(<AuthComponent />);

    const emailInput = screen.getByLabelText(/Email Address/i);

    // Student domain
    fireEvent.change(emailInput, { target: { value: 'student1@stu.vtc.edu.hk' } });
    expect(screen.getByText(/Recognized as Student account/i)).toBeInTheDocument();

    // Teacher domain
    fireEvent.change(emailInput, { target: { value: 'teacher1@vtc.edu.hk' } });
    expect(screen.getByText(/Recognized as Teacher account/i)).toBeInTheDocument();

    // Invalid / foreign domain
    fireEvent.change(emailInput, { target: { value: 'outsider@gmail.com' } });
    expect(screen.getByText(/Domain not recognized/i)).toBeInTheDocument();
  });

  it('allows teacher registration on non-Chrome browser while students are blocked', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(false);
    vi.spyOn(browserDetection, 'getBrowserName').mockReturnValue('Firefox');
    createUserWithEmailAndPassword.mockResolvedValueOnce({
      user: { email: 'teacher1@vtc.edu.hk' },
    });

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'teacher1@vtc.edu.hk' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Register/i }));

    expect(screen.queryByText(/Google Chrome is strictly required for students/i)).not.toBeInTheDocument();
  });

  it('immediately signs out user after registration so unverified session is not left active', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    const mockUser = { email: 'student1@stu.vtc.edu.hk' };
    createUserWithEmailAndPassword.mockResolvedValueOnce({ user: mockUser });
    const { signOut: mockSignOut } = await import('firebase/auth');

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'student1@stu.vtc.edu.hk' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Register/i }));

    await waitFor(() => {
      expect(createUserWithEmailAndPassword).toHaveBeenCalled();
      expect(mockSignOut).toHaveBeenCalled();
      expect(screen.getByText(/Registration successful\. A verification email has been sent/i)).toBeInTheDocument();
    });
  });

  it('handles sign-in for verified user by reloading user and refreshing ID token without hanging', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    const mockReload = vi.fn().mockResolvedValue();
    const mockGetIdTokenResult = vi.fn().mockResolvedValue({ claims: { role: 'student' } });
    const mockUser = {
      uid: 'verified_student_1',
      email: 'student1@stu.vtc.edu.hk',
      emailVerified: true,
      reload: mockReload,
      getIdTokenResult: mockGetIdTokenResult,
    };
    signInWithEmailAndPassword.mockResolvedValueOnce({ user: mockUser });

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'student1@stu.vtc.edu.hk' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(signInWithEmailAndPassword).toHaveBeenCalled();
      expect(mockReload).toHaveBeenCalled();
      expect(mockGetIdTokenResult).toHaveBeenCalledWith(true);
      // Button must NOT remain disabled or hanging
      expect(screen.getByRole('button', { name: /Sign In/i })).not.toBeDisabled();
    });
  });

  it('blocks sign-in and signs out when user email is not yet verified', async () => {
    vi.spyOn(browserDetection, 'isGoogleChrome').mockReturnValue(true);
    const mockReload = vi.fn().mockResolvedValue();
    const mockUser = {
      uid: 'unverified_student_1',
      email: 'student1@stu.vtc.edu.hk',
      emailVerified: false,
      reload: mockReload,
    };
    signInWithEmailAndPassword.mockResolvedValueOnce({ user: mockUser });
    const { signOut: mockSignOut } = await import('firebase/auth');

    render(<AuthComponent />);

    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: 'student1@stu.vtc.edu.hk' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(screen.getByText(/Please verify your email address before logging in/i)).toBeInTheDocument();
      expect(mockSignOut).toHaveBeenCalled();
    });
  });

  it('renders Desktop / Tablet tab navigation (Scan QR Code and Password) when on an iPad / Tablet', () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    vi.spyOn(browserDetection, 'isTabletDevice').mockReturnValue(true);

    render(<AuthComponent />);

    expect(screen.getByRole('tab', { name: /Scan QR Code/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Email & Password/i })).toBeInTheDocument();
  });

  it('initiates QR session and renders rotating countdown in desktop mode', async () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    vi.spyOn(browserDetection, 'isTabletDevice').mockReturnValue(false);

    render(<AuthComponent />);

    await waitFor(() => {
      expect(screen.getByText(/Refreshes in:/i)).toBeInTheDocument();
      expect(screen.getByAltText('Desktop Login QR Code')).toBeInTheDocument();
    });
  });

  it('does not auto-retry initiateDesktopLoginSession in a loop when initiation fails', async () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { httpsCallable } = await import('firebase/functions');
    const failingFn = vi.fn().mockRejectedValue(new Error('Service unavailable'));
    vi.mocked(httpsCallable).mockImplementation(() => failingFn);

    render(<AuthComponent />);

    await waitFor(() => {
      expect(screen.getByText(/Service unavailable/i)).toBeInTheDocument();
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(failingFn).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it('does not auto-reinitialize QR session in a loop once session status becomes expired via claimDesktopLoginToken', async () => {
    vi.spyOn(browserDetection, 'isHandheldPhone').mockReturnValue(false);
    const { httpsCallable } = await import('firebase/functions');
    const initFn = vi.fn().mockResolvedValue({
      data: {
        sessionId: 'sess-exp-1',
        sessionSecret: 'sec-1',
        pollSecret: 'poll-sec-1',
        expiresAtMillis: Date.now() + 60000,
      },
    });
    const claimFn = vi.fn().mockResolvedValue({
      data: { status: 'expired' },
    });
    vi.mocked(httpsCallable).mockImplementation((_fns, name) => {
      if (name === 'claimDesktopLoginToken') return claimFn;
      return initFn;
    });

    render(<AuthComponent />);

    await waitFor(
      () => {
        expect(screen.getByText(/QR Code Expired/i)).toBeInTheDocument();
      },
      { timeout: 4000 }
    );
    expect(claimFn).toHaveBeenCalledWith({ sessionId: 'sess-exp-1', pollSecret: 'poll-sec-1' });
    await new Promise((r) => setTimeout(r, 30));
    expect(initFn).toHaveBeenCalledTimes(1);
  });

  it('hides Register button and displays pre-provisioned account note when VITE_DISABLE_SELF_SIGNUP is true', () => {
    vi.stubEnv('VITE_DISABLE_SELF_SIGNUP', 'true');
    try {
      render(<AuthComponent />);
      expect(screen.queryByRole('button', { name: /Register/i })).not.toBeInTheDocument();
      expect(screen.getByText(/Accounts are pre-provisioned by your instructor/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Sign In/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Forgot Password\?/i })).toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});



