import { describe, it, expect } from 'vitest';
import { parseSafeInternalPasskeyUrl } from './qrUrlUtils';

describe('parseSafeInternalPasskeyUrl', () => {
  const origin = 'https://it114115-2627.web.app';

  it('allows valid same-origin passkey routes', () => {
    expect(parseSafeInternalPasskeyUrl(`${origin}/mobile-login?session=abc&token=123`, origin)).toBe(
      `${origin}/mobile-login?session=abc&token=123`
    );
    expect(parseSafeInternalPasskeyUrl('/pair-phone?token=tok1', origin)).toBe(
      `${origin}/pair-phone?token=tok1`
    );
    expect(parseSafeInternalPasskeyUrl('/verify-passkey?classId=c1&bingoId=b1', origin)).toBe(
      `${origin}/verify-passkey?classId=c1&bingoId=b1`
    );
    expect(parseSafeInternalPasskeyUrl(`${origin}/lecture-verify?classId=c1&bingoId=b1&token=t1`, origin)).toBe(
      `${origin}/lecture-verify?classId=c1&bingoId=b1&token=t1`
    );
  });

  it('blocks javascript: DOM XSS payloads even when containing http substring', () => {
    expect(parseSafeInternalPasskeyUrl('javascript:alert(1)//http://x', origin)).toBeNull();
    expect(parseSafeInternalPasskeyUrl('JAVASCRIPT:fetch("https://evil.test")', origin)).toBeNull();
    expect(parseSafeInternalPasskeyUrl('data:text/html,<script>alert(1)</script>//http', origin)).toBeNull();
  });

  it('blocks cross-origin open redirect phishing URLs and protocol-relative URLs', () => {
    expect(parseSafeInternalPasskeyUrl('https://evil.example/mobile-login?session=abc', origin)).toBeNull();
    expect(parseSafeInternalPasskeyUrl('//evil.example/mobile-login', origin)).toBeNull();
  });

  it('blocks same-origin non-passkey routes', () => {
    expect(parseSafeInternalPasskeyUrl(`${origin}/admin`, origin)).toBeNull();
    expect(parseSafeInternalPasskeyUrl('/teacher/classes', origin)).toBeNull();
  });
});
