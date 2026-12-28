import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { resolveExplicitProjectId } from './_projectGuard.mjs';

const argv = process.argv.slice(2);
const projectId = resolveExplicitProjectId({
  argv,
  allowProduction: true,
  prodConfirmFlag: '--confirm-production',
  usage: 'node admin/scripts/verifyUser.js --project=<projectId> [--confirm-production] <email1> [email2...]',
});

const emails = argv.filter((a) => !a.startsWith('-') && a !== projectId && a.includes('@'));
if (emails.length === 0) {
  console.error('❌ ERROR: At least one explicit email address is required (hardcoded default list removed).');
  process.exit(1);
}

initializeApp({ projectId });
const auth = getAuth();

console.log(`Verifying users on project: ${projectId}`);

Promise.all(
  emails.map(async (email) => {
    try {
      const userRecord = await auth.getUserByEmail(email);
      if (userRecord.emailVerified) {
        console.log(`✅ Email ${email} is already verified.`);
        return;
      }
      await auth.updateUser(userRecord.uid, { emailVerified: true });
      console.log(`✅ Successfully verified email for: ${email}`);
    } catch (error) {
      console.error(`❌ Error verifying user ${email}:`, error.message);
    }
  })
).then(() => {
  console.log('Done!');
});
