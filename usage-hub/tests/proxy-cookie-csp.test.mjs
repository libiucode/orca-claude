// TRUST_PROXY client-IP resolution, COOKIE_SECURE policy, and strict nonce CSP (no 'unsafe-inline').

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyNonce, htmlCsp, isHttpsRequest, normalizeIp, parseCookieSecure, parseTrustProxy, resolveClientIp } from "../src/net-trust.mjs";
import { createUsageHubServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");
const TOKEN = "proxy-cookie-csp-token-0123456789";

async function startHub(opts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-pcc-"));
  const hub = createUsageHubServer({ dbPath: path.join(tmpDir, "hub.db"), ingestToken: TOKEN, scanIntervalMs: 0, refreshEnv: {}, ...opts });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  return {
    ...hub,
    base,
    close: async () => {
      await hub.close(500);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const login = (base, headers = {}) =>
  fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token: TOKEN }) });

// ---------------------------------------------------------------------------------------------
describe("TRUST_PROXY parsing and client IP resolution", () => {
  test("parseTrustProxy: off by default and for falsy spellings", () => {
    for (const v of [undefined, "", "0", "false", "off", "no", "  "]) assert.equal(parseTrustProxy(v).mode, "off", String(v));
  });

  test("parseTrustProxy: true/1 means loopback only, numbers are hop counts", () => {
    const t = parseTrustProxy("true");
    assert.equal(t.mode, "cidr");
    assert.deepEqual(t.entries, ["127.0.0.0/8", "::1/128"]);
    assert.deepEqual(parseTrustProxy("2"), { mode: "hops", hops: 2 });
  });

  test("parseTrustProxy: presets, CIDRs and bare IPs; invalid input throws loudly", () => {
    const t = parseTrustProxy("loopback, 10.0.0.0/8, 2001:db8::/32, 192.168.1.5");
    assert.ok(t.entries.includes("10.0.0.0/8"));
    assert.ok(t.entries.includes("192.168.1.5/32"));
    for (const bad of ["10.0.0.0/33", "not-an-ip", "::1/129", "40", "1.2.3/8"]) assert.throws(() => parseTrustProxy(bad), bad);
  });

  test("normalizeIp strips ::ffff:, brackets, zone ids and ports; rejects junk", () => {
    assert.equal(normalizeIp("::ffff:10.1.2.3"), "10.1.2.3");
    assert.equal(normalizeIp("[::1]"), "::1");
    assert.equal(normalizeIp("fe80::1%eth0"), "fe80::1");
    assert.equal(normalizeIp("1.2.3.4:5678"), "1.2.3.4");
    for (const j of ["", "abc", "1.2.3.999", "<script>", "1.2.3.4, 198.51.100.8"]) assert.equal(normalizeIp(j), "", j);
  });

  test("trust off: X-Forwarded-For is ignored entirely (cannot spoof)", () => {
    const ip = resolveClientIp({ remoteAddress: "::ffff:203.0.113.9", xForwardedFor: "1.1.1.1", trust: parseTrustProxy("") });
    assert.equal(ip, "203.0.113.9");
  });

  test("trust CIDR: untrusted peer -> its own address, XFF ignored", () => {
    const ip = resolveClientIp({ remoteAddress: "203.0.113.9", xForwardedFor: "1.1.1.1", trust: parseTrustProxy("10.0.0.0/8") });
    assert.equal(ip, "203.0.113.9");
  });

  test("trust CIDR: walks right-to-left skipping trusted proxies; leftmost spoof is not trusted", () => {
    const trust = parseTrustProxy("loopback,10.0.0.0/8");
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: "203.0.113.6, 198.51.100.7, 10.0.0.2", trust }), "198.51.100.7");
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: "198.51.100.7", trust }), "198.51.100.7");
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: ["9.9.9.9", "10.1.1.1"], trust }), "9.9.9.9", "multiple header lines");
  });

  test("trust CIDR: malformed XFF entries stop the walk at the last trusted hop", () => {
    const trust = parseTrustProxy("loopback,10.0.0.0/8");
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: "garbage, 10.0.0.2", trust }), "10.0.0.2");
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: "", trust }), "127.0.0.1");
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: "10.0.0.3, 10.0.0.2", trust }), "10.0.0.3", "all trusted -> leftmost");
  });

  test("trust hops: picks exactly the n-th hop from the right", () => {
    const xff = "1.1.1.1, 192.0.2.2, 192.0.2.3";
    assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: xff, trust: parseTrustProxy("1") }), "192.0.2.3", "'1' == loopback CIDR");
    assert.equal(resolveClientIp({ remoteAddress: "10.0.0.1", xForwardedFor: xff, trust: { mode: "hops", hops: 1 } }), "192.0.2.3");
    assert.equal(resolveClientIp({ remoteAddress: "10.0.0.1", xForwardedFor: xff, trust: parseTrustProxy("2") }), "192.0.2.2");
    assert.equal(resolveClientIp({ remoteAddress: "10.0.0.1", xForwardedFor: xff, trust: parseTrustProxy("9") }), "1.1.1.1", "short chain -> leftmost");
    assert.equal(resolveClientIp({ remoteAddress: "10.0.0.1", xForwardedFor: "x, 192.0.2.3", trust: parseTrustProxy("2") }), "192.0.2.3");
  });

  test("hub with trust off: rotating X-Forwarded-For cannot bypass the login limiter", async () => {
    const hub = await startHub();
    try {
      const st = [];
      for (let i = 0; i < 16; i++) {
        const r = await fetch(`${hub.base}/api/auth/login`, { method: "POST", headers: { "X-Forwarded-For": `198.51.100.${i}` }, body: '{"token":"nope"}' });
        st.push(r.status);
      }
      assert.equal(st[15], 429);
      assert.equal(hub.stats().trustProxy, "off");
    } finally {
      await hub.close();
    }
  });

  test("hub with TRUST_PROXY=loopback: per-client buckets keyed on the real client IP", async () => {
    const hub = await startHub({ trustProxy: "loopback" });
    try {
      for (let i = 0; i < 15; i++) {
        await fetch(`${hub.base}/api/auth/login`, { method: "POST", headers: { "X-Forwarded-For": "198.51.100.1" }, body: '{"token":"nope"}' });
      }
      const blocked = await fetch(`${hub.base}/api/auth/login`, { method: "POST", headers: { "X-Forwarded-For": "198.51.100.1" }, body: "{}" });
      assert.equal(blocked.status, 429, "same client is limited");
      const other = await login(hub.base, { "X-Forwarded-For": "198.51.100.2" });
      assert.equal(other.status, 200, "a different client behind the proxy is not punished");
    } finally {
      await hub.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("COOKIE_SECURE policy", () => {
  test("parseCookieSecure maps auto|1|0 spellings", () => {
    assert.equal(parseCookieSecure(undefined), "auto");
    assert.equal(parseCookieSecure("auto"), "auto");
    assert.equal(parseCookieSecure("1"), "always");
    assert.equal(parseCookieSecure("true"), "always");
    assert.equal(parseCookieSecure("0"), "never");
    assert.equal(parseCookieSecure("weird"), "auto");
  });

  test("isHttpsRequest: TLS socket, trusted X-Forwarded-Proto only", () => {
    const mk = (remoteAddress, proto, encrypted = false) => ({ socket: { remoteAddress, encrypted }, headers: proto ? { "x-forwarded-proto": proto } : {} });
    assert.equal(isHttpsRequest(mk("127.0.0.1", "", true), parseTrustProxy("")), true);
    assert.equal(isHttpsRequest(mk("127.0.0.1", "https"), parseTrustProxy("")), false, "trust off ignores XFP");
    assert.equal(isHttpsRequest(mk("203.0.113.1", "https"), parseTrustProxy("loopback")), false, "untrusted peer");
    assert.equal(isHttpsRequest(mk("127.0.0.1", "https, http"), parseTrustProxy("loopback")), true);
    assert.equal(isHttpsRequest(mk("127.0.0.1", "http"), parseTrustProxy("loopback")), false);
  });

  test("auto on plain http://127.0.0.1: no Secure flag, login still works", async () => {
    const hub = await startHub();
    try {
      const r = await login(hub.base);
      assert.equal(r.status, 200);
      const sc = r.headers.get("set-cookie");
      assert.equal(/;\s*Secure/i.test(sc), false);
      assert.equal((await fetch(`${hub.base}/api/v1/summary`, { headers: { Cookie: sc.split(";")[0] } })).status, 200);
    } finally {
      await hub.close();
    }
  });

  test("auto + spoofed X-Forwarded-Proto from an untrusted client: no Secure", async () => {
    const hub = await startHub();
    try {
      const sc = (await login(hub.base, { "X-Forwarded-Proto": "https" })).headers.get("set-cookie");
      assert.equal(/;\s*Secure/i.test(sc), false);
    } finally {
      await hub.close();
    }
  });

  test("auto + trusted proxy X-Forwarded-Proto: https -> Secure on login and logout", async () => {
    const hub = await startHub({ trustProxy: "loopback" });
    try {
      const sc = (await login(hub.base, { "X-Forwarded-Proto": "https" })).headers.get("set-cookie");
      assert.match(sc, /;\s*Secure/);
      assert.match(sc, /HttpOnly/);
      const out = (await fetch(`${hub.base}/api/auth/logout`, { method: "POST", headers: { "X-Forwarded-Proto": "https" } })).headers.get("set-cookie");
      assert.match(out, /;\s*Secure/);
      const plain = (await login(hub.base, { "X-Forwarded-Proto": "http" })).headers.get("set-cookie");
      assert.equal(/;\s*Secure/i.test(plain), false);
    } finally {
      await hub.close();
    }
  });

  test("COOKIE_SECURE=1 forces Secure; COOKIE_SECURE=0 never sets it (even behind https proxy)", async () => {
    const a = await startHub({ cookieSecure: "1" });
    const b = await startHub({ cookieSecure: "0", trustProxy: "loopback" });
    try {
      assert.match((await login(a.base)).headers.get("set-cookie"), /;\s*Secure/);
      assert.equal(/;\s*Secure/i.test((await login(b.base, { "X-Forwarded-Proto": "https" })).headers.get("set-cookie")), false);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test("auto over real TLS sets Secure (self-signed cert, loopback only)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-tls-"));
    const key = path.join(tmp, "k.pem");
    const cert = path.join(tmp, "c.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    const hub = await startHub();
    const tls = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, hub.server.listeners("request")[0]);
    await new Promise((r) => tls.listen(0, "127.0.0.1", r));
    try {
      const res = await new Promise((resolve, reject) => {
        const req = https.request(
          { host: "127.0.0.1", port: tls.address().port, path: "/api/auth/login", method: "POST", rejectUnauthorized: false, headers: { "Content-Type": "application/json" } },
          (r) => {
            r.resume();
            r.on("end", () => resolve(r));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ token: TOKEN }));
      });
      assert.equal(res.statusCode, 200);
      assert.match(res.headers["set-cookie"][0], /;\s*Secure/);
    } finally {
      tls.closeAllConnections();
      await new Promise((r) => tls.close(r));
      await hub.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("strict CSP: no 'unsafe-inline', per-request nonce", () => {
  test("static audit: index.html has no inline <script>, <style>, style= or on*= handlers", () => {
    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length >= 2);
    for (const [, attrs, body] of scripts) {
      assert.match(attrs, /\bsrc=/, "every script is external");
      assert.equal(body.trim(), "", "no inline script body");
    }
    assert.equal(/<style\b/i.test(html), false);
    assert.equal(/\sstyle\s*=/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);
    assert.equal(/javascript:/i.test(html), false);
  });

  test("static audit: UI JS never writes style attributes, inline handlers, eval or HTML strings", () => {
    for (const f of fs.readdirSync(UI_DIR).filter((x) => x.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(UI_DIR, f), "utf8");
      assert.equal(/style:\s*["'`]/.test(src), false, `${f}: string style attr`);
      assert.equal(/setAttribute\(\s*["']style["']/.test(src), false, `${f}: setAttribute(style)`);
      assert.equal(/\.cssText\s*=|innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/.test(src), false, `${f}: HTML/CSS string sink`);
      assert.equal(/\beval\(|new Function\(|setTimeout\(\s*["'`]/.test(src), false, `${f}: eval-like`);
      assert.equal(/setAttribute\(\s*["']on[a-z]+["']/.test(src), false, `${f}: inline handler`);
    }
  });

  test("htmlCsp/applyNonce helpers", () => {
    const csp = htmlCsp("abc");
    assert.equal(csp.includes("unsafe-inline"), false);
    assert.equal(csp.includes("unsafe-eval"), false);
    assert.match(csp, /script-src 'self' 'nonce-abc'/);
    assert.match(csp, /object-src 'none'/);
    const out = applyNonce('<script src="/a.js"></script><script>x</script><link rel="stylesheet" href="/s.css"><link rel="icon" href="x"><style>a{}</style>', "N");
    assert.equal((out.match(/nonce="N"/g) || []).length, 4);
    assert.match(out, /<link rel="icon" href="x">/, "non-stylesheet links untouched");
    assert.equal(applyNonce('<script nonce="old" src="/a.js">', "N"), '<script nonce="old" src="/a.js">', "never double-stamps");
  });

  test("served HTML: CSP has a fresh nonce matching every script/stylesheet tag, no unsafe-inline", async () => {
    const hub = await startHub();
    try {
      const nonces = new Set();
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`${hub.base}/`);
        const csp = r.headers.get("content-security-policy");
        assert.equal(csp.includes("unsafe-inline"), false);
        const m = csp.match(/'nonce-([A-Za-z0-9+/=]+)'/);
        assert.ok(m, csp);
        assert.ok(m[1].length >= 24, "nonce has >=128 bits");
        nonces.add(m[1]);
        const html = await r.text();
        const tags = [...html.matchAll(/<(script|link)\b[^>]*>/gi)].map((x) => x[0]).filter((t) => /^<script/i.test(t) || /stylesheet/i.test(t));
        assert.ok(tags.length >= 3);
        for (const t of tags) assert.ok(t.includes(`nonce="${m[1]}"`), t);
      }
      assert.equal(nonces.size, 5, "nonce is unique per response");
    } finally {
      await hub.close();
    }
  });

  test("/index.html and /ui/index.html get the same strict nonce CSP; theme-init.js is served", async () => {
    const hub = await startHub();
    try {
      for (const p of ["/index.html", "/ui/index.html"]) {
        const r = await fetch(hub.base + p);
        assert.equal(r.status, 200);
        assert.match(r.headers.get("content-security-policy"), /'nonce-/);
      }
      const js = await fetch(`${hub.base}/ui/theme-init.js`);
      assert.equal(js.status, 200);
      assert.match(js.headers.get("content-type"), /javascript/);
      assert.match(await js.text(), /cuh\.theme/);
    } finally {
      await hub.close();
    }
  });
});
