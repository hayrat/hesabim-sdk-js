import { describe, expect, it, vi } from 'vitest';
import { createHesabimClient } from './client.js';
import { AuthRequiredError, AuthUnavailableError, CallbackError } from './errors.js';
import type { HesabimClient } from './types.js';
import {
  CLIENT_ID,
  DAY_SEC,
  FLOW_KEY_PREFIX,
  ISSUER,
  REDIRECT_URI,
  accessToken,
  captureNavigation,
  deferred,
  flowExists,
  idToken,
  installClock,
  installFetch,
  installWebLocks,
  jsonResponse,
  nowSec,
  otherTabWrites,
  readStored,
  seedFlow,
  seedSession,
  serverNowSec,
  setUrl,
  storedRecord,
  tokenResponse,
} from './test-support/harness.js';
import type { FetchMock, TestClock } from './test-support/harness.js';

/**
 * The device clock never breaks sign-in, refresh or a running session.
 *
 * Every test here runs on two independent clocks: tokens are minted on the
 * SERVER clock (`serverNowSec`, the real time) while `installClock` moves the
 * DEVICE clock (`Date.now`) and the document's monotonic clock
 * (`performance.now`) under the SDK's feet.
 */

function client(overrides: Record<string, unknown> = {}): HesabimClient {
  return createHesabimClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    ...overrides,
  });
}

/** A device clock `shiftSec` away from the server's, on a whole second. */
function deviceClock(shiftSec = 0): TestClock {
  return installClock((serverNowSec() + shiftSec) * 1000);
}

/** Routes the token endpoint: a code exchange gets `nonce`, a refresh gets none. */
function tokenEndpoint(
  nonce: string,
  refresh: () => Response = () => jsonResponse(tokenResponse()),
): FetchMock {
  return installFetch({
    token: (body) =>
      body.get('grant_type') === 'authorization_code'
        ? jsonResponse(tokenResponse({ id_token: idToken({ nonce }) }))
        : refresh(),
  });
}

/** Completes a sign-in through this client's own code exchange. */
async function signInViaCallback(
  overrides: Record<string, unknown> = {},
): Promise<{ subject: HesabimClient; calls: FetchMock }> {
  const flow = seedFlow();
  const calls = tokenEndpoint(flow.nonce);
  setUrl(`/callback?code=abc&state=${flow.state}`);
  const subject = client(overrides);
  await subject.handleCallback();
  return { subject, calls };
}

describe('code exchange — no device clock in token validation', () => {
  it.each([
    ['a day behind', -DAY_SEC],
    ['a day ahead', DAY_SEC],
  ])('signs in with the device clock %s the server', async (_label, shift) => {
    deviceClock(shift);

    const { subject, calls } = await signInViaCallback();

    const stored = readStored();
    expect(stored?.obtained_at).toBe(nowSec());
    expect(stored?.expires_at).toBe(nowSec() + 600);
    // The session it stored is live, on the device's own clock.
    expect(subject.isAuthenticated()).toBe(true);
    await expect(subject.getAccessToken()).resolves.toBe(stored?.access_token);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it.each([
    ['no exp', { exp: undefined }],
    ['no iat', { iat: undefined }],
    ['a non-numeric exp', { exp: 'tomorrow' }],
    ['a non-numeric iat', { iat: '1700000000' }],
    ['exp equal to iat', { iat: 1_700_000_000, exp: 1_700_000_000 }],
    ['exp before iat', { iat: 1_700_000_000, exp: 1_699_999_999 }],
  ])('still rejects an ID token with %s, whatever the clock', async (_label, claims) => {
    for (const shift of [-DAY_SEC, 0, DAY_SEC]) {
      window.localStorage.clear();
      deviceClock(shift);
      const flow = seedFlow();
      installFetch({
        token: () => jsonResponse(tokenResponse({ id_token: idToken({ nonce: flow.nonce, ...claims }) })),
      });
      setUrl(`/callback?code=abc&state=${flow.state}`);

      const rejection = await client()
        .handleCallback()
        .catch((err: unknown) => err);

      expect(rejection, `shift ${shift}`).toBeInstanceOf(AuthRequiredError);
      expect(readStored()).toBeNull();
    }
  });

  it('accepts clockSkewSec as a deprecated no-op', async () => {
    // 0.1 used it as leeway against the device clock. Neither a zero nor a huge
    // value changes anything now: a day-off device signs in with both.
    for (const clockSkewSec of [0, 10 * DAY_SEC]) {
      window.localStorage.clear();
      deviceClock(-DAY_SEC);
      const { subject } = await signInViaCallback({ clockSkewSec });
      expect(subject.isAuthenticated(), `clockSkewSec ${clockSkewSec}`).toBe(true);
    }
  });
});

describe('login → callback — the flow record ignores the wall clock', () => {
  it.each([
    ['back a day', -DAY_SEC],
    ['forward a day', DAY_SEC],
  ])('completes when the device clock moves %s between login() and the callback', async (_label, shift) => {
    const clock = deviceClock();
    const nav = captureNavigation();
    let nonce = '';
    installFetch({
      token: () => jsonResponse(tokenResponse({ id_token: idToken({ nonce }) })),
    });
    const subject = client();

    void subject.login({ returnTo: '/reports' });
    await vi.waitFor(() => {
      expect(nav.url).toBeDefined();
    });
    const url = new URL(nav.url as string);
    const state = url.searchParams.get('state') as string;
    nonce = url.searchParams.get('nonce') as string;

    clock.jump(shift);
    setUrl(`/callback?code=abc&state=${state}`);

    await expect(subject.handleCallback()).resolves.toEqual({ returnTo: '/reports' });
    expect(subject.isAuthenticated()).toBe(true);

    // Still single use: the same state cannot be redeemed twice.
    setUrl(`/callback?code=abc&state=${state}`);
    await expect(subject.handleCallback()).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it('removes the tab s other pending flows when one completes', async () => {
    const first = seedFlow({ state: 'state-a', nonce: 'nonce-a' });
    seedFlow({ state: 'state-b', nonce: 'nonce-b' });
    installFetch({ token: () => jsonResponse(tokenResponse({ id_token: idToken({ nonce: first.nonce }) })) });
    setUrl(`/callback?code=abc&state=${first.state}`);
    const subject = client();

    await subject.handleCallback();

    expect(flowExists('state-a')).toBe(false);
    expect(flowExists('state-b')).toBe(false);
    setUrl('/callback?code=def&state=state-b');
    await expect(subject.handleCallback()).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it('keeps the tab s other pending flows when a callback fails with an OAuth error', async () => {
    const first = seedFlow({ state: 'state-a', nonce: 'nonce-a' });
    const second = seedFlow({ state: 'state-b', nonce: 'nonce-b', return_to: '/second' });
    installFetch({ token: () => jsonResponse(tokenResponse({ id_token: idToken({ nonce: second.nonce }) })) });
    const subject = client();

    setUrl(`/callback?state=${first.state}&error=access_denied`);
    await expect(subject.handleCallback()).rejects.toBeInstanceOf(CallbackError);
    expect(flowExists('state-a')).toBe(false);
    expect(flowExists('state-b')).toBe(true);

    setUrl(`/callback?code=def&state=${second.state}`);
    await expect(subject.handleCallback()).resolves.toEqual({ returnTo: '/second' });
    expect(flowExists('state-b')).toBe(false);
  });

  it('keeps the tab s other pending flows when a callback s token exchange fails', async () => {
    const first = seedFlow({ state: 'state-a', nonce: 'nonce-a' });
    const second = seedFlow({ state: 'state-b', nonce: 'nonce-b' });
    let failFirst = true;
    installFetch({
      token: () => {
        if (failFirst) {
          failFirst = false;
          throw new TypeError('Failed to fetch');
        }
        return jsonResponse(tokenResponse({ id_token: idToken({ nonce: second.nonce }) }));
      },
    });
    const subject = client();

    setUrl(`/callback?code=abc&state=${first.state}`);
    await expect(subject.handleCallback()).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(flowExists('state-a')).toBe(false);
    expect(flowExists('state-b')).toBe(true);

    setUrl(`/callback?code=def&state=${second.state}`);
    await expect(subject.handleCallback()).resolves.toEqual({});
    expect(flowExists('state-b')).toBe(false);
  });

  it('keeps at most eight pending flows, evicting the oldest by save order', async () => {
    deviceClock();
    const nav = captureNavigation();
    installFetch();
    const subject = client();
    const states: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      nav.url = undefined;
      void subject.login();
      await vi.waitFor(() => {
        expect(nav.url).toBeDefined();
      });
      states.push(new URL(String(nav.url)).searchParams.get('state') as string);
    }

    expect(flowExists(states[0] as string)).toBe(false);
    for (const state of states.slice(1)) expect(flowExists(state)).toBe(true);
    const seqs = states
      .slice(1)
      .map((state) => (JSON.parse(window.sessionStorage.getItem(FLOW_KEY_PREFIX + state) as string) as { seq: number }).seq);
    expect(seqs).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe('refresh — no device clock in token validation', () => {
  it.each([
    ['a day behind', -DAY_SEC],
    ['a day ahead', DAY_SEC],
  ])('rotates with the device clock %s the server', async (_label, shift) => {
    deviceClock(shift);
    seedSession({ expires_at: nowSec() - 10 });
    const body = tokenResponse();
    const calls = installFetch({ token: () => jsonResponse(body) });
    const subject = client();

    await expect(subject.getAccessToken()).resolves.toBe(body['access_token']);
    expect(readStored()?.obtained_at).toBe(nowSec());
    expect(readStored()?.refresh_pending).toBeUndefined();

    await expect(subject.getAccessToken()).resolves.toBe(body['access_token']);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('still leaves the marker when a refresh answer fails validation, and the next call requires sign-in', async () => {
    deviceClock(DAY_SEC);
    seedSession({ expires_at: nowSec() - 10 });
    const calls = installFetch({
      token: () => jsonResponse(tokenResponse({ id_token: idToken({ iat: 1_700_000_000, exp: 1_700_000_000 }) })),
    });
    const subject = client();

    await expect(subject.getAccessToken()).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(readStored()?.refresh_pending).toMatchObject({ at: expect.any(Number) });

    await expect(subject.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError);
    expect(calls.tokenCalls).toHaveLength(1);
    expect(readStored()).toBeNull();
  });
});

describe('clock jumps in a running session', () => {
  it('refreshes exactly once after a forward jump of an hour', async () => {
    const clock = deviceClock();
    const record = seedSession();
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    clock.jump(3600);

    const rotated = await subject.getAccessToken();
    expect(rotated).not.toBe(record.access_token);
    await expect(subject.getAccessToken()).resolves.toBe(rotated);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('refreshes exactly once after a backward jump larger than the token s age', async () => {
    // Rule 3: "now" is before obtained_at, so how much life is left can no
    // longer be read off expires_at.
    const clock = deviceClock();
    const record = seedSession({ expires_at: nowSec() + 600, obtained_at: nowSec() });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    clock.advance(100);
    clock.jump(-3600);

    const rotated = await subject.getAccessToken();
    expect(rotated).not.toBe(record.access_token);
    await expect(subject.getAccessToken()).resolves.toBe(rotated);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('catches a backward jump smaller than the token s age before the token really expires', async () => {
    // 500 s into a 600 s token the clock goes back 300 s. By the wall clock
    // the token has 370 s left; in reality it has 100. Rules 2 and 3 cannot
    // see this — the monotonic guard can.
    const clock = deviceClock();
    const record = seedSession({ expires_at: nowSec() + 600, obtained_at: nowSec() });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    clock.advance(500);
    clock.jump(-300);
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(0);

    clock.advance(80); // 580 s real age: inside the 30 s margin of the real expiry
    expect(nowSec()).toBeLessThan(record.expires_at - 30); // the wall clock still says "fine"
    await expect(subject.getAccessToken()).resolves.not.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('catches the same small backward jump for a token this document received itself', async () => {
    // Same scenario, for a token from this page's own code exchange, whose
    // deadline is set by the exchange rather than at a first read.
    const clock = deviceClock();
    const { subject, calls } = await signInViaCallback();
    const signedIn = readStored()?.access_token;

    clock.advance(500);
    clock.jump(-300);
    await expect(subject.getAccessToken()).resolves.toBe(signedIn);

    clock.advance(80);
    await expect(subject.getAccessToken()).resolves.not.toBe(signedIn);
    expect(calls.tokenCalls).toHaveLength(2);
  });

  /**
   * The POST takes 40 s (both clocks move while the token endpoint answers).
   * Then 540 s pass: 580 s since the request started, 540 s since the answer.
   * The wall clock was stamped at the ANSWER (obtained_at), so by it the token
   * still has 60 s left — only the monotonic guard can decide, and anchored at
   * the moment BEFORE the POST it is past its 30 s margin (580 >= 570), while
   * an anchor taken after the POST would not be (540 < 610).
   */
  const SLOW_POST_SEC = 40;
  const AFTER_ANSWER_SEC = 540;

  it('anchors a code-exchange token at the moment before its POST, not at the answer', async () => {
    const clock = deviceClock();
    const flow = seedFlow();
    const calls = installFetch({
      token: (body) => {
        if (body.get('grant_type') === 'authorization_code') {
          clock.advance(SLOW_POST_SEC);
          return jsonResponse(tokenResponse({ id_token: idToken({ nonce: flow.nonce }) }));
        }
        return jsonResponse(tokenResponse());
      },
    });
    setUrl(`/callback?code=abc&state=${flow.state}`);
    const subject = client();
    await subject.handleCallback();
    const signedIn = readStored();

    clock.advance(AFTER_ANSWER_SEC);
    expect(nowSec()).toBeLessThan((signedIn?.expires_at ?? 0) - 30); // the wall clock says "fine"

    await expect(subject.getAccessToken()).resolves.not.toBe(signedIn?.access_token);
    expect(calls.tokenCalls).toHaveLength(2);
    expect(calls.tokenCalls[1]?.get('grant_type')).toBe('refresh_token');
  });

  it('anchors a refreshed token at the moment before its POST, not at the answer', async () => {
    const clock = deviceClock();
    seedSession({ expires_at: nowSec() - 10 });
    let slow = true;
    const calls = installFetch({
      token: () => {
        if (slow) {
          slow = false;
          clock.advance(SLOW_POST_SEC);
        }
        return jsonResponse(tokenResponse());
      },
    });
    const subject = client();
    const first = await subject.getAccessToken();
    const rotated = readStored();
    expect(rotated?.access_token).toBe(first);

    clock.advance(AFTER_ANSWER_SEC);
    expect(nowSec()).toBeLessThan((rotated?.expires_at ?? 0) - 30);

    await expect(subject.getAccessToken()).resolves.not.toBe(first);
    expect(calls.tokenCalls).toHaveLength(2);
  });

  it('does not hand out a refreshed token whose monotonic deadline already passed mid-POST', async () => {
    // The refresh POST stalls longer than `expires_in`. The rotated refresh
    // token must still be persisted (clearing refresh_pending), while the dead
    // access token is NOT returned — the next call rotates cleanly with the
    // stored successor.
    const clock = deviceClock();
    seedSession({ expires_at: nowSec() - 10, refresh_token: 'refresh-old' });
    const stalledBody = tokenResponse({ refresh_token: 'refresh-rotated' });
    const freshBody = tokenResponse({ refresh_token: 'refresh-final' });
    let attempt = 0;
    const calls = installFetch({
      token: () => {
        attempt += 1;
        if (attempt === 1) {
          clock.advance(600);
          return jsonResponse(stalledBody);
        }
        return jsonResponse(freshBody);
      },
    });
    const subject = client();

    const first = await subject.getAccessToken().catch((err: unknown) => err);
    expect(first).toBeInstanceOf(AuthUnavailableError);
    expect((first as AuthUnavailableError).reason).toBe('network_error');
    expect(readStored()?.refresh_token).toBe('refresh-rotated');
    expect(readStored()?.refresh_pending).toBeUndefined();
    expect(readStored()?.expires_at).toBe(readStored()?.obtained_at);
    expect(subject.isAuthenticated()).toBe(true);

    // A freshly loaded document (reload / another tab) must ALSO see the
    // stalled token as expired and rotate with the stored successor instead of
    // handing out the dead access token.
    const reloaded = client();
    expect(reloaded.isAuthenticated()).toBe(true);
    await expect(reloaded.getAccessToken()).resolves.toBe(freshBody['access_token']);
    expect(calls.tokenCalls).toHaveLength(2);
    expect(calls.tokenCalls[1]?.get('refresh_token')).toBe('refresh-rotated');
  });

  it('does not hand a stalled refresh token to a queued second tab waiting on Web Locks', async () => {
    installWebLocks();
    const clock = deviceClock();
    seedSession({ expires_at: nowSec() - 10, refresh_token: 'refresh-old' });
    const stalledGate = deferred<Response>();
    const stalledBody = tokenResponse({ refresh_token: 'refresh-rotated' });
    const freshBody = tokenResponse({ refresh_token: 'refresh-final' });
    let attempt = 0;
    const calls = installFetch({
      token: () => {
        attempt += 1;
        if (attempt === 1) return stalledGate.promise;
        return jsonResponse(freshBody);
      },
    });
    const tabA = client();
    const tabB = client();

    const fromA = tabA.getAccessToken();
    await vi.waitFor(() => {
      expect(calls.tokenCalls).toHaveLength(1);
    });
    const fromB = tabB.getAccessToken();

    clock.advance(600);
    stalledGate.resolve(jsonResponse(stalledBody));

    const errA = await fromA.catch((err: unknown) => err);
    expect(errA).toBeInstanceOf(AuthUnavailableError);
    expect((errA as AuthUnavailableError).reason).toBe('network_error');

    await expect(fromB).resolves.toBe(freshBody['access_token']);
    expect(calls.tokenCalls).toHaveLength(2);
    expect(calls.tokenCalls[1]?.get('refresh_token')).toBe('refresh-rotated');
  });

  it('marks a stalled code-exchange token expired so a reloaded page rotates instead of serving it', async () => {
    const clock = deviceClock();
    const flow = seedFlow();
    const stalledBody = tokenResponse({
      id_token: idToken({ nonce: flow.nonce }),
      refresh_token: 'refresh-from-callback',
    });
    const freshBody = tokenResponse({ refresh_token: 'refresh-after-reload' });
    const calls = installFetch({
      token: (body) => {
        if (body.get('grant_type') === 'authorization_code') {
          clock.advance(600);
          return jsonResponse(stalledBody);
        }
        return jsonResponse(freshBody);
      },
    });
    setUrl(`/callback?code=abc&state=${flow.state}`);
    await client().handleCallback();

    expect(readStored()?.expires_at).toBe(readStored()?.obtained_at);
    const reloaded = client();
    expect(reloaded.isAuthenticated()).toBe(true);
    await expect(reloaded.getAccessToken()).resolves.toBe(freshBody['access_token']);
    expect(calls.tokenCalls).toHaveLength(2);
    expect(calls.tokenCalls[1]?.get('refresh_token')).toBe('refresh-from-callback');
  });

  it('does not refresh for a backward jitter of up to five seconds', async () => {
    const clock = deviceClock();
    const record = seedSession({ expires_at: nowSec() + 600, obtained_at: nowSec() });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();

    clock.jump(-5);
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(0);

    // One second past the tolerance is a real backward jump.
    clock.jump(-1);
    await expect(subject.getAccessToken()).resolves.not.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('refreshes after an OS sleep: the wall clock moved 20 minutes, the monotonic clock did not', async () => {
    const clock = deviceClock();
    const record = seedSession({ expires_at: nowSec() + 600, obtained_at: nowSec() });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    clock.jump(20 * 60);

    await expect(subject.getAccessToken()).resolves.not.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('skips the monotonic guard where there is no monotonic clock', async () => {
    const clock = deviceClock();
    const record = seedSession({ expires_at: nowSec() + 600, obtained_at: nowSec() });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    vi.spyOn(performance, 'now').mockImplementation(() => {
      throw new Error('no performance clock');
    });

    clock.advance(500);
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(0);
  });

  it('ends a session without a refresh token locally after a forward jump', () => {
    const clock = deviceClock();
    seedSession({ refresh_token: undefined });
    const subject = client();
    expect(subject.isAuthenticated()).toBe(true);

    clock.jump(3600);

    // Nothing can renew it: this is the documented cost of a forward jump
    // without offline_access.
    expect(subject.isAuthenticated()).toBe(false);
  });

  it('keeps a session without a refresh token through a backward jump larger than the token s age', async () => {
    // The user corrects a fast clock. Rule 3 would make the token unusable,
    // and with nothing to renew it that would sign the user out; it does not
    // apply here. The monotonic guard still ends the token at its real expiry.
    const clock = deviceClock();
    const record = seedSession({ refresh_token: undefined, expires_at: nowSec() + 600, obtained_at: nowSec() });
    const calls = installFetch();
    const subject = client();
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    clock.advance(100);
    clock.jump(-3600);

    expect(subject.isAuthenticated()).toBe(true);
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);
    expect(readStored()?.access_token).toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(0);

    clock.advance(470); // 570 s real age: inside the margin of the real expiry
    expect(subject.isAuthenticated()).toBe(false);
  });

  it('does not re-serve a dead token in a new document after a backward jump (no refresh token)', async () => {
    const clock = installClock((serverNowSec() + DAY_SEC) * 1000); // device clock one day fast
    const record = seedSession({ refresh_token: undefined, expires_at: nowSec() + 600, obtained_at: nowSec() });
    installFetch();
    await expect(client().getAccessToken()).resolves.toBe(record.access_token);

    clock.advance(120);
    clock.jump(-DAY_SEC); // the clock is corrected

    // A new document (reload) that first sees the record after the jump cannot
    // know its age, stays unauthenticated across repeated calls, and ends it.
    for (let reload = 0; reload < 3; reload += 1) {
      clock.advance(600);
      const page = client();
      expect(page.isAuthenticated()).toBe(false);
      // A second passive read in the same document must NOT flip to true after
      // the first read populated the monotonic map.
      expect(page.isAuthenticated()).toBe(false);
    }

    const page = client();
    expect(page.isAuthenticated()).toBe(false);
    const err = await page.getAccessToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthRequiredError);
    expect((err as AuthRequiredError).reason).toBe('session_ended');
    expect(readStored()).toBeNull();
  });

  it('anchors a token on its first sight even when a clock rule already refuses it', async () => {
    // The first read (a passive isAuthenticated()) finds the token expired by
    // the wall clock. The clock then goes back 400 s, so by expires_at the
    // token looks 300 s old with 300 s left. The deadline set at that first
    // read — already passed — must stand, not one taken from the jumped clock.
    const clock = deviceClock();
    const record = seedSession({ expires_at: nowSec() - 100, obtained_at: nowSec() - 700 });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    expect(subject.isAuthenticated()).toBe(true);

    clock.jump(-400);
    expect(nowSec()).toBeLessThan(record.expires_at - 30); // rules 2 and 3 say "fine"
    expect(nowSec()).toBeGreaterThanOrEqual((record.obtained_at ?? 0) - 5);

    await expect(subject.getAccessToken()).resolves.not.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it('remembers a bounded number of tokens however many it sees', async () => {
    deviceClock();
    seedSession({ expires_at: nowSec() - 10 });
    installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    const guard = (subject as unknown as { monotonicDeadlines: Map<string, number> }).monotonicDeadlines;

    for (let i = 0; i < 20; i += 1) {
      otherTabWrites(storedRecord());
      expect(subject.isAuthenticated()).toBe(true);
    }
    otherTabWrites(storedRecord({ expires_at: nowSec() - 10 }));
    await subject.getAccessToken(); // and one this document received itself

    expect(guard.size).toBeGreaterThan(0);
    expect(guard.size).toBeLessThanOrEqual(4);
  });
});

describe('cross-tab refresh across clock jumps', () => {
  it('lets a queued tab adopt the rotation another tab made after a jump — one POST in total', async () => {
    installWebLocks();
    const clock = deviceClock();
    seedSession({ expires_at: nowSec() + 600, obtained_at: nowSec() });
    const gate = deferred<Response>();
    const calls = installFetch({ token: () => gate.promise });
    const tabA = client();
    const tabB = client();

    clock.jump(3600);
    const fromA = tabA.getAccessToken();
    await vi.waitFor(() => {
      expect(calls.tokenCalls).toHaveLength(1);
    });
    const fromB = tabB.getAccessToken();

    const body = tokenResponse();
    gate.resolve(jsonResponse(body));

    await expect(fromA).resolves.toBe(body['access_token']);
    await expect(fromB).resolves.toBe(body['access_token']);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it.each([
    ['back a day', -DAY_SEC],
    ['forward a day', DAY_SEC],
  ])('lets a healthy in-flight rotation finish when the clock moves %s mid-POST', async (_label, shift) => {
    installWebLocks();
    const clock = deviceClock();
    seedSession({ expires_at: nowSec() - 10 });
    const gate = deferred<Response>();
    const calls = installFetch({ token: () => gate.promise });
    const tabA = client();
    const tabB = client();

    const fromA = tabA.getAccessToken();
    await vi.waitFor(() => {
      expect(calls.tokenCalls).toHaveLength(1);
    });
    clock.jump(shift);
    // The marker is presence-only: no clock change makes it look stale.
    expect(tabB.isAuthenticated()).toBe(true);
    const fromB = tabB.getAccessToken();

    const body = tokenResponse();
    gate.resolve(jsonResponse(body));

    await expect(fromA).resolves.toBe(body['access_token']);
    await expect(fromB).resolves.toBe(body['access_token']);
    expect(calls.tokenCalls).toHaveLength(1);
  });

  it.each([
    ['back a day', -DAY_SEC],
    ['forward a day', DAY_SEC],
  ])('never replays behind an abandoned marker when the clock moved %s', async (_label, shift) => {
    installWebLocks();
    const clock = deviceClock();
    seedSession({ expires_at: nowSec() - 10, refresh_pending: { at: nowSec() } });
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();

    clock.jump(shift);

    expect(subject.isAuthenticated()).toBe(true);
    await expect(subject.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError);
    expect(calls.tokenCalls).toHaveLength(0);
    expect(readStored()).toBeNull();
  });
});

describe('records written by 0.1.x (no obtained_at)', () => {
  it('reads one with a refresh token as a session and hands out its live token with zero POSTs', async () => {
    const clock = deviceClock();
    const record = seedSession({ obtained_at: undefined, expires_at: nowSec() + 300 });
    expect(readStored()).not.toHaveProperty('obtained_at');
    const calls = installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();

    expect(subject.isAuthenticated()).toBe(true);
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(0);

    clock.advance(275);
    const rotated = await subject.getAccessToken();
    expect(rotated).not.toBe(record.access_token);
    expect(calls.tokenCalls).toHaveLength(1);
    expect(readStored()?.obtained_at).toBe(nowSec());
  });

  it('hands out one without a refresh token until it expires monotonically, never extending it', async () => {
    // A 0.1 session with `openid profile` only: forcing a refresh would sign
    // it out, so it is served as-is — but on a monotonic deadline that a
    // later backward jump cannot push out.
    const clock = deviceClock();
    const server = serverNowSec();
    const record = seedSession({
      obtained_at: undefined,
      refresh_token: undefined,
      expires_at: nowSec() + 300,
      access_token: accessToken({ iat: server, exp: server + 600 }),
    });
    const calls = installFetch();
    const subject = client();

    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    // The wall clock goes back an hour: by expires_at the token now has 3900 s
    // left (capped at its 600 s lifetime if re-anchored). The deadline set at
    // first sight — 300 s — must stand.
    clock.jump(-3600);
    clock.advance(260);
    expect(subject.isAuthenticated()).toBe(true);
    await expect(subject.getAccessToken()).resolves.toBe(record.access_token);

    clock.advance(15); // 275 s: inside the margin of the first-sight deadline
    expect(subject.isAuthenticated()).toBe(false);
    await expect(subject.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError);
    expect(calls.tokenCalls).toHaveLength(0);
  });

  it('caps its first-sight deadline by the access token s own exp - iat', () => {
    // A record whose expires_at was written by a clock a day fast, read after
    // the clock was corrected: by the wall clock it has a day left, but the
    // token itself only lives 600 s.
    const clock = deviceClock();
    const server = serverNowSec();
    seedSession({
      obtained_at: undefined,
      refresh_token: undefined,
      expires_at: nowSec() + DAY_SEC,
      access_token: accessToken({ iat: server, exp: server + 600 }),
    });
    const subject = client();

    expect(subject.isAuthenticated()).toBe(true);
    clock.advance(565);
    expect(subject.isAuthenticated()).toBe(true);
    clock.advance(10);
    expect(subject.isAuthenticated()).toBe(false);
  });

  it('falls back to expires_at - now when the token carries no readable lifetime', () => {
    const clock = deviceClock();
    seedSession({
      obtained_at: undefined,
      refresh_token: undefined,
      expires_at: nowSec() + 300,
      access_token: accessToken({ iat: undefined }),
    });
    const subject = client();

    expect(subject.isAuthenticated()).toBe(true);
    clock.jump(-3600);
    clock.advance(275);
    expect(subject.isAuthenticated()).toBe(false);
  });
});
