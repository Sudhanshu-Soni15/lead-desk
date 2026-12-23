import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(TEST_DIR, '..');
const DIGEST_URL = pathToFileURL(resolve(ROOT_DIR, 'server/lib/digest.js')).href;
const DB_URL = pathToFileURL(resolve(ROOT_DIR, 'server/db.js')).href;
const MAILER_URL = pathToFileURL(resolve(ROOT_DIR, 'server/lib/mailer.js')).href;

const NOW_ISO = '2026-12-24T03:30:00.000Z';

function runInTimezone(tz, script) {
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });
  return JSON.parse(output.trim());
}

function getDigestWindowInTz(tz) {
  return runInTimezone(
    tz,
    `
      import { digestWindow } from ${JSON.stringify(DIGEST_URL)};
      const w = digestWindow(new Date(${JSON.stringify(NOW_ISO)}));
      console.log(JSON.stringify({
        keys: Object.keys(w),
        ymd: w.ymd,
        start: w.start.toISOString(),
        end: w.end.toISOString(),
      }));
    `,
  );
}

test('digestWindow returns identical IST boundaries under TZ=UTC and TZ=Asia/Kolkata', () => {
  const expected = {
    keys: ['ymd', 'start', 'end'],
    ymd: '2026-12-23',
    start: '2026-12-22T18:30:00.000Z',
    end: '2026-12-23T18:29:59.999Z',
  };

  const utcWindow = getDigestWindowInTz('UTC');
  const istWindow = getDigestWindowInTz('Asia/Kolkata');

  assert.deepEqual(utcWindow, expected);
  assert.deepEqual(istWindow, expected);
  assert.deepEqual(utcWindow, istWindow);
});

test('runDigest includes exact 2026-12-23 IST boundary leads under TZ=UTC', () => {
  const result = runInTimezone(
    'UTC',
    `
      import { openDb, migrate } from ${JSON.stringify(DB_URL)};
      import { createMailer } from ${JSON.stringify(MAILER_URL)};
      import { runDigest } from ${JSON.stringify(DIGEST_URL)};

      const db = openDb(':memory:');
      migrate(db);

      const insert = db.prepare(
        'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
      );
      const fixtures = [
        ['before-start', 'before@test.example', '2026-12-22T18:29:59.999Z'],
        ['at-start', 'start@test.example', '2026-12-22T18:30:00.000Z'],
        ['early-ist', 'early@test.example', '2026-12-22T20:30:00.000Z'],
        ['late-ist', 'late@test.example', '2026-12-23T18:00:00.000Z'],
        ['at-end', 'end@test.example', '2026-12-23T18:29:59.999Z'],
        ['after-end', 'after@test.example', '2026-12-23T18:30:00.000Z'],
      ];
      for (const [name, email, createdAt] of fixtures) {
        insert.run(name, email, 'Hello', 'sales', createdAt);
      }

      const digest = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date(${JSON.stringify(NOW_ISO)}));
      const outbox = db.prepare('SELECT subject, body FROM outbox').all();
      db.close();

      console.log(JSON.stringify({
        date: digest.date,
        count: digest.count,
        names: digest.leads.map((l) => l.name),
        outbox,
      }));
    `,
  );

  assert.equal(result.date, '2026-12-23');
  assert.equal(result.count, 4);
  assert.deepEqual(result.names, ['at-start', 'early-ist', 'late-ist', 'at-end']);
  assert.equal(result.outbox.length, 1);
  assert.equal(result.outbox[0].subject, 'Lead summary for 2026-12-23');
  assert.match(result.outbox[0].body, /at-start/);
  assert.match(result.outbox[0].body, /early-ist/);
  assert.match(result.outbox[0].body, /late-ist/);
  assert.match(result.outbox[0].body, /at-end/);
  assert.doesNotMatch(result.outbox[0].body, /before-start/);
  assert.doesNotMatch(result.outbox[0].body, /after-end/);
});
