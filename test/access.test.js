import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function seedFixture(db) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'accounts' });
  addUser(db, { id: 6, role: 'member', team: 'sales' });
  addUser(db, { id: 7, role: 'member', team: 'accounts' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const lead = (name, team, ownerId) =>
    Number(insertLead.run(name, `${name}@test.example`, `Message for ${name}`, team, ownerId).lastInsertRowid);

  const leads = {
    salesMine: lead('sales-mine', 'sales', 4),
    salesOtherMember: lead('sales-other-member', 'sales', 6),
    salesManager: lead('sales-manager', 'sales', 2),
    salesUnassigned: lead('sales-unassigned', 'sales', null),
    accountsMine: lead('accounts-mine', 'accounts', 5),
    accountsOtherMember: lead('accounts-other-member', 'accounts', 7),
    accountsManager: lead('accounts-manager', 'accounts', 3),
    accountsUnassigned: lead('accounts-unassigned', 'accounts', null),
  };

  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    leads.salesMine,
    4,
    'Initial sales note',
    'Initial sales note',
  );
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    leads.accountsUnassigned,
    3,
    'Initial accounts note',
    'Initial accounts note',
  );

  const allIds = Object.values(leads).sort((a, b) => a - b);
  const salesIds = [leads.salesMine, leads.salesOtherMember, leads.salesManager, leads.salesUnassigned].sort(
    (a, b) => a - b,
  );
  const accountsIds = [
    leads.accountsMine,
    leads.accountsOtherMember,
    leads.accountsManager,
    leads.accountsUnassigned,
  ].sort((a, b) => a - b);

  const permissions = [
    { label: 'admin', userId: 1, allowed: allIds },
    { label: 'sales manager', userId: 2, allowed: salesIds },
    { label: 'accounts manager', userId: 3, allowed: accountsIds },
    {
      label: 'sales member',
      userId: 4,
      allowed: [leads.salesMine, leads.salesUnassigned].sort((a, b) => a - b),
    },
    {
      label: 'accounts member',
      userId: 5,
      allowed: [leads.accountsMine, leads.accountsUnassigned].sort((a, b) => a - b),
    },
  ];

  return { leads, allIds, permissions };
}

test('GET /api/leads enforces role and team scoping for all user types', async () => {
  const t = await startTestServer();
  try {
    const { permissions } = seedFixture(t.db);
    for (const { label, userId, allowed } of permissions) {
      const res = await t.request('/api/leads', { userId });
      assert.equal(res.status, 200, `${label} list status`);
      const actualIds = res.body.map((r) => r.id).sort((a, b) => a - b);
      assert.deepEqual(actualIds, allowed, `${label} visible leads`);
    }
  } finally {
    await t.close();
  }
});

test('GET /api/leads/:id enforces the same permissions and returns 404 for out-of-scope leads', async () => {
  const t = await startTestServer();
  try {
    const { leads, allIds, permissions } = seedFixture(t.db);
    for (const { label, userId, allowed } of permissions) {
      const allowedSet = new Set(allowed);
      for (const leadId of allIds) {
        const res = await t.request(`/api/leads/${leadId}`, { userId });
        if (allowedSet.has(leadId)) {
          assert.equal(res.status, 200, `${label} should read lead ${leadId}`);
          assert.equal(res.body.id, leadId);
          assert.ok(Array.isArray(res.body.notes));
          if (leadId === leads.salesMine) {
            assert.equal(res.body.notes.length, 1);
            assert.equal(res.body.notes[0].text, 'Initial sales note');
          }
        } else {
          assert.equal(res.status, 404, `${label} must not read lead ${leadId}`);
          assert.deepEqual(res.body, { error: 'Lead not found' });
        }
      }
    }
  } finally {
    await t.close();
  }
});

test('POST /api/leads/:id/notes enforces the same permissions and rejects unauthorized writes', async () => {
  const t = await startTestServer();
  try {
    const { allIds, permissions } = seedFixture(t.db);
    const countNotes = (leadId) => t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leadId).n;

    for (const { label, userId, allowed } of permissions) {
      const allowedSet = new Set(allowed);
      for (const leadId of allIds) {
        const before = countNotes(leadId);
        const res = await t.request(`/api/leads/${leadId}/notes`, {
          method: 'POST',
          userId,
          body: { text: `Note from ${label}` },
        });
        const after = countNotes(leadId);

        if (allowedSet.has(leadId)) {
          assert.equal(res.status, 201, `${label} should add note to lead ${leadId}`);
          assert.equal(typeof res.body.id, 'number');
          assert.equal(after, before + 1);
        } else {
          assert.equal(res.status, 404, `${label} must not add note to lead ${leadId}`);
          assert.deepEqual(res.body, { error: 'Lead not found' });
          assert.equal(after, before, `${label} must not insert note on lead ${leadId}`);
        }
      }
    }
  } finally {
    await t.close();
  }
});

test('authenticated lead endpoints return 401 without x-user-id', async () => {
  const t = await startTestServer();
  try {
    const { leads } = seedFixture(t.db);

    const listRes = await t.request('/api/leads');
    assert.equal(listRes.status, 401);
    assert.deepEqual(listRes.body, { error: 'Not signed in' });

    const detailRes = await t.request(`/api/leads/${leads.salesMine}`);
    assert.equal(detailRes.status, 401);
    assert.deepEqual(detailRes.body, { error: 'Not signed in' });

    const noteRes = await t.request(`/api/leads/${leads.salesMine}/notes`, {
      method: 'POST',
      body: { text: 'Unauthorized' },
    });
    assert.equal(noteRes.status, 401);
    assert.deepEqual(noteRes.body, { error: 'Not signed in' });
  } finally {
    await t.close();
  }
});
