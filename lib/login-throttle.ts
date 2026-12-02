/** After 5 wrong passwords for the same email within 15 minutes, sign-in for that email pauses for 5 minutes (this browser). The sign-in server adds its own limits. */
export const LOGIN_FAIL_LIMIT = 5;
const LOGIN_FAIL_WINDOW_MS = 15 * 60_000, LOGIN_PAUSE_MS = 5 * 60_000;
type LoginFails = { count: number; first: number; pausedUntil?: number };
const failKey = (email: string) => `sheplates_login_fails:${email.trim().toLowerCase()}`;
function readFails(email: string): LoginFails | null { try { const raw = localStorage.getItem(failKey(email)); return raw ? JSON.parse(raw) as LoginFails : null; } catch { return null; } }
export function loginPausedForMinutes(email: string, now = Date.now()): number {
  const f = readFails(email);
  return f?.pausedUntil && f.pausedUntil > now ? Math.ceil((f.pausedUntil - now) / 60_000) : 0;
}
export function noteLoginFailure(email: string, now = Date.now()) {
  try {
    const old = readFails(email);
    const fresh = old && now - old.first < LOGIN_FAIL_WINDOW_MS ? old : { count: 0, first: now };
    const next: LoginFails = { count: fresh.count + 1, first: fresh.first };
    if (next.count >= LOGIN_FAIL_LIMIT) next.pausedUntil = now + LOGIN_PAUSE_MS;
    localStorage.setItem(failKey(email), JSON.stringify(next));
  } catch { /* storage unavailable: the server limits still apply */ }
}
export function clearLoginFailures(email: string) { try { localStorage.removeItem(failKey(email)); } catch { /* ignore */ } }

