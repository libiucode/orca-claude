// Trusted-proxy client IP resolution, TLS detection for the cookie Secure flag, and CSP nonces.
// Pure helpers (no server state) so they can be unit tested directly.

import crypto from "node:crypto";
import net from "node:net";

const PRESETS = {
  loopback: ["127.0.0.0/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

/** Strip IPv4-mapped IPv6 prefix and zone ids; returns "" for anything that is not an IP. */
export function normalizeIp(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("[")) s = s.slice(1, s.indexOf("]") > 0 ? s.indexOf("]") : undefined);
  const pct = s.indexOf("%");
  if (pct > 0) s = s.slice(0, pct);
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(s)) s = s.slice(7);
  // "1.2.3.4:5678" (some proxies append the port)
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(":"));
  return net.isIP(s) ? s : "";
}

/**
 * Parse TRUST_PROXY.
 *   "" | "0" | "false" | "off"      -> disabled (default; X-Forwarded-* ignored)
 *   "1" | "true" | "loopback"       -> trust loopback proxies only
 *   "<n>" (2..32)                    -> trust exactly n hops (the socket peer is hop 1)
 *   "loopback,10.0.0.0/8,::1,..."    -> trust these presets / CIDRs / single IPs
 * Invalid entries throw so misconfiguration is loud at startup.
 */
export function parseTrustProxy(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "0" || s === "false" || s === "off" || s === "no") return { mode: "off" };
  if (s === "1" || s === "true" || s === "yes" || s === "on") return parseTrustProxy("loopback");
  if (/^\d+$/.test(s)) {
    const hops = Number(s);
    if (hops < 1 || hops > 32) throw new Error("TRUST_PROXY hop count must be 1..32");
    return { mode: "hops", hops };
  }
  const list = new net.BlockList();
  const entries = [];
  for (const part of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    const expanded = PRESETS[part] || [part];
    for (const e of expanded) {
      const [addrRaw, bitsRaw] = e.split("/");
      const addr = normalizeIp(addrRaw);
      if (!addr) throw new Error(`TRUST_PROXY: invalid address "${e}"`);
      const type = net.isIPv6(addr) ? "ipv6" : "ipv4";
      const max = type === "ipv6" ? 128 : 32;
      const bits = bitsRaw === undefined ? max : Number(bitsRaw);
      if (!Number.isInteger(bits) || bits < 0 || bits > max) throw new Error(`TRUST_PROXY: invalid prefix "${e}"`);
      list.addSubnet(addr, bits, type);
      entries.push(`${addr}/${bits}`);
    }
  }
  return { mode: "cidr", list, entries };
}

export function isTrustedProxy(trust, ip) {
  const addr = normalizeIp(ip);
  if (!addr || !trust || trust.mode === "off") return false;
  if (trust.mode === "hops") return true;
  return trust.list.check(addr, net.isIPv6(addr) ? "ipv6" : "ipv4");
}

function forwardedChain(headerValue) {
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : String(headerValue || "");
  if (!raw) return [];
  return raw.slice(0, 4096).split(",").map((x) => x.trim()).filter(Boolean);
}

/**
 * Resolve the real client IP. With trust off the socket peer is always used, so a client
 * can never spoof X-Forwarded-For to dodge the rate limiter. With trust on, the chain
 * [...X-Forwarded-For, peer] is walked right-to-left, skipping trusted proxies; the first
 * untrusted (or malformed -> stop at last trusted hop) address is the client.
 */
export function resolveClientIp({ remoteAddress, xForwardedFor, trust }) {
  const peer = normalizeIp(remoteAddress) || String(remoteAddress || "unknown");
  if (!trust || trust.mode === "off") return peer;
  const chain = [...forwardedChain(xForwardedFor), peer];
  if (trust.mode === "hops") {
    // peer is hop 1; the client sits `hops` positions from the right.
    for (let i = chain.length - 1, seen = 0; i >= 0; i--, seen++) {
      const ip = normalizeIp(chain[i]);
      if (!ip) return normalizeIp(chain[i + 1]) || peer;
      if (seen === trust.hops) return ip;
    }
    return normalizeIp(chain[0]) || peer;
  }
  if (!isTrustedProxy(trust, peer)) return peer;
  let last = peer;
  for (let i = chain.length - 2; i >= 0; i--) {
    const ip = normalizeIp(chain[i]);
    if (!ip) return last;
    if (!isTrustedProxy(trust, ip)) return ip;
    last = ip;
  }
  return last;
}

/** True when the request reached us over TLS, or via a trusted proxy that saw HTTPS. */
export function isHttpsRequest(req, trust) {
  if (req.socket && req.socket.encrypted) return true;
  if (!trust || trust.mode === "off") return false;
  if (!isTrustedProxy(trust, req.socket?.remoteAddress)) return false;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

/** COOKIE_SECURE=auto|1|0 -> "auto" | "always" | "never". */
export function parseCookieSecure(raw) {
  const s = String(raw ?? "auto").trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "always" || s === "on") return "always";
  if (s === "0" || s === "false" || s === "no" || s === "never" || s === "off") return "never";
  return "auto";
}

export function newCspNonce() {
  return crypto.randomBytes(18).toString("base64");
}

/** Strict CSP for the HTML shell: no 'unsafe-inline' anywhere; per-request nonce. */
export function htmlCsp(nonce) {
  const n = nonce ? ` 'nonce-${nonce}'` : "";
  return [
    "default-src 'self'",
    `script-src 'self'${n}`,
    `style-src 'self'${n}`,
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

/** Stamp the nonce on every <script> and stylesheet <link>/<style> tag of a static HTML shell. */
export function applyNonce(html, nonce) {
  return html
    .replace(/<script(?![^>]*\bnonce=)(\s|>)/gi, `<script nonce="${nonce}"$1`)
    .replace(/<style(?![^>]*\bnonce=)(\s|>)/gi, `<style nonce="${nonce}"$1`)
    .replace(/<link(?![^>]*\bnonce=)([^>]*\brel=["']?stylesheet)/gi, `<link nonce="${nonce}"$1`);
}
