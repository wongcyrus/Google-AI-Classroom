// Centralized configuration for Cloud Functions (Single Source of Truth)
export const FUNCTION_REGION = process.env.FUNCTION_REGION || process.env.FIREBASE_REGION || 'asia-east2';

// Runtime project detection from Cloud Functions environment (never default across environments)
const _detectedProjectId = (
  process.env.GCLOUD_PROJECT ||
  process.env.GOOGLE_CLOUD_PROJECT ||
  (() => {
    try { return JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId || ''; } catch { return ''; }
  })() ||
  ''
).trim();

const _customOrigins = (process.env.CUSTOM_DOMAINS || '')
  .split(',')
  .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
  .filter(Boolean)
  .map((host) => `https://${host}`);

const _isExplicitLocalEmulator =
  process.env.FUNCTIONS_EMULATOR === 'true' ||
  process.env.ALLOW_LOCALHOST_ORIGINS === 'true';

// Explicit CORS origin allowlist for callable functions (never wildcard `true`)
export const CORS_ORIGINS = [
  ...new Set([
    ...(_detectedProjectId
      ? [`https://${_detectedProjectId}.web.app`, `https://${_detectedProjectId}.firebaseapp.com`]
      : []),
    ..._customOrigins,
    ...(_isExplicitLocalEmulator
      ? [
          'http://localhost:5173',
          'http://localhost:3000',
          'http://localhost:4173',
          'http://127.0.0.1:5173',
          'http://127.0.0.1:3000',
          'http://127.0.0.1:4173',
        ]
      : []),
  ]),
];

// Genkit AI Model parameters
export const AI_MODEL = 'gemini-3.5-flash-lite';
export const AI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
export const DEFAULT_LECTURE_AI_MODEL = 'gemini-3.8-flash';
export const SUPPORTED_LECTURE_AI_MODELS = [
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
];
export const VERTEX_AI_LOCATION = 'global';
export const AI_TEMPERATURE = 0;
export const AI_TOP_P = 0.1;

// Balanced safety settings for classroom transcription & multimodal analysis (never BLOCK_NONE globally)
export const DEFAULT_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
];

// Job-specific configurations
export const ZIP_COMPRESSION_LEVEL = 9;
export const VIDEO_FRAME_RATE = 1;

// Storage related constants
export const MAX_SCREENSHOT_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_CLASS_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

// Institutional domain configuration (no automatic gmail.com fallback based on project ID substrings)
export const TEACHER_EMAIL_DOMAINS = (process.env.TEACHER_EMAIL_DOMAINS || 'vtc.edu.hk')
  .split(',')
  .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
  .filter((d) => Boolean(d) && d !== '*');

export const STUDENT_EMAIL_DOMAINS = (process.env.STUDENT_EMAIL_DOMAINS || 'stu.vtc.edu.hk')
  .split(',')
  .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
  .filter((d) => Boolean(d) && d !== '*');

function safeCompileUsernameRegex(pattern, envName) {
  if (!pattern || typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  if (trimmed.length > 256) {
    console.error(`[config] Ignoring ${envName}: regex exceeds 256 characters.`);
    return null;
  }
  try {
    return new RegExp(trimmed, 'i');
  } catch (err) {
    console.error(`[config] Invalid regex in ${envName}:`, err.message);
    return null;
  }
}

// Optional username regex patterns for same-domain disambiguation
export const STUDENT_USERNAME_REGEX = safeCompileUsernameRegex(
  process.env.STUDENT_USERNAME_REGEX,
  'STUDENT_USERNAME_REGEX'
);
export const TEACHER_USERNAME_REGEX = safeCompileUsernameRegex(
  process.env.TEACHER_USERNAME_REGEX,
  'TEACHER_USERNAME_REGEX'
);

// Fail-closed by default: ambiguous/unmatched usernames return null unless explicitly opted in
export const DEFAULT_TO_STUDENT = process.env.DEFAULT_TO_STUDENT === 'true';

// When true, all client-side self-signup attempts are rejected in beforeusercreated (defense-in-depth alongside Identity Platform disabled_user_signup)
export const DISABLE_SELF_SIGNUP = process.env.DISABLE_SELF_SIGNUP === 'true';

// Whitelist of accounts permitted to share physical smartphone passkeys across roles (empty by default)
export const PASSKEY_DEVICE_SHARING_WHITELIST = (process.env.PASSKEY_DEVICE_SHARING_WHITELIST || '')
  .split(',')
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

/**
 * Checks if an email is whitelisted for multi-role / shared-device passkey pairing.
 * @param {string} email
 * @returns {boolean}
 */
export function isPasskeySharingWhitelisted(email) {
  if (!email || typeof email !== 'string') return false;
  return PASSKEY_DEVICE_SHARING_WHITELIST.includes(email.trim().toLowerCase());
}

/**
 * Derives user role ('teacher' | 'student' | null) from an email address based on exact configured domains.
 * Never grants teacher role via implicit wildcard or arbitrary subdomains (e.g. alumni.vtc.edu.hk -> null).
 * @param {string} email
 * @returns {'teacher' | 'student' | null}
 */
export function deriveUserRole(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return null;
  const cleanEmail = email.trim().toLowerCase();
  const atIndex = cleanEmail.lastIndexOf('@');
  const username = cleanEmail.substring(0, atIndex);
  const domain = cleanEmail.substring(atIndex + 1);

  if (!username || !domain) return null;

  // Strict exact domain matching — never wildcard '*' or implicit subdomain escalation
  const isStudentDomain = STUDENT_EMAIL_DOMAINS.includes(domain);
  const isTeacherDomain = TEACHER_EMAIL_DOMAINS.includes(domain);

  if (!isStudentDomain && !isTeacherDomain) {
    return null;
  }

  // 1. Username regex disambiguation strictly within matching domain boundaries
  if (isStudentDomain && STUDENT_USERNAME_REGEX && STUDENT_USERNAME_REGEX.test(username)) {
    return 'student';
  }
  if (isTeacherDomain && (!isStudentDomain || isTeacherDomain) && TEACHER_USERNAME_REGEX && TEACHER_USERNAME_REGEX.test(username)) {
    if (!isStudentDomain || (isTeacherDomain && isStudentDomain)) {
      return 'teacher';
    }
  }

  // 2. Shared same-domain configuration (e.g. both teacher and student use @myschool.edu)
  if (isStudentDomain && isTeacherDomain) {
    return DEFAULT_TO_STUDENT ? 'student' : null;
  }

  // 3. Disjoint exact domains
  if (isStudentDomain) {
    return 'student';
  }
  if (isTeacherDomain) {
    return 'teacher';
  }

  return null;
}

export function isTeacherDomainEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return false;
  const cleanEmail = email.trim().toLowerCase();
  const atIndex = cleanEmail.lastIndexOf('@');
  const username = cleanEmail.substring(0, atIndex);
  const domain = cleanEmail.substring(atIndex + 1);
  if (!username || !domain) return false;
  return TEACHER_EMAIL_DOMAINS.includes(domain);
}

export function getAllowedEmailDomainsDescription() {
  const allDomains = [...STUDENT_EMAIL_DOMAINS, ...TEACHER_EMAIL_DOMAINS].map((d) => '@' + d);
  return [...new Set(allDomains)].join(' or ');
}
