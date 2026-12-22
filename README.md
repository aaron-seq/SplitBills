# SplitBills

Shared expenses, settled in a few payments.

An open-source, self-hostable expense collaboration platform. Track who paid for
what, and get a short list of payments that squares everyone up — exact to the
cent, in any currency. SplitBills records payments; it never moves money.

MIT licensed. No account limits, no ads, no data broker in the middle.

---

## Why another one

Most expense splitters get the money wrong in a way you only notice months
later: a three-way split of $10.00 becomes 3.33 × 3, a cent evaporates, and the
group's balances can never reach zero again. SplitBills treats that as the
central engineering problem rather than an afterthought.

- **Amounts are `bigint` minor units end to end.** No floats in the database,
  the API or the UI.
- **Every split sums exactly to its total.** `computeSplit` distributes the
  rounding remainder by largest-remainder, deterministically.
- **Currency exponents are respected.** JPY has no minor unit and KWD has three.
  No amount is converted with a hardcoded 100.
- **Balances are derived, never stored.** They are a fold over immutable expense
  and settlement rows, so they cannot drift from the data behind them.

---

## Quick start

Requires Node 22.18+, pnpm 10+, and Docker.

```bash
git clone https://github.com/aaron-seq/SplitBills.git
cd SplitBills
pnpm install
cp .env.example .env
# The API will not start without its own auth secret. This works with GNU and BSD sed.
sed -i.bak "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$(openssl rand -base64 32)|" .env && rm .env.bak

docker compose up -d          # PostgreSQL 17 + pgvector on 127.0.0.1:5432
pnpm db:push                  # create the schema
pnpm dev                      # web :3000 · api :3001
```

Open http://localhost:3000, create an account, and create a group.

No third-party API keys are needed. `GET /api/health` reports which optional
integrations (OAuth providers, AI) have keys set; it does not mean a feature is built.

### Split a bill

1. Open your group. Under **Members**, enter a name and choose **Add member**.
   Owners and admins can add people by name; they do not need an account.
2. Enter a description and an amount in the group's currency, choose who paid,
   and untick anyone under **Shared by** who did not share it. The server splits
   the amount equally between the people left ticked.
3. Check **Settle up** for suggested payments. After a payment has happened
   outside SplitBills, choose **Record** next to its suggestion.
4. To correct a mistake, choose **Delete** on the expense and confirm. The
   browser cannot undo a deletion. **Show older expenses** loads earlier history.

### Tests

```bash
pnpm check                                # types, tests and lint, no database
pnpm --filter @splitbills/api test:http   # API request tests against the database above
```

`pnpm test:integration` runs those request tests and more on a throwaway
database; see [database tests](CONTRIBUTING.md#database-tests).

---

## What works today

Through the API, the slice runs end to end: sign up → create a group → add
members (including people who have not signed up) → record an expense → see
balances → settle up.

The web UI covers the same journey for the common case: one payer and an equal
split between the people you choose, in the group's currency. The other split
methods, multiple payers and expense edits are API-only or not built.

| Area                                     | State                                                          |
| ---------------------------------------- | -------------------------------------------------------------- |
| Money engine                             | Done, 32 tests                                                 |
| Splits: all five methods                 | Done in the API — equal, exact, percentage, shares, adjustment |
| Multiple payers                          | Done in the API                                                |
| Balances + settle up                     | Done                                                           |
| Debt simplification                      | Algorithm done (greedy min-cash-flow, per currency); the per-group off switch is ignored, so plans are always simplified (#6). Greedy does not guarantee the fewest payments |
| Auth: email + password                   | Done — Better Auth                                             |
| Auth: OAuth (Google, GitHub)             | Server side only, when provider keys are set; no sign-in buttons in the UI |
| Groups + placeholder members             | Done — owners and admins add people by name                    |
| Web UI                                   | Groups, members, equal splits, delete, history, balances, settle |
| Receipt OCR, AI chat, analytics, exports | Planned — see the [roadmap](docs/IMPLEMENTATION_PLAN.md#5-roadmap) |

Schema for the planned features is already in place, so those land as handlers
rather than migrations.

Expense lists return `nextCursor`, the last expense's id; pass it back as `cursor`. `limit` is
1–100 and defaults to 50. Invalid bodies and queries, including cursors from
older versions, return 422. See the
[compatibility notes](docs/engineering-evidence.md#pagination-and-balance-reads).

---

## Stack

| Layer    | Choice                              | Why                                                      |
| -------- | ----------------------------------- | -------------------------------------------------------- |
| Frontend | Next.js 16, React 19.2, Tailwind v4 | App Router, Turbopack default                            |
| API      | Hono                                | Web-standard, edge-capable, ~14KB, no decorator ceremony |
| Database | PostgreSQL 17 + pgvector            | One database for relational data *and* semantic search   |
| ORM      | Drizzle                             | SQL-first, native `vector` column and HNSW indexes       |
| Auth     | Better Auth                         | Mounts on Hono with no adapter; 2FA and passkeys are plugins |

Chosen but not built yet: BullMQ + Redis for background jobs, Frankfurter (ECB)
for FX rates, and a provider-agnostic AI layer (Gemini by default; OpenAI,
Anthropic or local Ollama). Decisions with real trade-offs are written up in
[`docs/adr/`](docs/adr/).

---

## Architecture

```
apps/web  ──http──>  apps/api  ──>  PostgreSQL 17 + pgvector
(Next 16)            (Hono)

packages/core  Pure domain engine — money, splits, balances, simplification.
               No I/O, no database, no framework. Runs in a test in 1ms.
packages/db    Drizzle schema + client.
```

`packages/core` holds every rule about money and is deliberately free of I/O.
That is what makes the invariants testable without a database, and it is why the
test suite runs in about a second.

Planned, not in the repository yet: an `apps/worker` running BullMQ jobs on
Redis, and S3/R2 storage for receipts.

---

## Self-hosting

The app needs only PostgreSQL 17 with the `vector` extension; there is no
required third-party service. `docker compose up -d` starts that database and
binds it to 127.0.0.1. Redis, MinIO and Frankfurter are also in the compose
file for the planned features, but nothing uses them yet, so they start only
with `docker compose --profile extras up -d`.

Set a real `POSTGRES_PASSWORD` and your own `BETTER_AUTH_SECRET` before
exposing anything. The API refuses to start with a missing secret or with the
placeholder that earlier versions of `.env.example` shipped.

Sign-in and sign-up are limited to three attempts per ten seconds from one
address, whatever `NODE_ENV` is. If anything sits in front of the API, tell it
where to find the visitor's address, or everyone shares one limit and one person
can use it up for all:

| In front of the API | Set |
| ------------------- | --- |
| Nothing | Neither setting |
| Your own proxy (nginx, Caddy) | `TRUSTED_PROXIES` to the proxy's address or range, e.g. `127.0.0.1,::1` when it runs on the same machine. With several in a row, list them all |
| Railway | `CLIENT_IP_HEADER=x-real-ip` |
| Fly.io | `CLIENT_IP_HEADER=fly-client-ip` |

Your own proxy has to add the visitor's address to `X-Forwarded-For`. nginx does
that only when told to, so this line is needed beside `proxy_pass`:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

List only proxies in `TRUSTED_PROXIES`, not a network your visitors are on. Use
`CLIENT_IP_HEADER` only where the host always overwrites that header and the API
cannot be reached any other way, because it is believed on every request. The two
hosts above are listed from their documentation, not tested. With a CDN in front
of them, that header holds the CDN's address instead of the visitor's.

This slows guessing down; it does not stop it. It counts per address (per /64 for
IPv6), not per account, so someone with many addresses gets that many limits. It
is kept in memory, so it resets on restart and each API process counts on its
own. People behind one shared address share its three attempts. The other
`/api/auth` routes allow a hundred requests per ten seconds, and the group,
expense and settlement routes have no limit yet.

For a hosted deployment: web on Vercel, API on any Node 22 host
(Railway, Fly.io), Postgres with pgvector on Neon. All swappable by
environment variable.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version: run the
[tests](#tests) before opening a PR, and read the
[money rules in CLAUDE.md](CLAUDE.md#rules-that-are-not-negotiable) before
touching anything under `packages/core`.

## License

MIT, see [LICENSE](LICENSE). Report security issues through
[SECURITY.md](SECURITY.md). Maintainer docs are indexed in [docs/](docs/README.md).

SplitBills is an independent project. It is not affiliated with, endorsed by, or
derived from Splitwise, and contains none of their code, assets, or branding.
