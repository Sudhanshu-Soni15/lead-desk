import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer } from './helpers.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(TEST_DIR, '..');
const DB_URL = pathToFileURL(resolve(ROOT_DIR, 'server/db.js')).href;
const APP_URL = pathToFileURL(resolve(ROOT_DIR, 'server/app.js')).href;
const MAILER_URL = pathToFileURL(resolve(ROOT_DIR, 'server/lib/mailer.js')).href;

function insertLead(db, name, createdAt) {
  db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(name, `${name}@test.example`, 'Hello', 'sales', createdAt);
}

async function listenApp({ db, clock }) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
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

test('GET /api/stats counts leads from SQLite for the current IST day', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-12-23T09:00:00.000+05:30') });
  try {
    insertLead(t.db, 'y1', '2026-12-22T10:00:00.000Z');
    insertLead(t.db, 'y2', '2026-12-22T18:00:00.000Z');
    insertLead(t.db, 't1', '2026-12-22T19:00:00.000Z');
    insertLead(t.db, 't2', '2026-12-23T03:00:00.000Z');
    insertLead(t.db, 't3', '2026-12-23T15:00:00.000Z');

    const res = await t.request('/api/stats');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { leadsToday: 3 });
  } finally {
    await t.close();
  }
});

test('GET /api/stats respects exact IST day boundaries', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-12-23T03:30:00.000Z') });
  try {
    insertLead(t.db, 'before-start', '2026-12-22T18:29:59.999Z');
    insertLead(t.db, 'at-start', '2026-12-22T18:30:00.000Z');
    insertLead(t.db, 'midday', '2026-12-23T06:30:00.000Z');
    insertLead(t.db, 'at-end', '2026-12-23T18:29:59.999Z');
    insertLead(t.db, 'after-end', '2026-12-23T18:30:00.000Z');

    const res = await t.request('/api/stats');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { leadsToday: 3 });
  } finally {
    await t.close();
  }
});

test('GET /api/stats matches across multiple app instances sharing one database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-stats-'));
  const dbPath = join(dir, 'shared.db');
  const dbA = openDb(dbPath);
  const dbB = openDb(dbPath);
  migrate(dbA);
  const appA = await listenApp({ db: dbA });
  const appB = await listenApp({ db: dbB });
  try {
    const create1 = await appA.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@test.example', message: 'Hi' },
    });
    const create2 = await appA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Two', email: 'two@test.example', message: 'Hi' },
    });
    assert.equal(create1.status, 201);
    assert.equal(create2.status, 201);

    const statsA = await appA.request('/api/stats');
    const statsB = await appB.request('/api/stats');
    assert.equal(statsA.status, 200);
    assert.equal(statsB.status, 200);
    assert.deepEqual(statsA.body, { leadsToday: 2 });
    assert.deepEqual(statsB.body, { leadsToday: 2 });

    const create3 = await appB.request('/api/leads', {
      method: 'POST',
      body: { name: 'Three', email: 'three@test.example', message: 'Hi' },
    });
    assert.equal(create3.status, 201);
    assert.deepEqual((await appA.request('/api/stats')).body, { leadsToday: 3 });
    assert.deepEqual((await appB.request('/api/stats')).body, { leadsToday: 3 });
  } finally {
    await appA.close();
    await appB.close();
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/stats reports existing database leads immediately after cold start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-cold-'));
  const dbPath = join(dir, 'cold.db');
  const seedDb = openDb(dbPath);
  migrate(seedDb);
  insertLead(seedDb, 'prev', '2026-12-22T18:29:59.999Z');
  insertLead(seedDb, 'today1', '2026-12-22T18:30:00.000Z');
  insertLead(seedDb, 'today2', '2026-12-23T05:00:00.000Z');
  seedDb.close();

  const freshDb = openDb(dbPath);
  const freshApp = await listenApp({ db: freshDb, clock: () => new Date('2026-12-23T09:00:00.000+05:30') });
  try {
    const res = await freshApp.request('/api/stats');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { leadsToday: 2 });
  } finally {
    await freshApp.close();
    freshDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/stats rolls over at midnight IST without a new lead submission', async () => {
  let now = new Date('2026-12-23T18:29:59.999Z'); // 2026-12-23 23:59:59.999 IST
  const t = await startTestServer({ clock: () => now });
  try {
    insertLead(t.db, 'dec23-a', '2026-12-22T18:30:00.000Z');
    insertLead(t.db, 'dec23-b', '2026-12-23T10:00:00.000Z');
    insertLead(t.db, 'dec24-a', '2026-12-23T18:30:00.000Z');

    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 2 });

    now = new Date('2026-12-23T18:30:00.000Z'); // 2026-12-24 00:00:00.000 IST
    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 1 });

    now = new Date('2026-12-24T18:30:00.000Z'); // 2026-12-25 00:00:00.000 IST
    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 0 });
  } finally {
    await t.close();
  }
});

test('GET /api/stats evaluates IST day boundaries accurately under TZ=UTC', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { openDb, migrate } from ${JSON.stringify(DB_URL)};
        import { createApp } from ${JSON.stringify(APP_URL)};
        import { createMailer } from ${JSON.stringify(MAILER_URL)};

        const db = openDb(':memory:');
        migrate(db);
        const insert = db.prepare(
          'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
        );
        for (const [name, ts] of [
          ['before-start', '2026-12-22T18:29:59.999Z'],
          ['at-start', '2026-12-22T18:30:00.000Z'],
          ['midday', '2026-12-23T06:30:00.000Z'],
          ['at-end', '2026-12-23T18:29:59.999Z'],
          ['after-end', '2026-12-23T18:30:00.000Z'],
        ]) {
          insert.run(name, name + '@test.example', 'Hello', 'sales', ts);
        }

        let now = new Date('2026-12-22T20:00:00.000Z'); // 2026-12-23 01:30 IST (prev UTC day)
        const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now });
        const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
        const url = 'http://127.0.0.1:' + server.address().port + '/api/stats';

        const earlyIst = await (await fetch(url)).json();
        now = new Date('2026-12-23T03:30:00.000Z'); // 2026-12-23 09:00 IST (same IST day, next UTC day)
        const morningIst = await (await fetch(url)).json();
        now = new Date('2026-12-23T18:30:00.000Z'); // 2026-12-24 00:00 IST
        const nextIstDay = await (await fetch(url)).json();

        await new Promise((r) => server.close(r));
        db.close();
        console.log(JSON.stringify({ earlyIst, morningIst, nextIstDay }));
      `,
    ],
    {
      env: { ...process.env, TZ: 'UTC' },
      encoding: 'utf8',
    },
  );

  assert.deepEqual(JSON.parse(output.trim()), {
    earlyIst: { leadsToday: 3 },
    morningIst: { leadsToday: 3 },
    nextIstDay: { leadsToday: 1 },
  });
});
