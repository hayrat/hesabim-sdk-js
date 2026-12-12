/**
 * Guarded access to the browser globals the SDK touches.
 *
 * Every accessor here can fail in a real browser: reading `window.localStorage`
 * THROWS (not returns null) in a Safari private window and under a
 * third-party-storage block, and the same is true of `sessionStorage`. Storage
 * failures must degrade the SDK, never crash the host application, so every
 * entry point is wrapped.
 */

export function hasBrowserGlobals(): boolean {
  return typeof window !== 'undefined' && typeof window.location !== 'undefined';
}

export function getLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * The slice of the Web Locks API the SDK uses.
 *
 * Declared locally rather than relying on the DOM lib so that a TypeScript
 * version without `Navigator.locks` still compiles, and so the fallback path is
 * a plain feature test instead of a type assertion at the call site.
 */
export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export function getWebLocks(): LockManagerLike | null {
  try {
    const nav = globalThis.navigator as unknown as { locks?: LockManagerLike } | undefined;
    if (nav && nav.locks && typeof nav.locks.request === 'function') {
      return nav.locks;
    }
  } catch {
    /* fall through to the tab-local single-flight path */
  }
  return null;
}

/** WebCrypto, or null in a non-secure context where `subtle` is absent. */
export function getCrypto(): Crypto | null {
  try {
    const c = globalThis.crypto;
    if (c && typeof c.getRandomValues === 'function' && c.subtle) return c;
  } catch {
    /* ignore */
  }
  return null;
}

/** Navigates the current document. Callers treat this as a point of no return. */
export function navigateTo(url: string): Promise<never> {
  window.location.assign(url);
  // The document is going away; resolving would let callers run code that the
  // navigation is about to discard, and rejecting would look like a failure.
  return new Promise<never>(() => {});
}

/**
 * Current DEVICE wall clock in whole seconds — the unit every stored timestamp
 * uses.
 *
 * The device clock is never trusted to judge a token the server minted: it can
 * be hours or days off, and it can jump while a page is open (NTP correction,
 * a user fixing it, a VM resuming). It is only ever compared with values THIS
 * device wrote on the same clock (`expires_at`, `obtained_at`), and the
 * monotonic guard in the client covers the jumps that comparison cannot see.
 */
export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * A monotonic clock for this document, in milliseconds, or null when the
 * environment has none.
 *
 * `performance.now()` does not move when the wall clock is set, so an
 * interval measured on it survives a clock change. It is per document and
 * starts at that document's load, so it can only ever compare instants seen
 * by the same document — never values from storage.
 */
export function monoNowMs(): number | null {
  try {
    const perf = globalThis.performance;
    if (perf && typeof perf.now === 'function') {
      const value = perf.now();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  } catch {
    /* no monotonic clock: the guard that uses it is skipped */
  }
  return null;
}
