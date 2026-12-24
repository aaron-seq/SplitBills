# Contributing to SplitBills

## Setup

Follow the [quick start in the README](README.md#quick-start).

## Before opening a PR

Run both [test commands](README.md#tests): `pnpm check` and the API request
tests, which need the database from the quick start.

If it does not pass, the PR is not ready. If a check is failing for a reason
unrelated to your change, say so in the PR rather than skipping it.

`pnpm check` runs types, core and API smoke tests, and web lint. Run
`pnpm build` too if you touched `apps/web`.

## Database tests

Set `TEST_DATABASE_URL` in your local environment to a disposable loopback
PostgreSQL 17 + pgvector server with CREATE DATABASE permission, then run:

```bash
pnpm test:integration
```

The runner creates a random `splitbills_test_*` database, applies the checked-in
migration, runs `integration.test.ts`, `http.test.ts` and `rate-limit.test.ts`
through the real Better Auth and Hono stack, and drops only that database. It never migrates,
truncates or drops the database you supply. Do not paste connection values,
cookies or credentials into issues or PRs.

## The rules that matter

Read the [rules that are not negotiable](CLAUDE.md#rules-that-are-not-negotiable)
in CLAUDE.md before touching anything under `packages/core`,
`apps/api/src/routes`, or the Drizzle schema: bigint money, `computeSplit`,
derived balances, `requireMembership`, and one transaction per multi-table
write.

These are not preferences. Each one has an [ADR](docs/adr/) explaining the
failure it prevents, and each failure is the kind that surfaces months later as
corrupt data rather than immediately as an error.

## Tests

`packages/core` and the API request tests use plain `node --test` over
TypeScript, relying on Node 22's native type stripping. There is no test
framework and we are not adding one unless something concrete needs it.

Any change to money handling, splitting, or balance computation needs a test
that fails without the change. For rounding, prefer brute-forcing the invariant
across a range of inputs over a handful of hand-picked cases — see how
`allocate` is tested.

## Commits and PRs

- Small, focused PRs. One concern each.
- Explain *why* in the description; the diff already shows *what*.
- Comments in code explain why, never what. Match the surrounding density.
- Mark deliberate shortcuts with a `ponytail:` comment naming the ceiling and
  the upgrade path, so they can be found later instead of rotting.

## Dependencies

Say what a dependency replaces and why a few lines will not do. The stdlib and
native platform features come first. This project runs its test suite with no
test framework and formats money with no decimal library; that is intentional.

## Scope

Bug fixes and features on the [roadmap](docs/IMPLEMENTATION_PLAN.md#5-roadmap)
are welcome without asking. For anything larger, open an issue first — it is
cheaper than finding out after you have written it. Handle sensitive findings
through [SECURITY.md](SECURITY.md), not a public issue or PR.
