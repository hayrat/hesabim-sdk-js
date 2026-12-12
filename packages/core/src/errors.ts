/**
 * The three error classes the SDK throws. Nothing else is exported, and none of
 * them ever carries a token byte, a claim value, an `error_description` or any
 * other part of a server response body: an exception message reaches logs and
 * error trackers the application does not control.
 */

/**
 * Why sign-in is required. Stable, SDK-owned, machine-readable — meant for an
 * application to pick its own wording ("your sign-in link expired", "you were
 * signed out"), never a carrier of server text, claims or token bytes.
 *
 * - `no_session` — there is no stored session at all.
 * - `invalid_callback` — the callback URL is malformed (no / several `state`,
 *   duplicated parameters, both `code` and `error`, no `code`).
 * - `invalid_state` — the callback's `state` matches no sign-in started in this
 *   tab (already used, started in another tab or browser, or forged).
 * - `invalid_token_response` — the code exchange answered with a token set
 *   this SDK will not accept.
 * - `refresh_rejected` — the IdP rejected the refresh token (`invalid_grant`):
 *   the session was revoked, expired or signed out elsewhere.
 * - `refresh_interrupted` — an earlier refresh never recorded its answer, so the
 *   stored refresh token may already be spent and is not replayed.
 * - `session_ended` — the session ended while this call was working, or its
 *   access token is unusable with no refresh token to renew it.
 * - `unknown` — constructed without a reason (application code).
 */
export type AuthRequiredReason =
  | 'no_session'
  | 'invalid_callback'
  | 'invalid_state'
  | 'invalid_token_response'
  | 'refresh_rejected'
  | 'refresh_interrupted'
  | 'session_ended'
  | 'unknown';

/**
 * Why the SDK could not finish right now. Same rules as `AuthRequiredReason`.
 *
 * - `discovery_failed` — the issuer's discovery document could not be fetched,
 *   read or accepted.
 * - `network_error` — the token endpoint could not be reached (this includes a
 *   CORS block, which the page cannot tell apart from a network failure), or a
 *   stalled refresh response arrived after its access token had already
 *   expired (the rotated refresh token is stored, so retrying rotates cleanly).
 * - `token_endpoint_error` — the token endpoint answered with an error status
 *   that is not an OAuth error this SDK acts on.
 * - `invalid_token_response` — a refresh answered with a token set this SDK
 *   will not accept (the next call then requires sign-in).
 * - `storage_unavailable` — Web Storage refused a write the step depends on.
 * - `session_changed` — another sign-in replaced the session while this refresh
 *   was being prepared or in flight, and the replacement could not answer this
 *   call yet. The replacement is a live session (it holds a refresh token):
 *   retry, do not send the user to sign in.
 * - `unknown` — constructed without a reason (application code).
 */
export type AuthUnavailableReason =
  | 'discovery_failed'
  | 'network_error'
  | 'token_endpoint_error'
  | 'invalid_token_response'
  | 'storage_unavailable'
  | 'session_changed'
  | 'unknown';

export interface AuthRequiredErrorOptions extends ErrorOptions {
  reason?: AuthRequiredReason;
}

export interface AuthUnavailableErrorOptions extends ErrorOptions {
  reason?: AuthUnavailableReason;
}

/**
 * The user has no usable session and interactive sign-in is required.
 *
 * Throwing this always means the stored session was (or already had been)
 * discarded — the caller's remedy is `login()`. `reason` says why.
 */
export class AuthRequiredError extends Error {
  readonly reason: AuthRequiredReason;

  constructor(message: string, options?: AuthRequiredErrorOptions) {
    super(message, errorOptions(options));
    this.name = 'AuthRequiredError';
    this.reason = options?.reason ?? 'unknown';
  }
}

/**
 * Something the SDK depends on is temporarily unavailable — the network, the
 * discovery document, or the token endpoint answering with anything other than
 * a well-formed `invalid_grant`.
 *
 * The stored session is deliberately PRESERVED when this is thrown, so an
 * operational blip does not log every user out. Note that a refresh POST is
 * never retried automatically: if a refresh attempt failed after its in-flight
 * marker was written, the next refresh will find that marker unresolved and
 * escalate to `AuthRequiredError` rather than replay a possibly-spent refresh
 * token.
 */
export class AuthUnavailableError extends Error {
  readonly reason: AuthUnavailableReason;

  constructor(message: string, options?: AuthUnavailableErrorOptions) {
    super(message, errorOptions(options));
    this.name = 'AuthUnavailableError';
    this.reason = options?.reason ?? 'unknown';
  }
}

/** Only `cause` goes to `Error`: `reason` is this SDK's field, not the platform's. */
function errorOptions(options?: ErrorOptions): ErrorOptions | undefined {
  return options && 'cause' in options ? { cause: options.cause } : undefined;
}

/**
 * The authorization server answered the redirect (or the code exchange) with an
 * OAuth error.
 *
 * `code` is the machine-readable OAuth/OIDC error code, verbatim (truncated to a
 * sane length). `error_description` is deliberately dropped — it is
 * server-controlled free text and turning user-facing wording into a leak
 * channel is not worth the debugging convenience.
 */
export class CallbackError extends Error {
  readonly code: string;

  constructor(code: string, options?: ErrorOptions) {
    // Only a code that looks like an OAuth error code (RFC 6749 registers
    // snake_case identifiers) is interpolated into the message; anything else
    // stays exclusively on `.code`, where a caller has to opt into reading it.
    const safe = /^[a-z][a-z0-9_]{0,63}$/.test(code);
    super(
      safe
        ? `the authorization server returned "${code}"`
        : 'the authorization server returned an error',
      options,
    );
    this.name = 'CallbackError';
    this.code = code.slice(0, 128);
  }
}
