// Bounded LRU (entries + bytes) with singleflight: concurrent misses for the same key share
// one computation. Keys embed the data versions, so a write makes old entries unreachable
// (they age out of the LRU) and a reader can never observe data older than its own version.

export function createResponseCache({ maxEntries = 256, maxBytes = 64 * 1024 * 1024, maxEntryBytes = 16 * 1024 * 1024, disabled = false } = {}) {
  const lru = new Map(); // key -> { value, bytes }
  const inflight = new Map(); // key -> Promise
  const stats = { hits: 0, misses: 0, coalesced: 0, evictions: 0, bytes: 0, oversize: 0 };

  function touch(key, entry) {
    lru.delete(key);
    lru.set(key, entry);
  }

  function evict() {
    while (lru.size > maxEntries || stats.bytes > maxBytes) {
      const [k, e] = lru.entries().next().value;
      lru.delete(k);
      stats.bytes -= e.bytes;
      stats.evictions += 1;
    }
  }

  function set(key, value) {
    const bytes = typeof value === "string" ? value.length * 2 : 1024;
    if (bytes > maxEntryBytes) {
      stats.oversize += 1;
      return;
    }
    const prev = lru.get(key);
    if (prev) stats.bytes -= prev.bytes;
    lru.set(key, { value, bytes });
    stats.bytes += bytes;
    evict();
  }

  /** Returns { value, hit, coalesced }. compute() must return a Promise<string>. */
  async function getOrCompute(key, compute) {
    if (!disabled) {
      const e = lru.get(key);
      if (e) {
        stats.hits += 1;
        touch(key, e);
        return { value: e.value, hit: true, coalesced: false };
      }
    }
    const pending = inflight.get(key);
    if (pending) {
      stats.coalesced += 1;
      return { value: await pending, hit: false, coalesced: true };
    }
    stats.misses += 1;
    const p = (async () => compute())();
    inflight.set(key, p);
    try {
      const value = await p;
      if (!disabled) set(key, value);
      return { value, hit: false, coalesced: false };
    } finally {
      inflight.delete(key);
    }
  }

  function clear() {
    lru.clear();
    stats.bytes = 0;
  }

  return {
    getOrCompute,
    clear,
    get disabled() {
      return disabled;
    },
    stats: () => ({ ...stats, entries: lru.size, inflight: inflight.size, disabled }),
  };
}
