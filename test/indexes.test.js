import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';

test('004_indexes.sql creates the three expected indexes and is idempotent on re-run', () => {
  const db = openDb(':memory:');
  try {
    const firstRun = migrate(db);
    assert.ok(firstRun.includes('004_indexes.sql'));

    const migrations = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name);
    assert.ok(migrations.includes('004_indexes.sql'));

    const expectedIndexes = ['idx_leads_created_at', 'idx_leads_team_created_at', 'idx_notes_lead_id'];
    const actualIndexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    for (const name of expectedIndexes) {
      assert.ok(actualIndexes.includes(name), `Expected index ${name} to exist`);
    }
    assert.ok(!actualIndexes.includes('idx_leads_team_owner_created_at'));

    const secondRun = migrate(db);
    assert.deepEqual(secondRun, []);

    const indexesAfterRerun = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    assert.deepEqual(indexesAfterRerun, actualIndexes);
  } finally {
    db.close();
  }
});

test('004_indexes.sql enables index usage in SQLite query plans', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);

    const plan = (sql, ...params) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((r) => r.detail)
        .join(' | ');

    const adminPlan = plan(
      `SELECT leads.*, users.name AS owner_name,
              (SELECT COUNT(*) FROM notes WHERE notes.lead_id = leads.id) AS notes_count
       FROM leads
       LEFT JOIN users ON users.id = leads.owner_id
       WHERE 1 = 1
       ORDER BY leads.created_at DESC`,
    );
    assert.match(adminPlan, /USING INDEX idx_leads_created_at/);
    assert.match(adminPlan, /USING COVERING INDEX idx_notes_lead_id/);
    assert.doesNotMatch(adminPlan, /USE TEMP B-TREE FOR ORDER BY/);

    const teamPlan = plan(
      `SELECT leads.*, users.name AS owner_name,
              (SELECT COUNT(*) FROM notes WHERE notes.lead_id = leads.id) AS notes_count
       FROM leads
       LEFT JOIN users ON users.id = leads.owner_id
       WHERE leads.team = ?
       ORDER BY leads.created_at DESC`,
      'sales',
    );
    assert.match(teamPlan, /USING INDEX idx_leads_team_created_at/);
    assert.match(teamPlan, /USING COVERING INDEX idx_notes_lead_id/);
    assert.doesNotMatch(teamPlan, /USE TEMP B-TREE FOR ORDER BY/);

    const statsPlan = plan(
      'SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?',
      '2026-12-22T18:30:00.000Z',
      '2026-12-23T18:29:59.999Z',
    );
    assert.match(statsPlan, /USING COVERING INDEX idx_leads_created_at/);

    const digestPlan = plan(
      'SELECT id, name, email, team, created_at FROM leads WHERE created_at >= ? AND created_at <= ? ORDER BY created_at',
      '2026-12-22T18:30:00.000Z',
      '2026-12-23T18:29:59.999Z',
    );
    assert.match(digestPlan, /USING INDEX idx_leads_created_at/);
  } finally {
    db.close();
  }
});
