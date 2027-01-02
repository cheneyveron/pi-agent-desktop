/**
 * What `/api/relay/peers/<id>/x/...` passes on to another computer of the
 * device account. Kept apart from the route so it can be tested on its own.
 */

/**
 * Paths one computer's server asks of another's, never a page: the sign-ins and
 * keys a computer shares with its device group (lib/shared-models.ts). A page
 * has no use for a raw key, here or through another computer, so neither the
 * forwarding route nor the local port for another computer passes these on.
 */
export function isServerOnlyPeerPath(url: string): boolean {
  let path = url.split(/[?#]/, 1)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return true;
  }
  path = path.replace(/\/+/g, "/").toLowerCase();
  return path === "/api/models/shared" || path.startsWith("/api/models/shared/")
    || path === "/api/subagents/shared" || path.startsWith("/api/subagents/shared/");
}

/**
 * The path on the other computer, or null when it must not be forwarded.
 *
 * Only its API. Not `/api/relay/`: that would let a call hop on to a third
 * computer (or back), and membership of the account is changed on each
 * computer's own window anyway.
 */
export function forwardablePeerPath(segments: readonly string[], search: string): string | null {
  if (segments.length < 2 || segments[0] !== "api") return null;
  if (segments[1] === "relay") return null;
  if (isServerOnlyPeerPath(`/${segments.join("/")}`)) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[\\/\0?#]/.test(segment)) return null;
  }
  const query = search && search !== "?" ? (search.startsWith("?") ? search : `?${search}`) : "";
  return `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}${query}`;
}

// Everything else stays here: this computer's cookies, tokens and relay mark are
// not the other computer's business, and its connector rebuilds the rest.
const FORWARDED_REQUEST_HEADERS = ["accept", "accept-language", "content-type", "last-event-id", "cache-control", "range", "if-none-match"];

export function forwardedRequestHeaders(headers: Headers): [string, string][] {
  const out: [string, string][] = [];
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = headers.get(name);
    if (value) out.push([name, value]);
  }
  return out;
}
