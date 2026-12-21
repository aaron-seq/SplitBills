# SplitBills

Shared expenses, settled in one payment.

An open-source, self-hostable expense collaboration platform. Track who paid for
what, and get the smallest set of payments that squares everyone up — exact to
the cent, in any currency.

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
integrations (OAuth providers, AI, email) are configured.

### Tests

```bash
pnpm check                                # typecheck + money engine tests, no database
pnpm --filter @splitbills/api test:http   # API request tests against the database above
```

---

## What works today

Through the API, the slice runs end to end: sign up → create a group → add
members (including people who have not signed up) → record an expense → see
balances → settle up.

The web UI is behind the API. It can sign up, create groups, record equal
splits in USD, show balances and settle up, but it cannot add members yet, so a
group created in the UI only ever contains its creator.

| Area                                     | State                                                          |
| ---------------------------------------- | -------------------------------------------------------------- |
| Money engine                             | Done, 30 tests                                                 |
| Splits: all five methods                 | Done in the API — equal, exact, percentage, shares, adjustment |
| Multiple payers                          | Done in the API                                                |
| Balances + settle up                     | Done                                                           |
| Debt simplification                      | Algorithm done (greedy min-cash-flow, per currency); the per-group off switch is ignored, so plans are always simplified (#6) |
| Auth: email + password                   | Done — Better Auth                                             |
| Auth: OAuth (Google, GitHub)             | Server side only, when provider keys are set; no sign-in buttons in the UI |
| Groups + placeholder members             | Done in the API; the UI cannot add members                     |
| Web UI                                   | Vertical slice — groups, equal-split USD expenses, balances, settle |
| Receipt OCR, AI chat, analytics, exports | Planned — see the [roadmap](docs/IMPLEMENTATION_PLAN.md#5-roadmap) |

Schema for the planned features is already in place, so those land as handlers
rather than migrations.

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

MIT see [LICENSE](LICENSE).

SplitBills is an independent project. It is not affiliated with, endorsed by, or
derived from Splitwise, and contains none of their code, assets, or branding.
