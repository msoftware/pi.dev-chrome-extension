/**
 * Bridge host handling shared by the extension and the bridge (configurable bridge host).
 * A host is a bare hostname, IPv4 or IPv6 address: no scheme, port, path or credentials.
 * IPv6 addresses are kept without brackets and only bracketed when a URL or Host header is built.
 */
import { DEFAULT_HOST } from "./protocol";

/** Loopback names: the bridge and the extension treat everything else as a remote (clear-text) connection. */
export const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost", "::1"];

/** Bind addresses that listen on every interface; they are not valid Host header names. */
export const WILDCARD_HOSTS: readonly string[] = ["0.0.0.0", "::"];

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Validates and normalizes a host: trimmed, lower case, IPv6 in compressed form without brackets.
 * Returns null for anything that is not a bare hostname, IPv4 or IPv6 address.
 */
export function normalizeHost(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let h = input.trim().toLowerCase();
  if (!h || h.length > 253) return null;
  // "[::1]" is accepted as a spelling of "::1"; brackets with anything after them (a port) are not.
  if (h.startsWith("[")) {
    if (!h.endsWith("]")) return null;
    h = h.slice(1, -1);
    if (!h.includes(":")) return null;
  }
  if (h.includes(":")) return normalizeIPv6(h);
  if (IPV4.test(h)) return h;
  const labels = h.split(".");
  if (!labels.every((l) => LABEL.test(l))) return null;
  // A numeric last label would be read as a (short or malformed) IPv4 address by URL parsers.
  if (/^\d+$/.test(labels[labels.length - 1])) return null;
  return h;
}

function normalizeIPv6(h: string): string | null {
  // Only hex digits, colons and an embedded IPv4 tail; this rejects zone ids, ports, paths and credentials.
  if (!/^[0-9a-f:.]+$/.test(h)) return null;
  try {
    const u = new URL(`http://[${h}]/`);
    return u.hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/** The normalized host, or DEFAULT_HOST when the input is missing or invalid. */
export function resolveHost(input: unknown): string {
  return normalizeHost(input) ?? DEFAULT_HOST;
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  return h !== null && LOOPBACK_HOSTS.includes(h);
}

export function isWildcardHost(host: string): boolean {
  const h = normalizeHost(host);
  return h !== null && WILDCARD_HOSTS.includes(h);
}

/** Brackets IPv6 addresses for use in URLs and Host headers. */
export function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** `http://<host>:<port>` with an invalid host replaced by DEFAULT_HOST. */
export function bridgeBaseUrl(host: unknown, port: number): string {
  return `http://${formatHostForUrl(resolveHost(host))}:${port}`;
}

/**
 * Parses an HTTP Host header ("127.0.0.1:47823", "[::1]:47823", "Example.Test"). A missing port means 80.
 * Returns null when the header is not a valid host[:port].
 */
export function parseHostHeader(header: string | undefined): { hostname: string; port: number } | null {
  if (!header) return null;
  const v = header.trim();
  let host: string;
  let portText: string | undefined;
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    if (end < 0) return null;
    host = v.slice(0, end + 1);
    const rest = v.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      portText = rest.slice(1);
    }
  } else {
    const parts = v.split(":");
    if (parts.length > 2) return null; // an unbracketed IPv6 address is not a valid Host header
    host = parts[0];
    portText = parts[1];
  }
  let port = 80;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return null;
    port = Number(portText);
    if (port < 1 || port > 65535) return null;
  }
  const hostname = normalizeHost(host);
  if (hostname === null) return null;
  return { hostname, port };
}
