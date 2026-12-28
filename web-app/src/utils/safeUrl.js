/**
 * Strict URL validation and external-navigation helpers.
 * Prevents javascript:/data: XSS, open-redirect phishing, and tabnabbing (noopener,noreferrer).
 */

export const TRUSTED_GOOGLE_DRIVE_HOSTS = Object.freeze([
  'drive.google.com',
  'docs.google.com',
]);

export const TRUSTED_MEDIA_HOSTS = Object.freeze([
  'firebasestorage.googleapis.com',
  'storage.googleapis.com',
  'drive.google.com',
  'docs.google.com',
  'youtube.com',
  'www.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
]);

/**
 * Validates that a URL uses an allowed safe scheme (https:, or http: only on localhost in dev)
 * and optionally matches a strict hostname allowlist.
 *
 * @param {string} rawUrl
 * @param {Object} [options]
 * @param {string[]} [options.allowedHosts] - Optional exact host allowlist
 * @param {boolean} [options.allowBlob=false] - Allow blob: URLs for local previews
 * @returns {string} Validated normalized href, or '' if invalid/untrusted
 */
export function toSafeHttpUrl(rawUrl, { allowedHosts = null, allowBlob = false } = {}) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  // Block ASCII control chars or whitespace injection
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return '';
  }

  if (allowBlob && trimmed.startsWith('blob:')) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();

    const isLocalHost = host === 'localhost' || host === '127.0.0.1';
    if (protocol !== 'https:' && !(protocol === 'http:' && isLocalHost)) {
      return '';
    }

    if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
      const normalizedAllowed = allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean);
      if (!normalizedAllowed.includes(host)) {
        return '';
      }
    }

    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Validates a Google Drive or Google Docs HTTPS URL.
 * @param {string} rawUrl
 * @returns {string}
 */
export function toSafeDriveUrl(rawUrl) {
  return toSafeHttpUrl(rawUrl, { allowedHosts: TRUSTED_GOOGLE_DRIVE_HOSTS });
}

/**
 * Validates a trusted media/storage/Drive/YouTube HTTPS URL.
 * @param {string} rawUrl
 * @returns {string}
 */
export function toSafeMediaUrl(rawUrl, { allowBlob = false } = {}) {
  return toSafeHttpUrl(rawUrl, { allowedHosts: TRUSTED_MEDIA_HOSTS, allowBlob });
}

/**
 * Opens an external URL only after strict URL validation, always enforcing noopener,noreferrer.
 * @param {string} rawUrl
 * @param {Object} [options]
 * @returns {Window|null}
 */
export function openSafeExternalUrl(rawUrl, options = {}) {
  const safeUrl = toSafeHttpUrl(rawUrl, options);
  if (!safeUrl || typeof window === 'undefined' || typeof window.open !== 'function') {
    return null;
  }
  return window.open(safeUrl, '_blank', 'noopener,noreferrer');
}
