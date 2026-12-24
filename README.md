# SplitBills

[![CI](https://github.com/aaron-seq/SplitBills/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aaron-seq/SplitBills/actions/workflows/ci.yml)

**Shared expenses, settled in a few payments.**

A self-hosted, open-source alternative to Splitwise for whoever keeps the
group's tab. Add people by name, with no accounts for them to create. Record who
paid and who shared it, and get a short list of payments that squares everyone
up. Every balance is exact and can be traced to the expenses behind it.

SplitBills records payments; it never moves money. It is free, MIT licensed, and
keeps your expenses in your own PostgreSQL database.

[Quick start](#quick-start) · [What works today](#what-works-today) · [How it stays exact](#how-it-stays-exact) · [Self-hosting](#self-hosting) · [Troubleshooting](#troubleshooting) · [Contributing](#contributing)

> [!NOTE]
> SplitBills is an early 0.1 project with no release yet. Only the person who
> creates a group can sign in and see it; everyone else is a name on the list
> until [invite links](https://github.com/aaron-seq/SplitBills/issues/38) are
> built. Groups made in the browser use US dollars.

---

## Quick start

You need Node 22.18 or newer, pnpm 10 (`npm install -g pnpm@10`) and Docker.
The same commands are for a macOS or Linux terminal and Windows PowerShell.

**1. Get the code and create your settings file**

```bash
git clone https://github.com/aaron-seq/SplitBills.git
cd SplitBills
pnpm install
cp .env.example .env
```

pnpm may warn that it ignored a build script of `esbuild`. That is expected.

**2. Generate an auth secret**

The API will not start without its own secret. This writes a random one into
`.env`:

```bash
node -e "const fs = require('fs'); const secret = require('crypto').randomBytes(32).toString('base64'); fs.writeFileSync('.env', fs.readFileSync('.env', 'utf8').replace(/^BETTER_AUTH_SECRET=.*/m, 'BETTER_AUTH_SECRET=' + secret))"
```

**3. Start the database and create the tables**

```bash
docker compose up -d --wait
pnpm db:push
```

`pnpm db:push` lists the SQL it will run, then stops on **No, abort**. Press the
down arrow to choose **Yes, I want to execute all statements**, then Enter.

**4. Start the app**

```bash
pnpm dev
```

Open http://localhost:3000, choose **Start splitting**, then **Need an account?
Create one**. To check the API by itself, open http://localhost:3001/api/health;
its answer starts with `{"status":"ok"`.

No third-party API keys are needed.

### Split a bill

A $10.00 dinner for three, start to finish:

1. Create a group and open it. Under **Members**, add two people by name, say
   Ana and Ben.
2. Under **Add an expense**, enter `Dinner` and `10.00`, and choose yourself as
   the person who paid. Leave everyone ticked under **Shared by**, then choose
   **Add**.
3. **Balances** now shows that you are owed 6.66, and that Ana and Ben each owe
   3.33. One of the three shares is a cent higher, because $10.00 does not divide
   by three. It is normally yours; if it is Ana's or Ben's, you are owed 6.67.
4. **Settle up** suggests two payments, both to you. After someone has
   paid you outside SplitBills, choose **Record** next to their payment. Once
   both are recorded, **Balances** says "Everyone's square."

To correct a mistake, choose **Delete** on the expense and enter it again. The
browser cannot undo a deletion or a
[recorded payment](https://github.com/aaron-seq/SplitBills/issues/25) yet.

### Tests

```bash
pnpm check                                # types, tests and lint, no database
pnpm --filter @splitbills/api test:http   # API request tests against the database above
```

`test:http` leaves test accounts and groups in that database.

`pnpm test:integration` runs those request tests and more on a throwaway
database; see [database tests](CONTRIBUTING.md#database-tests).

---

## What works today

The API does more than the web app so far:

|              | In the browser                              | Through the API                                          |
| ------------ | ------------------------------------------- | -------------------------------------------------------- |
| Sign-in      | Email and password                          | The same, plus Google and GitHub when their keys are set |
| Groups       | Create, in US dollars                       | Create, in the currency you choose                       |
| Members      | Add by name                                 | Add by name                                              |
| Who paid     | One person                                  | One or more people                                       |
| How to split | Equally, between the people you tick        | Equal, exact, percentage, shares or adjustment           |
| Expenses     | Add, list, delete                           | Add, list, read, delete                                  |
| Settling up  | Suggested payments, recorded with one click | The same, or record any payment                          |
| Currencies   | The group's own                             | Any three-letter code per expense, never converted       |

**Not built yet:** [invite links](https://github.com/aaron-seq/SplitBills/issues/38),
editing an expense, currency conversion,
[sign-out](https://github.com/aaron-seq/SplitBills/issues/26) and password reset,
importing from Splitwise, [exports](https://github.com/aaron-seq/SplitBills/issues/39),
receipt scanning and other AI features. The
[roadmap](docs/IMPLEMENTATION_PLAN.md#5-roadmap) has the full list. The database
already has tables for some of these; nothing uses them yet.

<details>
<summary><strong>Using the API</strong></summary>

Every route except `/api/health` and `/api/auth/*` needs the session cookie that
`POST /api/auth/sign-in/email` sets.

| Route                                      | Methods     | What it does                             |
| ------------------------------------------ | ----------- | ---------------------------------------- |
| `/api/health`                              | GET         | Status, and which optional keys are set  |
| `/api/me`                                  | GET         | The signed-in user                       |
| `/api/groups`                              | GET, POST   | List your groups, create one             |
| `/api/groups/:groupId`                     | GET         | One group and its members                |
| `/api/groups/:groupId/members`             | POST        | Add a person by name (owners and admins) |
| `/api/groups/:groupId/expenses`            | GET, POST   | List or add expenses                     |
| `/api/groups/:groupId/expenses/:expenseId` | GET, DELETE | Read or delete one expense               |
| `/api/groups/:groupId/balances`            | GET         | Balances and suggested payments          |
| `/api/groups/:groupId/settlements`         | GET, POST   | List or record payments                  |

Amounts are decimal strings with a currency code, never JSON numbers. This body
splits groceries 60/40:

```json
{
  "description": "Groceries",
  "amount": "84.50",
  "currency": "EUR",
  "splitMethod": "PERCENTAGE",
  "payers": [{ "memberId": "<id>", "amount": "84.50" }],
  "participants": [
    { "memberId": "<id>", "value": "60" },
    { "memberId": "<other id>", "value": "40" }
  ]
}
```

The server works out the shares itself, here 50.70 and 33.80, and returns them.
Send your own UUID as `idempotencyKey` and a repeated request returns the first
expense instead of adding a second one.

Expense lists return `nextCursor`; pass it back as `cursor` for the next page.
`limit` is 1–100 and defaults to 50. Requests that fail validation return 422.
See the [paging notes](docs/engineering-evidence.md#pagination-and-balance-reads).

</details>

---

## How it stays exact

- **Every split adds up to the total.** $10.00 split three ways is 3.34, 3.33
  and 3.33, not three times 3.33. The odd cent always goes by the same rule, so
  the same expense always splits the same way
  ([ADR 0002](docs/adr/0002-split-remainder-allocation.md)).
- **Amounts are whole numbers of cents,** stored as `bigint` and never as
  floating-point numbers ([ADR 0001](docs/adr/0001-money-as-bigint-minor-units.md)).
- **Decimals follow the currency.** Yen has none and Kuwaiti dinar has three.
- **Balances are never stored.** They are worked out from the expenses and
  payments each time, so they cannot drift from the records behind them
  ([ADR 0003](docs/adr/0003-balances-are-derived.md)).
- **Settling up stays short.** In each currency, the plan always has fewer
  payments than there are people. It is not always the shortest plan possible
  ([ADR 0005](docs/adr/0005-debt-simplification-greedy.md)), and a group cannot
  turn it off yet ([#6](https://github.com/aaron-seq/SplitBills/issues/6)).

---

## Architecture

```mermaid
flowchart LR
    web["apps/web<br/>Next.js 16<br/>React 19"] -->|"HTTP + session cookie"| api["apps/api<br/>Hono<br/>Better Auth"]
    api --> core["packages/core<br/>money, splits<br/>and balances"]
    api --> db["packages/db<br/>Drizzle schema<br/>and client"]
    db --> pg[("PostgreSQL 17<br/>+ pgvector")]
```

| Folder          | What is in it                                                                 |
| --------------- | ----------------------------------------------------------------------------- |
| `apps/web`      | The web app                                                                   |
| `apps/api`      | The HTTP API, sign-in and permissions                                         |
| `packages/core` | Every rule about money. It uses no database or network, so it is easy to test |
| `packages/db`   | Database schema, migrations and client                                        |
| `docker`        | Setup for the local database                                                  |
| `docs`          | [Roadmap, design decisions and test evidence](docs/README.md)                 |
| `.claude`       | Instructions and checks for the Claude Code assistant                         |

The reasons behind the main choices are in [`docs/adr/`](docs/adr/), and
[what happens when an expense is added](docs/IMPLEMENTATION_PLAN.md#request-path-for-a-write)
is written out step by step.

---

## Self-hosting

The app needs PostgreSQL 17 with the `vector` extension, and no third-party
service. There is no Docker image for the app itself yet
([#37](https://github.com/aaron-seq/SplitBills/issues/37)), so you run it from
the source.

After steps 1 to 3 of the [quick start](#quick-start), build the web app and
start both parts, each in its own terminal:

```bash
pnpm build
pnpm --filter @splitbills/api start   # first terminal
pnpm --filter @splitbills/web start   # second terminal
```

`docker compose up -d --wait` starts only the database and binds it to
127.0.0.1. Redis, MinIO and Frankfurter are also in the compose file for planned
features. Nothing uses them, so they start only with `--profile extras`.

<details>
<summary><strong>Settings, and which part reads them</strong></summary>

| Setting                                    | What it is                                            |
| ------------------------------------------ | ----------------------------------------------------- |
| `BETTER_AUTH_SECRET`                       | Required. At least 32 characters, and your own        |
| `DATABASE_URL`                             | Where PostgreSQL is                                   |
| `BETTER_AUTH_URL`                          | The API's public address                              |
| `WEB_ORIGIN`                               | The web app's public address. Other sites are refused |
| `API_PORT`                                 | The API's port, 3001 by default                       |
| `NEXT_PUBLIC_API_URL`                      | The API's address, as the web app should call it      |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional. Google sign-in, through the API only        |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Optional. GitHub sign-in, through the API only        |

The API reads `.env`. The `db:push` command and the web app do not, so if you
change either of these, set it in your terminal too:

- `DATABASE_URL`, before `pnpm db:push`
- `NEXT_PUBLIC_API_URL`, before `pnpm build`, because the address is built in

The Redis, storage, exchange rate, AI, email and monitoring settings in
`.env.example` are for planned features and do nothing yet.

</details>

Before exposing anything, set your own `BETTER_AUTH_SECRET`. Add a real
`POSTGRES_PASSWORD` to `.env` before the database first starts, and put the same
password in `DATABASE_URL`, both in `.env` and in your terminal before
`pnpm db:push`. The API refuses to start with a missing secret or the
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
and PostgreSQL with pgvector on a service such as Neon is the intended setup.
It has not been tested end to end yet. Going by the code, you will need:

- **One parent domain.** Put the web app and the API on addresses like
  `app.example.com` and `api.example.com`. On unrelated domains, browsers do not
  send the sign-in cookie.
- **HTTPS.** Use it for both addresses, so that passwords and the sign-in cookie
  are encrypted on the way.
- **A different start command.** The API's `start` script needs a `.env` file. If
  your host sets environment variables instead, run `node src/index.ts` in
  `apps/api`, on Node 22.18 or newer.
- **The port.** The API listens on `API_PORT`, not on the `PORT` that many hosts
  set.
- **The extension.** Run `CREATE EXTENSION IF NOT EXISTS vector;` on the database
  before `pnpm db:push`.

---

## Troubleshooting

- **"Invalid environment" when the API starts:** the message names the setting.
  If it is `BETTER_AUTH_SECRET`, run step 2 of the quick start again.
- **`pnpm db:push` cannot connect:** the database may still be starting. Run
  `docker compose up -d --wait` again, then retry.
- **Sign-up says "That didn't work":** the tables may be missing. Run
  `pnpm db:push` again and choose **Yes, I want to execute all statements**.
- **`type "vector" does not exist`:** the database was created without the
  extension. Run
  `docker compose exec postgres psql -U splitbills -c "CREATE EXTENSION IF NOT EXISTS vector"`,
  then `pnpm db:push` again.
- **A port is already in use:** the app needs 3000, 3001 and 5432. A PostgreSQL
  already on your computer is the usual reason for 5432; stop it first.
- **It does not work from a phone on your network:** the default addresses point
  at `localhost`. With your computer's network address in place of
  `192.168.1.20`, set `BETTER_AUTH_URL` to `http://192.168.1.20:3001` and
  `WEB_ORIGIN` to `http://192.168.1.20:3000` in `.env`. Set `NEXT_PUBLIC_API_URL`
  to `http://192.168.1.20:3001` in your terminal, then
  [build and start](#self-hosting) again. Over plain `http`, passwords are not
  encrypted, so do this only on a network you trust.

---

## Contributing

Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the
[good first issues](https://github.com/aaron-seq/SplitBills/labels/good%20first%20issue).
Run the [tests](#tests) before you open a pull request, and read the
[money rules](CLAUDE.md#rules-that-are-not-negotiable) before you change anything
in `packages/core`.

Found a security problem? Read [SECURITY.md](SECURITY.md) first, and keep the
details out of public issues.

## License

MIT, see [LICENSE](LICENSE).

SplitBills is an independent project. It is not affiliated with, endorsed by, or
derived from Splitwise, and contains none of their code, assets, or branding.
