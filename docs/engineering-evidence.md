# Verification evidence

Scope: group API/session boundaries, exact ledger writes, request limits,
dependencies and reproducible checks. Test setup is in
[CONTRIBUTING](../CONTRIBUTING.md#database-tests). No deployed target was tested.

## Latest validation

On 2026-12-23, on `main` at `ae7510e` plus the browser expense work, with Windows
Node 22.18.0 / pnpm 10.15.0 and WSL PostgreSQL 17.11 + pgvector:

- `pnpm check` passed: seven tasks, 32 core and 9 API database-free tests.
- `pnpm build` passed.
- `pnpm test:integration` passed: 69 test entries on a database built from the migration.
- `pnpm --filter @splitbills/api test:http` passed 38 of 38 on a database built by
  `pnpm db:push`.
- `pnpm audit --audit-level=high` exits 0, with one moderate advisory left.
- In Chromium, on the production build: two members added by name, an expense shared
  by two of three people, a lost response retried with the same key and stored once,
  settling to zero, 53 expenses loaded as 50 and then all 53 without duplicates, and a
  double click on Delete that sent one request.

`apps/web` has no test runner, so the browser results are manual. All tests use
synthetic data, and each run drops only its own database.

## Test map

| Requirement | Test / oracle | Demonstrated locally |
| --- | --- | --- |
| SR-001: group and role isolation | `apps/api/test/integration.test.ts`: two real users/groups, role/revocation denials and unchanged durable state | Pass |
| FR-001: usable account and group journey | Real signup, token-only session reads, sign-in/out, expense/balance/settlement workflow | Pass |
| FR-002: stable retries | Stored response, synchronized competing creates, one row and one activity action; 409 when a reused key names a different or deleted record (`http.test.ts`) | Pass |
| NFR-001: atomic, exact ledger | Injected DB failure rolls back all child/activity rows; snapshots/deletes and settle-to-zero; `packages/core/src/core.test.ts` invariants | Pass |
| SR-002: bounded requests | `apps/api/test/smoke.test.ts`: 1 MiB boundary, CORS/CSRF and anonymous denial | Pass for tested paths |
| NFR-002: reproducible checks | Frozen install, `pnpm check`, production build | Pass |
| FR-003: complete expense traversal | Native SQL order as oracle; tied/adjacent-microsecond pages, limits, malformed cursors, group scope and deleted rows | Pass |
| NFR-003: consistent balance reads | Real create/delete between payer/share reads; entire old snapshot, then entire committed state | Pass |
| SR-003: client errors stay client errors | Zero, malformed share, duplicate payer, foreign or deleted category, malformed ids, int8 overflow and null dates return 4xx (422 for any invalid body or query) with no rows written; validation bodies name the field | Pass |
| SR-004: safe self-host defaults | `apps/api/test/env.test.ts`: secrets published in this repository are refused at boot | Pass; Compose itself not started |
| FR-004: browser split and correction | 390px Chromium: choose who shared, delete with confirm, older history, refund sign, group currency, readable errors and retry, mail key set | Pass after the double-click fix |

## Threat model and limits

Assets: accounts/sessions, group membership, financial records, secrets and build
integrity. Callers control headers, origins, JSON and resource/member identifiers.
Browser → API uses CORS/CSRF/body limits; session → group uses membership/roles;
API → ledger uses bigint recomputation, scoped SQL, constraints and transactions.
CI uses ordinary PR triggers, read-only token permissions and job timeouts.

Selected guidance: [ASVS v5.0.0-8.2.1, 8.2.2, 8.3.1](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x17-V8-Authorization.md)
and [WSTG-v42-ATHZ-04](https://wstg.owasp.org/v4.2/4-Web_Application_Security_Testing/05-Authorization_Testing/04-Testing_for_Insecure_Direct_Object_References/).
This is partial verification, not standards conformance. OAuth/MFA/recovery,
mail/AI, full authenticated-browser/accessibility, deployment, load, backup/
recovery, SAST, specialist secret and container scans remain untested. A bounded
local token/private-key pattern check of tracked files
found nothing. On Dec 5, a pattern scan of all git history found no cloud,
GitHub, Slack, Google, Resend or private-key tokens. Neither is a specialist
secret scan. Uploads, webhooks and workers
have no implemented handlers.

## Dependencies and compatibility

Versions: Hono 4.13.27, Node adapter 2.1.13, Next.js and
its ESLint config 16.5.3, Better Auth 1.7.31 and Tailwind 4.3.5. ESLint resolves to
10.17.0. The Dec 5 audit reported 1 critical, 2 high, 3 moderate and 1 low, all in
development tooling. On Dec 22 one moderate advisory remains, and CI now fails on
high or critical ones:

- [esbuild](https://github.com/advisories/GHSA-67mh-4wv8-2f99), through Drizzle Kit's loader. No repository script uses the esbuild development server. There is no override, suppression or risk acceptance; [#3](https://github.com/aaron-seq/SplitBills/issues/3) tracks it.

Zod is pinned at 4.6.7, past the [advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
fix in 4.6.6, which rejects oversized bounded collections before walking elements;
unbounded arrays still walk entries, so keep the 1 MiB request limit. Per the
[Zod v4 changelog](https://zod.dev/v4/changelog), UUID validation is stricter:
non-RFC UUID variants return 422 in a body. Native HTTP tests preserve defaults,
currency/date coercion, 100-member acceptance and malformed-input rejection.
The [adapter advisory](https://github.com/honojs/node-server/security/advisories/GHSA-rmxm-3fg6-px4f)
affects only `serveStatic`, which is unused. Inherited ESLint 10 peer warnings
remain for import/react/jsx-a11y plugins. Updated packages declare MIT; no full
transitive license audit was performed.

## Pagination and balance reads

[#5](https://github.com/aaron-seq/SplitBills/issues/5): `GET /api/groups/:groupId/expenses`
orders by descending `(spent_at, id)`. `nextCursor` stays string-or-null and is the
last expense's id. PostgreSQL reads that row's timestamp itself,
so microseconds still count, and a deleted row still marks its place. Restart after
a 422 from an older timestamp cursor. An id from another group and an
unknown id get the same 422. Limits are integers 1–100,
default 50; duplicate, empty, malformed and over-limit values return 422. The
query is checked before membership, so the answer is the same whether or not the
group exists. Cursor pages add one read to check the cursor. No migration or performance improvement is claimed. Primary references:
[row comparison](https://www.postgresql.org/docs/17/functions-comparisons.html),
[timestamp precision](https://www.postgresql.org/docs/17/datatype-datetime.html).

[#8](https://github.com/aaron-seq/SplitBills/issues/8): a deterministic native probe
committed an authorized deletion between real payer/share reads. The baseline
returned 422; the fix returns a complete pre-delete balance snapshot and the next
read sees the deletion. Creation is also covered. Group/member/ledger reads share
one read-only REPEATABLE READ transaction, because a default transaction keeps
statement-level snapshots under [PostgreSQL READ COMMITTED](https://www.postgresql.org/docs/17/transaction-iso.html).
This adds a short read transaction, with no row locks, retries, cached totals or
financial writes. [#6](https://github.com/aaron-seq/SplitBills/issues/6) stays
deferred pending direct counterparty rules for multiple payers, refunds and
settlements.

Create and replay return shares in the order the request listed people.
Allocation follows the same order. Requests above 1 MiB return 413. Generated Next types are
rebuilt by [`next typegen`](https://nextjs.org/docs/app/api-reference/cli/next#next-typegen-options).
