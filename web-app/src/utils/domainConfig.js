// Centralized institutional domain configuration (fail-closed exact matching)
export const TEACHER_DOMAINS = (import.meta.env.VITE_TEACHER_DOMAINS || 'vtc.edu.hk')
  .split(',')
  .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
  .filter((d) => Boolean(d) && d !== '*');

export const STUDENT_DOMAINS = (import.meta.env.VITE_STUDENT_DOMAINS || 'stu.vtc.edu.hk')
  .split(',')
  .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
  .filter((d) => Boolean(d) && d !== '*');

export const INSTITUTION_NAME = import.meta.env.VITE_INSTITUTION_NAME || 'VTC';

function safeCompileRegex(pattern, envName) {
  if (!pattern || typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 256) {
    if (trimmed.length > 256) {
      console.error(`[domainConfig] Ignoring ${envName}: regex exceeds 256 characters.`);
    }
    return null;
  }
  try {
    return new RegExp(trimmed, 'i');
  } catch (err) {
    console.error(`[domainConfig] Invalid regex in ${envName}:`, err.message);
    return null;
  }
}

export const STUDENT_USERNAME_REGEX = safeCompileRegex(
  import.meta.env.VITE_STUDENT_USERNAME_REGEX,
  'VITE_STUDENT_USERNAME_REGEX'
);

export const TEACHER_USERNAME_REGEX = safeCompileRegex(
  import.meta.env.VITE_TEACHER_USERNAME_REGEX,
  'VITE_TEACHER_USERNAME_REGEX'
);

// Fail-closed by default: ambiguous same-domain usernames require explicit opt-in
export const DEFAULT_TO_STUDENT = import.meta.env.VITE_DEFAULT_TO_STUDENT === 'true';

// Whitelist of accounts permitted to share physical smartphone passkeys across roles (empty by default)
export const PASSKEY_DEVICE_SHARING_WHITELIST = (import.meta.env.VITE_PASSKEY_DEVICE_SHARING_WHITELIST || '')
  .split(',')
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

/**
 * Checks if an email is whitelisted for passkey sharing or self-service unlinking.
 * @param {string} email
 * @returns {boolean}
 */
export function isPasskeySharingWhitelisted(email) {
  if (!email || typeof email !== 'string') return false;
  return PASSKEY_DEVICE_SHARING_WHITELIST.includes(email.trim().toLowerCase());
}

/**
 * Extracts username from email address.
 * @param {string} email
 * @returns {string}
 */
export function getEmailUsername(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return '';
  const clean = email.trim().toLowerCase();
  const atIndex = clean.lastIndexOf('@');
  return clean.substring(0, atIndex);
}

/**
 * Extracts and cleans the domain from an email address.
 * @param {string} email
 * @returns {string}
 */
export function getEmailDomain(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return '';
  const clean = email.trim().toLowerCase();
  const atIndex = clean.lastIndexOf('@');
  return clean.substring(atIndex + 1);
}

/**
 * Checks if username matches student pattern.
 * @param {string} username
 * @returns {boolean}
 */
export function isStudentUsername(username) {
  return Boolean(STUDENT_USERNAME_REGEX && STUDENT_USERNAME_REGEX.test(username));
}

/**
 * Checks if username matches teacher pattern.
 * @param {string} username
 * @returns {boolean}
 */
export function isTeacherUsername(username) {
  return Boolean(TEACHER_USERNAME_REGEX && TEACHER_USERNAME_REGEX.test(username));
}

/**
 * Derives role ('teacher' | 'student' | null) from email address.
 * Uses strict exact domain matching (no wildcards or implicit subdomain escalation).
 * @param {string} email
 * @returns {'teacher' | 'student' | null}
 */
export function deriveRoleFromEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return null;
  const username = getEmailUsername(email);
  const domain = getEmailDomain(email);
  if (!username || !domain) return null;

  const isStudentDom = STUDENT_DOMAINS.includes(domain);
  const isTeacherDom = TEACHER_DOMAINS.includes(domain);

  if (!isStudentDom && !isTeacherDom) return null;

  // 1. Username regex check strictly within matching domain boundaries
  if (isStudentDom && isStudentUsername(username)) return 'student';
  if (isTeacherDom && isTeacherUsername(username)) return 'teacher';

  // 2. Shared same-domain check
  if (isStudentDom && isTeacherDom) {
    return DEFAULT_TO_STUDENT ? 'student' : null;
  }

  // 3. Disjoint exact domains
  if (isStudentDom) return 'student';
  if (isTeacherDom) return 'teacher';

  return null;
}

/**
 * Checks if an email belongs to a student domain or role.
 * @param {string} email
 * @returns {boolean}
 */
export function isStudentEmail(email) {
  return deriveRoleFromEmail(email) === 'student';
}

/**
 * Checks if an email belongs to a teacher domain or role.
 * @param {string} email
 * @returns {boolean}
 */
export function isTeacherEmail(email) {
  return deriveRoleFromEmail(email) === 'teacher';
}

/**
 * Validates if an email is an authorized institutional email.
 * @param {string} email
 * @returns {boolean}
 */
export function isValidInstitutionalEmail(email) {
  return deriveRoleFromEmail(email) !== null;
}

/**
 * Returns true when teachers and students share at least one institutional email domain
 * without regex-based disambiguation (roles are distinguished via Firebase Auth custom claims).
 * @returns {boolean}
 */
export function isSharedInstitutionalDomain() {
  const hasOverlap = STUDENT_DOMAINS.some((d) => TEACHER_DOMAINS.includes(d));
  return hasOverlap && !STUDENT_USERNAME_REGEX && !TEACHER_USERNAME_REGEX;
}

/**
 * Returns formatted human-readable list of allowed domains for UI validation and placeholders.
 * @returns {string} e.g. "@stu.vtc.edu.hk or @vtc.edu.hk"
 */
export function getAllowedDomainsDescription() {
  const allDomains = [...STUDENT_DOMAINS, ...TEACHER_DOMAINS].map((d) => `@${d}`);
  return [...new Set(allDomains)].join(' or ');
}
