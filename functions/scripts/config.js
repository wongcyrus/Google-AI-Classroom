// Centralized configuration for Cloud Functions
export const FUNCTION_REGION = process.env.FUNCTION_REGION || process.env.FIREBASE_REGION || 'asia-east2';

// CORS origins for callable functions (true reflects request origin dynamically, authenticated via request.auth)
export const CORS_ORIGINS = true;


// Genkit AI Model parameters
export const AI_MODEL = 'gemini-3.5-flash-lite';
export const AI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
export const DEFAULT_LECTURE_AI_MODEL = 'gemini-3.8-flash';
export const SUPPORTED_LECTURE_AI_MODELS = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
export const VERTEX_AI_LOCATION = 'global';
export const AI_TEMPERATURE = 0;
export const AI_TOP_P = 0.1;

// Permissive safety settings for classroom transcription & multimodal analysis
// Prevents false-positive blocks on authentic classroom discussions (e.g. healthcare, social issues, Cantonese idioms)
export const DEFAULT_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
];

// Job-specific configurations
export const ZIP_COMPRESSION_LEVEL = 9;
export const VIDEO_FRAME_RATE = 1;

// Storage related constants
export const MAX_SCREENSHOT_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_CLASS_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

// Institutional domain configuration for multi-school deployment
export const TEACHER_EMAIL_DOMAINS = (process.env.TEACHER_EMAIL_DOMAINS || 'vtc.edu.hk')
  .split(',')
  .map(d => d.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);

// Runtime project detection safeguard: Cloud Functions automatically inject GCLOUD_PROJECT or FIREBASE_CONFIG
const _detectedProjectId = process.env.GCLOUD_PROJECT || (() => {
  try { return JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId; } catch { return ''; }
})() || '';
const _isDevRuntime = _detectedProjectId === 'it114115-dev-2026' || _detectedProjectId.includes('dev');
const _fallbackStudentDomains = _isDevRuntime ? 'stu.vtc.edu.hk,gmail.com' : 'stu.vtc.edu.hk';

export const STUDENT_EMAIL_DOMAINS = (process.env.STUDENT_EMAIL_DOMAINS || _fallbackStudentDomains)
  .split(',')
  .map(d => d.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);

// Optional username regex patterns for same-domain or fine-grained disambiguation
export const STUDENT_USERNAME_REGEX = process.env.STUDENT_USERNAME_REGEX ? new RegExp(process.env.STUDENT_USERNAME_REGEX, 'i') : null;
export const TEACHER_USERNAME_REGEX = process.env.TEACHER_USERNAME_REGEX ? new RegExp(process.env.TEACHER_USERNAME_REGEX, 'i') : null;

// Default fallback to student for ambiguous / same-domain signups
export const DEFAULT_TO_STUDENT = process.env.DEFAULT_TO_STUDENT !== 'false';

// Whitelist of accounts permitted to share physical smartphone passkeys across roles (configure via env var if needed)
export const PASSKEY_DEVICE_SHARING_WHITELIST = (process.env.PASSKEY_DEVICE_SHARING_WHITELIST || '')
  .split(',')
  .map(d => d.trim().toLowerCase())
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
 * Derives user role ('teacher' | 'student' | null) from an email address based on configured domains and username patterns.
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

  const matchesTarget = (targetDomain) => targetDomain === '*' || domain === targetDomain || domain.endsWith('.' + targetDomain);

  const isStudentDomain = STUDENT_EMAIL_DOMAINS.some(matchesTarget);
  const isTeacherDomain = TEACHER_EMAIL_DOMAINS.some(matchesTarget);

  if (!isStudentDomain && !isTeacherDomain) {
    return null;
  }

  const exactStudentDomain = STUDENT_EMAIL_DOMAINS.some(d => d === '*' || domain === d);
  const exactTeacherDomain = TEACHER_EMAIL_DOMAINS.some(d => d === '*' || domain === d);

  // 1. Username Regex check takes precedence ONLY within matching domain boundaries
  if (isStudentDomain && STUDENT_USERNAME_REGEX && STUDENT_USERNAME_REGEX.test(username)) {
    return 'student';
  }
  if (isTeacherDomain && (!isStudentDomain || exactTeacherDomain) && TEACHER_USERNAME_REGEX && TEACHER_USERNAME_REGEX.test(username)) {
    return 'teacher';
  }

  // 2. Check for same-domain or wildcard overlap
  const isSameDomain = exactStudentDomain && exactTeacherDomain;

  if (isSameDomain) {
    return DEFAULT_TO_STUDENT ? 'student' : null;
  }

  // 3. Subdomain hierarchy (student subdomains win over parent teacher domains, e.g. stu.vtc.edu.hk vs vtc.edu.hk)
  if (isStudentDomain) {
    return 'student';
  }
  if (isTeacherDomain) {
    return 'teacher';
  }

  return DEFAULT_TO_STUDENT ? 'student' : null;
}

export function getAllowedEmailDomainsDescription() {
  const allDomains = [...STUDENT_EMAIL_DOMAINS, ...TEACHER_EMAIL_DOMAINS].map(d => d === '*' ? '* (any domain)' : '@' + d);
  return [...new Set(allDomains)].join(' or ');
}
