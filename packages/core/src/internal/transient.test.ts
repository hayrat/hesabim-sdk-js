import { describe, expect, it, vi } from 'vitest';
import { DAY_SEC, FLOW_KEY_PREFIX, STORAGE_KEY, installClock, nowSec } from '../test-support/harness.js';
import type { FlowState } from './transient.js';
import { MAX_FLOWS, TransientStore } from './transient.js';

function flowKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < window.sessionStorage.length; i += 1) {
    const key = window.sessionStorage.key(i);
    if (key !== null && key.startsWith(FLOW_KEY_PREFIX)) keys.push(key.slice(FLOW_KEY_PREFIX.length));
  }
  return keys.sort();
}

function flow(overrides: Partial<FlowState> = {}): FlowState {
  return {
    v: 1,
    state: 'state-1',
    nonce: 'nonce-1',
    code_verifier: 'verifier-1',
    created_at: nowSec(),
    ...overrides,
  };
}

describe('TransientStore', () => {
  it('round-trips a flow, including returnTo', () => {
    const store = new TransientStore(STORAGE_KEY);
    const saved = flow({ return_to: '/reports' });
    store.save(saved);

    // `seq` is assigned by the store: the first flow of the tab is 1.
    expect(store.consume('state-1')).toEqual({ ...saved, seq: 1 });
  });

  it('is single use', () => {
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow());

    expect(store.consume('state-1')).not.toBeNull();
    expect(store.consume('state-1')).toBeNull();
  });

  it('never ages a flow by the wall clock: an old created_at is still consumed, once', () => {
    // 0.1 refused a flow older than 15 minutes BY THE DEVICE CLOCK, so a clock
    // change between login() and the callback killed the sign-in. The IdP
    // bounds a pending authorization server-side; this store does not.
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow({ created_at: nowSec() - DAY_SEC }));

    expect(store.consume('state-1')).not.toBeNull();
    expect(window.sessionStorage.getItem(`${FLOW_KEY_PREFIX}state-1`)).toBeNull();
    expect(store.consume('state-1')).toBeNull();
  });

  it('survives the device clock moving a day either way between save and consume', () => {
    for (const shift of [-DAY_SEC, DAY_SEC]) {
      const clock = installClock();
      const store = new TransientStore(STORAGE_KEY);
      store.save(flow({ created_at: nowSec() }));
      clock.jump(shift);

      expect(store.consume('state-1'), `shift ${shift}`).not.toBeNull();
    }
  });

  it('keeps two parallel sign-ins apart until one of them completes', () => {
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow({ state: 'state-a', code_verifier: 'verifier-a' }));
    store.save(flow({ state: 'state-b', code_verifier: 'verifier-b' }));
    expect(flowKeys()).toEqual(['state-a', 'state-b']);

    expect(store.consume('state-b')?.code_verifier).toBe('verifier-b');
  });

  it('removes only the matched flow on consume and leaves the tab s other flows intact', () => {
    // A failed callback (error=access_denied, network failure on exchange) must
    // not cancel concurrent sign-in attempts in the same tab.
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow({ state: 'state-a' }));
    store.save(flow({ state: 'state-b' }));
    store.save(flow({ state: 'state-c' }));
    window.sessionStorage.setItem('unrelated.key', 'kept');

    expect(store.consume('state-b')).not.toBeNull();

    expect(flowKeys()).toEqual(['state-a', 'state-c']);
    expect(store.consume('state-b')).toBeNull();
    expect(window.sessionStorage.getItem('unrelated.key')).toBe('kept');
  });

  it('clearAll removes every remaining flow of this tab while keeping unrelated keys', () => {
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow({ state: 'state-a' }));
    store.save(flow({ state: 'state-b' }));
    window.sessionStorage.setItem('unrelated.key', 'kept');

    store.clearAll();

    expect(flowKeys()).toEqual([]);
    expect(store.consume('state-a')).toBeNull();
    expect(window.sessionStorage.getItem('unrelated.key')).toBe('kept');
  });

  it('does not remove other flows when the state matches nothing', () => {
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow({ state: 'state-a' }));

    expect(store.consume('forged')).toBeNull();
    expect(flowKeys()).toEqual(['state-a']);
  });

  it('numbers flows in save order', () => {
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow({ state: 'state-a' }));
    store.save(flow({ state: 'state-b' }));
    const seqOf = (state: string): unknown =>
      (JSON.parse(window.sessionStorage.getItem(FLOW_KEY_PREFIX + state) as string) as FlowState).seq;

    expect(seqOf('state-a')).toBe(1);
    expect(seqOf('state-b')).toBe(2);
  });

  it('returns null for an unknown state', () => {
    const store = new TransientStore(STORAGE_KEY);
    expect(store.consume('never-issued')).toBeNull();
  });

  it('ignores a stored flow that is malformed', () => {
    const store = new TransientStore(STORAGE_KEY);
    window.sessionStorage.setItem(`${FLOW_KEY_PREFIX}state-1`, '{oops');
    expect(store.consume('state-1')).toBeNull();

    window.sessionStorage.setItem(
      `${FLOW_KEY_PREFIX}state-1`,
      JSON.stringify({ ...flow(), code_verifier: '' }),
    );
    expect(store.consume('state-1')).toBeNull();
  });

  it('refuses a record filed under a state other than its own', () => {
    const store = new TransientStore(STORAGE_KEY);
    window.sessionStorage.setItem(
      `${FLOW_KEY_PREFIX}state-1`,
      JSON.stringify(flow({ state: 'state-other' })),
    );
    expect(store.consume('state-1')).toBeNull();
  });

  it('caps the tab at MAX_FLOWS, evicting the lowest seq first', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));
    expect(flowKeys()).toHaveLength(MAX_FLOWS);

    store.save(flow({ state: 'newest' }));

    expect(flowKeys()).toHaveLength(MAX_FLOWS);
    expect(flowKeys()).not.toContain('s1');
    expect(flowKeys()).toContain('s2');
    expect(flowKeys()).toContain('newest');
  });

  it('orders by seq, not by created_at — the clock plays no part in eviction', () => {
    const store = new TransientStore(STORAGE_KEY);
    // The first flow claims to be the newest by the clock; it is still the
    // oldest by save order, and that is what goes.
    store.save(flow({ state: 's1', created_at: nowSec() + DAY_SEC }));
    for (let i = 2; i <= MAX_FLOWS + 1; i += 1) {
      store.save(flow({ state: `s${i}`, created_at: nowSec() - DAY_SEC }));
    }

    expect(flowKeys()).not.toContain('s1');
    expect(flowKeys()).toHaveLength(MAX_FLOWS);
  });

  it('treats a 0.1 flow without seq as the oldest', () => {
    const store = new TransientStore(STORAGE_KEY);
    window.sessionStorage.setItem(`${FLOW_KEY_PREFIX}legacy`, JSON.stringify(flow({ state: 'legacy' })));
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));

    expect(flowKeys()).not.toContain('legacy');
    expect(flowKeys()).toHaveLength(MAX_FLOWS);
  });

  it('evicts malformed flow records when a new one is saved', () => {
    const store = new TransientStore(STORAGE_KEY);
    window.sessionStorage.setItem(`${FLOW_KEY_PREFIX}broken`, '{oops');
    window.sessionStorage.setItem(
      `${FLOW_KEY_PREFIX}bad-seq`,
      JSON.stringify({ ...flow({ state: 'bad-seq' }), seq: -1 }),
    );

    store.save(flow({ state: 'new' }));

    expect(flowKeys()).toEqual(['new']);
  });

  it('does not hand back a record it could not remove', () => {
    // Single use is the invariant. A storage that throws on removal would
    // otherwise leave a replayable flow behind.
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow());
    vi.spyOn(window.sessionStorage, 'removeItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(store.consume('state-1')).toBeNull();
  });

  it('does not hand back a record whose removal was silently ignored', () => {
    const store = new TransientStore(STORAGE_KEY);
    store.save(flow());
    vi.spyOn(window.sessionStorage, 'removeItem').mockImplementation(() => {
      /* accepted, and ignored */
    });

    expect(store.consume('state-1')).toBeNull();
  });

  it('accepts a flow stamped in the future — that is a clock that moved back, not an attack', () => {
    // 0.1 refused it to stop a future stamp stretching the TTL. There is no
    // TTL to stretch any more, and refusing it broke sign-in for a user whose
    // clock was corrected backwards mid-flow.
    const store = new TransientStore(STORAGE_KEY);
    window.sessionStorage.setItem(
      `${FLOW_KEY_PREFIX}state-1`,
      JSON.stringify(flow({ created_at: nowSec() + DAY_SEC })),
    );

    expect(store.consume('state-1')).not.toBeNull();
  });

  it('refuses a created_at that is not a whole number of seconds', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (const createdAt of [1.5, Number.NaN, Number.POSITIVE_INFINITY, '123']) {
      window.sessionStorage.setItem(
        `${FLOW_KEY_PREFIX}state-1`,
        JSON.stringify({ ...flow(), created_at: createdAt }),
      );
      expect(store.consume('state-1'), String(createdAt)).toBeNull();
    }
  });

  it('survives a sessionStorage that refuses to write', () => {
    const store = new TransientStore(STORAGE_KEY);
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(store.save(flow())).toBe(false);
    // Nothing was stored, so the callback will fail closed on the state lookup.
    expect(store.consume('state-1')).toBeNull();
  });

  it('recovers when sessionStorage is full at the cap by evicting the oldest flow and retrying once', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));
    expect(flowKeys()).toHaveLength(MAX_FLOWS);

    const realSetItem = window.sessionStorage.setItem.bind(window.sessionStorage);
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation((key, value) => {
      if (flowKeys().length >= MAX_FLOWS) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      realSetItem(key, value);
    });

    expect(store.save(flow({ state: 'newest' }))).toBe(true);
    expect(flowKeys()).toHaveLength(MAX_FLOWS);
    expect(flowKeys()).not.toContain('s1');
    expect(flowKeys()).toContain('s2');
    expect(flowKeys()).toContain('newest');
  });

  it('does not evict existing flows when storage throws a non-quota error at or below the cap', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });

    expect(store.save(flow({ state: 'newest' }))).toBe(false);
    expect(flowKeys()).toHaveLength(MAX_FLOWS);
    expect(flowKeys()).toContain('s1');
    expect(flowKeys()).not.toContain('newest');
  });

  it('evicts multiple oldest flows when a larger new flow needs more bytes than one eviction frees', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));

    const usedBytes = (): number => {
      let total = 0;
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const k = window.sessionStorage.key(i) as string;
        total += k.length + (window.sessionStorage.getItem(k)?.length ?? 0);
      }
      return total;
    };
    const byteBudget = usedBytes() + 50;
    const realSetItem = window.sessionStorage.setItem.bind(window.sessionStorage);
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation((key, value) => {
      const existingLen = window.sessionStorage.getItem(key)?.length ?? 0;
      const delta = key.length + value.length - (existingLen > 0 ? key.length + existingLen : 0);
      if (usedBytes() + delta > byteBudget) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      realSetItem(key, value);
    });

    const large = flow({ state: 'large', return_to: `/${'a'.repeat(500)}` });
    expect(store.save(large)).toBe(true);
    expect(flowKeys()).toContain('large');
    expect(flowKeys()).not.toContain('s1');
    expect(flowKeys()).not.toContain('s2');
    expect(flowKeys().length).toBeLessThan(MAX_FLOWS);
  });

  it('restores evicted flows when even clearing every flow cannot fit the new one', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));

    const usedBytes = (): number => {
      let total = 0;
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const k = window.sessionStorage.key(i) as string;
        total += k.length + (window.sessionStorage.getItem(k)?.length ?? 0);
      }
      return total;
    };
    const byteBudget = usedBytes() + 20;
    const realSetItem = window.sessionStorage.setItem.bind(window.sessionStorage);
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation((key, value) => {
      const existingLen = window.sessionStorage.getItem(key)?.length ?? 0;
      const delta = key.length + value.length - (existingLen > 0 ? key.length + existingLen : 0);
      if (usedBytes() + delta > byteBudget) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      realSetItem(key, value);
    });

    const huge = flow({ state: 'huge', return_to: `/${'z'.repeat(byteBudget + 100)}` });
    expect(store.save(huge)).toBe(false);
    expect(flowKeys()).toHaveLength(MAX_FLOWS);
    for (let i = 1; i <= MAX_FLOWS; i += 1) expect(flowKeys()).toContain(`s${i}`);
  });

  it('does not evict existing flows when storage silently ignores writes', () => {
    const store = new TransientStore(STORAGE_KEY);
    for (let i = 1; i <= MAX_FLOWS; i += 1) store.save(flow({ state: `s${i}` }));
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      /* accepted, and ignored */
    });

    expect(store.save(flow({ state: 'newest' }))).toBe(false);
    expect(flowKeys()).toHaveLength(MAX_FLOWS);
    expect(flowKeys()).toContain('s1');
    expect(flowKeys()).not.toContain('newest');
  });
});
