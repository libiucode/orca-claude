// Out-of-process /healthz latency prober (so the measuring client never shares the server's
// event loop). Probes every 5 ms until told to stop over IPC, then reports percentiles.
const [base] = process.argv.slice(2);
const lat = [];
let stop = false;
// Warm-up: the prober's own first requests (undici init, connection setup) are not server latency.
for (let i = 0; i < 3; i++) await (await fetch(`${base}/healthz`)).text();
process.send?.({ ready: true });
process.on("message", (m) => {
  if (m === "stop") stop = true;
});
while (!stop) {
  const t = performance.now();
  try {
    await (await fetch(`${base}/healthz`)).text();
    lat.push(performance.now() - t);
  } catch {
    lat.push(Infinity);
  }
  await new Promise((r) => setTimeout(r, 5));
}
lat.sort((a, b) => a - b);
const p = (q) => (lat.length ? Number(lat[Math.min(lat.length - 1, Math.ceil((q / 100) * lat.length) - 1)].toFixed(1)) : 0);
process.send({ n: lat.length, p50: p(50), p95: p(95), p99: p(99), max: lat.length ? Number(lat.at(-1).toFixed(1)) : 0 }, () => process.exit(0));
