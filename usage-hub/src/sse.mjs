// Minimal authenticated Server-Sent Events hub: broadcasts redacted data-version signals.
// Bounded clients (global + per IP), heartbeat comments, slow-consumer eviction, and
// leak-free cleanup on disconnect or shutdown.

export function createSseHub({ maxClients = 64, maxPerIp = 8, heartbeatMs = 15000, maxBufferedBytes = 256 * 1024, retryMs = 3000 } = {}) {
  const clients = new Set(); // { res, ip }
  const stats = { opened: 0, closed: 0, rejected: 0, dropped: 0, broadcasts: 0 };
  let seq = 0;
  let closed = false;

  const heartbeat = setInterval(() => {
    for (const c of clients) write(c, `: ping ${Date.now()}\n\n`);
  }, Math.max(50, heartbeatMs));
  heartbeat.unref();

  function remove(c) {
    if (!clients.delete(c)) return;
    stats.closed += 1;
    try {
      c.res.end();
    } catch {}
  }

  function write(c, chunk) {
    if (c.res.destroyed || c.res.writableEnded) return remove(c);
    if (c.res.writableLength > maxBufferedBytes) {
      // Slow consumer: never buffer unbounded memory on its behalf.
      stats.dropped += 1;
      c.res.destroy();
      return remove(c);
    }
    c.res.write(chunk);
  }

  function frame(event, data) {
    seq += 1;
    return `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  /** Returns false (and does not touch res) when the subscription must be rejected. */
  function canAccept(ip) {
    if (closed) return "shutting_down";
    if (clients.size >= maxClients) return "too_many_streams";
    let n = 0;
    for (const c of clients) if (c.ip === ip) n += 1;
    if (n >= maxPerIp) return "too_many_streams";
    return "";
  }

  function add(req, res, ip, hello) {
    const c = { res, ip };
    clients.add(c);
    stats.opened += 1;
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, Math.max(1000, heartbeatMs));
    const cleanup = () => remove(c);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    res.write(`retry: ${retryMs}\n\n`);
    write(c, frame("hello", hello));
    return c;
  }

  function broadcast(event, data) {
    if (!clients.size) return;
    stats.broadcasts += 1;
    const f = frame(event, data);
    for (const c of [...clients]) write(c, f);
  }

  function close() {
    closed = true;
    clearInterval(heartbeat);
    const f = frame("shutdown", { reconnectMs: retryMs });
    for (const c of [...clients]) {
      try {
        c.res.write(f);
      } catch {}
      remove(c);
    }
  }

  return { add, canAccept, broadcast, close, stats: () => ({ ...stats, clients: clients.size, lastId: seq }) };
}
