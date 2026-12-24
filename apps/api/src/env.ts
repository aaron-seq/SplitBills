import { isIP } from "node:net";

import { z } from "zod";

/** Secrets that have appeared in this repository (or its history) and so are public. */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "replace-me-with-32-bytes-of-random",
  "ci-only-secret-not-used-anywhere-else-0123456789",
]);

/**
 * "10.0.0.5" or "10.0.0.0/8". A /0 would trust every visitor to name their own
 * address. Better Auth skips zones (fe80::1%eth0) and ranges of IPv4-mapped
 * addresses with only a log line, so those are refused here too.
 */
function isAddressOrRange(entry: string): boolean {
  const [address = "", prefix, ...rest] = entry.split("/");
  const family = isIP(address);
  if (family === 0 || address.includes("%") || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (family === 6 && address.includes(".")) return false;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) > 0 && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * Fail at boot, not at the first request that happens to need a missing key.
 * Optional integration settings may be absent. Their configuration flags do
 * not establish that a provider or planned handler is implemented.
 */
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().positive().default(3001),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().optional(),

  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "BETTER_AUTH_SECRET must be at least 32 characters")
    .refine((v) => !KNOWN_PLACEHOLDER_SECRETS.has(v), {
      message: "BETTER_AUTH_SECRET is a published placeholder; generate one with `openssl rand -base64 32`",
    }),
  BETTER_AUTH_URL: z.string().url(),
  /** Compared with the browser's Origin header, which has no path or trailing slash. */
  WEB_ORIGIN: z
    .url({ protocol: /^https?$/, error: "WEB_ORIGIN must be a URL starting with http:// or https://" })
    .transform((v) => new URL(v).origin),

  /** Proxies whose x-forwarded-for entries count. Everyone else's are ignored. */
  TRUSTED_PROXIES: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((entry) => entry.trim()).filter(Boolean))
    .refine((entries) => entries.every(isAddressOrRange), {
      message: "TRUSTED_PROXIES must be IP addresses or ranges like 10.0.0.0/8, separated by commas",
    }),
  /** For hosts that overwrite one header with the visitor's address. Believed on every request. */
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[A-Za-z0-9-]*$/, "CLIENT_IP_HEADER must be a header name")
    // Proxies add to that one rather than overwrite it, so it holds a list.
    .refine((v) => v.toLowerCase() !== "x-forwarded-for", "For x-forwarded-for, set TRUSTED_PROXIES instead")
    .optional(),

  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),

  FX_API_URL: z.string().url().default("https://api.frankfurter.dev/v1"),

  AI_PROVIDER: z.enum(["google", "openai", "anthropic", "ollama"]).default("google"),
  AI_MODEL: z.string().default("gemini-2.5-flash"),
  AI_API_KEY: z.string().optional(),
  OLLAMA_BASE_URL: z.string().url().optional(),

  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default("SplitBills <noreply@localhost>"),
  SMTP_URL: z.string().optional(),

  SENTRY_DSN: z.string().optional(),
}).refine((v) => !(v.CLIENT_IP_HEADER && v.TRUSTED_PROXIES.length > 0), {
  path: ["CLIENT_IP_HEADER"],
  message: "Set CLIENT_IP_HEADER or TRUSTED_PROXIES, not both",
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
  throw new Error(`Invalid environment:\n${issues}\n\nCopy .env.example to .env and fill it in.`);
}

export const env = parsed.data;

/** Feature flags derived from what is actually configured. */
export const features = {
  ai: Boolean(env.AI_API_KEY) || env.AI_PROVIDER === "ollama",
  googleAuth: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  githubAuth: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
} as const;
