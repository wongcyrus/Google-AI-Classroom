import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockHandleResetStudentPasskey = vi.fn().mockResolvedValue({ success: true, previousDeviceModel: 'iPhone 15' });
const mockClassGet = vi.fn();

vi.mock('./passkeyFlows.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    handleResetStudentPasskey: (...args) => mockHandleResetStudentPasskey(...args),
  };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: vi.fn(() => ({
    doc: vi.fn((path) => ({
      get: () => mockClassGet(path),
    })),
  })),
}));

import { resetStudentPasskey } from './index.mjs';

describe('resetStudentPasskey Callable Authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated requests', async () => {
    await expect(
      resetStudentPasskey.run({
        data: { studentUid: 'student_123' },
        auth: null,
      })
    ).rejects.toThrow('User must be authenticated.');
  });

  it('rejects when both studentUid and studentEmail are missing', async () => {
    await expect(
      resetStudentPasskey.run({
        data: {},
        auth: { uid: 'teacher_1', token: { role: 'teacher', email_verified: true } },
      })
    ).rejects.toThrow('Missing studentUid or studentEmail.');
  });

  it('allows admin to reset any student passkey without classId', async () => {
    const res = await resetStudentPasskey.run({
      data: { studentUid: 'student_123', reason: 'Phone lost' },
      auth: { uid: 'admin_1', token: { role: 'admin', email: 'admin@vtc.edu.hk' } },
    });

    expect(res).toEqual({ success: true, previousDeviceModel: 'iPhone 15' });
    expect(mockHandleResetStudentPasskey).toHaveBeenCalledWith(
      expect.objectContaining({
        studentUid: 'student_123',
        teacherUid: 'admin_1',
        teacherEmail: 'admin@vtc.edu.hk',
      })
    );
  });

  it('rejects non-admin teacher omitting classId or targeting an unenrolled student (IDOR protection)', async () => {
    await expect(
      resetStudentPasskey.run({
        data: { studentUid: 'student_123', reason: 'Phone lost' },
        auth: { uid: 'teacher_1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      })
    ).rejects.toThrow(/classId is required/);

    mockClassGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        teacherEmails: ['teacher@vtc.edu.hk'],
        students: { other_student: 'other@stu.vtc.edu.hk' },
      }),
    });

    await expect(
      resetStudentPasskey.run({
        data: { studentUid: 'student_123', classId: 'class_99' },
        auth: { uid: 'teacher_1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: true } },
      })
    ).rejects.toThrow(/not a matching enrolled student/);
  });

  it('allows verified class teacher to reset passkey of a student enrolled in their class', async () => {
    mockClassGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        teacherEmails: ['teacher_alt@vtc.edu.hk'],
        students: { student_123: 'student_123@stu.vtc.edu.hk' },
      }),
    });

    const res = await resetStudentPasskey.run({
      data: { studentUid: 'student_123', classId: 'class_99' },
      auth: { uid: 'teacher_alt_uid', token: { role: 'teacher', email: 'teacher_alt@vtc.edu.hk', email_verified: true } },
    });

    expect(res).toEqual({ success: true, previousDeviceModel: 'iPhone 15' });
  });

  it('blocks regular student from self-unlinking their passkey', async () => {
    mockClassGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        teacherEmails: ['teacher@vtc.edu.hk'],
        students: { student_normal_uid: 'normal_student@stu.vtc.edu.hk' },
      }),
    });

    await expect(
      resetStudentPasskey.run({
        data: { studentUid: 'student_normal_uid', studentEmail: 'normal_student@stu.vtc.edu.hk', classId: 'class_99' },
        auth: { uid: 'student_normal_uid', token: { role: 'student', email: 'normal_student@stu.vtc.edu.hk', email_verified: true } },
      })
    ).rejects.toThrow(/Only teachers assigned to this class/);

    expect(mockHandleResetStudentPasskey).not.toHaveBeenCalled();
  });

  it('blocks regular student from resetting another student', async () => {
    mockClassGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({
        teacherEmails: ['teacher@vtc.edu.hk'],
        students: { victim_uid: 'victim@stu.vtc.edu.hk' },
      }),
    });

    await expect(
      resetStudentPasskey.run({
        data: { studentUid: 'victim_uid', studentEmail: 'victim@stu.vtc.edu.hk', classId: 'class_99' },
        auth: { uid: 'attacker_uid', token: { role: 'student', email: 'attacker@stu.vtc.edu.hk', email_verified: true } },
      })
    ).rejects.toThrow(/Only teachers assigned to this class/);
  });

  it('blocks unverified callers', async () => {
    await expect(
      resetStudentPasskey.run({
        data: { studentUid: 'student_123', classId: 'class_99' },
        auth: { uid: 'teacher_1', token: { role: 'teacher', email: 'teacher@vtc.edu.hk', email_verified: false } },
      })
    ).rejects.toThrow(/Email verification is required/);
  });
});
