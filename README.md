# Guledgudda Backend

> Independent copy of the Navalgund backend (itself a copy of the Alnavar
> backend) for the Guledgudda town scheme: its own database, port (4200),
> secrets and pm2 name. The Guledgudda plant API (URL in `PLANT_API_URL`, set
> in `.env` only) is mapped in **`src/plantMapping.js`** — the only file that
> names its site codes and keys (see **Plant API mapping** below). Polling
> stays `SCHEDULER_MODE=off` until approved; `npm run poll:once` polls once by
> hand. The rest of this README is the backend documentation, updated with
> the Guledgudda values.
>
> **How to run Guledgudda locally, its environment variables and the Hostinger
> deployment (separate pm2 processes, Nginx block, database and backups) are in
> the frontend repo's README: `guledgudda-frontend/README.md`.** Guledgudda values:
> port 4200, local PostgreSQL 5434, database and user `guledgudda`.

A small, standalone Node.js (Express) service, separate from the `guledgudda-frontend`
React app. It polls the plant's telemetry API on its own schedule, stores every
poll in **PostgreSQL**, evaluates alarm rules, and serves it all over a
JWT-protected REST API. The frontend (Vercel) never talks to the plant API or
the database directly — only to this service.

Design and staging: `ALARM_TRIGGER_PLAN.md` in the original (Alnavar) project — not copied here.

## What it does

1. Every minute (`POLL_INTERVAL_MS`, default 60000) — triggered by its own timer or by an
   external scheduler, see **Scheduling** below — fetches a snapshot from the
   plant API (8 s timeout, one retry after 5 s) and stores, **in one
   transaction**:
   - one row in `api_responses` — fetch time, HTTP status, duration, and the
     **full raw JSON exactly as received** (failed polls too: error text, no
     readings);
   - one row per parameter in `readings_raw` (value, unit as sent, link to its
     `api_responses` row) and the current value in `latest_readings`.
2. After every poll, evaluates all enabled alarm rules against the new values
   using each rule's own stored settings — see **Alarm evaluation** below.
3. Once an hour (in the poll at the top of each hour): recent readings are
   rolled into the hourly summary (`readings_hourly`: avg/min/max/first/last,
   kept forever), and the **monthly archive** pass runs in the background —
   see **Storage, retention and the monthly archive** below.
4. All timestamps are stored as `timestamptz` (UTC) and returned as ISO
   strings ending in `Z`; only the UI converts to local time.
5. Writes nothing to the local disk; all configuration comes from environment
   variables.

## Plant API mapping

The plant API answers `{ status, generatedAt (IST), timezone, sites: [{ siteCode,
status: online|offline, lastUpdateUtc, secondsAgo, parameters: [{ key, value }] }] }`
with no units. `src/plantMapping.js` maps each `siteCode` + `key` to a stable
parameter id `<site>.<field>` and its unit (sites `pump_house` = PH,
`oht_zone_1_2` = OHT1, `glsr_zone_3` = GLSR); `src/flattenReading.js` applies it:

- **stale data:** when a modem goes offline (e.g. the Pump House), the API
  keeps sending its LAST values, with the site's `status: "offline"` and a
  growing `secondsAgo`. Every stored reading therefore carries a **quality**
  (`readings_raw.quality`, `latest_readings.quality`; migration 008):
  `good` (site online, `secondsAgo` ≤ the limit and its `lastUpdateUtc` moved
  within the limit), `stale` (online but older / not moving), `offline` (API
  status offline) or `no_data` (value or site missing; value NULL). The limit
  is `SITE_STALE_SECONDS` (300 s), per site `SITE_STALE_SECONDS_PH` /
  `_OHT1` / `_GLSR`. Each site's state is kept in `site_status`;
- only **good** readings are used: the alarm evaluator never sees stale values
  (so they can neither raise nor clear an alarm), and the rollup, reports,
  trends, archive flag and "Constant Data" check skip them (the
  `readings_valid` view counts them as excluded). `/readings/snapshot` sends a
  stale / offline value as `value: null` with its quality — the pages show
  Offline (with the site's last good update), never the frozen number;
- every poll also stores `<site>.rtu_status` per site (1 = good, 0 = offline /
  stale / missing) — what the "RTU Offline" alarms watch;
- other sites on the same endpoint (e.g. `demooht`) are ignored everywhere,
  including the Communication "all values 0" check and the Data Logger time;
- derived: `pump_house.pump1_hours_today` / `pump2_hours_today` = hours + minutes / 60;
- the full raw JSON is always kept in `api_responses`.

If the API changes, edit `src/plantMapping.js` only.

## Running it locally

Requires **Node 22.5+** (tested on Node 24) and a PostgreSQL database.

### 1. Start PostgreSQL — pick one

**A. Nothing to install (recommended for this laptop).** Uses the official
PostgreSQL 17 binaries bundled in the `embedded-postgres` dev dependency.
Data is kept in `./.pgdata` (git-ignored) between runs.

```bash
npm install
npm run db:local          # leave this terminal open; Ctrl+C stops PostgreSQL
```

It prints the connection string to use:
`DATABASE_URL=postgres://guledgudda:<password>@localhost:5434/guledgudda`

**B. Docker:**

```bash
docker run --name guledgudda-pg -e POSTGRES_USER=guledgudda -e POSTGRES_PASSWORD=<password> \
  -e POSTGRES_DB=guledgudda -p 5434:5432 -d postgres:17
# DATABASE_URL=postgres://guledgudda:<password>@localhost:5434/guledgudda
```

**C. Installer:** PostgreSQL 17 from https://www.postgresql.org/download/windows/,
then create a user and database `guledgudda`.

**D. No local database at all:** create a free Neon project (or a "dev" branch
of the demo one) and use its connection string (ends with `?sslmode=require`).

### 2. Configure and start the backend (second terminal)

```bash
cp .env.example .env
# edit .env:
#   DATABASE_URL = the URL from step 1
#   JWT_SECRET   = something random:
#     node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
npm run dev               # restarts automatically when you edit a file
                          # (npm start = same without auto-restart)
```

On startup it creates/updates the schema (`src/db/migrations/*.sql`, tracked in
`schema_migrations`), seeds the alarm rules from `Guledgudda_alarm.xlsx` (if present; otherwise the
table stays empty) and the first Admin from `ADMIN_USERNAME` / `ADMIN_PASSWORD`
if the database is empty, and starts polling (unless `SCHEDULER_MODE=off`). Look for:

```
[migrate] applied 001_init.sql          (first run only)
[seed] alarm_rules is empty and Guledgudda_alarm.xlsx was not found ... (until the sheet is added)
[seed] created administrator "admin" from ADMIN_USERNAME/ADMIN_PASSWORD   (first run only)
[scheduler] mode=interval — polling every 5 min
[http] listening on http://localhost:4200
[poll] slot 2026-10-08T08:45:00.000Z: stored 66 readings (api_responses #44)
```

It polls once right away (the current 5-minute slot) and then just after every
slot boundary (:00, :05, :10, ... past the hour). Restarting within the same
slot doesn't poll twice — the log says `already polled — skipping`.

### 3. (Optional, once) Bring over the old SQLite history

The backend used SQLite (`data/guledgudda.db`) before moving to PostgreSQL. To
copy that history (readings, alarms, rules, users) into an **empty** database:

```bash
npm run db:import-sqlite                    # reads ./data/guledgudda.db
npm run db:import-sqlite -- --replace       # wipe the Postgres tables first
```

It runs in one transaction, keeps ids, and verifies every table's row count;
on any error nothing is changed. Run it **before** starting the server on a
fresh database (the server seeds the tables, and the import refuses non-empty
tables without `--replace`). The SQLite file is only read, never modified.

### Other database commands

```bash
npm run db:migrate        # apply schema migrations without starting the server
```

## Trying it out

```bash
# Health check (no auth needed): counts, last successful poll, last attempt
curl http://localhost:4200/health

# Log in with an account from "User accounts" below, e.g. the first administrator:
curl -X POST http://localhost:4200/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"<your ADMIN_PASSWORD>"}'
# -> { "token": "...", "user": { ... } }

# Use the token for everything else:
TOKEN="<paste the token here>"
curl http://localhost:4200/readings/latest -H "Authorization: Bearer $TOKEN"
curl http://localhost:4200/alarms/active   -H "Authorization: Bearer $TOKEN"
curl http://localhost:4200/alarm-rules     -H "Authorization: Bearer $TOKEN"
```

Inspect stored polls directly (any PostgreSQL client — `psql`, DBeaver,
pgAdmin, TablePlus — connected with your `DATABASE_URL`):

```sql
-- last 5 polls, newest first (failed ones have ok = false and an error)
SELECT id, fetched_at, ok, http_status, duration_ms, error FROM api_responses ORDER BY id DESC LIMIT 5;
-- the readings stored from the latest poll
SELECT parameter_id, value, unit, recorded_at FROM readings_raw
WHERE api_response_id = (SELECT max(id) FROM api_responses) ORDER BY parameter_id;
-- the raw JSON of the latest poll, exactly as received
SELECT raw_json FROM api_responses ORDER BY id DESC LIMIT 1;
```

## User accounts

### Access levels

Each user has one **access level**. Each level includes everything below it:

| Level | Can |
|---|---|
| `view` | View every page and the alarm configuration (read-only) |
| `edit` | + change Alarm Configuration (`PUT /alarm-rules`) |
| `acknowledge` | + acknowledge alarms (`POST /alarms/.../acknowledge`) |
| `admin` | + manage users (`/users`) and read the audit trail (`/audit`) |

`role` (Administrator, Engineer, Operator, Maintenance, Viewer) is only a
display designation and grants nothing. On every request `requireAuth`
re-reads the user from the database, so disabling, deleting or changing the
level of an account takes effect immediately: 401 if the account is disabled
or gone, 403 `{ "error": "You need Edit access or higher to ..." }` if the
level is too low. The level in the token is only there for the frontend.

Safety rules: no change may leave **no active Admin**, and an Admin can't
delete, demote or disable **their own** account (409). Acknowledgements
record the **logged-in user** (the browser can't choose the name) and need the
user's password again. User changes, own password changes, alarm rule changes,
acknowledgements and logins (including failed ones) go to the `audit_log`
table.

Migration `004_access_levels.sql` set the level of existing accounts from
their role: Administrator → admin, Engineer / Operator → acknowledge,
Maintenance → edit, Viewer → view.

### Creating accounts

No demo accounts are created. On the first start against an empty `users`
table the backend creates **one Admin** from `ADMIN_USERNAME` (default
`admin`) and `ADMIN_PASSWORD` (at least 12 characters, letters and digits;
required in production). After that, an Admin manages accounts in Settings >
User Management (`/users`), or from the shell. Passwords are always stored as
bcrypt hashes:

```bash
npm run users -- list
npm run users -- set ramesh.patil --access acknowledge --role Engineer --name "Ramesh Patil"   # create, or reset password
NEW_PASSWORD='choose-your-own-1' npm run users -- set ramesh.patil       # pick the password yourself
npm run users -- delete ramesh.patil
npm run users -- remove-demo   # delete the old demo accounts (admin, ramesh.patil, suresh.gund,
                               # mahesh.k, viewer) that still use their public password
```

Without `NEW_PASSWORD`, `set` generates a random password and prints it once.
New accounts default to `--access view`. CLI changes are audited as user `cli`.

**Database created before the demo accounts were removed?** It still has the
5 old demo accounts with publicly known passwords. Create your own Admin, then
remove them:

```bash
npm run users -- set <your.username> --access admin --name "Your Name"
npm run users -- remove-demo
```

## Alarm evaluation

After every poll (`src/evaluator.js`), each rule in `alarm_rules` is judged with
its own stored fields — the same values Settings > Alarm Configuration edits —
so a change takes effect at the next poll (within 5 minutes):

- **Trigger:** Low Limit / High Limit. **Clear:** Low Limit Reset / High Limit
  Reset (hysteresis: a Low alarm clears once the value is back *up* at the reset
  level, a High alarm once it's back *down* at it).
- **Delay / Debounce:** the condition must hold continuously for the rule's
  delay before the alarm is raised (per rule — 0 = immediate, 2 min, 5 min,
  1 h, 24 h). Tracked in `alarm_rule_state` (`normal` → `pending` since T →
  `active`). Checked at each poll, so delays shorter than 5 min act at the
  next poll. For "Constant Data for 24 Hours" rules the 24-hour window *is* the
  persistence check; their delay isn't added on top again. The window length
  is read from the rule's Trigger / Condition text ("Constant Data for N
  Hours/Minutes", src/frozenDuration.js), falling back to
  trigger_json.durationSeconds.
- **Auto Reset = Yes:** the alarm clears by itself when its clear condition is
  met. (With "No" it would stay active until an
  operator clears it — acknowledgement is a later phase.)
- **One active alarm per rule:** never a duplicate while one is active
  (also enforced by a unique index).
- Each alarm row records the rule's **severity** and **message** at raise time,
  the **value**, when the condition started (`condition_since`) and when the
  delay ran out (`raised_at`); on clearing, `cleared_at` and `cleared_reason`
  (`reset`, `rule_disabled`, `rule_changed`).

How each Trigger / Condition is applied (structured in `trigger_json`):

| Kind | Rules | Raised when | Cleared when |
|---|---|---|---|
| `threshold` | 36 | value below Low / above High Limit | value at Low / High Limit Reset |
| `threshold` + pump interlock | 10 | …and a listed pump status = 1 | reset level reached, or pumps stop |
| `deviation_below_reference` | AL-39 | WTP inlet < Jackwell flow − 50 | not below any more |
| `status_off` | AL-2…12 | RTU status = 0 (1 h delay) | status = 1 |
| `run_to_off` | AL-16/20/31/32 | pump status 1 at the last poll, 0 now (immediate) | pump runs again |
| `no_flow_while_running` | AL-26/44 | a listed pump runs and flow ≤ 0 | flow > 0 or pumps off |
| `frozen_value` | 27 | identical readings for the whole last 24 h — comm-failure zeros left out; needs ≥ 80 % of the window's polls and readings at both ends, else "unknown" (state held) | value changes |
| `no_data` | AL-1 | polls failing (5 min = two failed polls) | next successful poll |
| not evaluated | AL-60/71/82 ("valve open" isn't in the API), AL-54–56 (Conductivity, disabled) | — | — |

Missing data never raises or clears anything: if a poll fails or a value
isn't reported, a pending rule keeps its start time and an active alarm stays
active. Disabling a rule (or removing its limit) clears its active alarm.

The log shows each change: `[alarm] RAISED AL-28 (major) PW Sump Level Low — value 0.5`
and `[alarm] cleared AL-28 (reset)`.

## Editing alarm rules

`PUT /alarm-rules` (what Settings > Alarm Configuration calls when you click
**Save Changes**) — needs **Edit** access or higher (403 otherwise). Each
changed rule is written to the audit trail with its old and new values:

```bash
curl -X PUT http://localhost:4200/alarm-rules -H "Authorization: Bearer $TOKEN"   -H "Content-Type: application/json"   -d '{"rules":[{"id":"AL-13","lowLimit":2.5,"lowLimitReset":3},{"id":"AL-58","enabled":false}]}'
# -> the full, updated rule list (with updatedBy / updatedAt)
```

Only `lowLimit`, `lowLimitReset`, `highLimit`, `highLimitReset` and `enabled` can
change; condition, severity, delay and message come from the master list. Each
entry is checked against its rule (a Low rule takes only Low fields, Status
rules take no limits, the reset level must be on the clearing side of its
limit); one bad entry rejects the whole save (400, every problem listed).

## Scheduling (who triggers the poll)

One job, `runPollJob()` (`src/pollJob.js`), does everything: claim the slot →
fetch (retry once) → store → evaluate alarms → hourly retention. Only the
**trigger** differs, set by `SCHEDULER_MODE`:

| `SCHEDULER_MODE` | Trigger | Use it for |
|---|---|---|
| `interval` (default) | the backend's own timer, aligned to slot boundaries | your laptop; Azure App Service with **Always On**; Azure Container Apps with **min replicas = 1** |
| `http` | only `POST /internal/poll` with `Authorization: Bearer <CRON_SECRET>` | Render free tier (it sleeps after 15 min idle, so its own timer would stop) + cron-job.org; or an Azure Functions timer |
| `off` | none | an extra read-only instance |

**No duplicate polls.** Each poll belongs to a 5-minute slot (time floored to
`POLL_INTERVAL_MS`, UTC) and must first insert that slot's `api_responses` row,
which has a UNIQUE key on `slot_start`. A second instance, an overlapping
trigger, or a restart in the same slot finds the slot taken and skips.
Alarm evaluation additionally holds a PostgreSQL advisory lock, so two
evaluations can never interleave.

**Plant API down or slow.** 8 s timeout, wait 5 s, retry once. If both fail,
the poll is still recorded (`ok = false`, `attempts = 2`, both errors, any body
received) with no readings, alarms aren't evaluated for that slot, and the
next slot tries again. The job never throws, so the server never crashes.

### The HTTP trigger: `POST /internal/poll`

- Requires `Authorization: Bearer <CRON_SECRET>`; wrong/missing → 401. If
  `CRON_SECRET` isn't set the endpoint doesn't exist (404).
- Replies **202 immediately** and runs the poll in the background, so a slow
  wake-up can't time out the caller; the result is in the logs and
  `api_responses`. Add `?wait=true` to wait and get the result (testing).
- Works in every mode when `CRON_SECRET` is set (handy to force a poll locally).

```bash
SECRET=<your CRON_SECRET>
curl -X POST "http://localhost:4200/internal/poll?wait=true" -H "Authorization: Bearer $SECRET"
# -> {"ok":true,"slotStart":"...","apiResponseId":45,"attempts":1,"readingCount":66,...}
#    or {"skipped":true,...} if this 5-minute slot was already polled
curl -X POST http://localhost:4200/internal/poll -H "Authorization: Bearer wrong"   # -> 401
```

Generate a secret: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

### Demo: cron-job.org → Render (free)

1. Render service env: `SCHEDULER_MODE=http`, `CRON_SECRET=<secret>` (plus the
   variables below).
2. On https://cron-job.org (free) → **Create cronjob**:
   - URL: `https://<your-service>.onrender.com/internal/poll`
   - Schedule: **every minute** (same as `POLL_INTERVAL_MS`)
   - Advanced → Request method **POST**; Headers → `Authorization` =
     `Bearer <secret>`
3. Save, then **Test run**: expect HTTP 202. Within a few seconds
   `GET /health` shows a fresh `lastAttempt`.

The 5-minute calls also keep the free Render service awake (one always-on
service fits the free 750 h/month).

## Environment variables

Same code everywhere; only these values differ. **Bold = required.**
"default" = leave unset to use the default.

| Variable | Local (laptop) | Demo (Render + Neon) | Azure (App Service / Container Apps + Azure DB for PostgreSQL) |
|---|---|---|---|
| **`DATABASE_URL`** | `postgres://guledgudda:<password>@localhost:5434/guledgudda` | Neon **pooled** connection string, `…?sslmode=require` | Flexible Server string, `…?sslmode=require` (App Setting / Key Vault reference) |
| **`JWT_SECRET`** | any random string | random 48+ bytes (Render secret) | random 48+ bytes (Key Vault) |
| `NODE_ENV` | unset | `production` | `production` |
| `CORS_ORIGIN` | `http://localhost:8280` (default) | your frontend URL, e.g. `https://guledgudda.visioscada.com` (**required** in production) | your frontend URL (**required** in production) |
| `PORT` | `4200` (default) | set by Render — don't set | set by Azure — don't set |
| `PLANT_API_URL` | the Guledgudda plant API URL — in `.env` only, never committed (no default; empty = no call) | same | same |
| `PLANT_API_TIMEOUT_MS` | `8000` (default) | default | default |
| `SITE_STALE_SECONDS` | `300` (default): a site's readings are `good` only while online, at most this old and still updating; otherwise stored flagged stale / offline | default | default |
| `SITE_STALE_SECONDS_PH` / `_OHT1` / `_GLSR` | unset: per-site override of `SITE_STALE_SECONDS` | default | default |
| `SCHEDULER_MODE` | `off` until polling is approved (code default `interval`); `npm run poll:once` polls once | **`http`** | `interval` (App Service Always On / Container Apps min 1 replica) — or `http` with an Azure Functions timer |
| `CRON_SECRET` | optional (to trigger polls by hand) | **required** — random 32+ bytes; same value in cron-job.org's header | required if `SCHEDULER_MODE=http` |
| `POLL_INTERVAL_MS` | `60000` (default, 1 min; must divide an hour) | default | default |
| `POLL_RETRY_DELAY_MS` | `5000` (default) | default | default |
| `ARCHIVE_DIR` | `<backend>/data/archive` (default) | — | Hostinger VPS: `/var/lib/guledgudda/archive` |
| `ARCHIVE_BACKUP_COMMAND` | empty (local-only, warning logged) | — | e.g. `rclone copy "{file}" gdrive:guledgudda-archive/{year}/` |
| `ARCHIVE_BACKUP_VERIFY_COMMAND` | empty | — | **required with a backup command**, e.g. `rclone md5sum --download gdrive:guledgudda-archive/{year}/{name}` |
| `ARCHIVE_BACKUP_TIMEOUT_MS` | `900000` (default, 15 min) | — | default |
| `COMMUNICATION_TIMEOUT_MINUTES` | `3` (default) | default | default |
| `DATABASE_POOL_MAX` | `5` (default) | `5` | `10` |
| `JWT_EXPIRES_IN` | `12h` (default) | default | default |

The **frontend** (Vercel) needs `API_URL` = this backend's URL (server-side
only) and `VITE_USE_BACKEND=true`; see the frontend's `.env.example`.

## Storage, retention and the monthly archive

At one poll per minute (1,440 polls/day × 66 parameters; row sizes measured on
PostgreSQL 17 with real plant payloads):

| Where | Per day | Kept | Steady size |
|---|---|---|---|
| `readings_raw` (211 B/row incl. indexes) | ~20 MB | current + previous month (India time) | ~1.3 GB |
| `api_responses` (1.3 KB/row) | ~1.9 MB | current + previous month | ~115 MB |
| `readings_hourly` (207 B/row) | 0.31 MB | forever | +9.4 MB/month |
| Archive files (`ARCHIVE_DIR`) | — | forever | ~15–25 MB per month |

**Monthly archive** (`src/archive.js`, checked once an hour, in the background
so it never delays a poll; also once at startup):

1. When an India-time month has ended, that month is written to
   `<ARCHIVE_DIR>/<year>/readings-YYYY-MM.csv.gz` (columns `recorded_at_utc,
   recorded_at_ist, parameter_id, value, unit, comm_fail`; opens in Excel
   after unzipping) and `api-responses-YYYY-MM.jsonl.gz` (one raw poll per
   line). Its hours are first re-rolled into `readings_hourly`.
2. Each file is written under a `.tmp` name, **re-read and checked** (line count
   = database row count; SHA-256 recorded), then renamed and listed in
   `<ARCHIVE_DIR>/index.json`.
3. **Backup** (if `ARCHIVE_BACKUP_COMMAND` is set): each file is copied off the
   server, then `ARCHIVE_BACKUP_VERIFY_COMMAND` must print the **remote** file's
   MD5 or SHA-256, matching the local file. Only then is the backup `ok`.
   A copy or check that fails, exits non-zero, times out
   (`ARCHIVE_BACKUP_TIMEOUT_MS`) or prints the wrong checksum leaves the backup
   `failed`; with no verify command it stays `unverified`. Either way it's
   retried at the next hourly pass. Changing the commands backs every month up
   again.
4. A month **older than the previous month** is then removed from the
   database, one day at a time, **only when every check passes**:
   - its files were verified when written, and **still hash** to the recorded
     SHA-256;
   - the database still has **exactly the archived row count** (more rows,
     e.g. a backfill, means the month is archived again first; fewer means it's
     left alone for a manual check);
   - with a backup command: the backup is `ok` **and the remote copy is
     re-verified just before deleting**;
   - without one (local-only mode) a **WARNING** is logged that the month now
     exists only on this server.

   Otherwise the rows stay and the reason is logged. (On 1 November, October
   is archived but stays in the database until 1 December, so everyday "last
   N days" reports never need the files.) An interrupted removal is recorded
   in the index and resumed safely; a month that was (partly) removed is never
   rewritten from the database.

Reports pick the source automatically: the database for the current and
previous month; `readings_hourly` for hourly/daily figures of any age; the
archive file for **minute-level** (`1m`/`5m`/`15m`) requests on older months
(a few seconds per month read).

Admins can list and download the files: `GET /archive`,
`GET /archive/YYYY-MM/readings`, `GET /archive/YYYY-MM/api-responses`.

## Running the tests

```bash
npm test
```

Covers alarm evaluation (`src/evaluator.js`: every trigger kind, delays,
hysteresis, auto reset, disable) and poll-slot arithmetic. (Loads `.env` for
config, so `DATABASE_URL` and `JWT_SECRET` must be set, but the tests don't
touch the database.)

## API reference

| Method | Path | Auth? | What |
|---|---|---|---|
| GET | `/health` | no | Running? Readings stored, last successful poll, last poll attempt (attempts, error), `communication` (status + reason, same rule as `/status/communication`), active alarms, scheduler mode |
| POST | `/internal/poll` | **CRON_SECRET** | Run one poll (202, background; `?wait=true` to wait). See Scheduling |
| POST | `/auth/login` | no | `{ username, password }` -> `{ token, user: { id, username, name, role, accessLevel } }` (rate-limited; username is case-insensitive) |
| GET | `/auth/me` | yes | The current user, fresh from the database |
| PUT | `/auth/me/password` | yes | `{ currentPassword, newPassword }` (wrong current password = 403) |
| GET | `/users` | **admin** | All users (never includes password hashes) |
| POST | `/users` | **admin** | `{ username, name, mobile, email?, role?, accessLevel, password }` -> 201. `mobile`: exactly 10 digits. `accessLevel`: view / edit / acknowledge (not admin — promote later with PATCH); `role` can't be Administrator. Username, email and mobile must be unique (409) |
| PATCH | `/users/:id` | **admin** | Any of `name, email, mobile, role, accessLevel, status, password` (password = reset; mobile can't be cleared; email / mobile must stay unique) |
| DELETE | `/users/:id` | **admin** | Not yourself, not the last active Admin (409) |
| GET | `/audit?from=&to=&user=&module=&action=&limit=` | **admin** | Audit trail, newest first (default 200, max 1000) |
| GET | `/gis-assets` | yes | GIS location registry: `[{ id, name, type, zone, lat, lng, enabled, connectsTo: [ids] }]` (Settings > GIS Settings and the GIS Location page) |
| POST | `/gis-assets` | **admin** | `{ name, lat, lng, type?, zone?, enabled?, connectsTo? }` -> 201. lat -90…90, lng -180…180; `zone` (zone-1/2/3) only for `type: "oht"`; links must point at other existing locations |
| PATCH | `/gis-assets/:id` | **admin** | Any of the POST fields; `connectsTo` replaces the location's links |
| DELETE | `/gis-assets/:id` | **admin** | Also removes every line to / from it |
| GET | `/reports/series?parameters=a,b&from=&to=&interval=` | yes | Report rows: per interval and parameter `{ min, max, avg, last, samples, excluded }`. `interval`: `1m` (each sample), `5m`, `15m`, `hourly`, `daily` (IST days). Database (current + previous month), hourly summary and archive files (older minute-level data) are merged automatically; each row's `source` says which. Up to 12 parameters / 5,000 rows. Communication-failure zeros (RTU offline **and** value 0) are excluded and counted |
| GET | `/reports/volumes?from=&to=&period=` | yes | Meter volumes (pump house outlet, OHT inlet, Old / New GLSR outlets). `period`: `daily`, `weekly`, `monthly`, `custom`. Daily meter volume = max of its days-total counter per IST day (00:15→00:15, because the counters reset just after midnight), summed per period; coverage |
| GET | `/reports/pumps?location=pwph&from=&to=&interval=` | yes | `interval`: `1m`, `5m`, `15m`, `hourly`. PW Pump 1 / 2 status / pressure / running hours / outlet flow + summary. Figures the plant doesn't send are `null`, explained in `notes` |
| GET | `/status/communication` | yes | Top bar "Communication": `status` (normal or fault) + `reason` from the latest **completed** poll of the plant API (a poll still running is skipped): Fault only if there is none yet, it failed (network error, timeout, non-200, error response) or every numeric value in its answer is 0 (an offline site alone doesn't). Also `dataLogger` (footer: the newest site `lastUpdateUtc` at most `COMMUNICATION_TIMEOUT_MINUTES` whole minutes old), `deviceTime`, `lastCompletedAt`, `lastSuccessfulPollAt`, `lastAttempt`, and `sites` (each site's online / fresh state and own last update) |
| GET | `/archive` | **admin** | Archived months: row counts, sizes, SHA-256, backup status, whether removed from the database |
| GET | `/archive/YYYY-MM/readings` or `/archive/YYYY-MM/api-responses` | **admin** | Download that month's compressed file (audited) |
| GET | `/alarms/active` | yes | Alarms not yet cleared — with severity and message (as when raised), location, `raisedAt` / `conditionSince`, `valueAtRaise`, and the parameter's `currentValue` (latest reading). What the Alarms page shows |
| GET | `/alarms/history` | yes | Cleared alarms, most recent 500 (with `clearedAt`, `clearedReason`) |
| GET | `/alarms/acknowledged` | yes | Acknowledged alarms, most recent 500 |
| POST | `/alarms/acknowledge` | **acknowledge+** | `{ ids: [..], password, comment? }` -> `{ acknowledged, alreadyAcknowledged, notFound }` |
| POST | `/alarms/:id/acknowledge` | **acknowledge+** | `{ password, comment? }` (409 if already acknowledged) |
| GET | `/alarm-rules`, `/alarm-rules/:id` | yes | The stored alarm rules (all Rev_alarm.xlsx fields, plus updatedBy/updatedAt) |
| PUT | `/alarm-rules` | **edit+** | Save limit / enabled edits (see Editing alarm rules) |
| GET | `/readings/latest` | yes | Every parameter's current value and unit |
| GET | `/readings/snapshot` | yes | What the frontend reads: `{ checkedAt, lastPolledAt, sites: { <site>: { online, lastUpdateUtc, … } }, values: { <id>: { value, unit, recordedAt } } }` — only current values (stored within `COMMUNICATION_TIMEOUT_MINUTES` for an online site); anything else is absent = "No data" |
| GET | `/readings/history?parameter=&from=&to=` | yes | Raw history for one parameter in a date range |
| GET | `/readings/frozen?parameters=&seconds=` | yes | "Constant data for N seconds" check per parameter |

## Known gaps / next steps

All five stages of the original project's `ALARM_TRIGGER_PLAN.md` are done. Next phase:
alarm acknowledgement (the existing acknowledge endpoint records who/when, but
the workflow — and Auto Reset = No — is still to be designed).
