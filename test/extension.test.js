// CREATE EXTENSION and a dump and restore. Needs the extension's files in the
// server's extension directory, so it only runs with TEST_EXTENSION=1.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { admin, once } from './helpers.js';

test('CREATE EXTENSION, dump and restore keep settings and history', { skip: !process.env.TEST_EXTENSION }, async () => {
  const at = (role, name) => {
    const u = new URL(admin);
    if (role) { u.username = role; u.password = 'pw'; }
    u.pathname = `/${name}`;
    return u.href;
  };
  const cleanup = async () => {
    for (const n of ['ext_a', 'ext_b']) await once(admin, `drop database if exists ${n} with (force)`);
    await once(admin, 'drop role if exists ext_owner');
  };
  await cleanup();
  try {
    await once(admin, "create role ext_owner login password 'pw'");
    for (const n of ['ext_a', 'ext_b']) await once(admin, `create database ${n} owner ext_owner`);
    const a = at('ext_owner', 'ext_a');
    await once(a, "create extension postgres_approvals; update gate.settings set label = 'kept'; select gate.request('select 1')");
    const dump = execFileSync(process.env.PG_DUMP ?? 'pg_dump', [a], { encoding: 'utf8' });
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', at('ext_owner', 'ext_b')], { input: dump });
    const { rows: [r] } = await once(at('ext_owner', 'ext_b'), "select (select label from gate.settings), (select sql from gate.requests), gate.request('select 2') as next");
    assert.deepEqual(r, { label: 'kept', sql: 'select 1', next: '2' });
  } finally {
    await cleanup();
  }
});
