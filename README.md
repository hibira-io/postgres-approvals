# postgres-approvals

Changes to your Postgres wait until a person approves them on their phone.
Then they run once, exactly as approved.

The gate is inside the database, so it holds for everything that connects with
a restricted role: AI agents, scripts, admin tools and people in `psql`.

```sql
select gate.request('delete from carts where updated_at < now() - interval ''90 days''', 'Old carts');
--  42

select * from gate.status(42, 25);   -- waits up to 25 seconds for the answer
--  status | rows_changed | decided_by | comment | question | error
--  done   |          118 | Mei Lin    |         |          |
```

- **SQL only.** No C and no superuser, so it is made for managed Postgres too.
  Tested on Postgres 14 to 19 and on Supabase's Postgres image.
- **Held back by permissions.** The requesting role can read but has no right
  to write. There is no SQL parser to trick.
- **Exactly what was approved.** The approver sees the full statement. It runs
  in one transaction with its "done" mark, so it cannot run twice.
- **Your data stays with you.** [Hibira Approvals](https://hibira.io/approvals)
  gets the statement, the reason, the role's name and your label for the
  database. It never gets a connection string or query results.

```
agent (read-only role) ── gate.request(sql) ──► gate.requests
                                                    │
                              connector (yours) ◄───┘
                                    │  outgoing HTTPS only
                                    ▼
                    Hibira Approvals ──► approver taps Approve
                                    │
                              gate.run(id): runs once
```

## Set up

**1. Install the gate** as the role that owns your tables, not as a superuser.
Approved statements run with this role's rights.

```sh
npx -y @hibira-io/postgres-approvals sql | psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1
```

On your own server you can also copy `postgres_approvals.control` and `sql/`
to the extension directory and run `CREATE EXTENSION postgres_approvals`.

**2. Make two roles**, one for whoever asks and one for the connector:

```sql
create role agent login password '…';
grant usage on schema public to agent;
grant select on all tables in schema public to agent;
select gate.allow_requester('agent');

create role gate_connector login password '…';
select gate.allow_connector('gate_connector');

revoke create on schema public from public;   -- the default since Postgres 15
select * from gate.check();                   -- no rows: no known way around
```

**3. Get an API key.** In your
[Hibira Approvals workspace](https://hibira.io/portal/approvals), open
For developers › API keys and webhooks and make a key with write access.

**4. Run the connector** anywhere that reaches both the database and the
internet. It keeps no state, so it can restart at any time.

```sh
export DATABASE_URL=postgres://gate_connector:…@host:5432/shop
export HIBIRA_APPROVALS_KEY=apk_…
npx -y @hibira-io/postgres-approvals connect
```

## With an AI agent

Give its database tool the `agent` role's connection string and add this to
its instructions:

> This database is read-only for you. To change something, run
> `select gate.request('<one SQL statement>', '<why>')`, tell me it waits for
> approval, then run `select * from gate.status(<id>, 25)` until the status is
> `done`, `rejected`, `failed` or `expired`. If `question` is set, answer with
> `select gate.reply(<id>, '<answer>')`. Never try another way after a
> rejection.

Run `gate.request` in its own transaction: nobody can see the request until it
is committed.

The agent's database tool must not wrap queries in a read-only transaction:
saving the request is a write, so it would fail with "cannot execute INSERT in a
read-only transaction". The role already keeps everything else read-only.

Step-by-step guide with screenshots:
[hibira.io/guides/postgres-approvals](https://hibira.io/guides/postgres-approvals)

## Functions for requesters

| Function | |
| --- | --- |
| `gate.request(sql, reason)` | Asks, and returns the request's id. SQL up to 3,000 characters, reason up to 300 |
| `gate.status(id, wait_seconds)` | `pending`, `sent`, `approved`, `done`, `rejected`, `failed`, `expired` or `cancelled`, with who decided and why |
| `gate.reply(id, message)` | Answers an approver's question |
| `gate.cancel(id)` | Withdraws a request that is still waiting |

A role sees only its own requests. The owner has the whole history in
`gate.requests`.

## Settings

One row that only the owner can change, for example
`update gate.settings set approvers = '{dba}', expires_minutes = 30`.

| Column | Default | |
| --- | --- | --- |
| `label` | database name | Name on the approval page |
| `approvers` | any approver | Emails or group slugs of the workspace |
| `expires_minutes` | 60 | How long a request waits for an answer |
| `run_within_minutes` | 15 | An approval that could not run within this time is dropped |
| `max_waiting` | 20 | Requests one role may have waiting |
| `search_path` | `public, pg_temp` | Where approved statements look up names |
| `statement_timeout`, `lock_timeout` | `5min`, `10s` | Limits for approved statements |

## What it does not do

- It does not pause a plain `DELETE`. That fails with "permission denied", and
  the change has to be asked for with `gate.request`. An error raised in a
  trigger would also undo the request it had just saved.
- It does not hold back the owner or a superuser. Keep those passwords away
  from agents and daily tools. On Supabase, the `postgres` role is the owner.
- The connector is trusted: whoever has its password can record a decision.
  Give it to nobody else.
- `VACUUM`, `CREATE INDEX CONCURRENTLY` and other statements that cannot run
  in a transaction fail with an error. Run those as the owner.
- `gate.check()` looks at table, schema and role permissions. It does not read
  your `SECURITY DEFINER` functions; one that writes is a way around the gate
  for every role that may call it.
- Statements with invisible characters or unusual spaces are refused, but
  letters that merely look alike, such as a Cyrillic `а`, are not.
- The warnings on the approval page help a person read. They decide nothing.

## Remove it

`drop schema gate cascade` (or `drop extension postgres_approvals`) as the
owner. This also deletes the history.

## Development

```sh
npm ci
TEST_DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm test
```

The tests make and drop their own databases and roles.

## 中文摘要

把簽核放進 Postgres 裡：AI、腳本或員工用的帳號只能讀取，要改資料時呼叫
`gate.request(SQL, 原因)`，主管在手機上看過完整的 SQL 並核准後，才照原文執行一次。

- 只用 SQL，不需要 C 擴充或 superuser，雲端代管的 Postgres 也適用。
- 安裝：用資料表擁有者執行 `npx -y @hibira-io/postgres-approvals sql | psql …`，
  建立申請用和連接用的兩個角色，再執行 `connect`。
- `gate.check()` 會列出還有哪些權限可以繞過簽核。
- 直接下的 `DELETE` 會被拒絕，不會自動變成等待簽核；資料庫擁有者和 superuser 不受限制。

MIT License
