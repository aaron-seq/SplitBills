import type { HttpBindings } from "@hono/node-server";
import type { Context, MiddlewareHandler } from "hono";

import { auth } from "../auth.ts";
import { unauthorized } from "./errors.ts";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export type AppEnv = {
  /** The Node request behind this one; missing when a test calls the app without a server. */
  Bindings: Partial<HttpBindings>;
  Variables: {
    user: SessionUser | null;
  };
};

/** Resolves the session for every request; does not reject anonymous callers. */
export const withSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { headers, response: session } = await auth.api.getSession({
    headers: c.req.raw.headers,
    returnHeaders: true,
  });
  c.set("user", session?.user ? (session.user as SessionUser) : null);

  // Once a day Better Auth moves the session's end 30 days ahead and renews its
  // cookie. Unless the browser gets that cookie too, it drops the old one 30
  // days after signing in, however often the app is used. The short-lived copy
  // of the session (`session_data`) is left out: renewed on every request, it
  // would let a revoked session go on working for minutes at any time.
  if (session) {
    for (const cookie of headers.getSetCookie()) {
      if (/^[^=;]*session_token=/.test(cookie)) c.header("Set-Cookie", cookie, { append: true });
    }
  }
  await next();
};

/** Gate for routes that need a signed-in user. Mount after `withSession`. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) throw unauthorized();
  await next();
};

/** Non-null accessor for handlers already behind `requireAuth`. */
export function currentUser(c: Context<AppEnv>): SessionUser {
  const user = c.get("user");
  if (!user) throw unauthorized();
  return user;
}
