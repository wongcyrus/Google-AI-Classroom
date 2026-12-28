import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { resolveExplicitProjectId } from './_projectGuard.mjs';

export async function grantTeacherRoleToEmail(email, { auth, db } = {}) {
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new Error(`Invalid email address: ${email}`);
  }
  const normalizedEmail = email.trim().toLowerCase();
  let userRecord;
  try {
    userRecord = await auth.getUserByEmail(normalizedEmail);
    console.log(`ℹ️ Existing user found: ${normalizedEmail} (UID: ${userRecord.uid})`);
  } catch (err) {
    if (err.code === 'auth/user-not-found') {
      console.log(`✨ User does not exist. Creating passwordless account for: ${normalizedEmail}...`);
      userRecord = await auth.createUser({
        email: normalizedEmail,
        emailVerified: true,
        displayName: normalizedEmail.split('@')[0]
      });
      console.log(`✅ Created passwordless account for ${normalizedEmail} (UID: ${userRecord.uid})`);
    } else {
      throw err;
    }
  }

  // 1. Set custom claims in Firebase Auth (preserve existing claims and never downgrade an admin)
  const existingClaims = userRecord.customClaims || {};
  const effectiveRole = existingClaims.role === 'admin' ? 'admin' : 'teacher';
  await auth.setCustomUserClaims(userRecord.uid, { ...existingClaims, role: effectiveRole });
  await auth.updateUser(userRecord.uid, { emailVerified: true });
  console.log(`🎉 Successfully granted { role: '${effectiveRole}' } to: ${normalizedEmail}`);

  // 2. Migrate or ensure teacher profile document in Firestore
  const uid = userRecord.uid;
  const studentProfileRef = db.collection('studentProfiles').doc(uid);
  const teacherProfileRef = db.collection('teacherProfiles').doc(uid);

  const studentDoc = await studentProfileRef.get();
  if (studentDoc.exists) {
    const studentData = studentDoc.data() || {};
    console.log(`🔄 Migrating profile from studentProfiles to teacherProfiles for ${normalizedEmail}...`);
    await teacherProfileRef.set({
      ...studentData,
      migratedFromStudent: true,
      promotedAt: new Date().toISOString()
    }, { merge: true });
    await studentProfileRef.delete();
    console.log(`✅ Profile migrated to teacherProfiles/${uid}`);
  } else {
    await teacherProfileRef.set({
      email: normalizedEmail,
      createdAt: new Date().toISOString()
    }, { merge: true });
  }

  return { uid, email: normalizedEmail, role: effectiveRole };
}

export async function main() {
  const argv = process.argv.slice(2);
  const projectId = resolveExplicitProjectId({
    argv,
    allowProduction: true,
    prodConfirmFlag: '--confirm-production',
    usage: 'node admin/scripts/grantTeacherRole.js --project=<projectId> [--confirm-production] <email1> [email2...]',
  });

  const emails = argv.filter((a) => !a.startsWith('-') && a !== projectId && a.includes('@'));
  if (emails.length === 0) {
    console.error('❌ ERROR: At least one explicit email address is required (hardcoded default list removed).');
    console.error('   Usage: node admin/scripts/grantTeacherRole.js --project=<projectId> [--confirm-production] <email1> [email2...]');
    process.exit(1);
  }

  if (getApps().length === 0) {
    initializeApp({ projectId });
  }
  const auth = getAuth();
  const db = getFirestore();

  console.log(`Granting teacher roles on project: ${projectId}`);

  for (const email of emails) {
    try {
      await grantTeacherRoleToEmail(email, { auth, db });
    } catch (error) {
      console.error(`❌ Error provisioning ${email}:`, error.message);
    }
  }
  console.log('✅ All teacher roles processed!');
}

const isDirectExecution = process.argv[1] && process.argv[1].endsWith('grantTeacherRole.js');
if (isDirectExecution) {
  main();
}
