import { describe, it, expect, vi } from 'vitest';
import { deriveUserRole, getAllowedEmailDomainsDescription, STUDENT_EMAIL_DOMAINS, TEACHER_EMAIL_DOMAINS } from './config.js';
import { handleBeforeUserCreatedLogic, handleGetAllSystemStudentEmailsLogic } from './userManagement.js';

function createMockFirestore({ preEnrolledTeacher = false, preEnrolledClasses = [] } = {}) {
  const batchUpdates = [];
  const batchSets = [];
  return {
    collection: (colName) => ({
      doc: (id) => ({
        id,
        collectionName: colName
      }),
      where: (field, op, val) => {
        const queryResult = {
          empty: (field === 'teacherEmails' && !preEnrolledTeacher) ||
                 (field === 'studentEmails' && preEnrolledClasses.length === 0),
          size: field === 'teacherEmails' && preEnrolledTeacher ? (preEnrolledClasses.length || 1) : preEnrolledClasses.length,
          forEach: (cb) => {
            preEnrolledClasses.forEach(c => cb({
              id: c.id,
              ref: { id: c.id }
            }));
          }
        };
        return {
          limit: () => ({
            get: async () => queryResult
          }),
          get: async () => queryResult
        };
      }
    }),
    batch: () => ({
      update: (ref, data) => batchUpdates.push({ ref, data }),
      set: (ref, data, opts) => batchSets.push({ ref, data, opts }),
      commit: async () => {}
    }),
    _getOperations: () => ({ batchUpdates, batchSets })
  };
}

const mockFieldValue = {
  arrayUnion: (...items) => items
};

describe('User Management Logic (functions/auth_triggers/userManagement.js)', () => {
  it('correctly maps email domains to student and teacher roles using deriveUserRole', () => {
    const studentDomain = STUDENT_EMAIL_DOMAINS[0];
    const teacherDomain = TEACHER_EMAIL_DOMAINS[0];
    const studentEmail = `test.student@${studentDomain}`;
    const teacherEmail = `test.teacher@${teacherDomain}`;
    const invalidEmail = 'test.user@unauthorized-random-domain.xyz';
    const iveEmail = 'test.teacher@unauthorized-edu.net';

    expect(deriveUserRole(studentEmail)).toBe('student');
    expect(deriveUserRole(teacherEmail)).toBe('teacher');
    expect(deriveUserRole(invalidEmail)).toBeNull();
    expect(deriveUserRole(iveEmail)).toBeNull();
  });

  it('handles case-insensitivity and whitespace in deriveUserRole', () => {
    const studentDomain = STUDENT_EMAIL_DOMAINS[0];
    const teacherDomain = TEACHER_EMAIL_DOMAINS[0];
    expect(deriveUserRole(`  TEACHER@${teacherDomain.toUpperCase()}  `)).toBe('teacher');
    expect(deriveUserRole(` STUDENT@${studentDomain.toUpperCase()} `)).toBe('student');
    expect(deriveUserRole('')).toBeNull();
    expect(deriveUserRole(null)).toBeNull();
  });

  it('safely handles malformed and edge-case email inputs in backend deriveUserRole', () => {
    expect(deriveUserRole('@')).toBeNull();
    expect(deriveUserRole(`@${STUDENT_EMAIL_DOMAINS[0]}`)).toBeNull();
    expect(deriveUserRole('user@')).toBeNull();
    expect(deriveUserRole('noatsign')).toBeNull();
    expect(deriveUserRole('   ')).toBeNull();
    expect(deriveUserRole(undefined)).toBeNull();
    expect(deriveUserRole(12345)).toBeNull();
  });

  it('provides formatted allowed domain description', () => {
    const desc = getAllowedEmailDomainsDescription();
    expect(desc).toContain(`@${STUDENT_EMAIL_DOMAINS[0]}`);
    expect(desc).toContain(`@${TEACHER_EMAIL_DOMAINS[0]}`);
  });

  it('correctly categorizes added and removed students on class update', () => {
    const beforeStudentEmails = ['s1@stu.vtc.edu.hk', 's2@stu.vtc.edu.hk'];
    const afterStudentEmails = ['s2@stu.vtc.edu.hk', 's3@stu.vtc.edu.hk'];

    const studentsBefore = new Set(beforeStudentEmails);
    const studentsAfter = new Set(afterStudentEmails);

    const addedStudents = [...studentsAfter].filter(email => !studentsBefore.has(email));
    const removedStudents = [...studentsBefore].filter(email => !studentsAfter.has(email));

    expect(addedStudents).toEqual(['s3@stu.vtc.edu.hk']);
    expect(removedStudents).toEqual(['s1@stu.vtc.edu.hk']);
  });

  it('sanitizes student email strings by trimming whitespace', () => {
    const rawEmails = ['  s1@stu.vtc.edu.hk  ', 's2@stu.vtc.edu.hk\n', '', '   '];
    const cleaned = rawEmails.map(e => e.replace(/\s/g, '')).filter(Boolean);

    expect(cleaned).toEqual(['s1@stu.vtc.edu.hk', 's2@stu.vtc.edu.hk']);
  });

  it('supports same-domain disambiguation via username regex and zero-trust fallback', async () => {
    vi.resetModules();
    vi.stubEnv('TEACHER_EMAIL_DOMAINS', 'myschool.edu');
    vi.stubEnv('STUDENT_EMAIL_DOMAINS', 'myschool.edu');
    vi.stubEnv('STUDENT_USERNAME_REGEX', '^[0-9]{8}$|^s[0-9]{7}$');
    vi.stubEnv('TEACHER_USERNAME_REGEX', '^[a-zA-Z]+\\.[a-zA-Z]+$');
    vi.stubEnv('DEFAULT_TO_STUDENT', 'true');

    const dynamicConfig = await import('./config.js');

    // Matches student regex
    expect(dynamicConfig.deriveUserRole('20268888@myschool.edu')).toBe('student');
    expect(dynamicConfig.deriveUserRole('s1234567@myschool.edu')).toBe('student');

    // Matches teacher regex
    expect(dynamicConfig.deriveUserRole('professor.oak@myschool.edu')).toBe('teacher');

    // Ambiguous username on same domain defaults to student (zero trust)
    expect(dynamicConfig.deriveUserRole('admin_coordinator@myschool.edu')).toBe('student');

    // Unrelated domain rejected
    expect(dynamicConfig.deriveUserRole('s1234567@otherdomain.com')).toBeNull();

    vi.unstubAllEnvs();
  });

  describe('beforeusercreated Lifecycle & Blocking Trigger', () => {
    it('throws error when email is missing', async () => {
      await expect(
        handleBeforeUserCreatedLogic({ data: { uid: 'u1' } })
      ).rejects.toThrow('Email is required to sign up.');
    });

    it('throws error when email domain is not authorized', async () => {
      const mockDb = createMockFirestore();
      await expect(
        handleBeforeUserCreatedLogic(
          { data: { uid: 'u1', email: 'intruder@bad.com' } },
          { db: mockDb, deriveUserRole: () => null, getAllowedEmailDomainsDescription: () => '@school.edu' }
        )
      ).rejects.toThrow(/valid institutional email address/);
    });

    it('does NOT promote student-domain email to teacher even if listed in teacherEmails', async () => {
      const mockDb = createMockFirestore({
        preEnrolledTeacher: true,
        preEnrolledClasses: [{ id: 'class_ai_101' }]
      });

      const result = await handleBeforeUserCreatedLogic(
        { data: { uid: 'student_uid', email: 's1234567@school.edu' } },
        {
          db: mockDb,
          deriveUserRole: () => 'student',
          FieldValue: mockFieldValue
        }
      );

      // Institutional domain derivation wins: never elevate a student email to teacher
      expect(result.customClaims).toEqual({ role: 'student' });
    });

    it('grants teacher role when institutional teacher email is pre-enrolled in a class', async () => {
      const mockDb = createMockFirestore({
        preEnrolledTeacher: true,
        preEnrolledClasses: [{ id: 'class_ai_101' }]
      });

      const result = await handleBeforeUserCreatedLogic(
        { data: { uid: 'teacher_uid', email: 'prof@vtc.edu.hk' } },
        {
          db: mockDb,
          deriveUserRole: () => 'teacher',
          FieldValue: mockFieldValue
        }
      );

      expect(result.customClaims).toEqual({ role: 'teacher' });
      const { batchUpdates, batchSets } = mockDb._getOperations();
      expect(batchUpdates).toHaveLength(1);
      expect(batchUpdates[0].data).toEqual({ 'teachers.teacher_uid': 'prof@vtc.edu.hk' });
      expect(batchSets[0].data.classes).toEqual(['class_ai_101']);
    });

    it('assigns student role and links classes when student signs up', async () => {
      const mockDb = createMockFirestore({
        preEnrolledTeacher: false,
        preEnrolledClasses: [{ id: 'class_eng_202' }]
      });

      const result = await handleBeforeUserCreatedLogic(
        { data: { uid: 'student_uid', email: 'student@stu.vtc.edu.hk' } },
        {
          db: mockDb,
          deriveUserRole: () => 'student',
          FieldValue: mockFieldValue
        }
      );

      expect(result.customClaims).toEqual({ role: 'student' });

      const { batchUpdates, batchSets } = mockDb._getOperations();
      expect(batchUpdates).toHaveLength(1);
      expect(batchUpdates[0].data).toEqual({ 'students.student_uid': 'student@stu.vtc.edu.hk' });
      expect(batchSets[0].data.classes).toEqual(['class_eng_202']);
    });

    it('assigns zero-trust student role when ambiguous username on same domain signs up', async () => {
      const mockDb = createMockFirestore({
        preEnrolledTeacher: false,
        preEnrolledClasses: []
      });

      const result = await handleBeforeUserCreatedLogic(
        { data: { uid: 'user_unknown', email: 'guest@school.edu' } },
        {
          db: mockDb,
          deriveUserRole: () => 'student', // Default-to-student fallback
          FieldValue: mockFieldValue
        }
      );

      expect(result.customClaims).toEqual({ role: 'student' });
    });

    it('blocks uninvited self-signup from obtaining teacher role even on teacher domain', async () => {
      const mockDb = createMockFirestore({
        preEnrolledTeacher: false,
        preEnrolledClasses: []
      });

      await expect(
        handleBeforeUserCreatedLogic(
          { data: { uid: 'attacker_uid', email: 'probe.attacker@vtc.edu.hk' } },
          {
            db: mockDb,
            deriveUserRole: () => 'teacher',
            FieldValue: mockFieldValue
          }
        )
      ).rejects.toThrow(/pre-enrolled in a class or provisioned by an administrator/i);
    });

    it('blocks ALL client self-signup attempts when disableSelfSignup is enabled', async () => {
      const mockDb = createMockFirestore({
        preEnrolledTeacher: false,
        preEnrolledClasses: []
      });

      await expect(
        handleBeforeUserCreatedLogic(
          { data: { uid: 'any_uid', email: 'student@school.edu' } },
          {
            db: mockDb,
            disableSelfSignup: true,
            deriveUserRole: () => 'student',
            FieldValue: mockFieldValue
          }
        )
      ).rejects.toThrow(/Self-registration is disabled/i);
    });
  });

  describe('handleGetAllSystemStudentEmailsLogic', () => {
    it('throws unauthenticated if request.auth is missing', async () => {
      await expect(handleGetAllSystemStudentEmailsLogic(null)).rejects.toThrow('User must be authenticated.');
      await expect(handleGetAllSystemStudentEmailsLogic({})).rejects.toThrow('User must be authenticated.');
    });

    it('throws permission-denied if caller is a student', async () => {
      const studentReq = {
        auth: {
          token: { email: 'student@stu.vtc.edu.hk', role: 'student', email_verified: true },
        },
      };
      await expect(handleGetAllSystemStudentEmailsLogic(studentReq)).rejects.toThrow('Only teachers can access');
    });

    it('throws permission-denied if teacher email is unverified', async () => {
      const unverifiedTeacherReq = {
        auth: {
          token: { email: 'unverified@vtc.edu.hk', role: 'teacher', email_verified: false },
        },
      };
      await expect(handleGetAllSystemStudentEmailsLogic(unverifiedTeacherReq)).rejects.toThrow(/verified/i);
    });

    it('aggregates, deduplicates, and sorts student emails from Auth and Firestore when caller is teacher', async () => {
      const teacherReq = {
        auth: {
          token: { email: 'teacher@vtc.edu.hk', role: 'teacher', email_verified: true },
        },
      };

      const mockAdminAuth = {
        listUsers: vi.fn().mockResolvedValue({
          users: [
            { email: 'bob@stu.vtc.edu.hk', customClaims: { role: 'student' } },
            { email: 'alice@stu.vtc.edu.hk', customClaims: { role: 'student' } },
            { email: 'other.teacher@vtc.edu.hk', customClaims: { role: 'teacher' } },
          ],
          pageToken: undefined,
        }),
      };

      const mockDb = {
        collection: (colName) => ({
          get: async () => {
            if (colName === 'studentDirectory') {
              return [
                {
                  id: 'bob@stu.vtc.edu.hk',
                  data: () => ({
                    studentName: 'Bob Builder',
                    nickname: 'Bobby',
                    studentClass: 'IT114115/1A',
                    programme: 'HD in SE',
                  }),
                },
              ];
            }
            if (colName === 'classes') {
              return [
                {
                  data: () => ({
                    studentEmails: ['charlie@stu.vtc.edu.hk', 'ALICE@STU.VTC.EDU.HK'],
                    students: { s_dave: 'dave@stu.vtc.edu.hk' },
                    studentProfiles: {
                      'alice@stu.vtc.edu.hk': {
                        studentName: 'Alice Wong',
                        nickname: 'Ally',
                        studentClass: 'IT114115/1B',
                        programme: 'HD in Cloud',
                      },
                    },
                  }),
                },
              ];
            }
            if (colName === 'studentProfiles') {
              return [
                {
                  data: () => ({
                    email: 'eve@stu.vtc.edu.hk',
                  }),
                },
              ];
            }
            return [];
          },
        }),
      };

      const adminReq = {
        auth: {
          token: { email: 'admin@vtc.edu.hk', role: 'admin', email_verified: true },
        },
      };

      const result = await handleGetAllSystemStudentEmailsLogic(adminReq, {
        adminAuth: mockAdminAuth,
        db: mockDb,
        deriveUserRole: (email) => (email.includes('stu.') ? 'student' : 'teacher'),
      });

      expect(result.total).toBe(5);
      expect(result.studentEmails).toEqual([
        'alice@stu.vtc.edu.hk',
        'bob@stu.vtc.edu.hk',
        'charlie@stu.vtc.edu.hk',
        'dave@stu.vtc.edu.hk',
        'eve@stu.vtc.edu.hk',
      ]);
      expect(result.studentProfiles).toBeDefined();
      expect(result.studentProfiles['bob@stu.vtc.edu.hk'].studentName).toBe('Bob Builder');
      expect(result.studentProfiles['alice@stu.vtc.edu.hk'].studentName).toBe('Alice Wong');

      // Non-admin teachers are strictly scoped to classes they teach (never enumerate global Auth/studentDirectory)
      const listUsersSpy = vi.fn();
      const whereSpy = vi.fn().mockReturnValue({
        get: async () => [
          {
            data: () => ({
              studentEmails: ['charlie@stu.vtc.edu.hk'],
              students: { s_dave: 'dave@stu.vtc.edu.hk' },
            }),
          },
        ],
      });
      const scopedResult = await handleGetAllSystemStudentEmailsLogic(teacherReq, {
        adminAuth: { listUsers: listUsersSpy },
        db: {
          collection: (colName) => (colName === 'classes' ? { where: whereSpy } : { get: async () => [] }),
        },
        deriveUserRole: (email) => (email.includes('stu.') ? 'student' : 'teacher'),
      });
      expect(listUsersSpy).not.toHaveBeenCalled();
      expect(whereSpy).toHaveBeenCalledWith('teacherEmails', 'array-contains', 'teacher@vtc.edu.hk');
      expect(scopedResult.studentEmails).toEqual(['charlie@stu.vtc.edu.hk', 'dave@stu.vtc.edu.hk']);
    });

    it('uses Firestore select() field projection when available and supports teacherScoped filtering', async () => {
      const adminReq = {
        auth: {
          token: { email: 'admin@vtc.edu.hk', role: 'admin' },
        },
        data: { teacherScoped: true },
      };

      const selectCalls = [];
      const mockDb = {
        collection: (colName) => ({
          select: (...fields) => {
            selectCalls.push({ colName, fields });
            return {
              get: async () => [],
            };
          },
        }),
      };

      const res = await handleGetAllSystemStudentEmailsLogic(adminReq, {
        adminAuth: { listUsers: vi.fn().mockResolvedValue({ users: [], pageToken: undefined }) },
        db: mockDb,
      });

      expect(res.total).toBe(0);
      expect(selectCalls.some((c) => c.colName === 'classes' && c.fields.includes('studentEmails'))).toBe(true);
      expect(selectCalls.some((c) => c.colName === 'studentDirectory' && c.fields.includes('studentName'))).toBe(true);
    });
  });
});
