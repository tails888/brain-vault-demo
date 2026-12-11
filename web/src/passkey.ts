import { api } from './api';

/** What this device calls it: Face ID and Touch ID on Apple devices, the fingerprint or screen lock elsewhere. */
export function passkeyName(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'Face ID';
  if (/Macintosh/.test(ua)) return 'Touch ID';
  if (/Windows/.test(ua)) return 'Windows Hello';
  return 'fingerprint or screen lock';
}

/** Can this browser do it at all? */
export const passkeysWork = () => typeof window.PublicKeyCredential === 'function' && window.isSecureContext;

/** The person closed the Face ID sheet or it timed out: not a failure worth an error message. */
const gaveUp = (err: unknown) => err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError');

/** Sign in with the device's own lock. Resolves to false when the person backed out. */
export async function signInWithPasskey(): Promise<boolean> {
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const question = await api.passkeyQuestion();
  let answer;
  try {
    answer = await startAuthentication({ optionsJSON: question.options as Parameters<typeof startAuthentication>[0]['optionsJSON'] });
  } catch (err) {
    if (gaveUp(err)) return false;
    throw new Error('This device could not sign in that way. Use the password.');
  }
  await api.passkeyLogin(question.ticket, answer);
  return true;
}

/** Let this device sign in with its own lock from now on. Resolves to null when the person backed out. */
export async function addPasskey(password: string) {
  const { startRegistration } = await import('@simplewebauthn/browser');
  const question = await api.passkeyAddQuestion(password);
  let answer;
  try {
    answer = await startRegistration({ optionsJSON: question.options as Parameters<typeof startRegistration>[0]['optionsJSON'] });
  } catch (err) {
    if (gaveUp(err)) return null;
    if (err instanceof Error && err.name === 'InvalidStateError') throw new Error('This device is already added.');
    throw new Error('This device could not be added. It may have no Face ID, fingerprint or screen lock set up.');
  }
  return api.passkeyAdd(question.ticket, answer);
}
