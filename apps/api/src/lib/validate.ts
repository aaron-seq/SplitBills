import { zValidator } from "@hono/zod-validator";
import type { ValidationTargets } from "hono";
import type { ZodType } from "zod";

/**
 * zValidator that throws the ZodError instead of answering on its own, so every
 * bad request goes through errorHandler and gets the same 422 body:
 * `{ error: "Validation failed", status: 422, issues: [{ path, message }] }`.
 * The web client reads `error` as a string, which the default 400 body is not.
 */
export const validate = <Target extends keyof ValidationTargets, Schema extends ZodType>(
  target: Target,
  schema: Schema,
) =>
  zValidator(target, schema, (result) => {
    if (!result.success) throw result.error;
  });
