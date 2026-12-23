import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { openDb, migrate } from '../server/db.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

function createInstrumentedServer() {
  const db = openDb(':memory:');
  migrate(db);

  let queryCount = 0;
  let prepareCount = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    prepareCount += 1;
    const stmt = origPrepare(sql);
    for (const method of ['all', 'get', 'run']) {
      const orig = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        queryCount += 1;
        return orig(...args);
      };
    }
    return stmt;
  };

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  return {
    db,
    resetCounts() {
      queryCount = 0;
      prepareCount = 0;
    },
    getCounts() {
      return { queryCount, prepareCount };
    },
    async start() {
      const server = await new Promise((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      return {
        async request(path, { userId } = {}) {
          const res = await fetch(base + path, {
            headers: userId ? { 'x-user-id': String(userId) } : {},
          });
          return { status: res.status, body: await res.json().catch(() => null) };
        },
        close: () => new Promise((r) => server.close(r)),
      };
    },
  };
}

function seedUsers(db) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'accounts' });
}

test('GET /api/leads returns full fields, owner_name, notes_count, and descending order', async () => {
  const ctx = createInstrumentedServer();
  const server = await ctx.start();
  try {
    seedUsers(ctx.db);
    const insertLead = ctx.db.prepare(
      `INSERT INTO leads (name, email, phone, message, source, team, owner_id, submission_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertNote = ctx.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    const oldest = Number(
      insertLead.run(
        'Oldest Lead',
        'oldest@test.example',
        '9000000001',
        'First enquiry',
        'website',
        'sales',
        2,
        'sub-1',
        '2026-12-20T10:00:00.000Z',
      ).lastInsertRowid,
    );
    const middle = Number(
      insertLead.run(
        'Middle Lead',
        'middle@test.example',
        null,
        'Second enquiry',
        'website',
        'sales',
        null,
        null,
        '2026-12-21T10:00:00.000Z',
      ).lastInsertRowid,
    );
    const newest = Number(
      insertLead.run(
        'Newest Lead',
        'newest@test.example',
        '9000000003',
        'Third enquiry',
        'website',
        'accounts',
        5,
        'sub-3',
        '2026-12-22T10:00:00.000Z',
      ).lastInsertRowid,
    );

    insertNote.run(oldest, 2, 'Note 1', 'Note 1', '2026-12-20T11:00:00.000Z');
    insertNote.run(newest, 5, 'Note A', 'Note A', '2026-12-22T11:00:00.000Z');
    insertNote.run(newest, 3, 'Note B', 'Note B', '2026-12-22T12:00:00.000Z');
    insertNote.run(newest, 5, 'Note C', 'Note C', '2026-12-22T13:00:00.000Z');

    const res = await server.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((r) => r.id),
      [newest, middle, oldest],
    );

    assert.deepEqual(res.body[0], {
      id: newest,
      name: 'Newest Lead',
      email: 'newest@test.example',
      phone: '9000000003',
      message: 'Third enquiry',
      source: 'website',
      team: 'accounts',
      owner_id: 5,
      submission_id: 'sub-3',
      created_at: '2026-12-22T10:00:00.000Z',
      owner_name: 'User 5',
      notes_count: 3,
    });
    assert.deepEqual(res.body[1], {
      id: middle,
      name: 'Middle Lead',
      email: 'middle@test.example',
      phone: null,
      message: 'Second enquiry',
      source: 'website',
      team: 'sales',
      owner_id: null,
      submission_id: null,
      created_at: '2026-12-21T10:00:00.000Z',
      owner_name: null,
      notes_count: 0,
    });
    assert.deepEqual(res.body[2], {
      id: oldest,
      name: 'Oldest Lead',
      email: 'oldest@test.example',
      phone: '9000000001',
      message: 'First enquiry',
      source: 'website',
      team: 'sales',
      owner_id: 2,
      submission_id: 'sub-1',
      created_at: '2026-12-20T10:00:00.000Z',
      owner_name: 'User 2',
      notes_count: 1,
    });

    // Member scoping still works cleanly with joined tables.
    const memberRes = await server.request('/api/leads', { userId: 4 });
    assert.equal(memberRes.status, 200);
    assert.deepEqual(
      memberRes.body.map((r) => r.id),
      [middle],
    );
  } finally {
    await server.close();
    ctx.db.close();
  }
});

test('GET /api/leads executes a constant number of SQL queries for small and 400-lead datasets', async () => {
  async function measure(leadCount) {
    const ctx = createInstrumentedServer();
    const server = await ctx.start();
    try {
      seedUsers(ctx.db);
      const insertLead = ctx.db.prepare(
        'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertNote = ctx.db.prepare(
        'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
      );
      const baseMs = Date.parse('2026-12-23T06:00:00.000Z');
      for (let i = 0; i < leadCount; i++) {
        const team = i % 3 === 0 ? 'accounts' : 'sales';
        const owners = team === 'sales' ? [2, 4, null] : [3, 5, null];
        const createdAt = new Date(baseMs - i * 60_000).toISOString();
        const leadId = insertLead.run(
          `Lead ${i}`,
          `lead${i}@test.example`,
          'Hello',
          team,
          owners[i % owners.length],
          createdAt,
        ).lastInsertRowid;
        for (let n = 0; n < i % 3; n++) {
          insertNote.run(leadId, team === 'sales' ? 2 : 3, `Note ${n}`, `Note ${n}`, createdAt);
        }
      }

      ctx.resetCounts();
      const res = await server.request('/api/leads', { userId: 1 });
      const counts = ctx.getCounts();
      assert.equal(res.status, 200);
      assert.equal(res.body.length, leadCount);
      return counts;
    } finally {
      await server.close();
      ctx.db.close();
    }
  }

  const small = await measure(5);
  const large = await measure(400);

  // 1 query for requireUser + 1 query for the leads list = 2 total regardless of dataset size.
  assert.equal(small.queryCount, 2, `Expected 2 queries for 5 leads, got ${small.queryCount}`);
  assert.equal(large.queryCount, 2, `Expected 2 queries for 400 leads, got ${large.queryCount}`);
  assert.equal(large.queryCount, small.queryCount);
});
