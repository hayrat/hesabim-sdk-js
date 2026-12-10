# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report privately through GitHub: **Security → Report a vulnerability** on this
repository (GitHub Security Advisories). Include the affected package and
version, a description of the issue, and steps to reproduce if you have them.

We aim to acknowledge a report within 3 working days and to keep you updated
until a fix is released.

## Supported versions

Only the latest published `0.x` release of `@hayrat/hesabim-core` and
`@hayrat/hesabim-vue` receives security fixes.

## Scope

This repository contains browser client code only. It holds no secrets: the
SDK is an OAuth **public client** (Authorization Code + PKCE) and never uses a
client secret. Never put a client secret into a browser application.

## Device clock

Since 0.2.0 the SDK never judges a server-minted token against the device
clock: the ID token's `exp`/`iat` are checked for shape only (finite, `exp >
iat`), on the trust that the answer to the SDK's own token-endpoint POST (TLS,
`redirect: 'error'`, nonce-bound on the code exchange) is fresh. Access-token
freshness is tracked on the device's own clock plus a per-document monotonic
guard, and the sign-in flow record is not aged by the clock; the IdP bounds
pending authorizations server-side. Details:
[core README → Security notes](packages/core/README.md#security-notes).

Two residual limits are accepted and documented there:

1. A backward clock jump smaller than the access token's age, followed by a
   reload, can hand out an expired access token for less than 10 minutes. The
   resource server rejects it (401) — signature and `exp` are always verified
   server-side. A 401 does not itself trigger a refresh; the SDK refreshes
   once the token's local deadline passes.
2. Without `offline_access`, a forward clock jump past the access token's
   expiry ends the session locally (`isAuthenticated()` is `false`).

An authorization URL built by `login()` but never opened is no longer aged out
in the browser; it stays redeemable in that tab until a sign-in completes there,
it is evicted (at most 8 pending flows per tab), or the tab closes.
