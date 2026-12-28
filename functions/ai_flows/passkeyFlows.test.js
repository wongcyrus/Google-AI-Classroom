import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  mockDocSet,
  mockDocUpdate,
  mockDocDelete,
  mockDocGet,
  mockCollectionGet,
  mockCollectionAdd,
  mockFirestore,
  mockCreateCustomToken,
  mockGetUser,
  mockGetUserByEmail,
} = vi.hoisted(() => {
  const mockDocSet = vi.fn().mockResolvedValue(true);
  const mockDocUpdate = vi.fn().mockResolvedValue(true);
  const mockDocDelete = vi.fn().mockResolvedValue(true);
  const mockDocGet = vi.fn();
  const mockCollectionGet = vi.fn();
  const mockCollectionAdd = vi.fn().mockResolvedValue({ id: 'audit_log_1' });
  const mockCreateCustomToken = vi.fn().mockResolvedValue('mock-custom-token-student-123');
  const mockGetUser = vi.fn().mockResolvedValue({
    uid: 'student_1',
    email: 's1@stu.vtc.edu.hk',
    emailVerified: true,
    disabled: false,
    customClaims: { role: 'student' },
  });
  const mockGetUserByEmail = vi.fn().mockResolvedValue({ uid: 'auth-user-id' });

  const mockCollection = {
    doc: vi.fn((id = 'generated_doc_id') => ({
      id: id || 'generated_doc_id',
      set: mockDocSet,
      update: mockDocUpdate,
      delete: mockDocDelete,
      get: () => mockDocGet(id || 'generated_doc_id'),
    })),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    get: () => mockCollectionGet(),
    add: mockCollectionAdd,
  };

  const mockFirestore = {
    doc: vi.fn((path) => ({
      id: (path || '').split('/').pop() || 'generated_doc_id',
      get: () => mockDocGet(path),
      set: mockDocSet,
      update: mockDocUpdate,
      delete: mockDocDelete,
    })),
    collection: vi.fn(() => mockCollection),
    runTransaction: vi.fn(async (cb) => {
      const tx = {
        get: vi.fn((ref) => ref.get()),
        set: vi.fn((ref, data, opts) => (opts !== undefined ? ref.set(data, opts) : ref.set(data))),
        update: vi.fn((ref, data) => ref.update(data)),
        delete: vi.fn((ref) => ref.delete?.()),
      };
      return cb(tx);
    }),
  };

  return {
    mockDocSet,
    mockDocUpdate,
    mockDocDelete,
    mockDocGet,
    mockCollectionGet,
    mockCollectionAdd,
    mockFirestore,
    mockCreateCustomToken,
    mockGetUser,
    mockGetUserByEmail,
  };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: vi.fn(() => mockFirestore),
  FieldValue: {
    serverTimestamp: vi.fn(() => 'SERVER_TIMESTAMP'),
    delete: vi.fn(() => 'FIELD_DELETED'),
    increment: vi.fn((n) => n),
    arrayUnion: vi.fn((...args) => ({ _method: 'arrayUnion', elements: args })),
    arrayRemove: vi.fn((...args) => ({ _method: 'arrayRemove', elements: args })),
  },
}));

vi.mock('firebase-admin/auth', () => ({
  getAuth: vi.fn(() => ({
    createCustomToken: mockCreateCustomToken,
    getUser: mockGetUser,
    getUserByEmail: mockGetUserByEmail,
  })),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: vi.fn().mockResolvedValue({
    challenge: 'mock-reg-challenge',
    rp: { name: 'Gemini AI Classroom Assistant', id: 'it114115-2627.web.app' },
    user: { id: 'student-123' },
  }),
  verifyRegistrationResponse: vi.fn().mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: {
        id: 'hardware-cred-abc',
        publicKey: new Uint8Array([1, 2, 3, 4]),
        counter: 0,
        transports: ['internal'],
      },
    },
  }),
  generateAuthenticationOptions: vi.fn().mockResolvedValue({
    challenge: 'mock-auth-challenge',
    rpId: 'it114115-2627.web.app',
    allowCredentials: [{ id: 'hardware-cred-abc' }],
  }),
  verifyAuthenticationResponse: vi.fn().mockResolvedValue({
    verified: true,
    authenticationInfo: {
      newCounter: 1,
    },
  }),
}));

import {
  handleRequestPasskeyPairingToken,
  handleGetPasskeyRegistrationOptions,
  handleVerifyPasskeyRegistration,
  handleGetPasskeyAuthOptions,
  handleVerifyPasskeyAuth,
  handleClaimInPersonAttendance,
  handleVerifyInPersonAttendanceOverride,
  handleGetStudentPasskeyStatus,
  handleResetStudentPasskey,
  handleInitiateDesktopLoginSession,
  handleGetDesktopLoginPasskeyOptions,
  handleVerifyDesktopLoginPasskey,
  handleClaimDesktopLoginToken,
  computeDesktopQrToken,
  isValidDesktopQrToken,
  DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_MS,
  handleRequestTeacherPasskeyBypass,
  handleApproveTeacherPasskeyBypass,
  handleVerifyTeacherPasskeyBypassPin,
  handleCreateLectureBingoSession,
  handleGetLecturePasskeyAuthOptions,
  handleVerifyLecturePasskeyAuth,
  computeLectureQrToken,
  isValidLectureQrToken,
  LECTURE_QR_ROTATION_INTERVAL_MS,
  resolveRpId,
  handleToggleStudentPasskeyExemption,
} from './passkeyFlows.js';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

describe('WebAuthn Passkey Flows Backend', () => {
  const prevGcloudProject = process.env.GCLOUD_PROJECT;

  beforeEach(() => {
    process.env.GCLOUD_PROJECT = 'it114115-2627';
    vi.clearAllMocks();
    mockDocGet.mockReset();
    mockCollectionGet.mockReset();
    mockDocGet.mockResolvedValue({ exists: false, data: () => ({}) });
    mockCollectionGet.mockResolvedValue({ empty: true, docs: [] });
    mockGetUser.mockResolvedValue({
      uid: 'student_1',
      email: 's1@stu.vtc.edu.hk',
      emailVerified: true,
      disabled: false,
      customClaims: { role: 'student' },
    });
  });

  afterEach(() => {
    if (prevGcloudProject === undefined) delete process.env.GCLOUD_PROJECT;
    else process.env.GCLOUD_PROJECT = prevGcloudProject;
  });

  describe('resolveRpId', () => {
    it('returns clientRpId if allowed for current project or configured via CUSTOM_DOMAINS env', () => {
      expect(resolveRpId('localhost')).toBe('localhost');
      expect(resolveRpId('it114115-2627.web.app')).toBe('it114115-2627.web.app');

      const prevCustom = process.env.CUSTOM_DOMAINS;
      process.env.CUSTOM_DOMAINS = 'custom.example.edu,www.custom.example.edu';
      expect(resolveRpId('custom.example.edu')).toBe('custom.example.edu');
      expect(resolveRpId('www.custom.example.edu')).toBe('custom.example.edu');
      if (prevCustom === undefined) delete process.env.CUSTOM_DOMAINS;
      else process.env.CUSTOM_DOMAINS = prevCustom;
    });

    it('rejects unlisted/phishing RP IDs (fail closed) and resolves current project default when omitted', () => {
      expect(() => resolveRpId('unknown-phishing-domain.com')).toThrow('Unauthorized RP ID');
      expect(() => resolveRpId('it114115-dev-2026.web.app')).toThrow('Unauthorized RP ID');
      expect(resolveRpId(null)).toBe('it114115-2627.web.app');
    });
  });

  describe('handleRequestPasskeyPairingToken', () => {
    it('creates temporary pairing token in Firestore for authenticated student', async () => {
      const res = await handleRequestPasskeyPairingToken({
        studentUid: 'student_1',
        studentEmail: 's1@stu.vtc.edu.hk',
        classId: 'class_101',
        role: 'student',
      });

      expect(res.tokenId).toBeDefined();
      expect(res.expiresAtMillis).toBeGreaterThan(Date.now());
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          classId: 'class_101',
          role: 'student',
          used: false,
        })
      );
    });

    it('creates temporary pairing token with teacher role for teacher account', async () => {
      const res = await handleRequestPasskeyPairingToken({
        studentUid: 'teacher_1',
        studentEmail: 'cywong@vtc.edu.hk',
        classId: null,
        role: 'teacher',
      });

      expect(res.tokenId).toBeDefined();
      expect(res.role).toBe('teacher');
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'teacher_1',
          studentEmail: 'cywong@vtc.edu.hk',
          role: 'teacher',
          used: false,
        })
      );
    });

    it('rejects pairing token request when authoritative role claim is missing', async () => {
      await expect(
        handleRequestPasskeyPairingToken({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          classId: 'class_101',
        })
      ).rejects.toThrow('Account role claim is missing or revoked.');
    });

    it('throws unauthenticated error when studentUid is missing', async () => {
      await expect(handleRequestPasskeyPairingToken({}))
        .rejects.toThrow('User must be authenticated');
    });
  });

  describe('handleGetPasskeyRegistrationOptions', () => {
    it('retrieves valid WebAuthn options and attaches challenge to pairing token', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          expiresAtMillis: Date.now() + 600000,
          used: false,
        }),
      });

      const options = await handleGetPasskeyRegistrationOptions({
        pairingToken: 'valid-token-123',
        clientRpId: 'localhost',
      });

      expect(options.challenge).toBe('mock-reg-challenge');
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          currentChallenge: 'mock-reg-challenge',
        })
      );
    });

    it('throws if token does not exist', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(handleGetPasskeyRegistrationOptions({ pairingToken: 'missing' }))
        .rejects.toThrow('Invalid pairing token');
    });

    it('throws if token has already been used', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ used: true, expiresAtMillis: Date.now() + 600000 }),
      });
      await expect(handleGetPasskeyRegistrationOptions({ pairingToken: 'used-token' }))
        .rejects.toThrow('already been used');
    });
  });

  describe('handleVerifyPasskeyRegistration & 1-Phone = 1-Student Hardware Lock', () => {
    it('successfully registers hardware passkey and marks token as used', async () => {
      const tokenDocSnap = {
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          currentChallenge: 'mock-reg-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: Date.now() + 600000,
          used: false,
        }),
      };
      mockDocGet
        .mockResolvedValueOnce(tokenDocSnap) // initial token read
        .mockResolvedValueOnce({ exists: false }) // tx: existing own passkey check
        .mockResolvedValueOnce(tokenDocSnap); // tx: fresh token check

      // No collision in studentPasskeys
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

      const result = await handleVerifyPasskeyRegistration({
        pairingToken: 'token-123',
        attestationResponse: { id: 'hardware-cred-abc', response: {} },
        clientRpId: 'it114115-2627.web.app',
        deviceModel: 'iPhone 15 Pro',
        deviceFingerprint: 'mdev_iphone15pro_s1',
      });

      expect(result.verified).toBe(true);
      expect(result.studentUid).toBe('student_1');
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'student_1',
          credentialID: 'hardware-cred-abc',
          counter: 0,
          deviceModel: 'iPhone 15 Pro',
          deviceFingerprint: 'mdev_iphone15pro_s1',
        })
      );
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ used: true })
      );
    });

    it('BLOCKS registration when deviceFingerprint is already bound to another student', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_2',
          studentEmail: 's2@stu.vtc.edu.hk',
          currentChallenge: 'mock-reg-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: Date.now() + 600000,
          used: false,
        }),
      });

      // Existing deviceFingerprint query matches student_1
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [{ id: 'student_1', data: () => ({ studentEmail: 's1@stu.vtc.edu.hk' }) }],
      });

      await expect(
        handleVerifyPasskeyRegistration({
          pairingToken: 'token-456',
          attestationResponse: { id: 'hardware-cred-xyz', response: {} },
          deviceModel: 'iPhone 15 Pro',
          deviceFingerprint: 'mdev_phone_student1',
        })
      ).rejects.toThrow('Hardware Lock: This physical phone is already bound to another student account');
    });

    it('ALLOWS multi-role device sharing when incoming user is a teacher or whitelisted', async () => {
      const tokenDocSnap = {
        exists: true,
        data: () => ({
          studentUid: 'teacher_cywong',
          studentEmail: 'cywong@vtc.edu.hk',
          role: 'teacher',
          currentChallenge: 'mock-reg-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: Date.now() + 600000,
          used: false,
        }),
      };
      mockGetUser.mockResolvedValueOnce({
        uid: 'teacher_cywong',
        email: 'cywong@vtc.edu.hk',
        emailVerified: true,
        disabled: false,
        customClaims: { role: 'teacher' },
      });
      mockDocGet
        .mockResolvedValueOnce(tokenDocSnap)
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce(tokenDocSnap);

      // 1. Existing deviceFingerprint query matches student account t-cywong@stu.vtc.edu.hk
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [{ id: 'student_cywong', data: () => ({ studentEmail: 't-cywong@stu.vtc.edu.hk', role: 'student' }) }],
      });

      // 2. credentialID query: empty (unique new credential)
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

      const res = await handleVerifyPasskeyRegistration({
        pairingToken: 'token-teacher-multi',
        attestationResponse: { id: 'hardware-cred-teacher-new', response: {} },
        deviceModel: 'iPhone 16 Pro',
        deviceFingerprint: 'mdev_phone_shared_cywong',
      });

      expect(res.verified).toBe(true);
      expect(res.studentUid).toBe('teacher_cywong');
      expect(res.role).toBe('teacher');
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'teacher_cywong',
          studentEmail: 'cywong@vtc.edu.hk',
          role: 'teacher',
          deviceFingerprint: 'mdev_phone_shared_cywong',
        })
      );
    });

    it('allows registration when deviceFingerprint belongs to the same student or is new', async () => {
      const tokenDocSnap = {
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          currentChallenge: 'mock-reg-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: Date.now() + 600000,
          used: false,
        }),
      };
      mockDocGet
        .mockResolvedValueOnce(tokenDocSnap)
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce(tokenDocSnap);

      // 1. deviceFingerprint query: empty (unbound)
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });
      // 2. credentialID query: empty (unbound)
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

      const res = await handleVerifyPasskeyRegistration({
        pairingToken: 'token-789',
        attestationResponse: { id: 'hardware-cred-new', response: {} },
        deviceModel: 'Pixel 9',
        deviceFingerprint: 'mdev_phone_pixel',
      });

      expect(res.verified).toBe(true);
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'student_1',
          deviceFingerprint: 'mdev_phone_pixel',
        })
      );
    });

    it('generates registration options with direct auth user session when pairingToken is omitted', async () => {
      const res = await handleGetPasskeyRegistrationOptions({
        auth: { uid: 'auth_student_99', token: { email: 'student99@stu.vtc.edu.hk', role: 'student', email_verified: true } },
        clientRpId: 'localhost',
      });

      expect(res).toBeDefined();
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'auth_student_99',
          studentEmail: 'student99@stu.vtc.edu.hk',
          role: 'student',
        })
      );
    });

    it('verifies passkey registration with direct auth user session and creates studentPasskeys record', async () => {
      const challengeSnap = {
        exists: true,
        data: () => ({
          studentUid: 'auth_student_99',
          studentEmail: 'student99@stu.vtc.edu.hk',
          role: 'student',
          currentChallenge: 'mock-reg-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: Date.now() + 600000,
        }),
      };
      // 1. Challenge doc exists, 2. tx existing passkey check, 3. tx fresh challenge check
      mockDocGet
        .mockResolvedValueOnce(challengeSnap)
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce(challengeSnap);

      // 2. deviceFingerprint query: empty (unbound)
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });
      // 3. credentialID query: empty (unbound)
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

      const res = await handleVerifyPasskeyRegistration({
        attestationResponse: { id: 'hardware-cred-direct-auth', response: {} },
        deviceModel: 'Samsung Galaxy S24',
        deviceFingerprint: 'mdev_samsung_s24',
        auth: { uid: 'auth_student_99', token: { email: 'student99@stu.vtc.edu.hk', role: 'student', email_verified: true } },
      });

      expect(res.verified).toBe(true);
      expect(res.studentUid).toBe('auth_student_99');
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'auth_student_99',
          studentEmail: 'student99@stu.vtc.edu.hk',
          credentialID: 'hardware-cred-abc',
          deviceFingerprint: 'mdev_samsung_s24',
        })
      );
    });

    it('blocks silent overwrite when student already has a paired passkey', async () => {
      const tokenDocSnap = {
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          currentChallenge: 'mock-reg-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: Date.now() + 600000,
          used: false,
        }),
      };
      mockDocGet
        .mockResolvedValueOnce(tokenDocSnap)
        .mockResolvedValueOnce({ exists: true, data: () => ({ credentialID: 'old-cred' }) });
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

      await expect(
        handleVerifyPasskeyRegistration({
          pairingToken: 'token-overwrite',
          attestationResponse: { id: 'new-cred', response: {} },
          clientRpId: 'it114115-2627.web.app',
          deviceFingerprint: 'mdev_phone_student1',
        })
      ).rejects.toThrow(/already paired/);
    });
  });

  describe('handleGetPasskeyAuthOptions', () => {
    it('returns WebAuthn authentication options for pending bingo check with masked email', async () => {
      // 1. Bingo doc
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          studentEmail: 's1@stu.vtc.edu.hk',
          result: 'pending',
          timeLimitSeconds: 15,
          expiresAtMillis: Date.now() + 15000,
        }),
      });

      // 2. Passkey doc
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          credentialID: 'hardware-cred-abc',
          transports: ['internal'],
          deviceModel: 'iPhone 15 Pro',
        }),
      });

      const res = await handleGetPasskeyAuthOptions({
        classId: 'class_1',
        bingoId: 'bingo_123',
        clientRpId: 'localhost',
      });

      expect(res.options.challenge).toBe('mock-auth-challenge');
      expect(res.studentEmail).toBe('s1***@stu.vtc.edu.hk');
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyChallenge: 'mock-auth-challenge',
        })
      );
    });

    it('returns error if student has not paired phone yet', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ studentUid: 'unpaired_student', result: 'pending' }),
      });
      mockDocGet.mockResolvedValueOnce({ exists: false });

      const res = await handleGetPasskeyAuthOptions({
        classId: 'class_1',
        bingoId: 'bingo_unpaired',
      });

      expect(res.error).toBe('no_passkey');
    });
  });

  describe('handleVerifyPasskeyAuth', () => {
    it('verifies biometric passkey and records passed result with latency in seconds', async () => {
      // 1. Bingo doc
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
          passkeyChallenge: 'mock-auth-challenge',
          passkeyRpIdUsed: 'it114115-2627.web.app',
          issuedAtMillis: Date.now() - 2500,
        }),
      });

      // 2. Passkey doc
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          credentialID: 'hardware-cred-abc',
          credentialPublicKey: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64'),
          deviceFingerprint: 'mdev_phone_student1',
          counter: 0,
        }),
      });

      // 3. Transaction re-read of bingo doc
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
          passkeyChallenge: 'mock-auth-challenge',
          passkeyRpIdUsed: 'it114115-2627.web.app',
          issuedAtMillis: Date.now() - 2500,
        }),
      });

      const result = await handleVerifyPasskeyAuth({
        classId: 'class_1',
        bingoId: 'bingo_123',
        assertionResponse: { id: 'hardware-cred-abc', response: {} },
        deviceFingerprint: 'mdev_phone_student1',
        timeToCompleteMillis: 2100,
      });

      expect(result.verified).toBe(true);
      // Server-side response time derived from issuedAtMillis (ignores untrusted client timeToCompleteMillis)
      expect(result.responseTimeSec).toBeGreaterThanOrEqual(2.4);
      expect(result.responseTimeSec).toBeLessThanOrEqual(3.5);
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          result: 'passed',
          status: 'completed',
          passkeyVerified: true,
          inPersonVerified: false,
          responseTimeSec: result.responseTimeSec,
        })
      );
    });

    it('rejects assertion when credential ID does not match student registered credential', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
          passkeyChallenge: 'mock-auth-challenge',
          passkeyRpIdUsed: 'it114115-2627.web.app',
        }),
      });

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          credentialID: 'hardware-cred-abc',
          deviceFingerprint: 'mdev_phone_student1',
        }),
      });

      await expect(
        handleVerifyPasskeyAuth({
          classId: 'class_1',
          bingoId: 'bingo_123',
          assertionResponse: { id: 'different-impostor-cred', response: {} },
          deviceFingerprint: 'mdev_phone_student1',
        })
      ).rejects.toThrow('Credential mismatch');
    });

    it('rejects assertion when deviceFingerprint is missing (fail closed)', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
          passkeyChallenge: 'mock-auth-challenge',
          passkeyRpIdUsed: 'it114115-2627.web.app',
        }),
      });

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          credentialID: 'hardware-cred-abc',
          deviceFingerprint: 'mdev_phone_original',
        }),
      });

      await expect(
        handleVerifyPasskeyAuth({
          classId: 'class_1',
          bingoId: 'bingo_123',
          assertionResponse: { id: 'hardware-cred-abc', response: {} },
        })
      ).rejects.toThrow('A valid mobile device fingerprint is required');
    });

    it('rejects assertion when deviceFingerprint does not match registered mobile phone', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
          passkeyChallenge: 'mock-auth-challenge',
          passkeyRpIdUsed: 'it114115-2627.web.app',
        }),
      });

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          credentialID: 'hardware-cred-abc',
          deviceFingerprint: 'mdev_phone_original',
        }),
      });

      await expect(
        handleVerifyPasskeyAuth({
          classId: 'class_1',
          bingoId: 'bingo_123',
          assertionResponse: { id: 'hardware-cred-abc', response: {} },
          deviceFingerprint: 'mdev_phone_imposter',
        })
      ).rejects.toThrow('Device Mismatch: Attendance must be verified using your registered mobile phone.');
    });
  });

  describe('In-Person Backup Flow', () => {
    it('handleClaimInPersonAttendance flags the record for in-person verification', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
        }),
      });

      const res = await handleClaimInPersonAttendance({
        classId: 'class_1',
        bingoId: 'bingo_123',
        studentUid: 'student_1',
      });

      expect(res.success).toBe(true);
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          inPersonClaim: true,
        })
      );
    });

    it('handleClaimInPersonAttendance throws when missing arguments', async () => {
      await expect(handleClaimInPersonAttendance({})).rejects.toThrow('Missing classId, bingoId, or studentUid.');
    });

    it('handleClaimInPersonAttendance throws when bingo record not found', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(
        handleClaimInPersonAttendance({ classId: 'c1', bingoId: 'b_none', studentUid: 's1' })
      ).rejects.toThrow('Bingo record not found.');
    });

    it('handleClaimInPersonAttendance throws when studentUid does not match record', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ studentUid: 'other_student', result: 'pending' }),
      });
      await expect(
        handleClaimInPersonAttendance({ classId: 'c1', bingoId: 'b1', studentUid: 's1' })
      ).rejects.toThrow('Cannot claim in-person verification for another student.');
    });

    it('handleClaimInPersonAttendance returns early if record already passed', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ studentUid: 's1', result: 'passed' }),
      });
      const res = await handleClaimInPersonAttendance({ classId: 'c1', bingoId: 'b1', studentUid: 's1' });
      expect(res.success).toBe(true);
      expect(res.message).toBe('Already passed.');
    });

    it('handleClaimInPersonAttendance catches student property update errors', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ studentUid: 's1', result: 'pending' }),
      });
      mockDocUpdate.mockImplementationOnce(() => Promise.resolve()); // bingoRef update
      mockDocUpdate.mockImplementationOnce(() => Promise.reject(new Error('Property write failed'))); // studentProperties update

      const res = await handleClaimInPersonAttendance({ classId: 'c1', bingoId: 'b1', studentUid: 's1' });
      expect(res.success).toBe(true);
    });

    it('handleVerifyInPersonAttendanceOverride allows teacher to manually approve attendance', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'student_1',
          result: 'pending',
        }),
      });

      const res = await handleVerifyInPersonAttendanceOverride({
        classId: 'class_1',
        bingoId: 'bingo_123',
        studentUid: 'student_1',
        teacherUid: 'teacher_999',
        teacherEmail: 'prof@vtc.edu.hk',
      });

      expect(res.success).toBe(true);
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          result: 'passed',
          inPersonVerified: true,
          passkeyVerified: false,
          verifiedByTeacherEmail: 'prof@vtc.edu.hk',
        })
      );
    });

    it('handleVerifyInPersonAttendanceOverride throws when missing arguments', async () => {
      await expect(handleVerifyInPersonAttendanceOverride({})).rejects.toThrow('Missing classId, bingoId, or studentUid.');
    });

    it('handleVerifyInPersonAttendanceOverride throws when bingo record not found', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(
        handleVerifyInPersonAttendanceOverride({ classId: 'c1', bingoId: 'b_none', studentUid: 's1' })
      ).rejects.toThrow('Bingo record not found.');
    });

    it('handleVerifyInPersonAttendanceOverride catches student properties update errors', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ studentUid: 'student_1', result: 'pending' }),
      });
      mockDocUpdate.mockImplementationOnce(() => Promise.resolve()); // bingoRef
      mockDocUpdate.mockImplementationOnce(() => Promise.reject(new Error('Subcollection fail'))); // studentProps

      const res = await handleVerifyInPersonAttendanceOverride({
        classId: 'class_1',
        bingoId: 'bingo_123',
        studentUid: 'student_1',
      });
      expect(res.success).toBe(true);
    });
  });

  describe('handleGetStudentPasskeyStatus', () => {
    it('throws error when studentUid is missing', async () => {
      await expect(handleGetStudentPasskeyStatus({})).rejects.toThrow('Missing studentUid.');
    });

    it('returns isPaired true when student passkey exists', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          deviceModel: 'iPhone 15 Pro',
          registeredAt: '2026-09-26T00:00:00Z',
        }),
      });

      const res = await handleGetStudentPasskeyStatus({ studentUid: 'student_1' });
      expect(res.isPaired).toBe(true);
      expect(res.deviceModel).toBe('iPhone 15 Pro');
    });

    it('returns isPaired false when passkey does not exist', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      const res = await handleGetStudentPasskeyStatus({ studentUid: 'new_student' });
      expect(res.isPaired).toBe(false);
      expect(res.isExempt).toBe(false);
    });

    it('returns isExempt true from owner studentProfiles flag or server-side loginPolicy fallback', async () => {
      mockDocGet
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce({ exists: true, data: () => ({ passkeyPermanentExempt: true }) });
      const profileRes = await handleGetStudentPasskeyStatus({ studentUid: 'exempt_uid_1' });
      expect(profileRes.isPaired).toBe(false);
      expect(profileRes.isExempt).toBe(true);

      mockDocGet
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce({
          exists: true,
          data: () => ({
            passwordWhitelist: ['legacy_exempt@stu.vtc.edu.hk'],
            passwordWhitelistUids: [],
          }),
        });
      const policyRes = await handleGetStudentPasskeyStatus({
        studentUid: 'legacy_uid',
        studentEmail: 'legacy_exempt@stu.vtc.edu.hk',
      });
      expect(policyRes.isExempt).toBe(true);
    });
  });

  describe('handleResetStudentPasskey', () => {
    it('successfully unlinks passkey, records audit log, and updates studentProperties', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          credentialID: 'hardware-cred-old-phone',
          deviceModel: 'iPhone 13 mini',
          studentUid: 'student_1',
        }),
      });

      const res = await handleResetStudentPasskey({
        studentUid: 'student_1',
        classId: 'class_1',
        teacherUid: 'teacher_999',
        teacherEmail: 'teacher@vtc.edu.hk',
        reason: 'Student replaced phone with iPhone 16',
      });

      expect(res.success).toBe(true);
      expect(res.previousDeviceModel).toBe('iPhone 13 mini');
      expect(mockDocDelete).toHaveBeenCalled();
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'student_1',
          action: 'RESET_PASSKEY_PHONE_REPLACEMENT',
          teacherEmail: 'teacher@vtc.edu.hk',
          previousCredentialID: 'hardware-cred-old-phone',
        })
      );
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyStatus: 'unpaired',
        })
      );
    });

    it('handles gracefully when student had no existing passkey document', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });

      const res = await handleResetStudentPasskey({
        studentUid: 'student_2',
        classId: 'class_1',
        teacherUid: 'teacher_999',
        teacherEmail: 'teacher@vtc.edu.hk',
      });

      expect(res.success).toBe(true);
      expect(res.previousDeviceModel).toBeNull();
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          studentUid: 'student_2',
          action: 'RESET_PASSKEY_PHONE_REPLACEMENT',
        })
      );
    });

    it('throws invalid-argument when studentUid is missing', async () => {
      await expect(
        handleResetStudentPasskey({ studentUid: null, studentEmail: null })
      ).rejects.toThrow('Missing studentUid or studentEmail.');
    });

    it('looks up studentUid by studentEmail when studentUid is not provided', async () => {
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: 'looked_up_uid_1',
            data: () => ({
              studentEmail: 'student_lookup@vtc.edu.hk',
              deviceModel: 'Pixel 8',
              credentialID: 'cred_pixel_8',
            }),
          },
        ],
      });

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentEmail: 'student_lookup@vtc.edu.hk',
          deviceModel: 'Pixel 8',
          credentialID: 'cred_pixel_8',
        }),
      });

      const res = await handleResetStudentPasskey({
        studentUid: null,
        studentEmail: 'STUDENT_LOOKUP@VTC.EDU.HK',
        classId: 'class_1',
        teacherEmail: 'teacher@vtc.edu.hk',
      });

      expect(res.success).toBe(true);
      expect(res.previousDeviceModel).toBe('Pixel 8');
      expect(mockDocDelete).toHaveBeenCalled();
    });

    it('catches and logs student properties update errors without failing the reset', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentEmail: 'student_prop_err@vtc.edu.hk',
          deviceModel: 'Samsung S24',
        }),
      });

      mockDocUpdate.mockRejectedValueOnce(new Error('Permission denied on subcollection'));

      const res = await handleResetStudentPasskey({
        studentUid: 'student_s24',
        classId: 'class_1',
        teacherEmail: 'teacher@vtc.edu.hk',
      });

      expect(res.success).toBe(true);
      expect(res.previousDeviceModel).toBe('Samsung S24');
    });
  });

  describe('computeDesktopQrToken & isValidDesktopQrToken', () => {
    const secret = 'test-desktop-secret-key-12345';
    const intervalMs = DEFAULT_DESKTOP_QR_ROTATION_INTERVAL_MS;

    it('generates consistent 16-character hex tokens for the same interval', () => {
      const token1 = computeDesktopQrToken(secret, 100);
      const token2 = computeDesktopQrToken(secret, 100);
      expect(token1).toHaveLength(16);
      expect(token1).toBe(token2);
    });

    it('generates different tokens for different intervals', () => {
      const token1 = computeDesktopQrToken(secret, 100);
      const token2 = computeDesktopQrToken(secret, 101);
      expect(token1).not.toBe(token2);
    });

    it('validates current interval token and grace interval (1 interval back)', () => {
      const now = 1700000000000;
      const currentInterval = Math.floor(now / intervalMs);
      const currentToken = computeDesktopQrToken(secret, currentInterval);
      const graceToken1 = computeDesktopQrToken(secret, currentInterval - 1);
      const expiredToken = computeDesktopQrToken(secret, currentInterval - 2);

      expect(isValidDesktopQrToken(secret, currentToken, now)).toBe(true);
      expect(isValidDesktopQrToken(secret, graceToken1, now)).toBe(true);
      expect(isValidDesktopQrToken(secret, expiredToken, now)).toBe(false);
    });

    it('returns false for invalid arguments', () => {
      expect(isValidDesktopQrToken('', 'abcdef1234567890')).toBe(false);
      expect(isValidDesktopQrToken('secret', '')).toBe(false);
      expect(isValidDesktopQrToken('secret', 'too-short')).toBe(false);
    });
  });

  describe('handleInitiateDesktopLoginSession', () => {
    it('creates an ephemeral 90s login session with secret and returns QR URL', async () => {
      const res = await handleInitiateDesktopLoginSession({ clientRpId: 'localhost' });

      expect(res.sessionId).toBeDefined();
      expect(res.sessionSecret).toBeDefined();
      expect(res.rotationIntervalSeconds).toBe(15);
      expect(res.expiresAtMillis).toBeGreaterThan(Date.now());
      expect(res.qrUrl).toBe(`/mobile-login?session=${res.sessionId}`);
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: res.sessionId,
          sessionSecret: res.sessionSecret,
          rotationIntervalSeconds: 15,
          status: 'pending',
          rpId: 'localhost',
        })
      );
    });
  });

  describe('handleGetDesktopLoginPasskeyOptions', () => {
    it('throws error if sessionId is missing', async () => {
      await expect(handleGetDesktopLoginPasskeyOptions({})).rejects.toThrow('Missing sessionId.');
    });

    it('throws error if session not found', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(handleGetDesktopLoginPasskeyOptions({ sessionId: 'unknown_session' })).rejects.toThrow('Login session not found or expired.');
    });

    it('throws error if session is not pending', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'authorized', expiresAtMillis: Date.now() + 60000 }),
      });
      await expect(handleGetDesktopLoginPasskeyOptions({ sessionId: 'session_auth' })).rejects.toThrow('Session is authorized.');
    });

    it('throws error and marks session expired if TTL passed', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'pending', expiresAtMillis: Date.now() - 5000 }),
      });
      await expect(handleGetDesktopLoginPasskeyOptions({ sessionId: 'expired_session' })).rejects.toThrow('Login session expired.');
      expect(mockDocUpdate).toHaveBeenCalledWith({ status: 'expired' });
    });

    it('throws error if rotating token is missing or invalid when session has sessionSecret', async () => {
      const secret = 'desktop-secret-abc';
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: Date.now() + 60000,
        }),
      });

      await expect(
        handleGetDesktopLoginPasskeyOptions({ sessionId: 'session_with_secret', token: 'invalid_token_12' })
      ).rejects.toThrow('Expired or invalid QR code. Please scan the current live QR code displayed on the lab desktop screen.');
    });

    it('returns WebAuthn authentication options when rotating token is valid', async () => {
      const secret = 'desktop-secret-abc';
      const now = Date.now();
      const currentInterval = Math.floor(now / (15 * 1000));
      const validToken = computeDesktopQrToken(secret, currentInterval);

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: now + 60000,
          rpId: 'localhost',
        }),
      });

      const res = await handleGetDesktopLoginPasskeyOptions({ sessionId: 'valid_session', token: validToken });
      expect(res.options).toBeDefined();
      expect(res.sessionId).toBe('valid_session');
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          challenge: 'mock-auth-challenge',
          tokenUsed: validToken,
        })
      );
    });
  });

  describe('handleVerifyDesktopLoginPasskey', () => {
    it('throws error if sessionId or assertion is missing', async () => {
      await expect(handleVerifyDesktopLoginPasskey({})).rejects.toThrow('Missing sessionId or authenticationResponse.');
    });

    it('throws error if token is missing or expired during verification (no tokenUsed fallback)', async () => {
      const secret = 'desktop-secret-abc';
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: Date.now() + 60000,
          challenge: 'mock-auth-challenge',
          tokenUsed: 'expired_tok_1234',
        }),
      });

      await expect(
        handleVerifyDesktopLoginPasskey({
          sessionId: 'session_1',
          authenticationResponse: { id: 'some_cred' },
        })
      ).rejects.toThrow('The scanned login QR token is missing or expired.');
    });

    it('throws error if sessionSecret is missing (fail closed)', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          expiresAtMillis: Date.now() + 60000,
          challenge: 'mock-auth-challenge',
        }),
      });

      await expect(
        handleVerifyDesktopLoginPasskey({
          sessionId: 'session_no_secret',
          token: '1234567890abcdef',
          authenticationResponse: { id: 'some_cred' },
        })
      ).rejects.toThrow('Login session is missing required security secret.');
    });

    it('throws error if no student passkey matches device credential ID', async () => {
      const secret = 'desktop-secret-abc';
      const now = Date.now();
      const validToken = computeDesktopQrToken(secret, Math.floor(now / (15 * 1000)));
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: now + 60000,
          challenge: 'mock-auth-challenge',
          rpIdUsed: 'it114115-2627.web.app',
        }),
      });

      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

      await expect(
        handleVerifyDesktopLoginPasskey({
          sessionId: 'session_1',
          token: validToken,
          authenticationResponse: { id: 'unregistered_cred' },
          deviceFingerprint: 'mdev_phone_unreg1',
        })
      ).rejects.toThrow('No passkey found matching this mobile device.');
    });

    it('authenticates student, updates counter, authorizes session without storing customToken, and allows one-time claimDesktopLoginToken', async () => {
      const secret = 'desktop-secret-abc';
      const now = Date.now();
      const currentInterval = Math.floor(now / (15 * 1000));
      const validToken = computeDesktopQrToken(secret, currentInterval);
      const pendingSessionSnap = {
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: now + 60000,
          challenge: 'mock-auth-challenge',
          tokenUsed: validToken,
          rpIdUsed: 'it114115-2627.web.app',
        }),
      };

      mockDocGet
        .mockResolvedValueOnce(pendingSessionSnap)
        .mockResolvedValueOnce(pendingSessionSnap);

      mockGetUser.mockResolvedValueOnce({
        uid: 'student_alex',
        email: 'alex@stu.vtc.edu.hk',
        emailVerified: true,
        disabled: false,
        customClaims: { role: 'student' },
      });

      const mockPasskeyDocRef = { update: vi.fn().mockResolvedValue(true) };
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: 'student_alex',
            ref: mockPasskeyDocRef,
            data: () => ({
              role: 'student',
              studentEmail: 'alex@stu.vtc.edu.hk',
              credentialID: 'hardware-cred-abc',
              credentialPublicKey: Buffer.from([1, 2, 3, 4]).toString('base64'),
              deviceFingerprint: 'mdev_alex_iphone15',
              counter: 0,
              deviceModel: 'iPhone 15 Pro',
            }),
          },
        ],
      });

      const res = await handleVerifyDesktopLoginPasskey({
        sessionId: 'session_1',
        token: validToken,
        authenticationResponse: { id: 'hardware-cred-abc' },
        deviceFingerprint: 'mdev_alex_iphone15',
      });

      expect(res.verified).toBe(true);
      expect(res.studentUid).toBe('student_alex');
      expect(res.studentEmail).toBe('alex@stu.vtc.edu.hk');
      expect(res.role).toBe('student');
      // Custom token is NOT minted or persisted into Firestore during verifyDesktopLoginPasskey
      expect(mockCreateCustomToken).not.toHaveBeenCalled();
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'authorized',
          studentUid: 'student_alex',
          role: 'student',
        })
      );
      const authUpdate = mockDocUpdate.mock.calls.find(([p]) => p?.status === 'authorized')?.[0];
      expect(authUpdate?.customToken).toBeUndefined();
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'DESKTOP_LOGIN_VIA_MOBILE_QR',
          role: 'student',
          studentUid: 'student_alex',
        })
      );

      // Now verify one-time claimDesktopLoginToken exchange with pollSecret
      const cryptoMod = await import('crypto');
      const pollSecret = 'desktop-poll-secret-123';
      const pollSecretHash = cryptoMod.default.createHash('sha256').update(pollSecret).digest('hex');

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'authorized',
          pollSecretHash,
          expiresAtMillis: now + 60000,
          studentUid: 'student_alex',
          studentEmail: 'alex@stu.vtc.edu.hk',
          role: 'student',
        }),
      });
      mockGetUser.mockResolvedValueOnce({
        uid: 'student_alex',
        email: 'alex@stu.vtc.edu.hk',
        emailVerified: true,
        disabled: false,
        customClaims: { role: 'student' },
      });

      const claimRes = await handleClaimDesktopLoginToken({ sessionId: 'session_1', pollSecret });
      expect(claimRes.status).toBe('authorized');
      expect(claimRes.customToken).toBe('mock-custom-token-student-123');
      expect(mockCreateCustomToken).toHaveBeenCalledWith('student_alex', { role: 'student' });

      // Invalid pollSecret is rejected
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'authorized',
          pollSecretHash,
          expiresAtMillis: now + 60000,
          studentUid: 'student_alex',
        }),
      });
      await expect(
        handleClaimDesktopLoginToken({ sessionId: 'session_1', pollSecret: 'wrong-secret' })
      ).rejects.toThrow(/Invalid login session secret/);
    });

    it('authenticates teacher passkey and authorizes session with authoritative teacher claim', async () => {
      const secret = 'desktop-secret-teacher';
      const now = Date.now();
      const currentInterval = Math.floor(now / (15 * 1000));
      const validToken = computeDesktopQrToken(secret, currentInterval);
      const pendingTeacherSnap = {
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: now + 60000,
          challenge: 'mock-auth-challenge',
          tokenUsed: validToken,
          rpIdUsed: 'it114115-2627.web.app',
        }),
      };

      mockDocGet
        .mockResolvedValueOnce(pendingTeacherSnap)
        .mockResolvedValueOnce(pendingTeacherSnap);

      mockGetUser.mockResolvedValueOnce({
        uid: 'teacher_1',
        email: 'teacher@vtc.edu.hk',
        emailVerified: true,
        disabled: false,
        customClaims: { role: 'teacher' },
      });

      const mockPasskeyDocRef = { update: vi.fn().mockResolvedValue(true) };
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: 'teacher_1',
            ref: mockPasskeyDocRef,
            data: () => ({
              studentEmail: 'teacher@vtc.edu.hk',
              role: 'teacher',
              credentialID: 'hardware-cred-teacher',
              credentialPublicKey: Buffer.from([1, 2, 3, 4]).toString('base64'),
              deviceFingerprint: 'mdev_teacher_iphone16',
              counter: 2,
              deviceModel: 'iPhone 16 Pro',
            }),
          },
        ],
      });

      const res = await handleVerifyDesktopLoginPasskey({
        sessionId: 'session_teacher',
        token: validToken,
        authenticationResponse: { id: 'hardware-cred-teacher' },
        deviceFingerprint: 'mdev_teacher_iphone16',
      });

      expect(res.verified).toBe(true);
      expect(res.studentUid).toBe('teacher_1');
      expect(res.studentEmail).toBe('teacher@vtc.edu.hk');
      expect(res.role).toBe('teacher');
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'authorized',
          studentUid: 'teacher_1',
          role: 'teacher',
        })
      );
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'TEACHER_DESKTOP_LOGIN_VIA_MOBILE_QR',
          role: 'teacher',
          studentUid: 'teacher_1',
        })
      );
    });

    it('throws error when deviceFingerprint does not match the bound passkey device', async () => {
      const secret = 'desktop-secret-mismatch';
      const now = Date.now();
      const validToken = computeDesktopQrToken(secret, Math.floor(now / (15 * 1000)));
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          challenge: 'mock-login-challenge',
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: now + 60000,
        }),
      });

      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: 'student_1',
            data: () => ({
              credentialID: 'hardware-cred-abc',
              credentialPublicKey: Buffer.from('mock-public-key').toString('base64'),
              studentEmail: 's1@stu.vtc.edu.hk',
              deviceModel: 'iPhone 15 Pro',
              deviceFingerprint: 'mdev_phone_original',
            }),
          },
        ],
      });

      await expect(
        handleVerifyDesktopLoginPasskey({
          sessionId: 'session_1',
          token: validToken,
          authenticationResponse: { id: 'hardware-cred-abc' },
          deviceFingerprint: 'mdev_phone_different',
        })
      ).rejects.toThrow('Device Mismatch: This passkey was registered on a different physical smartphone.');
    });

    it('throws error when login session is not found', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(
        handleVerifyDesktopLoginPasskey({ sessionId: 's_none', authenticationResponse: { id: 'c1' } })
      ).rejects.toThrow('Login session not found.');
    });

    it('throws error when login session is not pending', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'authorized' }),
      });
      await expect(
        handleVerifyDesktopLoginPasskey({ sessionId: 's_done', authenticationResponse: { id: 'c1' } })
      ).rejects.toThrow('Login session is already authorized.');
    });

    it('throws error when login session has expired', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ status: 'pending', expiresAtMillis: Date.now() - 5000 }),
      });
      await expect(
        handleVerifyDesktopLoginPasskey({ sessionId: 's_exp', authenticationResponse: { id: 'c1' } })
      ).rejects.toThrow('Login session expired.');
    });

    it('throws error when login session lacks challenge', async () => {
      const secret = 'desktop-secret-nochal';
      const now = Date.now();
      const validToken = computeDesktopQrToken(secret, Math.floor(now / (15 * 1000)));
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: now + 60000,
          challenge: null,
        }),
      });
      await expect(
        handleVerifyDesktopLoginPasskey({ sessionId: 's_no_chal', token: validToken, authenticationResponse: { id: 'c1' } })
      ).rejects.toThrow('Missing challenge in login session.');
    });

    it('throws error when authentication response lacks credential id', async () => {
      const secret = 'desktop-secret-nocred';
      const now = Date.now();
      const validToken = computeDesktopQrToken(secret, Math.floor(now / (15 * 1000)));
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          expiresAtMillis: now + 60000,
          challenge: 'chal',
        }),
      });
      await expect(
        handleVerifyDesktopLoginPasskey({ sessionId: 's1', token: validToken, authenticationResponse: {} })
      ).rejects.toThrow('Missing credential ID in authentication response.');
    });

    it('throws error when WebAuthn verification fails or is unverified', async () => {
      const secret = 'desktop-secret-fail';
      const now = Date.now();
      const validToken = computeDesktopQrToken(secret, Math.floor(now / (15 * 1000)));
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'pending',
          sessionSecret: secret,
          rotationIntervalSeconds: 15,
          rpIdUsed: 'it114115-2627.web.app',
          expiresAtMillis: now + 60000,
          challenge: 'chal',
        }),
      });
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [{
          id: 's1',
          data: () => ({
            credentialID: 'cred_fail',
            credentialPublicKey: Buffer.from('pk').toString('base64'),
            deviceFingerprint: 'mdev_phone_fail1',
          }),
        }],
      });

      verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false });

      await expect(
        handleVerifyDesktopLoginPasskey({
          sessionId: 's1',
          token: validToken,
          authenticationResponse: { id: 'cred_fail' },
          deviceFingerprint: 'mdev_phone_fail1',
        })
      ).rejects.toThrow('Passkey biometric verification failed.');
    });
  });

  describe('handleRequestTeacherPasskeyBypass', () => {
    it('throws error if classId is missing', async () => {
      await expect(
        handleRequestTeacherPasskeyBypass({ studentUid: 'alex', reason: 'dead battery' })
      ).rejects.toThrow('Missing classId.');
    });

    it('creates a bypass request and audit log', async () => {
      const res = await handleRequestTeacherPasskeyBypass({
        classId: 'class_it101',
        studentUid: 'alex',
        studentEmail: 'alex@vtc.edu.hk',
        deskNumber: 'Desk #14',
        reason: 'Battery Depleted',
      });

      expect(res.success).toBe(true);
      expect(res.requestId).toBeDefined();
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          classId: 'class_it101',
          studentUid: 'alex',
          deskNumber: 'Desk #14',
          reason: 'Battery Depleted',
          status: 'pending',
        })
      );
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'BYPASS_REQUEST_CREATED',
          studentUid: 'alex',
        })
      );
    });
  });

  describe('handleApproveTeacherPasskeyBypass', () => {
    it('throws error if classId is missing', async () => {
      await expect(
        handleApproveTeacherPasskeyBypass({ studentUid: 'alex' })
      ).rejects.toThrow('Missing classId.');
    });

    it('approves bypass and writes lesson passkeyBypass property with audit log', async () => {
      mockDocGet
        .mockResolvedValueOnce({
          exists: true,
          data: () => ({
            studentUid: 'alex',
            studentEmail: 'alex@vtc.edu.hk',
            reason: 'Battery Depleted',
            deskNumber: 'Desk #14',
          }),
        })
        .mockResolvedValueOnce({
          exists: true,
          data: () => ({
            students: { alex: 'alex@vtc.edu.hk' },
          }),
        });

      const res = await handleApproveTeacherPasskeyBypass({
        requestId: 'req_123',
        classId: 'class_it101',
        studentUid: 'alex',
        teacherUid: 'teacher_1',
        teacherEmail: 'teacher@vtc.edu.hk',
        bypassDurationMinutes: 180,
        approved: true,
      });

      expect(res.success).toBe(true);
      expect(res.approved).toBe(true);
      expect(res.expiresAtMillis).toBeGreaterThan(Date.now());
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyBypass: expect.objectContaining({
            active: true,
            grantedBy: 'teacher@vtc.edu.hk',
            reason: 'Battery Depleted',
            scope: 'current_lesson',
          }),
        }),
        { merge: true }
      );
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'TEACHER_BYPASS_GRANTED',
          studentUid: 'alex',
        })
      );
    });

    it('records rejection when approved is false', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentUid: 'alex',
          studentEmail: 'alex@vtc.edu.hk',
          reason: 'Broken phone',
        }),
      });

      const res = await handleApproveTeacherPasskeyBypass({
        requestId: 'req_rej',
        classId: 'class_it101',
        studentUid: 'alex',
        teacherEmail: 'teacher@vtc.edu.hk',
        approved: false,
      });

      expect(res.success).toBe(true);
      expect(res.approved).toBe(false);
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'TEACHER_BYPASS_REJECTED',
          studentUid: 'alex',
        })
      );
    });

    it('dismisses bypass request cleanly when action is dismiss', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          studentEmail: 'unknown@vtc.edu.hk',
          reason: 'Test claim',
        }),
      });

      const res = await handleApproveTeacherPasskeyBypass({
        requestId: 'req_dismiss',
        classId: 'class_it101',
        teacherEmail: 'teacher@vtc.edu.hk',
        action: 'dismiss',
      });

      expect(res.success).toBe(true);
      expect(res.dismissed).toBe(true);
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'dismissed',
        })
      );
    });

    it('gracefully handles rejection when targetUid cannot be resolved', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({
          reason: 'Unknown student',
        }),
      });

      const res = await handleApproveTeacherPasskeyBypass({
        requestId: 'req_rej_unknown',
        classId: 'class_it101',
        teacherEmail: 'teacher@vtc.edu.hk',
        approved: false,
      });

      expect(res.success).toBe(true);
      expect(res.approved).toBe(false);
      expect(mockDocUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'rejected',
        })
      );
    });

    it('resolves studentUid from class doc students map when student has no passkey doc', async () => {
      mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });
      mockDocGet.mockImplementation((path) => {
        if (path === 'classes/class_it101') {
          return Promise.resolve({
            exists: true,
            data: () => ({
              students: {
                student_from_class_roster: 'deadphone@vtc.edu.hk',
              },
            }),
          });
        }
        return Promise.resolve({ exists: false });
      });

      const res = await handleApproveTeacherPasskeyBypass({
        classId: 'class_it101',
        studentEmail: 'deadphone@vtc.edu.hk',
        teacherEmail: 'teacher@vtc.edu.hk',
        bypassDurationMinutes: 120,
        approved: true,
      });

      expect(res.success).toBe(true);
      expect(res.approved).toBe(true);
      expect(res.studentUid).toBe('student_from_class_roster');
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyBypass: expect.objectContaining({
            active: true,
            grantedBy: 'teacher@vtc.edu.hk',
          }),
        }),
        { merge: true }
      );
    });

    it('rejects bypass approval when student is not enrolled in class roster (no global Auth fallback)', async () => {
      mockDocGet.mockImplementation((path) => {
        if (path === 'classes/class_it101') {
          return Promise.resolve({
            exists: true,
            data: () => ({ students: {} }),
          });
        }
        return Promise.resolve({ exists: false });
      });

      await expect(
        handleApproveTeacherPasskeyBypass({
          classId: 'class_it101',
          studentEmail: 'authonly@vtc.edu.hk',
          teacherEmail: 'teacher@vtc.edu.hk',
          bypassDurationMinutes: 60,
          approved: true,
        })
      ).rejects.toThrow('Target student is not enrolled in this class.');
    });
  });

  describe('handleVerifyTeacherPasskeyBypassPin', () => {
    it('throws error if required arguments are missing', async () => {
      await expect(
        handleVerifyTeacherPasskeyBypassPin({ classId: 'c1', studentUid: 's1' })
      ).rejects.toThrow('Missing classId, studentUid, or pin.');
    });

    it('throws error if class is not found', async () => {
      mockDocGet.mockResolvedValueOnce({ exists: false });
      await expect(
        handleVerifyTeacherPasskeyBypassPin({ classId: 'c_none', studentUid: 's1', pin: '123456' })
      ).rejects.toThrow('Class not found.');
    });

    it('throws error if pin does not match teacher emergency pin', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ teacherBypassPin: '654321' }),
      });
      await expect(
        handleVerifyTeacherPasskeyBypassPin({ classId: 'c1', studentUid: 's1', pin: '111111' })
      ).rejects.toThrow('Invalid teacher emergency PIN.');
    });

    it('grants temporary lesson bypass when PIN matches', async () => {
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ teacherBypassPin: '889900' }),
      });

      const res = await handleVerifyTeacherPasskeyBypassPin({
        classId: 'c1',
        studentUid: 'alex',
        pin: '889900',
        reason: 'Aisle bypass',
        deskNumber: 'Desk 12',
      });

      expect(res.success).toBe(true);
      expect(res.expiresAtMillis).toBeGreaterThan(Date.now());
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyBypass: expect.objectContaining({
            active: true,
            grantedBy: 'Teacher Emergency PIN',
            deskNumber: 'Desk 12',
          }),
        }),
        { merge: true }
      );
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'TEACHER_BYPASS_PIN_VERIFIED',
          studentUid: 'alex',
        })
      );
    });
  });

  describe('Lecture Dynamic Rotating QR Code Passkey Bingo', () => {
    describe('computeLectureQrToken & isValidLectureQrToken', () => {
      it('generates consistent 16-char hex tokens for same interval', () => {
        const secret = 'test-secret-1234567890';
        const token1 = computeLectureQrToken(secret, 100);
        const token2 = computeLectureQrToken(secret, 100);
        const tokenDiff = computeLectureQrToken(secret, 101);

        expect(token1).toBe(token2);
        expect(token1.length).toBe(16);
        expect(token1).not.toBe(tokenDiff);
      });

      it('validates current and grace interval tokens', () => {
        const secret = 'test-secret-abcdef';
        const now = 1000000;
        const currentInterval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);

        const currentToken = computeLectureQrToken(secret, currentInterval);
        const graceToken1 = computeLectureQrToken(secret, currentInterval - 1);
        const graceToken2 = computeLectureQrToken(secret, currentInterval - 2);
        const expiredToken = computeLectureQrToken(secret, currentInterval - 3);

        expect(isValidLectureQrToken(secret, currentToken, now)).toBe(true);
        expect(isValidLectureQrToken(secret, graceToken1, now)).toBe(true);
        expect(isValidLectureQrToken(secret, graceToken2, now)).toBe(true);
        expect(isValidLectureQrToken(secret, expiredToken, now)).toBe(false);
      });

      it('returns false for invalid arguments', () => {
        expect(isValidLectureQrToken('', 'abcdef1234567890')).toBe(false);
        expect(isValidLectureQrToken('secret', '')).toBe(false);
        expect(isValidLectureQrToken('secret', 'too-short')).toBe(false);
      });
    });

    describe('handleCreateLectureBingoSession', () => {
      it('creates an active lecture bingo session document', async () => {
        mockDocGet.mockResolvedValueOnce({ exists: true, data: () => ({ name: 'Cloud Computing' }) });

        const res = await handleCreateLectureBingoSession({
          classId: 'class_it101',
          timeLimitSeconds: 90,
          teacherUid: 'teacher_t1',
        });

        expect(res.bingoId).toBeDefined();
        expect(res.sessionSecret).toBeDefined();
        expect(res.initialToken).toBeDefined();
        expect(res.timeLimitSeconds).toBe(90);
        expect(res.expiresAtMillis).toBeGreaterThan(Date.now());

        expect(mockDocSet).toHaveBeenCalledWith(
          expect.objectContaining({
            questionSource: 'lecture_passkey_qr',
            triggerType: 'teacher_lecture_qr',
            status: 'active',
            timeLimitSeconds: 90,
          })
        );
      });

      it('throws error if class is not found', async () => {
        mockDocGet.mockResolvedValueOnce({ exists: false });
        await expect(
          handleCreateLectureBingoSession({ classId: 'c_none' })
        ).rejects.toThrow('Class not found.');
      });
    });

    describe('handleGetLecturePasskeyAuthOptions', () => {
      it('returns authentication options for a valid token and active session', async () => {
        const secret = 'secret_abc';
        const now = Date.now();
        const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
        const token = computeLectureQrToken(secret, interval);

        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            status: 'active',
            sessionSecret: secret,
            expiresAtMillis: now + 60000,
            timeLimitSeconds: 60,
          }),
        });

        const res = await handleGetLecturePasskeyAuthOptions({
          classId: 'class_it101',
          bingoId: 'bingo_lecture_1',
          token,
          clientRpId: 'it114115-2627.web.app',
        });

        expect(res.options).toBeDefined();
        expect(res.challengeId).toBeDefined();
        expect(res.bingoId).toBe('bingo_lecture_1');
        expect(mockDocSet).toHaveBeenCalledWith(
          expect.objectContaining({
            challenge: 'mock-auth-challenge',
            token,
          })
        );
      });

      it('rejects expired or invalid rotating token', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            status: 'active',
            sessionSecret: 'secret_abc',
            expiresAtMillis: Date.now() + 60000,
          }),
        });

        await expect(
          handleGetLecturePasskeyAuthOptions({
            classId: 'class_it101',
            bingoId: 'bingo_lecture_1',
            token: 'invalid_token_1234',
          })
        ).rejects.toThrow('Expired or invalid QR code.');
      });

      it('throws error when arguments are missing', async () => {
        await expect(handleGetLecturePasskeyAuthOptions({})).rejects.toThrow('Missing classId, bingoId, or rotating token.');
      });

      it('throws error when lecture challenge is not found', async () => {
        mockDocGet.mockResolvedValueOnce({ exists: false });
        await expect(
          handleGetLecturePasskeyAuthOptions({ classId: 'c1', bingoId: 'b_none', token: 'tok_123456789012' })
        ).rejects.toThrow('Lecture attendance challenge not found.');
      });

      it('throws error when attendance check has completed or cancelled', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'completed' }),
        });
        await expect(
          handleGetLecturePasskeyAuthOptions({ classId: 'c1', bingoId: 'b1', token: 'tok_123456789012' })
        ).rejects.toThrow('This attendance check has ended.');
      });

      it('throws error when lecture attendance challenge deadline is exceeded', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'active', expiresAtMillis: Date.now() - 20000 }),
        });
        await expect(
          handleGetLecturePasskeyAuthOptions({ classId: 'c1', bingoId: 'b1', token: 'tok_123456789012' })
        ).rejects.toThrow('This lecture attendance challenge has expired.');
      });
    });

    describe('handleVerifyLecturePasskeyAuth', () => {
      it('verifies student WebAuthn assertion and updates lecture records', async () => {
        const secret = 'secret_abc';
        const now = Date.now();
        const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
        const token = computeLectureQrToken(secret, interval);

        // 1. Session doc
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            id: 'bingo_lecture_1',
            roundId: 'round_lecture_1',
            status: 'active',
            sessionSecret: secret,
            issuedAtMillis: now - 3000,
            expiresAtMillis: now + 60000,
            question: 'Lecture Hall Biometric Passkey Check-In',
            options: ['Biometric QR Check-In Verified'],
            responses: {},
          }),
        });

        // 2. Challenge doc
        const chalDoc = {
          exists: true,
          data: () => ({
            challenge: 'mock-auth-challenge',
            token,
            expiresAtMillis: now + 60000,
            rpIdUsed: 'it114115-2627.web.app',
          }),
        };
        mockDocGet.mockResolvedValueOnce(chalDoc);

        // 3. studentPasskeys lookup
        mockCollectionGet.mockResolvedValueOnce({
          empty: false,
          docs: [
            {
              id: 'student_alex',
              data: () => ({
                studentUid: 'student_alex',
                studentEmail: 'alex@vtc.edu.hk',
                credentialID: 'hardware-cred-abc',
                credentialPublicKey: Buffer.from([1, 2, 3, 4]).toString('base64'),
                counter: 0,
                deviceFingerprint: 'mdev_fp_123456',
              }),
              ref: {
                update: mockDocUpdate,
              },
            },
          ],
        });

        // 3b. Class doc enrollment check + authoritative Firebase Auth record
        mockGetUser.mockResolvedValueOnce({
          uid: 'student_alex',
          email: 'alex@vtc.edu.hk',
          emailVerified: true,
          disabled: false,
          customClaims: { role: 'student' },
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            students: { student_alex: 'alex@vtc.edu.hk' },
          }),
        });

        // 4. Transaction re-read of challenge doc + session doc
        mockDocGet.mockResolvedValueOnce(chalDoc);
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            id: 'bingo_lecture_1',
            roundId: 'round_lecture_1',
            status: 'active',
            sessionSecret: secret,
            issuedAtMillis: now - 3000,
            expiresAtMillis: now + 60000,
            question: 'Lecture Hall Biometric Passkey Check-In',
            options: ['Biometric QR Check-In Verified'],
            responses: {},
          }),
        });

        const res = await handleVerifyLecturePasskeyAuth({
          classId: 'class_it101',
          bingoId: 'bingo_lecture_1',
          challengeId: 'chal_123',
          token,
          assertionResponse: { id: 'hardware-cred-abc' },
          clientRpId: 'it114115-2627.web.app',
          deviceFingerprint: 'mdev_fp_123456',
        });

        expect(res.verified).toBe(true);
        expect(res.studentUid).toBe('student_alex');
        expect(res.studentEmail).toBe('alex@vtc.edu.hk');
        expect(res.rank).toBe(1);
        expect(res.pointsAwarded).toBe(10);
        expect(mockDocUpdate).toHaveBeenCalled();
        expect(mockDocSet).toHaveBeenCalledWith(
          expect.objectContaining({
            result: 'passed',
            status: 'completed',
            passkeyVerified: true,
            questionSource: 'lecture_passkey_qr',
          })
        );
      });

      it('throws error when parameters are missing', async () => {
        await expect(handleVerifyLecturePasskeyAuth({})).rejects.toThrow('Missing verification parameters.');
      });

      it('throws error when lecture attendance record is not found', async () => {
        mockDocGet.mockResolvedValueOnce({ exists: false });
        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b_none',
            challengeId: 'ch1',
            assertionResponse: { id: 'cred1' },
          })
        ).rejects.toThrow('Lecture attendance record not found.');
      });

      it('throws error when lecture attendance challenge is cancelled', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'cancelled' }),
        });
        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b1',
            challengeId: 'ch1',
            assertionResponse: { id: 'cred1' },
          })
        ).rejects.toThrow('This attendance challenge was cancelled by the instructor.');
      });

      it('throws error when challenge doc is missing', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'active', sessionSecret: 'sec' }),
        });
        mockDocGet.mockResolvedValueOnce({ exists: false });

        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b1',
            challengeId: 'ch_none',
            assertionResponse: { id: 'cred1' },
          })
        ).rejects.toThrow('Challenge expired or not found. Please scan the QR code again.');
      });

      it('throws error when challenge has expired', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'active', sessionSecret: 'sec' }),
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ expiresAtMillis: Date.now() - 5000 }),
        });

        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b1',
            challengeId: 'ch1',
            assertionResponse: { id: 'cred1' },
          })
        ).rejects.toThrow('Verification challenge expired.');
      });

      it('throws error when token is invalid or expired', async () => {
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'active', sessionSecret: 'sec' }),
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ expiresAtMillis: Date.now() + 60000, token: 'invalid_token' }),
        });

        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b1',
            challengeId: 'ch1',
            token: 'invalid_token_123',
            assertionResponse: { id: 'cred1' },
          })
        ).rejects.toThrow('The scanned QR token is missing or expired.');
      });

      it('throws error when passkey is not paired with any student', async () => {
        const secret = 'secret_abc';
        const now = Date.now();
        const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
        const token = computeLectureQrToken(secret, interval);

        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            status: 'active',
            sessionSecret: secret,
            expiresAtMillis: now + 60000,
          }),
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            expiresAtMillis: now + 60000,
            token,
            challenge: 'chal',
          }),
        });
        mockCollectionGet.mockResolvedValueOnce({ empty: true, docs: [] });

        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b1',
            challengeId: 'ch1',
            token,
            assertionResponse: { id: 'unregistered_cred' },
          })
        ).rejects.toThrow('This phone passkey is not paired with any student account in the system.');
      });

      it('throws error when device fingerprint mismatches registered device', async () => {
        const secret = 'secret_abc';
        const now = Date.now();
        const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
        const token = computeLectureQrToken(secret, interval);

        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ status: 'active', sessionSecret: secret, expiresAtMillis: now + 60000 }),
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ expiresAtMillis: now + 60000, token, challenge: 'chal' }),
        });
        mockCollectionGet.mockResolvedValueOnce({
          empty: false,
          docs: [{
            id: 'stu_1',
            data: () => ({
              studentUid: 'stu_1',
              credentialID: 'cred_registered',
              deviceFingerprint: 'dev_original',
            }),
          }],
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ students: { stu_1: 'stu_1@school.edu' } }),
        });

        await expect(
          handleVerifyLecturePasskeyAuth({
            classId: 'c1',
            bingoId: 'b1',
            challengeId: 'ch1',
            token,
            assertionResponse: { id: 'cred_registered' },
            deviceFingerprint: 'dev_impostor',
          })
        ).rejects.toThrow('Device Mismatch: Attendance must be verified using your registered phone.');
      });

      it('returns alreadyVerified true when student has already checked in', async () => {
        const secret = 'secret_abc';
        const now = Date.now();
        const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
        const token = computeLectureQrToken(secret, interval);
        const chalDoc = {
          exists: true,
          data: () => ({
            expiresAtMillis: now + 60000,
            token,
            challenge: 'chal',
            rpIdUsed: 'it114115-2627.web.app',
          }),
        };

        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            id: 'b1',
            status: 'active',
            sessionSecret: secret,
            expiresAtMillis: now + 60000,
            responses: {
              stu_1: { responseTimeSec: 2.5, pointsAwarded: 10 },
            },
          }),
        });
        mockDocGet.mockResolvedValueOnce(chalDoc);
        mockCollectionGet.mockResolvedValueOnce({
          empty: false,
          docs: [{
            id: 'stu_1',
            ref: { update: vi.fn().mockResolvedValue(true) },
            data: () => ({
              studentUid: 'stu_1',
              studentEmail: 'stu_1@school.edu',
              credentialID: 'cred1',
              credentialPublicKey: Buffer.from('pk').toString('base64'),
              deviceFingerprint: 'mdev_stu1_phone',
            }),
          }],
        });
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({ students: { stu_1: 'stu_1@school.edu' } }),
        });

        // Transaction re-read of challenge doc + bingo doc showing stu_1 already checked in
        mockDocGet.mockResolvedValueOnce(chalDoc);
        mockDocGet.mockResolvedValueOnce({
          exists: true,
          data: () => ({
            id: 'b1',
            status: 'active',
            sessionSecret: secret,
            expiresAtMillis: now + 60000,
            responses: {
              stu_1: { responseTimeSec: 2.5, pointsAwarded: 10 },
            },
          }),
        });

        verifyAuthenticationResponse.mockResolvedValueOnce({
          verified: true,
          authenticationInfo: { newCounter: 1 },
        });

        const res = await handleVerifyLecturePasskeyAuth({
          classId: 'c1',
          bingoId: 'b1',
          challengeId: 'ch1',
          token,
          assertionResponse: { id: 'cred1' },
          deviceFingerprint: 'mdev_stu1_phone',
        });

        expect(res.verified).toBe(true);
        expect(res.alreadyVerified).toBe(true);
        expect(res.studentUid).toBe('stu_1');
      });
    });
  });

  describe('handleToggleStudentPasskeyExemption', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('throws error if studentEmail is missing', async () => {
      await expect(
        handleToggleStudentPasskeyExemption({
          studentEmail: '',
          exempt: true,
        })
      ).rejects.toThrow('Missing studentEmail.');
    });

    it('successfully grants permanent exemption and updates loginPolicy and audit log', async () => {
      const res = await handleToggleStudentPasskeyExemption({
        studentEmail: 'HUAWEI_STUDENT@STU.VTC.EDU.HK',
        studentUid: 'student_huawei_123',
        exempt: true,
        teacherUid: 'teacher_001',
        teacherEmail: 'teacher@vtc.edu.hk',
        reason: 'Huawei device without Google Play Services Credential Manager',
      });

      expect(res.success).toBe(true);
      expect(res.exempt).toBe(true);
      expect(res.studentEmail).toBe('huawei_student@stu.vtc.edu.hk');
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          lastModifiedBy: 'teacher@vtc.edu.hk',
        }),
        { merge: true }
      );
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'GRANT_PERMANENT_PASSKEY_EXEMPTION',
          studentEmail: 'huawei_student@stu.vtc.edu.hk',
          teacherEmail: 'teacher@vtc.edu.hk',
        })
      );
    });

    it('successfully revokes permanent exemption', async () => {
      const res = await handleToggleStudentPasskeyExemption({
        studentEmail: 'student@stu.vtc.edu.hk',
        studentUid: 'student_123',
        exempt: false,
        teacherUid: 'teacher_001',
        teacherEmail: 'teacher@vtc.edu.hk',
      });

      expect(res.success).toBe(true);
      expect(res.exempt).toBe(false);
      expect(res.studentEmail).toBe('student@stu.vtc.edu.hk');
      expect(mockDocSet).toHaveBeenCalled();
      expect(mockCollectionAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'REVOKE_PERMANENT_PASSKEY_EXEMPTION',
        })
      );
    });

    it('updates studentProperties and studentProfiles when classId and studentUid are supplied', async () => {
      const res = await handleToggleStudentPasskeyExemption({
        studentEmail: 'student@stu.vtc.edu.hk',
        studentUid: 'student_123',
        classId: 'class_it101',
        exempt: true,
        teacherUid: 'teacher_001',
        teacherEmail: 'teacher@vtc.edu.hk',
      });

      expect(res.success).toBe(true);
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyPermanentExempt: expect.objectContaining({
            exempt: true,
            updatedBy: 'teacher@vtc.edu.hk',
          }),
        }),
        { merge: true }
      );
      expect(mockDocSet).toHaveBeenCalledWith(
        expect.objectContaining({
          passkeyPermanentExempt: true,
          passkeyExemptionUpdatedBy: 'teacher@vtc.edu.hk',
        }),
        { merge: true }
      );
    });

    it('resolves studentUid via getUserByEmail when studentUid is not provided', async () => {
      const res = await handleToggleStudentPasskeyExemption({
        studentEmail: 'lookup@stu.vtc.edu.hk',
        exempt: true,
      });
      expect(res.success).toBe(true);
      expect(res.studentUid).toBeDefined();
    });

    it('catches error if getUserByEmail throws and proceeds without studentUid', async () => {
      mockGetUserByEmail.mockRejectedValueOnce(new Error('Auth user not found'));
      const res = await handleToggleStudentPasskeyExemption({
        studentEmail: 'notfound@stu.vtc.edu.hk',
        exempt: true,
      });
      expect(res.success).toBe(true);
      expect(res.studentUid).toBeNull();
    });

    it('catches error if studentProperties update throws and proceeds', async () => {
      mockDocSet.mockImplementationOnce(() => Promise.resolve()); // loginPolicyRef
      mockCollectionAdd.mockImplementationOnce(() => Promise.resolve({ id: 'log1' })); // audit log
      mockDocSet.mockImplementationOnce(() => Promise.reject(new Error('Permission denied on properties')));

      const res = await handleToggleStudentPasskeyExemption({
        studentEmail: 'student@stu.vtc.edu.hk',
        studentUid: 'student_123',
        classId: 'class_it101',
        exempt: true,
      });
      expect(res.success).toBe(true);
    });
  });

  describe('Additional Lecture Passkey Edge Cases', () => {
    it('computeLectureQrToken returns empty string if sessionSecret is empty', () => {
      expect(computeLectureQrToken('', 10)).toBe('');
      expect(computeLectureQrToken(null, 10)).toBe('');
    });

    it('handleCreateLectureBingoSession throws error if classId is missing', async () => {
      await expect(handleCreateLectureBingoSession({})).rejects.toThrow('Missing classId.');
    });

    it('handleVerifyLecturePasskeyAuth handles WebAuthn verification error', async () => {
      const secret = 'secret_abc';
      const now = Date.now();
      const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
      const token = computeLectureQrToken(secret, interval);

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ id: 'b1', status: 'active', sessionSecret: secret, expiresAtMillis: now + 60000 }),
      });
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ expiresAtMillis: now + 60000, token, challenge: 'chal', rpIdUsed: 'it114115-2627.web.app' }),
      });
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [{
          id: 'stu_1',
          data: () => ({
            studentUid: 'stu_1',
            studentEmail: 'stu_1@school.edu',
            credentialID: 'cred1',
            credentialPublicKey: Buffer.from('pk').toString('base64'),
            deviceFingerprint: 'mdev_stu1_phone',
          }),
        }],
      });
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ students: { stu_1: 'stu_1@school.edu' } }),
      });

      verifyAuthenticationResponse.mockRejectedValueOnce(new Error('Crypto verification failed'));

      await expect(
        handleVerifyLecturePasskeyAuth({
          classId: 'c1',
          bingoId: 'b1',
          challengeId: 'ch1',
          token,
          assertionResponse: { id: 'cred1' },
          deviceFingerprint: 'mdev_stu1_phone',
        })
      ).rejects.toThrow('Biometric verification failed: Crypto verification failed');
    });

    it('handleVerifyLecturePasskeyAuth throws if WebAuthn verified is false', async () => {
      const secret = 'secret_abc';
      const now = Date.now();
      const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
      const token = computeLectureQrToken(secret, interval);

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ id: 'b1', status: 'active', sessionSecret: secret, expiresAtMillis: now + 60000 }),
      });
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ expiresAtMillis: now + 60000, token, challenge: 'chal', rpIdUsed: 'it114115-2627.web.app' }),
      });
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [{
          id: 'stu_1',
          data: () => ({
            studentUid: 'stu_1',
            studentEmail: 'stu_1@school.edu',
            credentialID: 'cred1',
            credentialPublicKey: Buffer.from('pk').toString('base64'),
            deviceFingerprint: 'mdev_stu1_phone',
          }),
        }],
      });
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ students: { stu_1: 'stu_1@school.edu' } }),
      });

      verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false });

      await expect(
        handleVerifyLecturePasskeyAuth({
          classId: 'c1',
          bingoId: 'b1',
          challengeId: 'ch1',
          token,
          assertionResponse: { id: 'cred1' },
          deviceFingerprint: 'mdev_stu1_phone',
        })
      ).rejects.toThrow('Passkey biometric assertion was not valid.');
    });

    it('handleVerifyLecturePasskeyAuth catches activeBingo property update error cleanly', async () => {
      const secret = 'secret_abc';
      const now = Date.now();
      const interval = Math.floor(now / LECTURE_QR_ROTATION_INTERVAL_MS);
      const token = computeLectureQrToken(secret, interval);
      const chalDoc = {
        exists: true,
        data: () => ({ expiresAtMillis: now + 60000, token, challenge: 'chal', rpIdUsed: 'it114115-2627.web.app' }),
      };

      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ id: 'b1', status: 'active', sessionSecret: secret, expiresAtMillis: now + 60000 }),
      });
      mockDocGet.mockResolvedValueOnce(chalDoc);
      mockCollectionGet.mockResolvedValueOnce({
        empty: false,
        docs: [{
          id: 'stu_1',
          ref: { update: vi.fn().mockResolvedValue(true) },
          data: () => ({
            studentUid: 'stu_1',
            studentEmail: 'stu_1@school.edu',
            credentialID: 'cred1',
            credentialPublicKey: Buffer.from('pk').toString('base64'),
            deviceFingerprint: 'mdev_stu1_phone',
          }),
        }],
      });
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ students: { stu_1: 'stu_1@school.edu' } }),
      });
      mockDocGet.mockResolvedValueOnce(chalDoc);
      mockDocGet.mockResolvedValueOnce({
        exists: true,
        data: () => ({ id: 'b1', status: 'active', sessionSecret: secret, expiresAtMillis: now + 60000, responses: {} }),
      });

      verifyAuthenticationResponse.mockResolvedValueOnce({
        verified: true,
        authenticationInfo: { newCounter: 1 },
      });

      mockDocSet.mockImplementationOnce(() => Promise.resolve()); // individual doc
      mockDocSet.mockImplementationOnce(() => Promise.reject(new Error('Subcollection failure'))); // studentProperties

      const res = await handleVerifyLecturePasskeyAuth({
        classId: 'c1',
        bingoId: 'b1',
        challengeId: 'ch1',
        token,
        assertionResponse: { id: 'cred1' },
        deviceFingerprint: 'mdev_stu1_phone',
      });

      expect(res.verified).toBe(true);
      expect(res.studentUid).toBe('stu_1');
    });
  });
});


