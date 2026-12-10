import { getSessionStorage } from './env.js';

/**
 * Everything one authorization request needs to be finished, and nothing that
 * outlives it.
 *
 * These live in sessionStorage, not localStorage: they are single-flow values,
 * and persisting them past the tab would weaken the CSRF protection they exist
 * to provide. They are keyed BY STATE so two sign-ins started in two tabs do not
 * overwrite each other's verifier.
 *
 * # No wall clock
 *
 * A flow is never aged by the device clock. `created_at` is still written (and
 * its shape still checked) but it is never compared with "now": a clock that
 * changed between `login()` and the callback — an NTP correction, a user
 * fixing their PC — used to kill a perfectly good sign-in. What bounds a
 * pending sign-in instead is all server-side or structural:
 *
 * - the IdP expires the authorization request it opens at `/authorize` after
 *   ten minutes (`oidc.AuthRequestTTL`) and the code it issues after two
 *   (`oidc.AuthCodeTTL`), and a code is single use;
 * - `state` is 256 random bits and single use here (confirmed removal);
 * - PKCE and the nonce bind the exchange to this flow;
 * - sessionStorage is per tab, and at most `MAX_FLOWS` flows are kept.
 *
 * The honest trade-off: an authorization URL that was built but never opened
 * is no longer aged out client-side. The IdP only starts its own ten minutes
 * once the URL is opened, so such a flow stays redeemable until the tab
 * closes, it is evicted by newer flows, or a sign-in in this tab completes.
 */
export interface FlowState {
  v: 1;
  state: string;
  nonce: string;
  code_verifier: string;
  return_to?: string;
  /** Device seconds at `login()`. Informational only; never compared. */
  created_at: number;
  /**
   * Save order within this tab, assigned by `save` (max existing + 1). Decides
   * which flows the cap evicts. Absent in flows saved by 0.1.x, which order as 0.
   */
  seq?: number;
}

/** How many pending flows one tab keeps. The lowest `seq` goes first. */
export const MAX_FLOWS = 8;

export class TransientStore {
  private readonly prefix: string;

  constructor(baseKey: string) {
    this.prefix = `${baseKey}.flow.`;
  }

  /**
   * Stores one flow and keeps the tab's flows bounded.
   *
   * Returns whether the flow is CONFIRMED stored (read back after the write).
   * A flow that is not stored cannot be finished — the callback's state lookup
   * fails closed — so `login()` refuses to redirect on `false` instead of
   * sending the user through a sign-in that is certain to fail on return.
   */
  save(flow: FlowState): boolean {
    const storage = getSessionStorage();
    if (!storage) return false;

    const existing = this.scan(storage);
    const seq = existing.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
    const key = this.prefix + flow.state;
    const value = JSON.stringify({ ...flow, seq });
    try {
      storage.setItem(key, value);
      if (storage.getItem(key) !== value) return false;
    } catch {
      return false;
    }

    this.evictBeyondCap(storage, key);
    return true;
  }

  /**
   * Reads and REMOVES the flow for a state.
   *
   * Single use is the invariant, so the removal is CONFIRMED before the record
   * is handed back: a storage that keeps the key after `removeItem` — or throws
   * on the way — would turn one authorization code into a replayable one. A
   * flow that cannot be consumed is a flow that does not complete.
   *
   * After a successful match every OTHER flow of this tab is removed too. That
   * intentionally cancels concurrent sign-in attempts started in the same tab:
   * one of them just finished, and the rest would only linger as redeemable
   * state with no clock to age them.
   */
  consume(state: string): FlowState | null {
    const storage = getSessionStorage();
    if (!storage) return null;

    const key = this.prefix + state;
    let raw: string | null;
    try {
      raw = storage.getItem(key);
    } catch {
      return null;
    }
    if (raw === null) return null;

    try {
      storage.removeItem(key);
      if (storage.getItem(key) !== null) return null;
    } catch {
      return null;
    }

    const flow = parseFlow(raw);
    if (!flow || flow.state !== state) return null;

    this.removeAll(storage);
    return flow;
  }

  /**
   * Every flow key of this tab with its order. Malformed entries are removed
   * on the way — they can never be consumed, so they only take up room.
   */
  private scan(storage: Storage): Array<{ key: string; seq: number }> {
    const found: Array<{ key: string; seq: number }> = [];
    try {
      const malformed: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key === null || !key.startsWith(this.prefix)) continue;
        const flow = parseFlow(storage.getItem(key));
        if (!flow) malformed.push(key);
        else found.push({ key, seq: flow.seq ?? 0 });
      }
      for (const key of malformed) storage.removeItem(key);
    } catch {
      /* housekeeping only */
    }
    return found;
  }

  /** Keeps the `MAX_FLOWS` highest `seq`s. The flow just saved is never evicted. */
  private evictBeyondCap(storage: Storage, justSaved: string): void {
    try {
      const entries = this.scan(storage)
        .filter((entry) => entry.key !== justSaved)
        .sort((a, b) => a.seq - b.seq);
      let excess = entries.length + 1 - MAX_FLOWS;
      for (const entry of entries) {
        if (excess <= 0) break;
        storage.removeItem(entry.key);
        excess -= 1;
      }
    } catch {
      /* housekeeping only */
    }
  }

  private removeAll(storage: Storage): void {
    try {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key !== null && key.startsWith(this.prefix)) keys.push(key);
      }
      for (const key of keys) storage.removeItem(key);
    } catch {
      /* housekeeping only: the consumed flow itself was already confirmed gone */
    }
  }
}

function parseFlow(raw: string | null): FlowState | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;

  if (value['v'] !== 1) return null;
  const state = value['state'];
  const nonce = value['nonce'];
  const verifier = value['code_verifier'];
  const createdAt = value['created_at'];
  if (typeof state !== 'string' || state.length === 0) return null;
  if (typeof nonce !== 'string' || nonce.length === 0) return null;
  if (typeof verifier !== 'string' || verifier.length === 0) return null;
  // Shape only — whole seconds, and a real number: `Number.isInteger` rejects
  // NaN, both infinities and a fractional timestamp in one test. The value is
  // never compared with the clock.
  if (typeof createdAt !== 'number' || !Number.isInteger(createdAt)) return null;

  const flow: FlowState = {
    v: 1,
    state,
    nonce,
    code_verifier: verifier,
    created_at: createdAt,
  };
  const seq = value['seq'];
  if (seq !== undefined) {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
    flow.seq = seq;
  }
  const returnTo = value['return_to'];
  if (typeof returnTo === 'string' && returnTo.length > 0) flow.return_to = returnTo;
  return flow;
}
