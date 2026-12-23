# Lead Desk Incident Report

Technical report documenting the six reported defects in Lead Desk (`v1.4.0`), plus the test-runner fix completed before the first bug fix.

## Environment & Baseline

- **Runtime**: Node.js `v22.17.1`, built-in `node:sqlite` (local SQLite `3.50.0`), `node:test`
- **Stack**: React 19 / Vite 7 frontend (`web/`), Express 5 API (`server/`), SQLite database
- **Production notes** (from `README.md`): AWS Lambda in `ap-south-1`, multiple concurrent instances with cold starts, scheduled daily digest at 9:00 AM IST, hosted SQLite (~10 ms estimated round trip per query), migrations `001`–`003` already applied
- **Timezone assumption**: `README.md` states that the server clock is IST because Lambda is deployed in Mumbai. However, AWS Lambda's default runtime timezone is UTC unless `TZ` is explicitly configured otherwise. The deployed function's actual `TZ` configuration was not available for inspection; timezone-dependent behavior was reproduced and verified locally under `TZ=UTC` and `TZ=Asia/Kolkata`.
- **Database scope**: `data/lead-desk.db` was inspected read-only during investigation and was not modified during testing or documentation. All tests ran against isolated `:memory:` or temporary SQLite databases. Production infrastructure was not directly tested.

## Development Approach and AI-Assisted Workflow

The work was structured as a developer-led, AI-assisted process executed in discrete stages rather than a single bulk prompt. Each stage followed the same sequence: scoped investigation, failing regression test first, minimal implementation change, test verification, diff review, and a separate Git commit.

| Development responsibility | Developer's contribution | AI assistance |
|---|---|---|
| Planning and scope control | Divided the assignment into separate stages (investigation, Stage 0 test runner, Stages 1–6 per defect, final documentation), defined acceptance criteria, and restricted which files and migrations each stage could touch. | Surveyed the repository and outlined candidate change plans aligned to each stage's scope. |
| Investigation before edits | Required a read-only investigation before authorizing edits, with explicit checks for IST boundaries, multi-instance state, N+1 queries, endpoint authorization, migration `003`, and `submission_id` handling. | Explored backend, frontend, migration, seed, and test files; traced request flows; and helped identify root causes and related risks. |
| Test-first workflow (TDD) | Required failing regression tests before each fix, specified target scenarios (`TZ=UTC` subprocess tests, multi-instance and cold-start checks, permission matrix, out-of-order duplicates), and reviewed failure and pass output. | Assisted in drafting regression tests in `test/*.test.js`, running `npm test`, and diagnosing failures (including a null-prototype comparison in `test/notes.test.js` and an overly strict index assertion in `test/indexes.test.js`). |
| Database and migration decisions | Required migrations `001`–`003` to remain unchanged, deferred indexing until query plans were inspected, set migration numbering (`004_indexes.sql`, `005_backfill_notes_content.sql`, `006_unique_submission_id.sql`), and required preservation of historical leads and non-null note content. | Ran `EXPLAIN QUERY PLAN` comparisons, verified migrations in isolated SQLite databases, and drafted the SQL migrations and backend changes. |
| Code review and corrections | Reviewed proposed solutions, diffs, and test results after each stage. Rejected an unused composite index, separated query optimization from indexing, requested the ASCII-whitespace `TRIM(X, Y)` fix in migration `006`, and directed accurate documentation of `outbox` mailer behavior and Lambda timezone assumptions. | Applied requested revisions and re-ran `npm test` after each review comment. |
| Version control and stage gating | Checked `git status` and diffs between stages, staged specific files, created one commit per completed stage (`f96d516`–`6370277`), and withheld approval for the next stage until reviewing the previous one. | Left commits uncreated so each stage could be reviewed and committed directly by the developer. |

### Stage-to-Commit Mapping

| Stage | Scope | Commit |
|---|---|---|
| Baseline | Initial Lead Desk `1.4.0` codebase | `5f0bd3d` |
| Stage 0 & 1 | Test runner script (`package.json`) and IST digest window (`server/lib/digest.js`) | `f96d516` |
| Stage 2 | Database-backed "Leads today" counter (`server/app.js`, `server/lib/digest.js`) | `6019505` |
| Stage 3 (code) | Single-query `GET /api/leads` optimization (`server/app.js`) | `56ffceb` |
| Stage 3 (indexes) | Migration `004_indexes.sql` and query-plan validation | `783dca6` |
| Stage 4 | Role/team scoping on list, detail, and note routes (`server/lib/access.js`, `server/app.js`) | `893b80c` |
| Stage 5 | Migration `005_backfill_notes_content.sql`, `COALESCE` fallback, `seed.js` dual-write | `8e15e57` |
| Stage 6 | Migration `006_unique_submission_id.sql` (incl. ASCII-whitespace trimming) and atomic `POST /api/leads` | `6370277` |

**Stage 0 note (`package.json`)**: `"test": "node --test test/"` failed on Node.js `v22.17.1` with `MODULE_NOT_FOUND` because `test/` was passed to CJS module resolution as a file entry point. Changing it to `"node --test"` fixed execution without adding dependencies. Node's default discovery also treats `test/helpers.js` as a passing empty test entry, so the 32 test cases report 33 passing entries.

---

## Incident 1 — Daily Digest Missing Late-Night Leads (`f96d516`)

### Problem & Root Cause
Leads submitted late at night were reported missing from the next morning's 9:00 AM IST digest. `runDigest()` in `server/lib/digest.js` queries `leads.created_at` (UTC ISO-8601 strings `YYYY-MM-DDTHH:mm:ss.sssZ`) between `start.toISOString()` and `end.toISOString()`, using `digestWindow(now)` to derive yesterday's IST calendar date (`ymd`) via a fixed `+5.5h` shift minus 24 hours (timezone-independent because IST has no DST).

However, `start` omitted a timezone offset while `end` included `+05:30`:

```js
// Before
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

`README.md` and the inline comment assumed the server clock is IST because Lambda runs in `ap-south-1`, whereas Lambda defaults to UTC unless `TZ` is explicitly configured (the deployed `TZ` setting was not inspected). When reproduced locally under `TZ=UTC`, `start` parsed as `${ymd}T00:00:00.000Z` (`05:30:00 IST`) instead of `<prev-day>T18:30:00.000Z` (`00:00:00 IST`). Any lead created between `00:00:00.000` and `05:29:59.999 IST` (`18:30:00.000Z`–`23:59:59.999Z` of the prior UTC day) fell outside both that day's digest and the previous day's `end` boundary. Local runs in `Asia/Calcutta` (`+05:30`) masked the bug.

### Fix & Reasoning
Both boundaries in `server/lib/digest.js` were anchored explicitly to `+05:30`, removing host-timezone dependence without adding dependencies or changing `digestWindow`'s `{ ymd, start, end }` return shape or selection query:

```js
// After (refactored into istDayWindow() in Stage 2)
const start = new Date(`${ymd}T00:00:00.000+05:30`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

### Verification
Added `test/digest.test.js`, spawning child Node processes via `execFileSync` with explicit `TZ` (more reliable on Windows than mutating `process.env.TZ` in-process):
- `digestWindow returns identical IST boundaries under TZ=UTC and TZ=Asia/Kolkata` — verifies `now = 2026-12-24T03:30:00.000Z` yields `{ keys: ['ymd', 'start', 'end'], ymd: '2026-12-23', start: '2026-12-22T18:30:00.000Z', end: '2026-12-23T18:29:59.999Z' }` in both timezones.
- `runDigest includes exact 2026-12-23 IST boundary leads under TZ=UTC` — tests 6 boundary timestamps (`2026-12-22T18:29:59.999Z` excluded; `18:30:00.000Z`, `20:30:00.000Z`, `2026-12-23T18:00:00.000Z`, `18:29:59.999Z` included; `18:30:00.000Z` excluded) and verifies 1 `outbox` row with subject `'Lead summary for 2026-12-23'` containing only those 4 leads.

**TDD results**:
- Before fix: `5 passed, 2 failed` (`start` evaluated to `'2026-12-23T00:00:00.000Z'` under `TZ=UTC`; `runDigest` returned `2 !== 4`).
- After fix: `7 passed, 0 failed`.

### Limitations
- `POST /api/internal/digest` has no authentication or per-day idempotency guard (`Dashboard.jsx` triggers it directly; left unchanged as out of scope).
- `runDigest` selects both `sales` and `accounts` leads and addresses the summary to `sales-head@leaddesk.example`.
- Inclusive `23:59:59.999+05:30` relies on millisecond precision matching SQLite's `strftime('%f')` output.

---

## Incident 2 — "Leads today" Dashboard Counter Resets (`6019505`)

### Problem & Root Cause
The dashboard counter reset unexpectedly on the live site. Read-only inspection of local `data/lead-desk.db` showed 8 leads already created on `2026-12-23` IST, yet a freshly started server reported `0`.

`createApp()` in `server/app.js` stored `leadsToday` and `counterDay = clock().toDateString()` in closure variables, incrementing them inside `POST /api/leads` and returning `leadsToday` directly from `GET /api/stats` (polled every 10 s by `web/src/Dashboard.jsx`). That caused four issues:
1. **Process-local state**: Concurrent Lambda instances do not share memory, and cold starts reset the counter to `0`.
2. **Stale rollover**: `counterDay` was checked only on `POST /api/leads`, so `GET /api/stats` returned yesterday's total after midnight until a new lead arrived.
3. **Host-local timezone**: `toDateString()` uses the process timezone (defaulting to UTC on Lambda unless `TZ` is configured; UTC rollover was reproduced locally under `TZ=UTC`), rolling over at `00:00 UTC` rather than `00:00 IST`.
4. **DB drift**: Pre-existing or seeded leads were never counted, and duplicate submissions (Incident 6) inflated the counter.

### Fix & Reasoning
In a horizontally scaled, stateless runtime, SQLite is the only shared source of truth across instances and cold starts. The in-memory variables and `POST /api/leads` increment block were removed. `istDayWindow(date = new Date())` was extracted in `server/lib/digest.js` and reused by both `digestWindow()` and `GET /api/stats` so date-boundary logic lives in one place. `createApp()` prepares the scalar query once:

```sql
SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?
```

`GET /api/stats` keeps the `{ leadsToday }` JSON shape and existing public access behavior.

### Verification
Added 6 tests in `test/stats.test.js`:
- `GET /api/stats counts leads from SQLite for the current IST day`
- `GET /api/stats respects exact IST day boundaries` (`2026-12-22T18:29:59.999Z` excluded; `18:30:00.000Z`, `2026-12-23T06:30:00.000Z`, `18:29:59.999Z` included; `18:30:00.000Z` excluded)
- `GET /api/stats matches across multiple app instances sharing one database` (two separate `openDb(tempDbPath)` connections and Express instances)
- `GET /api/stats reports existing database leads immediately after cold start`
- `GET /api/stats rolls over at midnight IST without a new lead submission` (`2 -> 1 -> 0` as injected `clock` advances)
- `GET /api/stats evaluates IST day boundaries accurately under TZ=UTC` (`{ earlyIst: 3, morningIst: 3, nextIstDay: 1 }` across a UTC date change within the same IST day)

**TDD results**:
- Before fix: `7 passed, 6 failed` (every new test returned `{ leadsToday: 0 }`).
- After fix: `13 passed, 0 failed`.

### Limitations
- `GET /api/stats` remains unauthenticated and reports the cross-team total consumed by `Dashboard.jsx`.
- `POST /api/leads` relies on SQLite's `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` rather than the injected `clock`, so time-travel tests insert explicit `created_at` values.
- Preparing `countLeadsInWindow` inside `createApp()` assumes migrations have already run (true for `server/index.js` and `test/helpers.js`).

---

## Incident 3 — Slow Leads List (`56ffceb`, `783dca6`)

### Problem & Root Cause
`GET /api/leads` became slow with a few hundred records. It fetched all visible rows from `leads`, then inside `.map()` executed one `SELECT name FROM users WHERE id = ?` per assigned lead and one `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` per lead, with no indexes on `notes(lead_id)`, `leads(created_at)`, or `leads(team, created_at)`.

Measured SQL executions per `GET /api/leads` request (including 1 `requireUser` lookup; instrumented via `db.prepare` wrapping `all`/`get`/`run`):

| Dataset | Before (N+1) | After (single query) | Est. latency at 10 ms/query* |
|---|---:|---:|---|
| 5 leads (4 assigned, 1 unassigned) | **11** | **2** | ~110 ms → ~20 ms |
| 400 leads (267 assigned, 133 unassigned) | **669** (801 worst case) | **2** | ~6,690 ms → ~20 ms |

*\*Latency estimates multiply measured query counts by the ~10 ms/query figure stated in `README.md`; production network latency was not benchmarked.*

### Fix & Reasoning
The optimization was split into two commits so the query change and schema indexes could be reviewed independently.

**1. Single SQL statement (`server/app.js`, `56ffceb`)**: Replaced the `.map()` loop with `LEFT JOIN users` and a correlated scalar subquery:

```sql
SELECT
  leads.*,
  users.name AS owner_name,
  (
    SELECT COUNT(*)
    FROM notes
    WHERE notes.lead_id = leads.id
  ) AS notes_count
FROM leads
LEFT JOIN users ON users.id = leads.owner_id
WHERE ${scope.where}
ORDER BY leads.created_at DESC
```

This keeps `SELECT leads.*` intact, avoids `GROUP BY` and the `LEFT JOIN notes` + `COUNT(*)` pitfall (which returns `1` for leads without notes), stays unambiguous with `leadScope`'s `leads.`-qualified predicates, and keeps query count constant at `2`. Pagination was intentionally omitted to preserve the API contract consumed by `LeadList.jsx`.

**2. Targeted indexes (`server/migrations/004_indexes.sql`, `783dca6`)**: Kept separate from the notes backfill migration, leaving `001`–`003` untouched:

```sql
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_team_created_at ON leads(team, created_at DESC);
```

A fourth candidate composite index on `(team, owner_id, created_at DESC)` was tested in `:memory:` and **rejected** because SQLite's planner did not select it for the member query (due to `OR leads.owner_id IS NULL`).

### Verification
- `test/leads-list.test.js`:
  - `GET /api/leads returns full fields, owner_name, notes_count, and descending order` (assigned `owner_name`, `null` when unassigned, `0`/`1`/`3` note counts, `created_at DESC`, member scoping)
  - `GET /api/leads executes a constant number of SQL queries for small and 400-lead datasets`
- `test/indexes.test.js`:
  - `004_indexes.sql creates the three expected indexes and is idempotent on re-run` (also asserts the unused `idx_leads_team_owner_created_at` does not exist; adjusted in Stage 6 so `idx_leads_submission_id` is tolerated)
  - `004_indexes.sql enables index usage in SQLite query plans`

**TDD & query-plan results**:
- Before code fix: `14 passed, 1 failed` (`Expected 2 queries for 5 leads, got 11`; standalone 400-lead run measured `669`).
- After code fix: `15 passed, 0 failed` (`queryCount === 2` for both 5 and 400 leads).
- After `004_indexes.sql`: `17 passed, 0 failed`. `EXPLAIN QUERY PLAN` (verified locally on `:memory:` SQLite `3.50.0`) transitioned from `SCAN leads` + `USE TEMP B-TREE FOR ORDER BY` + per-lead `SCAN notes` to:
  - Admin list: `SCAN leads USING INDEX idx_leads_created_at`, PK lookup on `users`, `SEARCH notes USING COVERING INDEX idx_notes_lead_id (lead_id=?)`
  - Team / member list: `SEARCH leads USING INDEX idx_leads_team_created_at (team=?)`, PK lookup on `users`, covering index search on `notes`
  - `GET /api/stats`: `SEARCH leads USING COVERING INDEX idx_leads_created_at (created_at>? AND created_at<?)`
  - Digest range query (`ORDER BY created_at`): `SEARCH leads USING INDEX idx_leads_created_at (created_at>? AND created_at<?)`

### Limitations
- `GET /api/leads` remains unpaginated and returns `leads.*` (including `message`).
- Member queries still filter `owner_id` after the `team` index scan, which is appropriate at current scale without maintaining an unused index.
- The three indexes add minor insert overhead; first-time `CREATE INDEX` runs inside `migrate()`'s transaction.

---

## Incident 4 — Sales Managers Can See Accounts-Team Leads (`893b80c`)

### Problem & Root Cause
A sales manager could see Accounts-team leads. `requireUser` handles **authentication** (resolving `x-user-id` to a `users` row or returning `401`), while `leadScope(user)` in `server/lib/access.js` is responsible for **authorization** (row-level SQL filtering: `admin` sees all leads, `manager` sees their team, `member` sees own or unassigned leads in their team).

Two authorization defects existed:
1. `server/lib/access.js` grouped `manager` with `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };`), granting both managers full cross-team access.
2. **Missing object-level authorization (IDOR)**: `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` checked only `requireUser`, never `leadScope(req.user)`. Any signed-in user could enumerate integer IDs to read any lead/notes or insert notes onto unauthorized leads.

### Fix & Reasoning
Authorization must be enforced in backend SQL rather than React UI checks, and applied consistently across list and individual-record endpoints. `leadScope()` was updated to grant `1 = 1` only to `admin` and `leads.team = ?` (`params: [user.team]`) to `manager`, leaving `member` restricted to `leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`. Both `GET /api/leads/:id` and `POST /api/leads/:id/notes` now filter with `WHERE leads.id = ? AND ${scope.where}`, returning `404 { error: 'Lead not found' }` for out-of-scope IDs to avoid disclosing whether an ID exists in another team or belongs to another user.

### Verification
Added 4 tests in `test/access.test.js` using 7 users (admin, both managers, two members per team) and 8 leads (own, other member, manager, and unassigned on each team):
- `GET /api/leads enforces role and team scoping for all user types`
- `GET /api/leads/:id enforces the same permissions and returns 404 for out-of-scope leads` (all 40 `(user, lead)` pairs)
- `POST /api/leads/:id/notes enforces the same permissions and rejects unauthorized writes` (all 40 `(user, lead)` pairs, asserting `notes` row counts do not change on `404`)
- `authenticated lead endpoints return 401 without x-user-id`

**TDD results**:
- Before fix: `18 passed, 3 failed` (sales manager listed all 8 leads instead of `[1, 2, 3, 4]`, read accounts lead `5` with `200`, and created a note on accounts lead `5` with `201`; `401` test passed).
- After fix: `21 passed, 0 failed`.

### Limitations
- Authentication relies on the spoofable `x-user-id` header by design (no login/session screen in this demo app per `README.md`).
- `GET /api/stats` and `POST /api/internal/digest` remain unauthenticated and cross-team by design of the existing app.
- `POST /api/leads/:id/notes` calls `req.body?.text?.trim()` without checking that `text` is a string.

---

## Incident 5 — Notes Appear Empty After Migration (`8e15e57`)

### Problem & Root Cause
Existing notes rendered blank after migration `003`. Read-only inspection of `data/lead-desk.db` confirmed no data loss: all `399` notes still had non-empty `body`, `0` had non-empty `content`, and `399` had `content IS NULL`.

Migration `002_notes.sql` defines `body TEXT NOT NULL`. Migration `003_notes_content.sql` added nullable `content TEXT` with an inverted `WHERE` clause:

```sql
ALTER TABLE notes ADD COLUMN content TEXT;
UPDATE notes SET content = body WHERE content IS NOT NULL;
```

Because `content` was `NULL` on every existing row, `0` rows were copied. `GET /api/leads/:id` selected `notes.content AS text`, returning `null` for legacy notes (rendered as blank `<p>` boxes in `LeadDetail.jsx`), whereas new notes worked because `POST /api/leads/:id/notes` dual-wrote both columns. `server/seed.js` also ran after `migrate(db)` and populated only `body`, recreating the same empty-`content` state on freshly seeded databases.

### Fix & Reasoning
Migration `003` could not be edited because `server/db.js` records applied filenames in `schema_migrations` and never re-runs them in production; editing historical migrations also breaks history integrity. Instead:
1. Added `server/migrations/005_backfill_notes_content.sql` (leaving `001`–`004` untouched):
   ```sql
   UPDATE notes
   SET content = body
   WHERE content IS NULL;
   ```
   Using `WHERE content IS NULL` backfills legacy notes without overwriting any post-`003` row whose `content` is already populated.
2. Changed `GET /api/leads/:id` to select `COALESCE(notes.content, notes.body) AS text` as a read-time fallback while preferring `content` when present.
3. Kept dual-writing `body` and `content` in `POST /api/leads/:id/notes` (`body` is `NOT NULL` in migration `002` and keeps rollback safe).
4. Updated `server/seed.js` to populate both `body` and `content`.

### Verification
Added 4 tests in `test/notes.test.js` using isolated `:memory:` and temporary DBs:
- `005_backfill_notes_content.sql backfills NULL content, preserves existing content, and is idempotent` (applies `001`–`002`, inserts legacy note, applies `003` confirming `content === null`, inserts post-`003` note with differing `content`, runs `migrate()`, checks backfill and non-overwrite, confirms rerun returns `[]`)
- `GET /api/leads/:id falls back to body when content is NULL and prefers content when present`
- `POST /api/leads/:id/notes dual-writes both body and content`
- `seed.js populates both body and content on newly seeded notes` (runs `server/seed.js` against a temp `DB_PATH`, verifying all `399` notes have non-empty matching `body` and `content`)

**TDD results**:
- Before fix: `21 passed, 4 failed` (`Expected 005 to run, got: 004_indexes.sql`; API fallback returned `[null, 'New content']`; seed test found `399` missing `content` values; dual-write failed only on `node:sqlite`'s null-prototype row object vs a plain object literal in `assert.deepEqual`, fixed to `{ ...row }`).
- After fix: `25 passed, 0 failed`. Zero rows deleted and zero non-null `content` values overwritten.

### Limitations
- `data/lead-desk.db` remains unmigrated locally until the next `npm run migrate` or server startup (the `COALESCE` fallback displays its `399` notes immediately in the meantime).
- Dual-writing must remain until a later release explicitly drops `notes.body`.
- `COALESCE` falls back only on `NULL`, not `''` (`POST /api/leads/:id/notes` rejects blank text with `400`).

---

## Incident 6 — Duplicate Enquiries and Thank-You Messages (`6370277`)

### Problem & Root Cause
Repeated submissions (such as double-taps on slow mobile connections) created duplicate leads and thank-you messages. `EnquiryForm.jsx` already generates a `submission_id` UUID via `crypto.randomUUID()` and reuses it until a `res.ok` response. Locally, per `README.md`, `server/lib/mailer.js` does not send real emails; it waits for a simulated delay (`delayMs = 25` ms) and writes messages to the SQLite `outbox` table.

Three defects caused duplicates:
1. `leads.submission_id` had no `UNIQUE` constraint or index.
2. `POST /api/leads` called `await mailer.send(...)` before `INSERT INTO leads`, so concurrent requests or multiple instances raced past any check and could record thank-you messages even when an insert failed.
3. Blank/whitespace `submission_id` values were not normalized to `NULL`, and `mailer.send()` received untrimmed `email` while the DB stored `email.trim()`.

### Fix & Reasoning
Check-then-insert logic in application code cannot prevent races across concurrent requests or multiple Lambda instances; the database unique index must be the atomic arbiter.

**1. Historical cleanup and partial unique index (`server/migrations/006_unique_submission_id.sql`)**: Leaving `001`–`005` untouched, the migration cleans existing data without deleting any lead rows before adding the index. Review caught that single-argument SQLite `TRIM()` strips only ordinary spaces (`' '`), not tabs or newlines, so both blank detection and trimming use `CHAR(9, 10, 11, 12, 13, 32)` (tab, LF, VT, FF, CR, space):

```sql
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND TRIM(submission_id, CHAR(9, 10, 11, 12, 13, 32)) = '';

UPDATE leads
SET submission_id = TRIM(submission_id, CHAR(9, 10, 11, 12, 13, 32))
WHERE submission_id IS NOT NULL
  AND submission_id != TRIM(submission_id, CHAR(9, 10, 11, 12, 13, 32));

UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM leads AS earlier
    WHERE earlier.submission_id = leads.submission_id
      AND (
        earlier.created_at < leads.created_at
        OR (earlier.created_at = leads.created_at AND earlier.id < leads.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads(submission_id)
WHERE submission_id IS NOT NULL;
```

The partial index preserves backward compatibility for submissions without a `submission_id` (`NULL`).

**2. Atomic insert-first handler (`server/app.js`)**: Normalizes `submission_id` (`typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null`), runs `INSERT INTO leads ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`, and checks `result.changes`:
- `changes === 0` (duplicate): queries `SELECT id FROM leads WHERE submission_id = ?`, skips `mailer.send()`, and returns `200 { id }` (treated as success by `EnquiryForm.jsx`, clearing the form and rotating `submissionId`, whereas `409` would display an error).
- `changes === 1` (new lead): calls `await mailer.send(...)` with `to: email.trim()` and returns `201 { id }`.

### Verification
Added 8 tests in `test/idempotency.test.js`:
- `sequential duplicate submission_id returns 201 then 200 with one lead and one email` (also verifies trimmed `submission_id` and `outbox.to_addr`)
- `concurrent duplicate submissions create only one lead and one thank-you email` (5 parallel POSTs via `Promise.all`, `delayMs: 25` → `[200, 200, 200, 200, 201]`, 1 lead, 1 `outbox` row)
- `multiple app instances sharing one SQLite database deduplicate the same submission_id` (2 `openDb(tempDbPath)` connections and apps → `[200, 201]`, identical `id`, 1 lead, 1 `outbox` row)
- `different submission_ids create separate leads and emails`
- `missing, null, empty, and whitespace-only submission_ids are stored as NULL and remain distinct`
- `006_unique_submission_id.sql cleans existing duplicates without deleting leads and creates unique index` (includes `' \t\n\v\f\r '` blank fixture, `'\t\n dup-trim \r\n'` trimmed duplicate fixture, out-of-order `created_at` duplicate group, all `9` rows preserved, future duplicate insert rejected, rerun returns `[]`)
- `POST /api/leads inserts lead before calling mailer and skips mailer on duplicate` (verifies `leads` count is `1` inside spy `send()`, called once)
- `duplicate submission_id does not increment Leads today counter`

**TDD results**:
- Before fix: `26 passed, 7 failed` in `test/idempotency.test.js` (only `different submission_ids` passed).
- After initial fix: `32 passed, 1 failed` (all 8 new tests passed; `test/indexes.test.js` asserted an exact global `idx_%` list excluding `idx_leads_submission_id` and was updated).
- After `test/indexes.test.js` update and ASCII-whitespace `TRIM(X, Y)` correction: `33 passed, 0 failed`.

### Limitations
- **Insert and `outbox` write are not atomic**: `server/lib/mailer.js` writes to the SQLite `outbox` table locally after a simulated delay (and represents an external provider in production). Because `POST /api/leads` inserts the lead before calling `await mailer.send(...)`, if `mailer.send()` throws after the insert succeeds, the lead stays saved in `leads` without a corresponding `outbox` row. Retrying with the same `submission_id` returns `200 { id }` without duplicating the lead or automatically retrying the missing message. Guaranteeing delivery would require a persistent pending-email state/worker outside this minimal fix.
- **Production SQLite version**: Verified locally on SQLite `3.50.0`. `README.md` does not state the hosted SQLite version; confirm it is `>= 3.24.0` for `ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING` (`>= 3.8.0` for partial indexes).
- **Unicode whitespace**: Migration `006` trims ASCII whitespace (`CHAR(9, 10, 11, 12, 13, 32)`), not all Unicode whitespace characters.
- **Client double-tap UX**: `EnquiryForm.jsx` keeps `Send` enabled while in flight (server-side integrity is unaffected).
- **External delete race**: If a row were deleted externally between `ON CONFLICT DO NOTHING` and `SELECT id`, `existing` would be `undefined` (no delete endpoint exists in Lead Desk).

---

## Final Validation Summary

Validated against commit `6370277` (no implementation code modified during documentation):

- **`npm test`**: exited `0` — **`33 passed, 0 failed`** (`4254.9 ms`).
- **`npm run build`**: exited `0` — Vite `v7.3.8`, `34 modules transformed`, built in `939 ms` (`dist/index.html`, `dist/assets/index-D4rhnZkk.css`, `dist/assets/index-D72g-ohm.js`).
- **`git diff --check`**: exited `0`.
- **Unchanged originals**: `git diff 5f0bd3d -- server/migrations/001_init.sql server/migrations/002_notes.sql server/migrations/003_notes_content.sql` and `git diff 5f0bd3d -- web/` are both empty.
- **Dependencies**: `package.json` dependencies are unchanged (only `scripts.test` changed to `"node --test"`).
- **Local database**: `data/lead-desk.db` was not modified; `004`–`006` will apply locally on the next `npm run migrate` or server startup.
