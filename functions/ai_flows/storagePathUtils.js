import { HttpsError } from 'firebase-functions/v2/https';
import { getStorage } from 'firebase-admin/storage';

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

function resolveExpectedBucketName(explicitBucketName) {
  if (typeof explicitBucketName === 'string' && explicitBucketName.trim()) {
    return explicitBucketName.trim().toLowerCase();
  }
  try {
    const defaultBucket = getStorage().bucket()?.name;
    if (typeof defaultBucket === 'string' && defaultBucket.trim()) {
      return defaultBucket.trim().toLowerCase();
    }
  } catch {
    // Storage may be uninitialized in isolated unit tests
  }
  const envBucket = process.env.STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET || '';
  if (envBucket.trim()) return envBucket.trim().toLowerCase();
  const proj = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '';
  return proj ? `${proj.trim().toLowerCase()}.firebasestorage.app` : '';
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpsError('invalid-argument', 'Malformed URL encoding in storage path.');
  }
}

/**
 * Extracts and normalizes a Cloud Storage object path from either a raw relative path,
 * a gs://<bucket>/<path> URI, or a Firebase Storage download URL belonging to the same bucket.
 * Rejects path traversal ('..'), backslashes, null bytes, foreign buckets, and arbitrary HTTP URLs.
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

  const expectedBucket = resolveExpectedBucketName(bucketName);

  // Handle gs://bucket/object URIs
  if (trimmed.startsWith('gs://')) {
    const rest = trimmed.slice(5);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0 || slashIdx === rest.length - 1) {
      throw new HttpsError('invalid-argument', 'Malformed gs:// storage URI.');
    }
    const uriBucket = rest.slice(0, slashIdx).toLowerCase();
    const objPath = rest.slice(slashIdx + 1);
    if (!expectedBucket || uriBucket !== expectedBucket) {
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
      if (parsed.protocol !== 'https:') {
        throw new HttpsError('invalid-argument', 'YouTube URLs must use HTTPS.');
      }
      return { path: trimmed, isYoutube: true };
    }

    // Firebase Storage download URLs: https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<encodedPath>
    if (host === 'firebasestorage.googleapis.com') {
      const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsed.pathname);
      if (!m) {
        throw new HttpsError('permission-denied', 'Unrecognized Firebase Storage URL format.');
      }
      const urlBucket = safeDecodeURIComponent(m[1]).toLowerCase();
      if (!expectedBucket || urlBucket !== expectedBucket) {
        throw new HttpsError('permission-denied', 'Cross-bucket Firebase Storage URL is not permitted.');
      }
      const decodedPath = safeDecodeURIComponent(m[2]);
      return { path: validateRelativeObjectPath(decodedPath), isYoutube: false };
    }

    // Google Cloud Storage signed URLs: https://storage.googleapis.com/<bucket>/<object>
    if (host === 'storage.googleapis.com') {
      const cleanPathname = parsed.pathname.replace(/^\/+/, '');
      const slashIdx = cleanPathname.indexOf('/');
      if (slashIdx <= 0) {
        throw new HttpsError('permission-denied', 'Unrecognized Cloud Storage URL format.');
      }
      const urlBucket = safeDecodeURIComponent(cleanPathname.slice(0, slashIdx)).toLowerCase();
      if (!expectedBucket || urlBucket !== expectedBucket) {
        throw new HttpsError('permission-denied', 'Cross-bucket Cloud Storage URL is not permitted.');
      }
      const decodedPath = safeDecodeURIComponent(cleanPathname.slice(slashIdx + 1));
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
  if (typeof objPath !== 'string' || objPath.includes('\\') || objPath.includes('\0') || /[\r\n]/.test(objPath)) {
    throw new HttpsError('invalid-argument', 'Invalid characters in storage object path.');
  }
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
