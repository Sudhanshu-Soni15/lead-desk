import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(TEST_DIR, '..');
const MIGRATIONS_DIR = resolve(ROOT_DIR, 'server/migrations');
const SEED_SCRIPT = resolve(ROOT_DIR, 'server/seed.js');

function applyMigrationFile(db, filename) {
  db.exec(readFileSync(join(MIGRATIONS_DIR, filename), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
    filename,
    new Date().toISOString(),
  );
}

test('005_backfill_notes_content.sql backfills NULL content, preserves existing content, and is idempotent', () => {
  const db = openDb(':memory:');
  try {
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    applyMigrationFile(db, '001_init.sql');
    applyMigrationFile(db, '002_notes.sql');

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db
        .prepare("INSERT INTO leads (name, email, message, team) VALUES ('Lead', 'l@test.example', 'Hi', 'sales')")
        .run().lastInsertRowid,
    );
    const legacyId = Number(
      db
        .prepare("INSERT INTO notes (lead_id, author_id, body) VALUES (?, 1, 'Legacy note text')")
        .run(leadId).lastInsertRowid,
    );

    // Simulate production state immediately after 003_notes_content.sql ran.
    applyMigrationFile(db, '003_notes_content.sql');
    const after003 = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(legacyId);
    assert.equal(after003.body, 'Legacy note text');
    assert.equal(after003.content, null);

    // Insert a post-003 note whose content differs from body.
    const existingId = Number(
      db
        .prepare(
          "INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, 'Original body', 'Updated formatted content')",
        )
        .run(leadId).lastInsertRowid,
    );

    // Apply remaining pending migrations (004 and 005).
    const ran = migrate(db);
    assert.ok(ran.includes('005_backfill_notes_content.sql'), `Expected 005 to run, got: ${ran.join(', ')}`);

    const legacyAfter = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(legacyId);
    assert.equal(legacyAfter.body, 'Legacy note text');
    assert.equal(legacyAfter.content, 'Legacy note text');

    const existingAfter = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(existingId);
    assert.equal(existingAfter.body, 'Original body');
    assert.equal(existingAfter.content, 'Updated formatted content');

    // Re-running migrations is a no-op and leaves data intact.
    assert.deepEqual(migrate(db), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 2);
    assert.equal(db.prepare('SELECT content FROM notes WHERE id = ?').get(legacyId).content, 'Legacy note text');
    assert.equal(
      db.prepare('SELECT content FROM notes WHERE id = ?').get(existingId).content,
      'Updated formatted content',
    );
  } finally {
    db.close();
  }
});

test('GET /api/leads/:id falls back to body when content is NULL and prefers content when present', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db
      .prepare("INSERT INTO leads (name, email, message, team) VALUES ('Lead', 'l@test.example', 'Hi', 'sales')")
      .run().lastInsertRowid,
  );
  db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, 1, ?, ?, ?)',
  ).run(leadId, 'Fallback legacy text', null, '2026-12-23T01:00:00.000Z');
  db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, 1, ?, ?, ?)',
  ).run(leadId, 'Old body', 'New content', '2026-12-23T02:00:00.000Z');

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolveListen) => {
    const s = app.listen(0, () => resolveListen(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(
      body.notes.map((n) => n.text),
      ['Fallback legacy text', 'New content'],
    );
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
  }
});

test('POST /api/leads/:id/notes dual-writes both body and content', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      t.db
        .prepare("INSERT INTO leads (name, email, message, team) VALUES ('Lead', 'l@test.example', 'Hi', 'sales')")
        .run().lastInsertRowid,
    );

    const res = await t.request(`/api/leads/${leadId}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Fresh follow-up' },
    });
    assert.equal(res.status, 201);

    const row = t.db.prepare('SELECT body, content FROM notes WHERE id = ?').get(res.body.id);
    assert.deepEqual({ ...row }, { body: 'Fresh follow-up', content: 'Fresh follow-up' });
  } finally {
    await t.close();
  }
});

test('seed.js populates both body and content on newly seeded notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-seed-'));
  const dbPath = join(dir, 'seed.db');
  try {
    execFileSync(process.execPath, [SEED_SCRIPT], {
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });

    const db = openDb(dbPath);
    try {
      const stats = db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN body IS NULL OR body = '' THEN 1 ELSE 0 END) AS missing_body,
             SUM(CASE WHEN content IS NULL OR content = '' THEN 1 ELSE 0 END) AS missing_content,
             SUM(CASE WHEN content != body THEN 1 ELSE 0 END) AS mismatched
           FROM notes`,
        )
        .get();
      assert.equal(stats.total, 399);
      assert.equal(stats.missing_body, 0);
      assert.equal(stats.missing_content, 0);
      assert.equal(stats.mismatched, 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
