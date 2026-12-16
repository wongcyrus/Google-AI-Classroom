import { HttpsError } from 'firebase-functions/v2/https';

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

/**
 * Extracts and normalizes a Cloud Storage object path from either a raw relative path,
 * a gs://<bucket>/<path> URI, or a Firebase Storage download URL belonging to the same bucket.
 * Rejects path traversal ('..'), backslashes, foreign buckets, and arbitrary HTTP URLs.
 *
 * @param {string} rawPath
 * @param {object} [options]
 * @param {string} [options.bucketName]
 * @param {boolean} [options.allowYoutube]
 * @returns {{ path: string, isYoutube: boolean }}
 */
export function normalizeStorageObjectPath(rawPath, { bucketName = '', allowYoutube = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new HttpsError('invalid-argument', 'A valid storage path is required.');
  }

  const trimmed = rawPath.trim();

  if (trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new HttpsError('invalid-argument', 'Invalid characters in storage path.');
  }

  // Handle gs://bucket/object URIs
  if (trimmed.startsWith('gs://')) {
    const rest = trimmed.slice(5);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0 || slashIdx === rest.length - 1) {
      throw new HttpsError('invalid-argument', 'Malformed gs:// storage URI.');
    }
    const uriBucket = rest.slice(0, slashIdx).toLowerCase();
    const objPath = rest.slice(slashIdx + 1);
    if (bucketName && uriBucket !== bucketName.toLowerCase()) {
      throw new HttpsError('permission-denied', 'Cross-bucket Cloud Storage URI is not permitted.');
    }
    return { path: validateRelativeObjectPath(objPath), isYoutube: false };
  }

  // Handle http(s):// URLs
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HttpsError('invalid-argument', 'Malformed media URL.');
    }

    const host = parsed.hostname.toLowerCase();
    if (allowYoutube && ALLOWED_YOUTUBE_HOSTS.has(host)) {
      return { path: trimmed, isYoutube: true };
    }

    // Firebase Storage download URLs: https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<encodedPath>
    if (host === 'firebasestorage.googleapis.com') {
      const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsed.pathname);
      if (!m) {
        throw new HttpsError('permission-denied', 'Unrecognized Firebase Storage URL format.');
      }
      const urlBucket = decodeURIComponent(m[1]).toLowerCase();
      if (bucketName && urlBucket !== bucketName.toLowerCase()) {
        throw new HttpsError('permission-denied', 'Cross-bucket Firebase Storage URL is not permitted.');
      }
      const decodedPath = decodeURIComponent(m[2]);
      return { path: validateRelativeObjectPath(decodedPath), isYoutube: false };
    }

    // Google Cloud Storage signed URLs: https://storage.googleapis.com/<bucket>/<object>
    if (host === 'storage.googleapis.com') {
      const cleanPathname = parsed.pathname.replace(/^\/+/, '');
      const slashIdx = cleanPathname.indexOf('/');
      if (slashIdx <= 0) {
        throw new HttpsError('permission-denied', 'Unrecognized Cloud Storage URL format.');
      }
      const urlBucket = decodeURIComponent(cleanPathname.slice(0, slashIdx)).toLowerCase();
      if (bucketName && urlBucket !== bucketName.toLowerCase()) {
        throw new HttpsError('permission-denied', 'Cross-bucket Cloud Storage URL is not permitted.');
      }
      const decodedPath = decodeURIComponent(cleanPathname.slice(slashIdx + 1));
      return { path: validateRelativeObjectPath(decodedPath), isYoutube: false };
    }

    throw new HttpsError('permission-denied', 'Arbitrary external URLs are not permitted.');
  }

  // Reject any other URI scheme (file:, data:, ftp:, javascript:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new HttpsError('invalid-argument', 'Unsupported URI scheme in media path.');
  }

  return { path: validateRelativeObjectPath(trimmed), isYoutube: false };
}

function validateRelativeObjectPath(objPath) {
  const cleaned = objPath.replace(/^\/+/, '');
  if (!cleaned) {
    throw new HttpsError('invalid-argument', 'Storage object path cannot be empty.');
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HttpsError('invalid-argument', 'Path traversal or empty segments are not allowed in storage paths.');
    }
  }
  return cleaned;
}

/**
 * Validates that a Cloud Storage path/URL resides strictly under one of the allowed prefixes.
 *
 * @param {string} rawPath
 * @param {string[]} allowedPrefixes
 * @param {object} [options]
 * @returns {string} Normalized object path (or validated YouTube URL when allowYoutube=true)
 */
export function assertScopedStoragePath(rawPath, allowedPrefixes = [], options = {}) {
  const { path: normalized, isYoutube } = normalizeStorageObjectPath(rawPath, options);
  if (isYoutube) {
    return normalized;
  }

  const prefixes = (Array.isArray(allowedPrefixes) ? allowedPrefixes : [allowedPrefixes])
    .filter((p) => typeof p === 'string' && p.length > 0);

  if (prefixes.length === 0) {
    throw new HttpsError('permission-denied', 'No allowed storage prefixes configured for this operation.');
  }

  const matched = prefixes.some((prefix) => normalized.startsWith(prefix));
  if (!matched) {
    throw new HttpsError(
      'permission-denied',
      'Storage path is outside the authorized class/user scope.'
    );
  }
  return normalized;
}
