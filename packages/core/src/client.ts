import { AuthRequiredError, AuthUnavailableError, CallbackError } from './errors.js';
import type { HayratScope, HesabimClient, HesabimConfig, HesabimUser } from './types.js';
import { accessTokenLifetimeSec, decodeAccessClaims, profileFromIdToken } from './internal/claims.js';
import type { Discovery } from './internal/discovery.js';
import { fetchDiscovery } from './internal/discovery.js';
import { getWebLocks, hasBrowserGlobals, monoNowMs, navigateTo, nowSec } from './internal/env.js';
import { readCappedJsonObject } from './internal/http.js';
import { codeChallengeS256, randomToken } from './internal/pkce.js';
import type { ScopeResolver } from './internal/scope.js';
import { evaluateCan } from './internal/scope.js';
import type { StoredSession } from './internal/storage.js';
import { SessionStore } from './internal/storage.js';
import type { FlowState } from './internal/transient.js';
import { TransientStore } from './internal/transient.js';
import type { ValidatedTokens } from './internal/tokenResponse.js';
import { oauthErrorCode, validateTokenResponse } from './internal/tokenResponse.js';
import { normalizeIssuer, parseAbsoluteUrl, parseIssuerUrl, sanitizeReturnTo } from './internal/url.js';

const DEFAULT_SCOPES = 'openid profile offline_access';

/**
 * How long before expiry an access token stops being handed out. A token that
 * expires while a request is in flight is a 401 the application has to
 * understand; refreshing 30 seconds early costs nothing.
 */
const REFRESH_MARGIN_SEC = 30;

/**
 * How far the device clock may read BEFORE a record's `obtained_at` before the
 * record counts as "the clock went backwards". Small corrections (NTP slew, a
 * VM's jitter) must not cost a refresh token rotation.
 */
const BACKWARD_TOLERANCE_SEC = 5;

/**
 * How many access tokens the monotonic guard remembers. Only the current one
 * matters; the bound just keeps the map from growing for the life of the page.
 */
const MAX_MONOTONIC_DEADLINES = 4;

/** The parameters `handleCallback` strips out of the address bar when it is done. */
const CALLBACK_PARAMS = [
  'code',
  'state',
  'error',
  'error_description',
  'error_uri',
  'iss',
  'session_state',
];

interface ResolvedConfig {
  issuer: string;
  clientId: string;
  redirectUri: string;
  scopes: string;
  postLogoutRedirectUri?: string;
  scopeResolver?: ScopeResolver;
}

/**
 * Creates the browser client.
 *
 * Requires a browser: it reads `location`, `localStorage` and `sessionStorage`.
 * Importing this package during SSR is fine, calling this function there is not.
 *
 * Discovery starts HERE, so the first sign-in does not wait for it. The call
 * itself stays synchronous — only the promise is kept. If that first attempt
 * fails, the next operation that needs the document tries again; once an
 * attempt succeeds, that document is the page's document and is never fetched
 * again.
 */
export function createHesabimClient(config: HesabimConfig): HesabimClient {
  return new Client(config);
}

class Client implements HesabimClient {
  private readonly cfg: ResolvedConfig;
  private readonly store: SessionStore;
  private readonly transient: TransientStore;
  private readonly lockName: string;

  /** The first document that validated. Once set, it is the page's document. */
  private discoveryDocument: Discovery | null = null;
  /** An attempt in flight. Cleared when it settles, either way. */
  private discoveryAttempt: Promise<Discovery> | null = null;
  /** The tab-local single-flight used where Web Locks are unavailable. */
  private localRefresh: Promise<string> | null = null;
  /**
   * The monotonic guard: access token → the `performance.now()` instant at
   * which it stops being usable in THIS document. Bounded, oldest entry
   * dropped first. See `isUsableAccessToken`.
   */
  private readonly monotonicDeadlines = new Map<string, number>();

  constructor(config: HesabimConfig) {
    this.cfg = resolveConfig(config);

    // The key carries the issuer as well as the client id: the same client id
    // pointed at a second issuer must not find — and must not be able to POST —
    // the first issuer's refresh token.
    const baseKey = `hayrat.hesabim.${this.cfg.issuer}.${this.cfg.clientId}`;
    this.lockName = `${baseKey}.refresh`;
    this.store = new SessionStore(baseKey, this.cfg.issuer, this.cfg.clientId);
    this.transient = new TransientStore(baseKey);

    // Deliberately NO startup marker sweep here. A marker in
    // storage at construction time is ambiguous: it may be a tab that died
    // mid-refresh — but it may equally be another tab's HEALTHY refresh in
    // flight right now, and clearing it would delete that session out from
    // under a live rotation. The one place the ambiguity resolves is the
    // refresh lock: holding it proves nobody is mid-POST, so a marker seen
    // there belongs to an attempt that never finished (refreshUnderLock). A
    // dead tab's marker reaches that same verdict on the first
    // getAccessToken(); until then the passive readers treat the record as
    // signed-in, which is what a passive reader must do anyway.
    this.store.startCrossTabSync();

    // Discovery starts NOW rather than on first use: the document is needed by
    // every network operation, and paying for it during a click is a latency
    // the page did not have to spend. The API stays synchronous — only the
    // promise is kept.
    this.beginDiscovery();
  }

  async login(opts?: { returnTo?: string }): Promise<never> {
    const discovery = await this.discovery();

    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const challenge = await codeChallengeS256(verifier);

    const flow: FlowState = {
      v: 1,
      state,
      nonce,
      code_verifier: verifier,
      // Informational only: nothing compares it with the clock.
      created_at: nowSec(),
    };
    const returnTo = sanitizeReturnTo(opts?.returnTo, window.location.origin);
    if (returnTo !== undefined) flow.return_to = returnTo;
    if (!this.transient.save(flow)) {
      // Without sessionStorage the callback cannot find this flow, so the
      // round trip through the IdP would end in a guaranteed failure.
      throw new AuthUnavailableError('this browser will not store the sign-in flow (sessionStorage)', {
        reason: 'storage_unavailable',
      });
    }

    const url = new URL(discovery.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('response_mode', 'query');
    url.searchParams.set('client_id', this.cfg.clientId);
    url.searchParams.set('redirect_uri', this.cfg.redirectUri);
    url.searchParams.set('scope', this.cfg.scopes);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');

    return navigateTo(url.toString());
  }

  /**
   * Completes the redirect.
   *
   * The ORDER here is load-bearing. `state` is read and the transient record is
   * consumed BEFORE the `error` parameter is even looked at, so an attacker who
   * can put `?error=...` on the callback URL cannot cause the SDK to discard a
   * pending flow, and a replayed callback finds its single-use record gone.
   */
  async handleCallback(): Promise<{ returnTo?: string }> {
    const params = new URLSearchParams(window.location.search);

    // (1) exactly one state
    const states = params.getAll('state');
    if (states.length !== 1) {
      throw new AuthRequiredError(
        'the callback URL does not carry exactly one state parameter',
        { reason: 'invalid_callback' },
      );
    }
    const state = states[0] as string;
    if (state.length === 0) {
      throw new AuthRequiredError('the callback URL carries an empty state parameter', {
        reason: 'invalid_callback',
      });
    }

    // (2) find and CONSUME the flow this state belongs to
    const flow = this.transient.consume(state);
    if (!flow) {
      throw new AuthRequiredError(
        'the callback state does not match a pending sign-in started in this tab',
        { reason: 'invalid_state' },
      );
    }

    try {
      const errors = params.getAll('error');
      const codes = params.getAll('code');
      if (errors.length > 1 || codes.length > 1) {
        throw new AuthRequiredError('the callback URL carries duplicate parameters', {
          reason: 'invalid_callback',
        });
      }
      if (errors.length === 1 && codes.length === 1) {
        throw new AuthRequiredError('the callback URL carries both a code and an error', {
          reason: 'invalid_callback',
        });
      }

      // (3) only now is the server's error honoured
      if (errors.length === 1) {
        throw new CallbackError(errors[0] as string);
      }

      // (4) and only now is a code required
      const code = codes[0];
      if (code === undefined || code.length === 0) {
        throw new AuthRequiredError('the callback URL carries no authorization code', {
          reason: 'invalid_callback',
        });
      }

      const { tokens, expired } = await this.exchangeCode(code, flow);
      this.store.write(this.recordFrom(tokens, expired));
      // Only now that a sign-in actually succeeded do the tab's other pending
      // flows go away — a failed callback leaves concurrent attempts alone.
      this.transient.clearAll();

      return flow.return_to === undefined ? {} : { returnTo: flow.return_to };
    } finally {
      // (5) the address bar stops carrying the code, the state and any error
      // the server put there — those end up in history, in referrers and in
      // whatever the application logs.
      this.cleanCallbackUrl();
    }
  }

  async logout(): Promise<never> {
    const record = this.store.read();
    const idToken = record?.id_token;

    // Local state goes FIRST — before discovery, not just before the redirect.
    // "Sign out" must sign this browser out even when the IdP is unreachable:
    // keeping the tokens so that a retry could still send `id_token_hint`
    // optimized for the retry at the cost of the promise.
    this.store.clear();

    // `id_token_hint` is mandatory at the IdP's end-session endpoint — it is
    // that endpoint's CSRF defence, and a request without it is answered with
    // an error page. With no ID token (never signed in, signed out in another
    // tab, or a retry after a failed discovery) there is nothing to send, so
    // this browser is signed out locally and returns to the application. The
    // IdP session, if one is still alive, is untouched.
    if (!idToken) {
      return navigateTo(this.cfg.postLogoutRedirectUri ?? `${window.location.origin}/`);
    }

    const discovery = await this.discovery();

    const url = new URL(discovery.endSessionEndpoint);
    url.searchParams.set('id_token_hint', idToken);
    if (this.cfg.postLogoutRedirectUri) {
      url.searchParams.set('post_logout_redirect_uri', this.cfg.postLogoutRedirectUri);
    }
    return navigateTo(url.toString());
  }

  async getAccessToken(): Promise<string> {
    const record = this.store.read();
    if (!record) {
      throw new AuthRequiredError('there is no stored session', { reason: 'no_session' });
    }
    // A `refresh_pending` marker is NOT read here. It means "some tab is
    // rotating", and only the holder of the refresh lock can tell that apart
    // from "some tab died mid-rotation" — a client that acted on it out here
    // would tear down another instance's healthy, in-flight refresh.
    if (this.isUsableAccessToken(record)) return record.access_token;
    return this.refresh();
  }

  getUser(): HesabimUser | null {
    const record = this.store.read();
    if (!record) return null;
    return profileFromIdToken(record.id_token);
  }

  can(role: string, ...targets: HayratScope[]): boolean {
    const record = this.store.read();
    if (!record) return false;
    const claims = decodeAccessClaims(record.access_token, this.cfg.issuer);
    if (!claims) return false;
    return evaluateCan(claims, role, targets, this.cfg.scopeResolver);
  }

  isAuthenticated(): boolean {
    const record = this.store.read();
    if (!record) return false;
    // Like every other passive reader, this ignores `refresh_pending`. Treating
    // an in-flight rotation as a signed-out user made every other tab flash
    // through "logged out" once per rotation, bouncing route guards on the way.
    // An expired access token with a refresh token still IS a session — the
    // next getAccessToken() renews it without the user noticing.
    if (this.isUsableAccessToken(record)) return true;
    return record.refresh_token !== undefined;
  }

  onAuthStateChanged(cb: (authenticated: boolean) => void): () => void {
    return this.store.subscribe(() => {
      cb(this.isAuthenticated());
    });
  }

  // --- internals ---

  /**
   * The discovery document, fetched at most once SUCCESSFULLY.
   *
   * A failure does not poison the client: nothing was accepted, so there is no
   * document to swap, and a network blip during page load must not leave the
   * SDK dead for the rest of the page's life — the next operation retries.
   *
   * The first document that validates, however, is FINAL. Re-fetching later
   * would let a mid-session change of what the issuer advertises move the token
   * endpoint under a session that already holds a refresh token.
   */
  private async discovery(): Promise<Discovery> {
    if (this.discoveryDocument) return this.discoveryDocument;
    return this.discoveryAttempt ?? this.beginDiscovery();
  }

  private beginDiscovery(): Promise<Discovery> {
    const attempt = fetchDiscovery(this.cfg.issuer).then(
      (document) => {
        this.discoveryDocument = document;
        this.discoveryAttempt = null;
        return document;
      },
      (error: unknown) => {
        this.discoveryAttempt = null;
        throw error;
      },
    );
    this.discoveryAttempt = attempt;
    // The eager attempt may have no awaiter at all; this keeps a page-load
    // failure out of the console as an unhandled rejection without hiding it
    // from anybody who does await it.
    attempt.catch(() => undefined);
    return attempt;
  }

  /**
   * Serialises refresh across tabs.
   *
   * Refresh tokens rotate, so two tabs presenting the same one is not a race the
   * IdP can forgive — reuse detection revokes the family, correctly, and the
   * user drops out. Web Locks make it one POST per rotation across every tab of
   * the origin; the lock also serialises calls within this tab, so the second
   * caller re-reads and finds the token the first one just stored.
   *
   * Without Web Locks the guarantee shrinks to this tab (an accepted
   * degradation).
   */
  private async refresh(): Promise<string> {
    const locks = getWebLocks();
    if (locks) {
      // `entered` splits the request's two failure modes. A rejection BEFORE
      // the callback ran is the lock MANAGER refusing service (sandboxed and
      // opaque-origin documents throw SecurityError here) — that document is
      // simply one without Web Locks, and it gets the same tab-local fallback,
      // not a raw DOMException escaping the documented error taxonomy. A
      // rejection AFTER the callback ran IS the refresh's outcome and is
      // rethrown untouched — falling back then would run the refresh twice.
      let entered = false;
      try {
        return await locks.request(this.lockName, () => {
          entered = true;
          return this.refreshUnderLock();
        });
      } catch (error) {
        if (entered) throw error;
      }
    }
    if (!this.localRefresh) {
      this.localRefresh = this.refreshUnderLock().finally(() => {
        this.localRefresh = null;
      });
    }
    return this.localRefresh;
  }

  private async refreshUnderLock(): Promise<string> {
    // Re-read INSIDE the lock: while this call was queued another tab may have
    // done the whole rotation already.
    const record = this.store.read();
    if (!record) {
      throw new AuthRequiredError('there is no stored session to refresh', { reason: 'no_session' });
    }
    if (record.refresh_pending) {
      // Lock half of the marker rule. Nobody can be mid-POST while this lock is
      // held, so a marker here belongs to an attempt that never finished.
      this.store.clear();
      throw new AuthRequiredError('a previous refresh never completed; sign in again', {
        reason: 'refresh_interrupted',
      });
    }
    if (this.isUsableAccessToken(record)) return record.access_token;

    const refreshToken = record.refresh_token;
    if (refreshToken === undefined) {
      this.store.clear();
      throw new AuthRequiredError('the access token is unusable and there is no refresh token', {
        reason: 'session_ended',
      });
    }

    // Discovery BEFORE the marker: a discovery failure must not leave one
    // behind, because an unresolved marker costs the user a sign-in.
    const discovery = await this.discovery();

    // The await above is an interleaving point, and the refresh lock does not
    // cover every writer — handleCallback stores a brand-new session without
    // taking it. Re-read SYNCHRONOUSLY, with no await between this read and
    // the marker write, so the marker is stamped onto what localStorage holds
    // NOW and can never re-persist a snapshot another document has since
    // replaced.
    const current = this.store.read();
    if (!current) {
      throw new AuthRequiredError('the session was signed out while the refresh was being prepared', {
        reason: 'session_ended',
      });
    }
    if (current.refresh_pending) {
      // Same verdict as above: nobody can be mid-POST while this lock is held.
      this.store.clear();
      throw new AuthRequiredError('a previous refresh never completed; sign in again', {
        reason: 'refresh_interrupted',
      });
    }
    if (current.refresh_token !== refreshToken) {
      // The session this call set out to rotate is gone. Rotating a token this
      // path never read synchronously is exactly the clobbering this guard
      // exists to prevent, so the replacement answers instead.
      return this.answerFromReplacement(current, 'being prepared');
    }

    const body = new URLSearchParams();
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', refreshToken);
    body.set('client_id', this.cfg.clientId);

    // `at` is presence-only: never a lease, never expired by time. Whether
    // the marker is live or abandoned is decided by the refresh lock alone,
    // so no clock change can turn it into a replay.
    const marked: StoredSession = { ...current, refresh_pending: { at: nowSec() } };

    // Written BEFORE the POST, and the POST does not happen unless this
    // succeeds. From here until the answer is stored, nobody — another tab, or
    // a reload of this page — may present this refresh token again.
    this.armRefreshMarker(marked);

    const monoBeforePost = monoNowMs();
    const response = await this.postForm(discovery.tokenEndpoint, body);
    const payload = await this.readJsonSafely(response);
    const obtainedAt = nowSec();

    // The POST is an interleaving point too, and neither logout() nor
    // handleCallback() takes the refresh lock. If the record this call marked
    // is no longer the stored one, the answer belongs to a session that has
    // ended or been replaced: storing it would resurrect a signed-out user or
    // overwrite a newer sign-in, and clearing on invalid_grant would destroy
    // the newer one. Re-read synchronously and discard the stale answer.
    const after = this.store.read();
    if (!after || !after.refresh_pending || after.refresh_token !== refreshToken) {
      if (after && after.refresh_token !== refreshToken) {
        // REPLACED by another session (a sign-in completed elsewhere).
        return this.answerFromReplacement(after, 'in flight');
      }
      throw new AuthRequiredError('the session ended while its refresh was in flight', {
        reason: 'session_ended',
      });
    }

    if (!response.ok) {
      const code = oauthErrorCode(payload);
      if (response.status >= 400 && response.status < 500 && code === 'invalid_grant') {
        // The ONLY answer that destroys a session. Everything else — a 500, a
        // proxy's HTML error page, an unparsable body — leaves the record
        // alone, because the backend deliberately answers `server_error` when
        // it is having an outage precisely so clients keep their tokens.
        this.store.clear();
        throw new AuthRequiredError('the refresh token was rejected; sign in again', {
          reason: 'refresh_rejected',
        });
      }
      throw new AuthUnavailableError(
        `the token endpoint answered the refresh with status ${response.status}`,
        { reason: 'token_endpoint_error' },
      );
    }

    const tokens = validateTokenResponse(payload, {
      issuer: this.cfg.issuer,
      clientId: this.cfg.clientId,
      obtainedAt,
      requireRefreshToken: true,
      // No nonce on refresh: a refreshed ID token deliberately carries none
      // (OIDC Core 12.2). The nonce is checked in the code exchange only.
    });
    if (!tokens) {
      // Not written over the existing record, and not retried. The marker
      // stays unresolved, which turns the next attempt into a sign-in rather
      // than a replay.
      throw new AuthUnavailableError(
        'the token endpoint returned a refresh response this SDK will not accept',
        { reason: 'invalid_token_response' },
      );
    }

    // Anchored BEFORE the write: the write notifies subscribers, whose
    // isAuthenticated() would otherwise anchor this token lazily, later.
    const deadline = this.anchorReceivedToken(tokens, monoBeforePost);
    const monoAfterPost = monoNowMs();
    const expired = deadline !== null && monoAfterPost !== null && monoAfterPost >= deadline;
    // One write: the new token set lands and the marker disappears together.
    // If the POST stalled past the token's own lifetime, stamp `expires_at` at
    // `obtained_at` so queued tabs, other open tabs and reloads also see the
    // access token as unusable and rotate with the stored successor instead of
    // handing out a dead token.
    this.store.write(this.recordFrom(tokens, expired));
    // Checked against the raw deadline (without the 30 s proactive margin) so a
    // short-lived token (`expires_in <= 30`) that arrived on time is still
    // usable once, while a stalled response is rejected and the next call
    // rotates cleanly with the stored successor.
    if (expired) {
      throw new AuthUnavailableError(
        'the refresh response arrived after its access token had already expired',
        { reason: 'network_error' },
      );
    }
    return tokens.accessToken;
  }

  /**
   * The answer when another session replaced the one a refresh set out to
   * rotate, before its POST or while it was in flight. The replacement's live
   * token answers the caller. If it cannot, a replacement that holds a refresh
   * token is still a session this call must not report as gone —
   * AuthRequiredError means "the session was discarded" — so the caller is
   * told to retry; one that can neither be used nor renewed is over.
   */
  private answerFromReplacement(replacement: StoredSession, phase: 'being prepared' | 'in flight'): string {
    if (this.isUsableAccessToken(replacement)) return replacement.access_token;
    if (replacement.refresh_token !== undefined) {
      throw new AuthUnavailableError(`the stored session changed while the refresh was ${phase}`, {
        reason: 'session_changed',
      });
    }
    this.store.clear();
    throw new AuthRequiredError('the replacement session has no usable token and cannot renew', {
      reason: 'session_ended',
    });
  }

  /**
   * Makes the rotation visible before it happens, or refuses to start it.
   *
   * Two outcomes are safe. Either the marked record is DURABLE, so every other
   * document sees that this refresh token is being spent; or the persisted
   * record is GONE, so no other document can find the token to spend. Anything
   * else — a marker this page believes it wrote while localStorage still shows
   * the unmarked predecessor — leaves a spent refresh token sitting where
   * another tab will pick it up, and the server answers that (correctly) by
   * revoking the entire family.
   *
   * So when neither can be confirmed, the POST does not happen. The user keeps
   * a session that simply cannot refresh in this browser until storage works
   * again, which is a far smaller loss than a family revocation.
   *
   * Giving up puts the store back where it started, IN MEMORY as well as in
   * localStorage. `write` marks the in-process record before it can know
   * whether the value will persist, so a bare throw would leave this client
   * holding a `refresh_pending` for a POST that never happened — and the next
   * refresh would read that marker under the lock, decide a predecessor had
   * been spent, and sign the user out while the untouched, unmarked record was
   * still sitting durably in localStorage.
   */
  private armRefreshMarker(marked: StoredSession): void {
    const checkpoint = this.store.checkpoint();
    if (this.store.write(marked) === 'persisted') return;
    if (this.store.dropPersisted()) return;

    this.store.rollback(checkpoint);
    throw new AuthUnavailableError(
      'this browser will not record the refresh, and the previous token could not be withdrawn',
      { reason: 'storage_unavailable' },
    );
  }

  private async exchangeCode(
    code: string,
    flow: FlowState,
  ): Promise<{ tokens: ValidatedTokens; expired: boolean }> {
    const discovery = await this.discovery();

    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('code', code);
    body.set('redirect_uri', this.cfg.redirectUri);
    body.set('client_id', this.cfg.clientId);
    body.set('code_verifier', flow.code_verifier);

    const monoBeforePost = monoNowMs();
    const response = await this.postForm(discovery.tokenEndpoint, body);
    const payload = await this.readJsonSafely(response);
    const obtainedAt = nowSec();

    if (!response.ok) {
      const errorCode = oauthErrorCode(payload);
      if (errorCode) throw new CallbackError(errorCode);
      throw new AuthUnavailableError(
        `the token endpoint answered the code exchange with status ${response.status}`,
        { reason: 'token_endpoint_error' },
      );
    }

    const tokens = validateTokenResponse(payload, {
      issuer: this.cfg.issuer,
      clientId: this.cfg.clientId,
      obtainedAt,
      // A refresh token only comes back when `offline_access` was requested, so
      // its absence here is legal; on the refresh path it is not.
      requireRefreshToken: false,
      nonce: flow.nonce,
    });
    if (!tokens) {
      throw new AuthRequiredError(
        'the token endpoint returned a token set this SDK will not accept',
        { reason: 'invalid_token_response' },
      );
    }
    const deadline = this.anchorReceivedToken(tokens, monoBeforePost);
    const monoAfterPost = monoNowMs();
    const expired = deadline !== null && monoAfterPost !== null && monoAfterPost >= deadline;
    return { tokens, expired };
  }

  private async postForm(endpoint: string, body: URLSearchParams): Promise<Response> {
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: 'application/json',
        },
        body: body.toString(),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      });
    } catch (cause) {
      // A blocked CORS preflight lands here too, as an opaque TypeError — see
      // the README: that is what an unregistered SPA origin looks like.
      throw new AuthUnavailableError('the token endpoint could not be reached', {
        cause,
        reason: 'network_error',
      });
    }
  }

  private async readJsonSafely(response: Response): Promise<Record<string, unknown> | null> {
    try {
      return await readCappedJsonObject(response);
    } catch {
      return null;
    }
  }

  private recordFrom(tokens: ValidatedTokens, expired = false): StoredSession {
    const record: StoredSession = {
      v: 1,
      issuer: this.cfg.issuer,
      client_id: this.cfg.clientId,
      access_token: tokens.accessToken,
      id_token: tokens.idToken,
      expires_at: expired ? tokens.obtainedAt : tokens.expiresAt,
      obtained_at: tokens.obtainedAt,
    };
    if (tokens.refreshToken !== undefined) record.refresh_token = tokens.refreshToken;
    return record;
  }

  /**
   * Whether the stored access token may be handed out. ALL of these must hold:
   *
   * 1. its claims pass the one decoder;
   * 2. `now < expires_at - 30` on the device clock — self-consistent even when
   *    that clock is wrong, because `expires_at` was written on it;
   * 3. when `obtained_at` is present, `now >= obtained_at - 5` — UNLESS the
   *    record has no refresh token AND this document already saw the token
   *    before the jump (so its pre-jump monotonic deadline still bounds it).
   *    Otherwise a backward jump inflates the remaining life rule 2 sees and
   *    the token's age is unknowable;
   * 4. the monotonic guard has not run out.
   *
   * Rules 2 and 3 see the jumps that cross the record's own timestamps. The
   * guard sees a backward jump smaller than the token's age — which would
   * otherwise hand out a token past its real expiry — only in a document that
   * saw the token BEFORE the jump: after a reload, or in a tab that first reads
   * the record after the jump, the guard is anchored lazily on the jumped wall
   * clock (capped by the token's lifetime) and cannot see it.
   *
   * Unusable means "refresh" (through the one lock + marker path), so every
   * rule errs towards one extra rotation. Without a refresh token, unusable
   * means the session ends — which is why a document that ALREADY saw the token
   * before a backward jump keeps serving it until its monotonic deadline (a
   * user correcting a fast clock is not signed out mid-page), while a new
   * document that first reads it after the jump cannot know its age and ends
   * the session instead of re-serving a dead token on every reload.
   */
  private isUsableAccessToken(record: StoredSession): boolean {
    if (decodeAccessClaims(record.access_token, this.cfg.issuer) === null) return false;
    const now = nowSec();
    const seenBefore = this.monotonicDeadlines.has(record.access_token);
    const backward =
      record.obtained_at !== undefined && now < record.obtained_at - BACKWARD_TOLERANCE_SEC;
    // Evaluated first so a token is anchored on its FIRST sight even when a
    // clock rule below already refuses it — a later sight must not be able to
    // anchor it with a deadline the clock has since inflated. When the clock is
    // already before `obtained_at` on first sight, the token's age is
    // unknowable, so it is anchored as already expired rather than given a
    // fresh lifetime (preventing a second call in the same document from
    // seeing `seenBefore === true` with an inflated deadline).
    const monotonicOk = this.withinMonotonicDeadline(record, now, backward);
    if (now >= record.expires_at - REFRESH_MARGIN_SEC) return false;
    if (backward && (record.refresh_token !== undefined || !seenBefore)) {
      return false;
    }
    return monotonicOk;
  }

  /**
   * The monotonic guard. In-memory, per document, keyed by the access token,
   * on `performance.now()` — which a wall-clock change does not move. It can
   * only make a token UNUSABLE, never usable, and a token's deadline is set
   * once — on first sight, or when this document received it — so a later
   * wall-clock change cannot move it. Skipped where there is no monotonic clock.
   *
   * A token first seen here (another tab got it, or the page reloaded) is
   * anchored lazily: whatever life the record says is left, capped by the
   * token's lifetime — `expires_at - obtained_at`, or for a 0.1.x record
   * without `obtained_at` the access token's own `exp - iat` when readable.
   * If the wall clock is already behind `obtained_at` on first sight, its age
   * is unknowable and it is anchored at `mono` (expired immediately).
   * A token THIS document received is anchored before its POST instead (see
   * `anchorReceivedToken`), which is the conservative end of the window.
   */
  private withinMonotonicDeadline(record: StoredSession, now: number, backward: boolean): boolean {
    const mono = monoNowMs();
    if (mono === null) return true;

    let deadline = this.monotonicDeadlines.get(record.access_token);
    if (deadline === undefined) {
      let remaining: number;
      if (backward) {
        remaining = 0;
      } else {
        const lifetime =
          record.obtained_at !== undefined
            ? record.expires_at - record.obtained_at
            : accessTokenLifetimeSec(record.access_token);
        remaining = record.expires_at - now;
        if (lifetime !== null) remaining = Math.min(remaining, lifetime);
      }
      deadline = mono + Math.max(0, remaining) * 1000;
      this.setMonotonicDeadline(record.access_token, deadline);
    }
    return mono < deadline - REFRESH_MARGIN_SEC * 1000;
  }

  /**
   * The receiving document's anchor: the instant BEFORE the POST, plus
   * `expires_in`. Returns the recorded monotonic deadline, or `null` when
   * there is no monotonic clock.
   */
  private anchorReceivedToken(tokens: ValidatedTokens, monoBeforePost: number | null): number | null {
    if (monoBeforePost === null) return null;
    const deadline = monoBeforePost + tokens.lifetimeSec * 1000;
    this.setMonotonicDeadline(tokens.accessToken, deadline);
    return deadline;
  }

  /** Records a deadline, dropping the oldest entry past the bound. */
  private setMonotonicDeadline(token: string, deadline: number): void {
    this.monotonicDeadlines.set(token, deadline);
    if (this.monotonicDeadlines.size > MAX_MONOTONIC_DEADLINES) {
      const oldest = this.monotonicDeadlines.keys().next().value as string;
      this.monotonicDeadlines.delete(oldest);
    }
  }

  private cleanCallbackUrl(): void {
    try {
      const url = new URL(window.location.href);
      let changed = false;
      for (const name of CALLBACK_PARAMS) {
        if (url.searchParams.has(name)) {
          url.searchParams.delete(name);
          changed = true;
        }
      }
      if (!changed) return;
      const search = url.searchParams.toString();
      const cleaned = `${url.pathname}${search.length > 0 ? `?${search}` : ''}${url.hash}`;
      window.history.replaceState(window.history.state, '', cleaned);
    } catch {
      // Cosmetic. A browser that refuses replaceState does not invalidate a
      // sign-in that already succeeded.
    }
  }
}

function resolveConfig(config: HesabimConfig): ResolvedConfig {
  if (typeof config !== 'object' || config === null) {
    throw new Error('createHesabimClient requires a configuration object');
  }
  if (!hasBrowserGlobals()) {
    throw new Error(
      'createHesabimClient requires a browser environment (it reads location and Web Storage)',
    );
  }

  if (!parseIssuerUrl(config.issuer)) {
    throw new Error(
      'config.issuer must be an absolute https URL without query or fragment (http is accepted only on localhost)',
    );
  }
  const issuer = normalizeIssuer(config.issuer);

  if (typeof config.clientId !== 'string' || config.clientId.length === 0) {
    throw new Error('config.clientId is required');
  }

  const redirectUrl = parseAbsoluteUrl(config.redirectUri);
  if (!redirectUrl) {
    throw new Error('config.redirectUri must be an absolute URL');
  }
  if (redirectUrl.origin !== window.location.origin) {
    // A callback that lands on another origin cannot read the sessionStorage
    // this SDK put the state and the PKCE verifier in, so it could never
    // complete. Failing here beats failing halfway through a redirect.
    throw new Error(
      `config.redirectUri must be on this origin (${window.location.origin}), got ${redirectUrl.origin}`,
    );
  }

  const resolved: ResolvedConfig = {
    issuer,
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    scopes: DEFAULT_SCOPES,
  };

  if (config.scopes !== undefined) {
    if (typeof config.scopes !== 'string' || config.scopes.trim().length === 0) {
      throw new Error('config.scopes must be a non-empty, space-separated string');
    }
    resolved.scopes = config.scopes;
  }

  if (config.postLogoutRedirectUri !== undefined) {
    if (!parseAbsoluteUrl(config.postLogoutRedirectUri)) {
      throw new Error('config.postLogoutRedirectUri must be an absolute URL');
    }
    resolved.postLogoutRedirectUri = config.postLogoutRedirectUri;
  }

  // Deprecated and without effect: no token is judged against the device
  // clock any more. Still validated, so a configuration that was rejected
  // before is rejected now and one that was accepted still is.
  if (config.clockSkewSec !== undefined) {
    if (
      typeof config.clockSkewSec !== 'number' ||
      !Number.isFinite(config.clockSkewSec) ||
      config.clockSkewSec < 0
    ) {
      throw new Error('config.clockSkewSec must be a non-negative number of seconds');
    }
  }

  if (config.scopeResolver !== undefined) {
    if (typeof config.scopeResolver !== 'function') {
      throw new Error('config.scopeResolver must be a function');
    }
    resolved.scopeResolver = config.scopeResolver;
  }

  return resolved;
}
