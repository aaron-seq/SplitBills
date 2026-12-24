import { accounts, db, sessions, users, verifications } from "@splitbills/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { z } from "zod";

import { env, features } from "./env.ts";
import { hasNullCharacter } from "./lib/validate.ts";

/** Better Auth checks these on sign-up but takes any type on update. */
const profileText = z.object({ name: z.string().optional(), image: z.string().nullish() });

/**
 * Better Auth owns sessions, OAuth, and password hashing. We keep our own
 * groups tables rather than using the organization plugin: a splitting group is
 * not a tenant, it has placeholder members and no billing, and bending the
 * plugin to fit costs more than the table it saves.
 */
export const auth = betterAuth({
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  trustedOrigins: [env.WEB_ORIGIN],

  // The schema exports plural names (`users`); Better Auth looks models up by
  // their singular table names, so map them explicitly.
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: { user: users, session: sessions, account: accounts, verification: verifications },
  }),

  emailAndPassword: {
    enabled: true,
    // No verification email is sent yet, so requiring verification would lock
    // every user out (#19). Turn this on together with a sendVerificationEmail.
    requireEmailVerification: false,
  },

  rateLimit: {
    // Better Auth's own default depends on NODE_ENV. Limiting sign-in attempts is
    // not something a self-hoster should have to know to switch on.
    // ponytail: counted per address in this process's memory, so a restart resets
    // it and two API processes count separately. When someone runs more than one,
    // give Better Auth a shared store (`rateLimit.storage`).
    enabled: true,
    // The same limit as signing in.
    customRules: { "/verify-password": { window: 10, max: 3 } },
  },

  advanced: {
    // Pairs with lib/client-address.ts, which decides what the header may say.
    ipAddress: { trustedProxies: env.TRUSTED_PROXIES },
  },

  socialProviders: {
    ...(features.googleAuth && {
      google: {
        clientId: env.GOOGLE_CLIENT_ID!,
        clientSecret: env.GOOGLE_CLIENT_SECRET!,
      },
    }),
    ...(features.githubAuth && {
      github: {
        clientId: env.GITHUB_CLIENT_ID!,
        clientSecret: env.GITHUB_CLIENT_SECRET!,
      },
    }),
  },

  session: {
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: true, maxAge: 5 * 60 },
  },

  hooks: {
    // Better Auth has its own routes, so lib/validate.ts never sees these requests.
    // Passwords are hashed, not stored as text, so they may hold anything.
    before: createAuthMiddleware(async (ctx) => {
      const { name, image } = ctx.body ?? {};
      if (ctx.path === "/update-user" && !profileText.safeParse({ name, image }).success) {
        throw new APIError("UNPROCESSABLE_ENTITY", { message: "Name and image must be text" });
      }
      const fields = [ctx.body, ctx.query].flatMap((part) => Object.entries(part ?? {}));
      for (const [field, value] of fields) {
        if (typeof value === "string" && !/password/i.test(field) && hasNullCharacter(value)) {
          throw new APIError("UNPROCESSABLE_ENTITY", { message: "Text cannot contain null characters" });
        }
      }
    }),
  },

  user: {
    additionalFields: {
      defaultCurrency: {
        type: "string",
        defaultValue: "USD",
        input: true,
        // What the column holds. Checking that it is a real currency is #21.
        validator: { input: z.string().max(3, "A currency code has three letters") },
      },
      locale: { type: "string", defaultValue: "en", input: true, validator: { input: z.string() } },
      timezone: { type: "string", defaultValue: "UTC", input: true, validator: { input: z.string() } },
    },
  },
});

export type AuthSession = typeof auth.$Infer.Session;
