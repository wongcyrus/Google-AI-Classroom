export const ALLOWED_PASSKEY_PATHS = [
  '/mobile-login',
  '/pair-phone',
  '/verify-passkey',
  '/lecture-verify',
];

/**
 * Validates a scanned QR payload and returns a safe same-origin URL
 * restricted to known internal passkey routes. Prevents DOM XSS (javascript:)
 * and open-redirect phishing via malicious QR codes.
 *
 * @param {string} rawUrl
 * @param {string} [currentOrigin]
 * @returns {string|null}
 */
export function parseSafeInternalPasskeyUrl(
  rawUrl,
  currentOrigin = typeof window !== 'undefined' ? window.location.origin : ''
) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || !currentOrigin) return null;

  // Reject protocol-relative URLs (//evil.com/...)
  if (trimmed.startsWith('//')) return null;

  let parsed;
  try {
    if (trimmed.startsWith('/')) {
      parsed = new URL(trimmed, currentOrigin);
    } else if (/^https?:\/\//i.test(trimmed)) {
      parsed = new URL(trimmed);
    } else {
      return null;
    }
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }

  if (parsed.origin !== currentOrigin) {
    return null;
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
  const isAllowedRoute = ALLOWED_PASSKEY_PATHS.some(
    (route) => normalizedPath === route || normalizedPath.startsWith(`${route}/`)
  );
  if (!isAllowedRoute) {
    return null;
  }

  return parsed.href;
}
