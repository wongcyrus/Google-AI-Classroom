/**
 * Mobile Device Fingerprint Utility
 *
 * Generates and persists a cryptographically random device identifier in the mobile browser's
 * local storage to enforce the strict 1-Student = 1-Device = 1-Passkey security constraint.
 */

const STORAGE_KEY = 'gemini_assistant_device_fingerprint';
let inMemoryDeviceFingerprint = null;

function generateSecureFingerprintId() {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return `mdev_${crypto.randomUUID()}`;
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `mdev_${hex}`;
    }
  }
  throw new Error('Cryptographically secure random generator is unavailable in this browser.');
}

/**
 * Retrieves the persistent device fingerprint or creates a cryptographically strong one if not present.
 * Never falls back to predictable timestamps.
 * @returns {string} Unique device fingerprint prefixed with 'mdev_'
 */
export function getOrCreateDeviceFingerprint() {
  try {
    let fp = localStorage.getItem(STORAGE_KEY);
    if (fp && fp.startsWith('mdev_') && fp.length >= 20 && !fp.startsWith('mdev_fallback_')) {
      inMemoryDeviceFingerprint = fp;
      return fp;
    }

    fp = inMemoryDeviceFingerprint || generateSecureFingerprintId();
    inMemoryDeviceFingerprint = fp;
    localStorage.setItem(STORAGE_KEY, fp);
    return fp;
  } catch (err) {
    console.warn('[DeviceFingerprint] LocalStorage unavailable; using cryptographically strong in-memory identifier:', err);
    if (!inMemoryDeviceFingerprint) {
      inMemoryDeviceFingerprint = generateSecureFingerprintId();
    }
    return inMemoryDeviceFingerprint;
  }
}

/**
 * Resets the device fingerprint (useful for automated testing)
 */
export function clearDeviceFingerprint() {
  inMemoryDeviceFingerprint = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore error in restricted storage
  }
}
