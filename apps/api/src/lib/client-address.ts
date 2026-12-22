import type { HttpBindings } from "@hono/node-server";

import { env } from "../env.ts";

/**
 * The request as Better Auth should see it: `x-forwarded-for` holds only what
 * we can vouch for, so its per-address limit on sign-in attempts counts the
 * real visitor.
 *
 * Better Auth reads the address from headers and never sees the socket, and a
 * header says whatever its sender wrote. So the socket's address counts, unless
 * the self-hoster has named a proxy that knows better.
 */
export function withClientAddress(request: Request, bindings?: Partial<HttpBindings>): Request {
  const headers = new Headers(request.headers);
  const address = clientAddress(headers, bindings?.incoming?.socket.remoteAddress);

  if (address) headers.set("x-forwarded-for", address);
  else headers.delete("x-forwarded-for");

  return new Request(request, { headers });
}

function clientAddress(headers: Headers, peer: string | undefined): string | undefined {
  const forwarded = headers.get("x-forwarded-for");

  if (env.CLIENT_IP_HEADER) {
    const named = headers.get(env.CLIENT_IP_HEADER);
    if (!named) warnOnce(`CLIENT_IP_HEADER is set, but a request came without ${env.CLIENT_IP_HEADER}.`);
    return named ?? peer;
  }
  // A connection that is already gone has no address, so nothing vouches for its header.
  if (!peer) return undefined;
  if (env.TRUSTED_PROXIES.length === 0) {
    if (forwarded) warnOnce("A request came with x-forwarded-for, but no proxy is named.");
    return peer;
  }

  // Every proxy appends the address it saw, and the last hop is whoever is
  // connected to us. Better Auth walks this from the right, past the proxies in
  // `trustedProxies`, and stops at the first address that is not one of them.
  return forwarded ? `${forwarded}, ${peer}` : peer;
}

let warned = false;

/** Behind a proxy we were not told about, everyone looks like one visitor. Nothing else would say so. */
function warnOnce(what: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[auth] ${what} If the API is behind a proxy, all visitors share one sign-in limit: see "Self-hosting" in the README.`);
}
