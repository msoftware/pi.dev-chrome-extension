import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOST,
  bridgeBaseUrl,
  formatHostForUrl,
  isLoopbackHost,
  isWildcardHost,
  normalizeHost,
  parseHostHeader,
  resolveHost,
} from "@pi-browser/shared";

describe("bridge host validation", () => {
  it("accepts hostnames, IPv4 and IPv6 and normalizes them", () => {
    expect(normalizeHost("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeHost("  100.64.1.2 ")).toBe("100.64.1.2");
    expect(normalizeHost("LocalHost")).toBe("localhost");
    expect(normalizeHost("my-box.tail1234.ts.net")).toBe("my-box.tail1234.ts.net");
    expect(normalizeHost("devbox")).toBe("devbox");
    expect(normalizeHost("::1")).toBe("::1");
    expect(normalizeHost("[::1]")).toBe("::1");
    expect(normalizeHost("FD7A:115C:A1E0:0:0:0:0:1")).toBe("fd7a:115c:a1e0::1");
    expect(normalizeHost("0.0.0.0")).toBe("0.0.0.0");
    expect(normalizeHost("::")).toBe("::");
  });

  it("rejects empty and malformed input", () => {
    for (const bad of [undefined, null, 42, "", "   ", "bad host", "a..b", "-x.test", "x-.test", "under_score.test", "256.1.1.1", "1.2.3", "1234", "10.0.0.01", "a".repeat(64) + ".test", "fe80::1%eth0", ":::1", "1::2::3", "localhost."]) {
      expect(normalizeHost(bad as any), String(bad)).toBeNull();
    }
  });

  it("rejects a scheme, port, path or credentials", () => {
    for (const bad of ["http://100.64.1.2", "https://box.test", "100.64.1.2:47823", "box.test:80", "[::1]:47823", "box.test/", "box.test/path", "user@box.test", "user:pw@box.test", "box.test?x", "box.test#x", "[::1"]) {
      expect(normalizeHost(bad), bad).toBeNull();
    }
  });

  it("invalid input falls back to the loopback default", () => {
    expect(DEFAULT_HOST).toBe("127.0.0.1");
    expect(resolveHost(undefined)).toBe("127.0.0.1");
    expect(resolveHost("http://evil.test")).toBe("127.0.0.1");
    expect(resolveHost("box.test")).toBe("box.test");
  });

  it("classifies loopback and wildcard hosts", () => {
    for (const h of ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]", "0:0:0:0:0:0:0:1"]) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ["100.64.1.2", "0.0.0.0", "::", "box.test", "garbage!"]) expect(isLoopbackHost(h), h).toBe(false);
    expect(isWildcardHost("0.0.0.0")).toBe(true);
    expect(isWildcardHost("::")).toBe(true);
    expect(isWildcardHost("[::]")).toBe(true);
    expect(isWildcardHost("127.0.0.1")).toBe(false);
  });

  it("builds URLs with IPv6 in brackets", () => {
    expect(formatHostForUrl("::1")).toBe("[::1]");
    expect(formatHostForUrl("box.test")).toBe("box.test");
    expect(bridgeBaseUrl("127.0.0.1", 47823)).toBe("http://127.0.0.1:47823");
    expect(bridgeBaseUrl("100.64.1.2", 47823)).toBe("http://100.64.1.2:47823");
    expect(bridgeBaseUrl("fd7a:115c:a1e0::1", 47823)).toBe("http://[fd7a:115c:a1e0::1]:47823");
    expect(bridgeBaseUrl("[::1]", 1)).toBe("http://[::1]:1");
    expect(bridgeBaseUrl("http://evil.test:80", 47823)).toBe("http://127.0.0.1:47823");
  });
});

describe("Host header parsing (API-08)", () => {
  it("parses host and port", () => {
    expect(parseHostHeader("127.0.0.1:47823")).toEqual({ hostname: "127.0.0.1", port: 47823 });
    expect(parseHostHeader("LocalHost:47823")).toEqual({ hostname: "localhost", port: 47823 });
    expect(parseHostHeader("[::1]:47823")).toEqual({ hostname: "::1", port: 47823 });
    expect(parseHostHeader("[FD7A::1]:9")).toEqual({ hostname: "fd7a::1", port: 9 });
    expect(parseHostHeader("box.test")).toEqual({ hostname: "box.test", port: 80 });
    expect(parseHostHeader("[::1]")).toEqual({ hostname: "::1", port: 80 });
  });
  it("rejects malformed headers", () => {
    for (const bad of [undefined, "", "::1:47823", "[::1]47823", "[::1:47823", "box.test:", "box.test:abc", "box.test:0", "box.test:65536", "box.test:1:2", "user@box.test:1", "box.test/x:1", "evil.test.:1"]) {
      expect(parseHostHeader(bad), String(bad)).toBeNull();
    }
  });
});
