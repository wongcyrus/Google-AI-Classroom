#!/usr/bin/env node

/**
 * CLI Tool: Batch Import Users to Firebase Auth & Firestore
 * 
 * Usage Examples:
 *   # 1. Import from CSV file (with columns: email, role, displayName, classId):
 *   node admin/scripts/import_users.mjs --file=./students.csv
 * 
 *   # 2. Batch import student list into a specific class:
 *   node admin/scripts/import_users.mjs --emails="s1@stu.vtc.edu.hk,s2@stu.vtc.edu.hk" --role=student --classId=IT114115-Demo
 * 
 *   # 3. Create passwordless teacher accounts from CSV:
 *   node admin/scripts/import_users.mjs --file=./teachers.csv --role=teacher
 */

import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import fs from 'fs';
import path from 'path';
import { resolveExplicitProjectId } from './_projectGuard.mjs';

const ALLOWED_IMPORT_ROLES = new Set(['student', 'teacher']);

const projectId = resolveExplicitProjectId({
  allowProduction: true,
  prodConfirmFlag: '--confirm-production',
  usage: 'node admin/scripts/import_users.mjs --project=<projectId> [--confirm-production] (--file=<csv> | --emails=<list>) [--verify-email]',
});

try {
  initializeApp({ projectId });
} catch (e) {
  // Already initialized
}

const auth = getAuth();
const db = getFirestore();

// Helper to parse CLI args
function parseArgs() {
  const args = {};
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--')) {
      const [key, ...vals] = arg.slice(2).split('=');
      args[key] = vals.join('=') || true;
    }
  }
  return args;
}

// Simple CSV parser supporting quotes & various delimiters
function parseCSV(content) {
  const lines = content.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length === 0) return [];

  const headers = lines[0].split(',').map(h => h.trim().replace(/^["']|["']$/g, '').toLowerCase());
  const rows = [];

  for (let i = 1; i < lines.length; i++) {
    const rawCols = lines[i].split(',').map(c => c.trim().replace(/^["']|["']$/g, ''));
    if (rawCols.length === 0 || !rawCols[0]) continue;

    const row = {};
    headers.forEach((h, idx) => {
      row[h] = rawCols[idx] || '';
    });

    // Support flexible header names
    const email = row.email || row.studentemail || row.teacheremail || row['student email'] || row['user email'] || rawCols[0];
    const role = row.role || row.userrole || '';
    const displayName = row.displayname || row.name || row['display name'] || row.studentname || '';
    const nickname = row.nickname || row.nick || row['nick name'] || row.preferredname || row['preferred name'] || '';
    const programme = row.programme || row.program || row.major || '';
    const studentClass = row.studentclass || row.cohort || row.classname || row.class_name || '';
    const classId = row.classid || row.class || row['class id'] || '';

    if (email && email.includes('@')) {
      rows.push({ email: email.toLowerCase(), role, displayName, nickname, programme, studentClass, classId });
    }
  }
  return rows;
}

async function importSingleUser({
  email,
  role = 'student',
  displayName = '',
  nickname = '',
  programme = '',
  studentClass = '',
  classId = '',
  verifyEmail = false,
}) {
  const finalRole = String(role || '').trim().toLowerCase();
  if (!ALLOWED_IMPORT_ROLES.has(finalRole)) {
    throw new Error(`Invalid role "${role}" for ${email}. Allowed roles: student, teacher.`);
  }
  const finalName = displayName || (nickname ? `${nickname} (${email.split('@')[0]})` : email.split('@')[0]);

  let userRecord;
  let isNew = false;

  try {
    userRecord = await auth.getUserByEmail(email);
    console.log(`  ℹ️ Existing user found: ${email} (${userRecord.uid})`);
    const existingClaims = userRecord.customClaims || {};
    if (existingClaims.role !== 'admin') {
      await auth.setCustomUserClaims(userRecord.uid, { ...existingClaims, role: finalRole });
    }
    const updatePayload = { displayName: finalName };
    if (verifyEmail) {
      updatePayload.emailVerified = true;
    }
    await auth.updateUser(userRecord.uid, updatePayload);
  } catch (err) {
    if (err.code === 'auth/user-not-found') {
      userRecord = await auth.createUser({
        email,
        displayName: finalName,
        emailVerified: Boolean(verifyEmail),
      });
      await auth.setCustomUserClaims(userRecord.uid, { role: finalRole });
      isNew = true;
      console.log(`  ✨ Created new user: ${email} (${userRecord.uid}) [Role: ${finalRole}]`);
    } else {
      throw err;
    }
  }

  // Update Firestore user profile
  const profileCollection = finalRole === 'teacher' ? 'teacherProfiles' : 'studentProfiles';
  const profileRef = db.collection(profileCollection).doc(userRecord.uid);
  const profileSnap = await profileRef.get();

  let existingClasses = [];
  if (profileSnap.exists) {
    existingClasses = profileSnap.data().classes || [];
  }

  if (classId && !existingClasses.includes(classId)) {
    existingClasses.push(classId);
  }

  const profileData = {
    email,
    name: finalName,
    role: finalRole,
    classes: existingClasses,
    lastUpdated: FieldValue.serverTimestamp()
  };

  if (finalRole === 'student') {
    if (displayName) profileData.studentName = displayName;
    if (nickname) profileData.nickname = nickname;
    if (programme) profileData.programme = programme;
    if (studentClass) profileData.studentClass = studentClass;
  }

  await profileRef.set(profileData, { merge: true });

  // If student, also sync to institutional studentDirectory
  if (finalRole === 'student') {
    const dirData = {
      studentEmail: email.toLowerCase(),
      email: email.toLowerCase(),
      lastUpdatedByClass: classId || 'batch_import',
      updatedAt: FieldValue.serverTimestamp()
    };
    if (displayName) dirData.studentName = displayName;
    if (nickname) dirData.nickname = nickname;
    if (programme) dirData.programme = programme;
    if (studentClass) dirData.studentClass = studentClass;

    await db.collection('studentDirectory').doc(email.toLowerCase()).set(dirData, { merge: true });
  }

  // If classId specified, ensure enrollment and profile map on class document
  if (classId) {
    const classRef = db.collection('classes').doc(classId);
    const classSnap = await classRef.get();

    if (classSnap.exists) {
      if (finalRole === 'teacher') {
        await classRef.update({
          teacherEmails: FieldValue.arrayUnion(email),
          [`teachers.${userRecord.uid}`]: email,
        });
      } else {
        const updatePayload = {
          studentEmails: FieldValue.arrayUnion(email),
          [`students.${userRecord.uid}`]: email,
        };
        if (displayName || nickname || programme || studentClass) {
          updatePayload[`studentProfiles.${email.toLowerCase()}`] = {
            studentName: displayName || '',
            nickname: nickname || '',
            programme: programme || '',
            studentClass: studentClass || ''
          };
        }
        await classRef.update(updatePayload);
      }
      console.log(`    ↳ Enrolled in class: ${classId}`);
    } else {
      console.warn(`    ⚠️ Warning: Class ${classId} does not exist in Firestore yet.`);
    }
  }

  return { uid: userRecord.uid, email, role: finalRole, isNew };
}

async function main() {
  const args = parseArgs();
  console.log(`\n==========================================================`);
  console.log(`📥 Batch User Importer for Project: ${projectId}`);
  console.log(`==========================================================\n`);

  let userList = [];

  if (args.file) {
    const filePath = path.resolve(process.cwd(), args.file);
    if (!fs.existsSync(filePath)) {
      console.error(`❌ Error: File not found: ${filePath}`);
      process.exit(1);
    }
    console.log(`📄 Reading CSV file: ${filePath}`);
    const content = fs.readFileSync(filePath, 'utf8');
    userList = parseCSV(content);

    // Apply CLI overrides if specified
    if (args.role) userList.forEach(u => { if (!u.role) u.role = args.role; });
    if (args.classId) userList.forEach(u => { if (!u.classId) u.classId = args.classId; });
  } else if (args.emails) {
    const defaultRole = args.role || 'student';
    const defaultClass = args.classId || '';

    const rawEmails = args.emails.split(/[\n,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
    userList = rawEmails.map(email => ({
      email,
      role: defaultRole,
      displayName: email.split('@')[0],
      classId: defaultClass
    }));
  } else {
    console.log(`Usage:
  node admin/scripts/import_users.mjs --file=<path_to_csv> [--role=student|teacher] [--classId=<classId>]
  node admin/scripts/import_users.mjs --emails="email1,email2" [--role=student|teacher] [--classId=<classId>]

CSV Format Expected (passwordless accounts; users use Google Sign-In or Forgot Password):
  email,role,displayName,classId
  student1@stu.vtc.edu.hk,student,Alice,IT114115-Demo
`);
    process.exit(0);
  }

  if (userList.length === 0) {
    console.log('⚠️ No valid users found to import.');
    process.exit(0);
  }

  console.log(`🚀 Starting batch import of ${userList.length} user(s)...\n`);

  let createdCount = 0;
  let updatedCount = 0;
  let failedCount = 0;

  const verifyEmail = Boolean(args['verify-email']);
  for (const user of userList) {
    try {
      const res = await importSingleUser({ ...user, verifyEmail });
      if (res.isNew) createdCount++;
      else updatedCount++;
    } catch (err) {
      console.error(`  ❌ Failed to import ${user.email}:`, err.message);
      failedCount++;
    }
  }

  console.log(`\n==========================================================`);
  console.log(`✅ Batch Import Complete!`);
  console.log(`   • Total:   ${userList.length}`);
  console.log(`   • Created: ${createdCount}`);
  console.log(`   • Updated: ${updatedCount}`);
  console.log(`   • Failed:  ${failedCount}`);
  console.log(`==========================================================\n`);
}

main().catch(err => {
  console.error('Fatal error during batch import:', err);
  process.exit(1);
});
