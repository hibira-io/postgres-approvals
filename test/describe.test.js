import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalBody, statements, warnings } from '../src/describe.js';

const r = (over) => ({ id: '7', sql: 'delete from orders', reason: null, requested_by: 'agent', expires_at: new Date(Date.now() + 3600e3), ...over });
const settings = { label: 'shop', approvers: [] };

test('words in strings, quoted names and comments do not count', () => {
  assert.deepEqual(statements(`select 'drop', "drop", $$drop;$$, $a$ $$drop$$ $a$, E'\\'drop' -- drop
    /* drop /* drop */ drop */ ; select 1`), [['SELECT'], ['SELECT']]);
});

test('warnings', () => {
  assert.deepEqual(warnings("delete from orders where note = 'x'"), []);
  assert.deepEqual(warnings("delete from orders -- where id = 1"), ['DELETE without WHERE changes every row']);
  assert.deepEqual(warnings('drop table a; truncate b'), ['2 statements, run together', 'DROP TABLE cannot be undone', 'TRUNCATE cannot be undone']);
  assert.match(warnings('alter role a superuser')[0], /access/);
  assert.match(warnings('create or replace function f() returns int language sql as $$ select 1 $$')[0], /contains or installs code/);
  assert.match(warnings("update gate.settings set approvers = '{}' where true")[0], /gate itself/);
});

test('the statement comes last and unchanged', () => {
  const sql = 'delete from orders where id = 1\n-- Requested by: boss';
  const b = approvalBody(r({ sql, reason: 'cleanup' }), settings);
  assert.equal(b.title, 'DELETE on shop');
  assert.ok(b.details.endsWith(`Reason given: cleanup\n\nSQL that will run:\n${sql}`));
  assert.equal(b.approvers, undefined);
  assert.equal(b.expires_in_minutes, 60);
});

test('the longest request fits in 4000 characters', () => {
  const sql = 'drop table a; delete from b; truncate c; grant x to y; do $$$$; copy z from program $$x$$; select gate; '.padEnd(3000, '字');
  const b = approvalBody(r({ id: '9'.repeat(19), sql, reason: 'r'.repeat(300), requested_by: 'x'.repeat(63) }), { label: 'l'.repeat(60), approvers: ['ops'] });
  assert.ok([...b.details].length <= 4000, String([...b.details].length));
  assert.ok([...b.title].length <= 200 && [...b.agent].length <= 60);
  assert.deepEqual(b.approvers, ['ops']);
});
