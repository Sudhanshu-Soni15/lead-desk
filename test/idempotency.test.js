import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer } from './helpers.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(TEST_DIR, '..');
const MIGRATIONS_DIR = resolve(ROOT_DIR, 'server/migrations');

function applyMigrationFile(db, filename) {
  db.exec(readFileSync(join(MIGRATIONS_DIR, filename), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
    filename,
    new Date().toISOString(),
  );
}

async function startAppOnDb(db, { delayMs = 25, mailer } = {}) {
  const app = createApp({ db, mailer: mailer ?? createMailer(db, { delayMs }) });
  const server = await new Promise((resolveListen) => {
    const s = app.listen(0, () => resolveListen(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { method = 'GET', body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  return { request, close: () => new Promise((r) => server.close(r)) };
}

test('sequential duplicate submission_id returns 201 then 200 with one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Priya',
        email: '  priya@test.example  ',
        message: 'Need a quote',
        submission_id: '  sub-seq-1  ',
      },
    });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Priya',
        email: 'priya@test.example',
        message: 'Need a quote',
        submission_id: 'sub-seq-1',
      },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.equal(t.db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(first.body.id).submission_id, 'sub-seq-1');
    assert.equal(t.db.prepare('SELECT to_addr FROM outbox').get().to_addr, 'priya@test.example');
  } finally {
    await t.close();
  }
});

test('concurrent duplicate submissions create only one lead and one thank-you email', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const server = await startAppOnDb(db, { delayMs: 25 });
  try {
    const payload = {
      name: 'Rohan',
      email: 'rohan@test.example',
      message: 'Slow mobile network tap',
      submission_id: 'sub-concurrent-1',
    };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => server.request('/api/leads', { method: 'POST', body: payload })),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 200, 200, 200, 201]);

    const ids = new Set(responses.map((r) => r.body.id));
    assert.equal(ids.size, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await server.close();
    db.close();
  }
});

test('multiple app instances sharing one SQLite database deduplicate the same submission_id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-idem-'));
  const dbPath = join(dir, 'shared.db');
  const dbA = openDb(dbPath);
  const dbB = openDb(dbPath);
  migrate(dbA);
  const appA = await startAppOnDb(dbA, { delayMs: 25 });
  const appB = await startAppOnDb(dbB, { delayMs: 25 });
  try {
    const payload = {
      name: 'Meera',
      email: 'meera@test.example',
      message: 'Cross-instance retry',
      submission_id: 'sub-cross-1',
    };
    const [resA, resB] = await Promise.all([
      appA.request('/api/leads', { method: 'POST', body: payload }),
      appB.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    assert.deepEqual([resA.status, resB.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(resA.body.id, resB.body.id);
    assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await appA.close();
    await appB.close();
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('different submission_ids create separate leads and emails', async () => {
  const t = await startTestServer();
  try {
    const r1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'a@test.example', message: 'First', submission_id: 'sub-diff-1' },
    });
    const r2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'a@test.example', message: 'Second', submission_id: 'sub-diff-2' },
    });

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.notEqual(r1.body.id, r2.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('missing, null, empty, and whitespace-only submission_ids are stored as NULL and remain distinct', async () => {
  const t = await startTestServer();
  try {
    const r1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Missing', email: 'm@test.example', message: 'One' },
    });
    const r2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Null', email: 'n@test.example', message: 'Two', submission_id: null },
    });
    const r3 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Empty', email: 'e@test.example', message: 'Three', submission_id: '' },
    });
    const r4 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Spaces', email: 's@test.example', message: 'Four', submission_id: '   ' },
    });

    for (const r of [r1, r2, r3, r4]) assert.equal(r.status, 201);
    assert.equal(new Set([r1.body.id, r2.body.id, r3.body.id, r4.body.id]).size, 4);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL').get().n, 4);
  } finally {
    await t.close();
  }
});

test('006_unique_submission_id.sql cleans existing duplicates without deleting leads and creates unique index', () => {
  const db = openDb(':memory:');
  try {
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const file of [
      '001_init.sql',
      '002_notes.sql',
      '003_notes_content.sql',
      '004_indexes.sql',
      '005_backfill_notes_content.sql',
    ]) {
      applyMigrationFile(db, file);
    }

    const insert = db.prepare(
      'INSERT INTO leads (name, email, message, team, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const blankEmpty = Number(insert.run('Empty', 'e@t.ex', 'm1', 'sales', '', '2026-12-20T01:00:00.000Z').lastInsertRowid);
    const blankSpaces = Number(insert.run('Spaces', 's@t.ex', 'm2', 'sales', '   ', '2026-12-20T02:00:00.000Z').lastInsertRowid);
    const blankAsciiWs = Number(
      insert.run('AsciiWs', 'aw@t.ex', 'm2b', 'sales', ' \t\n\v\f\r ', '2026-12-20T02:30:00.000Z').lastInsertRowid,
    );
    const dupLaterInsertedButEarlierTs = Number(
      insert.run('DupEarlyIdLateTs', 'd1@t.ex', 'm3', 'sales', 'dup-1', '2026-12-20T05:00:00.000Z').lastInsertRowid,
    );
    const dupCanonical = Number(
      insert.run('DupCanonical', 'd2@t.ex', 'm4', 'sales', 'dup-1', '2026-12-20T04:00:00.000Z').lastInsertRowid,
    );
    const dupThird = Number(
      insert.run('DupThird', 'd3@t.ex', 'm5', 'accounts', 'dup-1', '2026-12-20T06:00:00.000Z').lastInsertRowid,
    );
    const trimCanonical = Number(
      insert.run('TrimCanonical', 't1@t.ex', 'm6', 'sales', '\t\n dup-trim \r\n', '2026-12-20T07:00:00.000Z').lastInsertRowid,
    );
    const trimDup = Number(
      insert.run('TrimDup', 't2@t.ex', 'm7', 'sales', 'dup-trim', '2026-12-20T08:00:00.000Z').lastInsertRowid,
    );
    const uniqueLead = Number(
      insert.run('Unique', 'u@t.ex', 'm8', 'sales', 'uniq-1', '2026-12-20T09:00:00.000Z').lastInsertRowid,
    );

    const ran = migrate(db);
    assert.deepEqual(ran, ['006_unique_submission_id.sql']);

    // All historical leads are preserved.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 9);

    const byId = (id) => db.prepare('SELECT name, email, message, team, submission_id FROM leads WHERE id = ?').get(id);
    assert.equal(byId(blankEmpty).submission_id, null);
    assert.equal(byId(blankSpaces).submission_id, null);
    assert.equal(byId(blankAsciiWs).submission_id, null);
    assert.equal(byId(blankAsciiWs).name, 'AsciiWs');
    assert.equal(byId(dupCanonical).submission_id, 'dup-1');
    assert.equal(byId(dupLaterInsertedButEarlierTs).submission_id, null);
    assert.equal(byId(dupLaterInsertedButEarlierTs).name, 'DupEarlyIdLateTs');
    assert.equal(byId(dupThird).submission_id, null);
    assert.equal(byId(dupThird).team, 'accounts');
    assert.equal(byId(trimCanonical).submission_id, 'dup-trim');
    assert.equal(byId(trimDup).submission_id, null);
    assert.equal(byId(uniqueLead).submission_id, 'uniq-1');

    const idx = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_leads_submission_id'")
      .get();
    assert.ok(idx, 'idx_leads_submission_id should exist');
    assert.match(idx.sql, /UNIQUE INDEX/i);
    assert.match(idx.sql, /WHERE submission_id IS NOT NULL/i);

    assert.throws(() => {
      insert.run('Blocked', 'b@t.ex', 'm9', 'sales', 'dup-1', '2026-12-20T10:00:00.000Z');
    });

    // Migration rerun is a no-op.
    assert.deepEqual(migrate(db), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 9);
  } finally {
    db.close();
  }
});

test('POST /api/leads inserts lead before calling mailer and skips mailer on duplicate', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const events = [];
  const spyMailer = {
    async send(msg) {
      const countAtSend = db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
      events.push({ to: msg.to, countAtSend });
    },
  };
  const server = await startAppOnDb(db, { mailer: spyMailer });
  try {
    const payload = {
      name: 'Order Check',
      email: 'order@test.example',
      message: 'Verify ordering',
      submission_id: 'sub-order-1',
    };
    const r1 = await server.request('/api/leads', { method: 'POST', body: payload });
    const r2 = await server.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.id, r1.body.id);
    assert.deepEqual(events, [{ to: 'order@test.example', countAtSend: 1 }]);
  } finally {
    await server.close();
    db.close();
  }
});

test('duplicate submission_id does not increment Leads today counter', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Stats Check',
      email: 'stats@test.example',
      message: 'Verify counter',
      submission_id: 'sub-stats-1',
    };
    const r1 = await t.request('/api/leads', { method: 'POST', body: payload });
    const stats1 = await t.request('/api/stats');
    const r2 = await t.request('/api/leads', { method: 'POST', body: payload });
    const stats2 = await t.request('/api/stats');

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 200);
    assert.deepEqual(stats1.body, { leadsToday: 1 });
    assert.deepEqual(stats2.body, { leadsToday: 1 });
  } finally {
    await t.close();
  }
});
