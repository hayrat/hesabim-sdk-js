import { afterAll, describe, expect, it, vi } from 'vitest';
import { createHesabimClient } from './client.js';
import { AuthRequiredError, AuthUnavailableError, CallbackError } from './errors.js';
import type { AuthRequiredReason, AuthUnavailableReason } from './index.js';
import type { HesabimClient } from './types.js';
import {
  CLIENT_ID,
  DISCOVERY_DOCUMENT,
  ISSUER,
  REDIRECT_URI,
  accessToken,
  captureNavigation,
  deferred,
  idToken,
  installFetch,
  installWebLocks,
  jsonResponse,
  nowSec,
  otherTabWrites,
  readStored,
  seedFlow,
  seedSession,
  setUrl,
  storedRecord,
  tokenResponse,
} from './test-support/harness.js';

/**
 * Every `reason` the SDK can put on an error, each produced by a real path.
 *
 * The two lists are checked against the exported unions at COMPILE time (the
 * `Exhaustive` assertions below), and against what the tests actually saw at
 * the end of the file — so a new reason without a test, or a test-free reason
 * left in the union, fails one or the other.
 */
const ALL_REQUIRED = [
  'no_session',
  'invalid_callback',
  'invalid_state',
  'invalid_token_response',
  'refresh_rejected',
  'refresh_interrupted',
  'session_ended',
  'unknown',
] as const satisfies readonly AuthRequiredReason[];

const ALL_UNAVAILABLE = [
  'discovery_failed',
  'network_error',
  'token_endpoint_error',
  'invalid_token_response',
  'storage_unavailable',
  'session_changed',
  'unknown',
] as const satisfies readonly AuthUnavailableReason[];

type Exhaustive<Union, Listed> = [Exclude<Union, Listed>] extends [never] ? true : false;
const requiredListIsExhaustive: Exhaustive<AuthRequiredReason, (typeof ALL_REQUIRED)[number]> = true;
const unavailableListIsExhaustive: Exhaustive<AuthUnavailableReason, (typeof ALL_UNAVAILABLE)[number]> =
  true;

const seenRequired = new Set<AuthRequiredReason>();
const seenUnavailable = new Set<AuthUnavailableReason>();

/** Secrets the "server" puts in its answers. None may reach an error. */
const SERVER_TEXT = 'SERVER-SAYS-user-ali-at-example';
const SECRET_REFRESH = 'refresh-secret-value-1';

function client(overrides: Record<string, unknown> = {}): HesabimClient {
  return createHesabimClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    ...overrides,
  });
}

/** Everything about an error a log line or an error tracker could capture. */
function exposedText(error: Error): string {
  return [error.name, error.message, String(error), JSON.stringify({ ...error })].join('\n');
}

function assertClean(error: Error, secrets: string[]): void {
  const text = exposedText(error);
  for (const secret of [...secrets, SERVER_TEXT, SECRET_REFRESH]) {
    expect(text).not.toContain(secret);
  }
  // No JWT-looking material at all (header.payload.signature).
  expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
}

async function required(
  promise: Promise<unknown>,
  reason: AuthRequiredReason,
  secrets: string[] = [],
): Promise<void> {
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(AuthRequiredError);
  expect((error as AuthRequiredError).reason).toBe(reason);
  assertClean(error as Error, secrets);
  seenRequired.add(reason);
}

async function unavailable(
  promise: Promise<unknown>,
  reason: AuthUnavailableReason,
  secrets: string[] = [],
): Promise<void> {
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(AuthUnavailableError);
  expect((error as AuthUnavailableError).reason).toBe(reason);
  assertClean(error as Error, secrets);
  seenUnavailable.add(reason);
}

describe('AuthRequiredError.reason', () => {
  it('no_session — nothing is stored', async () => {
    installFetch();
    await required(client().getAccessToken(), 'no_session');
  });

  it.each([
    ['no state', '/callback?code=abc'],
    ['two states', '/callback?code=abc&state=state-1&state=state-2'],
    ['an empty state', '/callback?code=abc&state='],
    ['duplicated codes', '/callback?state=state-1&code=a&code=b'],
    ['both a code and an error', '/callback?state=state-1&code=a&error=access_denied'],
    ['no code', '/callback?state=state-1'],
  ])('invalid_callback — %s', async (_label, url) => {
    seedFlow();
    installFetch();
    setUrl(url);
    await required(client().handleCallback(), 'invalid_callback');
  });

  it('invalid_state — the state matches no pending sign-in in this tab', async () => {
    seedFlow();
    installFetch();
    setUrl('/callback?code=abc&state=forged');
    await required(client().handleCallback(), 'invalid_state');
  });

  it('invalid_token_response — the code exchange returned a set the SDK will not take', async () => {
    const flow = seedFlow();
    const badId = idToken({ nonce: 'someone-elses', note: SERVER_TEXT });
    const access = accessToken();
    installFetch({
      token: () =>
        jsonResponse(tokenResponse({ id_token: badId, access_token: access, refresh_token: SECRET_REFRESH })),
    });
    setUrl(`/callback?code=abc&state=${flow.state}`);
    await required(client().handleCallback(), 'invalid_token_response', [badId, access]);
  });

  it('refresh_rejected — invalid_grant from the token endpoint', async () => {
    const record = seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    installFetch({
      token: () => jsonResponse({ error: 'invalid_grant', error_description: SERVER_TEXT }, 400),
    });
    await required(client().getAccessToken(), 'refresh_rejected', [record.access_token, record.id_token]);
  });

  it('refresh_interrupted — a marker nobody resolved, found under the lock', async () => {
    installWebLocks();
    const subject = client();
    const record = storedRecord({
      expires_at: nowSec() - 10,
      refresh_token: SECRET_REFRESH,
      refresh_pending: { at: nowSec() },
    });
    otherTabWrites(record);
    installFetch();
    await required(subject.getAccessToken(), 'refresh_interrupted', [record.access_token]);
  });

  it('session_ended — the token is unusable and nothing can renew it', async () => {
    const record = seedSession({ expires_at: nowSec() - 10, refresh_token: undefined });
    installFetch();
    await required(client().getAccessToken(), 'session_ended', [record.access_token]);
  });

  it('session_ended — the user signed out while the refresh was in flight', async () => {
    seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    const answer = deferred<Response>();
    const calls = installFetch({ token: () => answer.promise });
    captureNavigation();
    const subject = client();

    const pending = subject.getAccessToken();
    await vi.waitFor(() => {
      expect(calls.tokenCalls).toHaveLength(1);
    });
    void subject.logout();
    answer.resolve(jsonResponse(tokenResponse()));

    await required(pending, 'session_ended');
  });

  it('session_ended — the session was replaced, before the POST, by one that can neither be used nor renewed', async () => {
    installWebLocks();
    seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    const discoveryGate = deferred<Response>();
    const calls = installFetch({ discovery: () => discoveryGate.promise });
    const subject = client();

    const pending = subject.getAccessToken();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const replacement = storedRecord({ expires_at: nowSec() - 10, refresh_token: undefined });
    otherTabWrites(replacement);
    discoveryGate.resolve(jsonResponse(DISCOVERY_DOCUMENT));

    await required(pending, 'session_ended', [replacement.access_token]);
    expect(calls.tokenCalls).toHaveLength(0);
    expect(readStored()).toBeNull();
  });

  it('unknown — constructed by application code without a reason', () => {
    const error = new AuthRequiredError('app-defined');
    expect(error.reason).toBe('unknown');
    expect(error.name).toBe('AuthRequiredError');
    seenRequired.add(error.reason);
  });
});

describe('AuthUnavailableError.reason', () => {
  it('discovery_failed — the issuer document could not be fetched or accepted', async () => {
    installFetch({ discovery: () => jsonResponse({ issuer: SERVER_TEXT }, 200) });
    captureNavigation();
    await unavailable(client().login(), 'discovery_failed');
  });

  it('network_error — the token endpoint could not be reached', async () => {
    seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    installFetch({
      token: () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await unavailable(client().getAccessToken(), 'network_error');
  });

  it('token_endpoint_error — a refresh answered with a 5xx', async () => {
    seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    installFetch({
      token: () => jsonResponse({ error: 'server_error', error_description: SERVER_TEXT }, 500),
    });
    await unavailable(client().getAccessToken(), 'token_endpoint_error');
  });

  it('token_endpoint_error — a code exchange answered without an OAuth error', async () => {
    const flow = seedFlow();
    installFetch({ token: () => new Response(`<html>${SERVER_TEXT}</html>`, { status: 502 }) });
    setUrl(`/callback?code=abc&state=${flow.state}`);
    await unavailable(client().handleCallback(), 'token_endpoint_error');
  });

  it('invalid_token_response — a refresh answered with a set the SDK will not take', async () => {
    seedSession({ expires_at: nowSec() - 10, refresh_token: 'refresh-1' });
    const badId = idToken({ azp: 'other-client', note: SERVER_TEXT });
    installFetch({
      token: () => jsonResponse(tokenResponse({ id_token: badId, refresh_token: SECRET_REFRESH })),
    });
    await unavailable(client().getAccessToken(), 'invalid_token_response', [badId]);
  });

  it('storage_unavailable — login() cannot store the flow', async () => {
    installFetch();
    captureNavigation();
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await unavailable(client().login(), 'storage_unavailable');
  });

  it('storage_unavailable — the refresh marker can be neither written nor withdrawn', async () => {
    seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    installFetch({ token: () => jsonResponse(tokenResponse()) });
    const subject = client();
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    vi.spyOn(window.localStorage, 'removeItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await unavailable(subject.getAccessToken(), 'storage_unavailable');
  });

  it('session_changed — another tab replaced the session while the refresh was being prepared', async () => {
    installWebLocks();
    seedSession({ expires_at: nowSec() - 10, refresh_token: SECRET_REFRESH });
    const discoveryGate = deferred<Response>();
    const calls = installFetch({ discovery: () => discoveryGate.promise });
    const subject = client();

    const pending = subject.getAccessToken();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The replacement is itself past its margin, so it cannot answer the call.
    otherTabWrites(storedRecord({ expires_at: nowSec() - 10, refresh_token: 'refresh-from-elsewhere' }));
    discoveryGate.resolve(jsonResponse(DISCOVERY_DOCUMENT));

    await unavailable(pending, 'session_changed');
    expect(calls.tokenCalls).toHaveLength(0);
  });

  it('unknown — constructed by application code without a reason', () => {
    const error = new AuthUnavailableError('app-defined', { cause: new Error('inner') });
    expect(error.reason).toBe('unknown');
    expect(error.cause).toBeInstanceOf(Error);
    seenUnavailable.add(error.reason);
  });
});

describe('the constructors stay backward compatible', () => {
  it('accept (message) and (message, { cause }) as before, and a reason when given', () => {
    const cause = new Error('root');
    expect(new AuthRequiredError('m').message).toBe('m');
    expect(new AuthRequiredError('m', { cause }).cause).toBe(cause);
    expect(new AuthRequiredError('m', { reason: 'no_session' }).reason).toBe('no_session');
    expect(new AuthRequiredError('m', { reason: 'no_session' })).not.toHaveProperty('cause');
    expect(new AuthUnavailableError('m', { cause, reason: 'network_error' }).cause).toBe(cause);
  });

  it('leave CallbackError.code as it was', () => {
    const error = new CallbackError('access_denied');
    expect(error.code).toBe('access_denied');
    expect(error).not.toHaveProperty('reason');
  });
});

afterAll(() => {
  // Compile-time half: both lists name every member of their union.
  expect(requiredListIsExhaustive).toBe(true);
  expect(unavailableListIsExhaustive).toBe(true);
  // Run-time half: every member was produced by a test above.
  expect([...seenRequired].sort()).toEqual([...ALL_REQUIRED].sort());
  expect([...seenUnavailable].sort()).toEqual([...ALL_UNAVAILABLE].sort());
});
