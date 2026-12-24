import { zValidator } from "@hono/zod-validator";
import type { ValidationTargets } from "hono";
import { z, type ZodType } from "zod";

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

/** Postgres text cannot hold a null character, though JSON can carry one. */
export const hasNullCharacter = (value: string) => value.includes("\0");

/** Free text that goes into the database. */
export const text = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((v) => !hasNullCharacter(v), "Text cannot contain null characters");

const EARLIEST = Date.parse("0100-01-01T00:00:00Z");
const LATEST = Date.parse("9999-12-31T23:59:59.999Z");

/**
 * ISO 8601 with an offset, in the years 0100-9999. Checked after conversion to
 * UTC, which is what gets stored: the offset can push either end out of range.
 * Postgres would hold years 0001-0099 too, but they are read back through a
 * JavaScript Date, which takes "0026" for something else or for no date at all.
 */
export const isoDate = z.iso
  .datetime({ offset: true })
  .transform((s) => new Date(s))
  .refine((d) => d.getTime() >= EARLIEST && d.getTime() <= LATEST, "The year must be between 0100 and 9999 in UTC");
