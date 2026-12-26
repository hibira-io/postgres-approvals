// The database side alone: what each role can and cannot do.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { freshDatabase, once } from './helpers.js';

let db;
const as = (role, sql, args) => once(db.url(role), sql, args).then((r) => r.rows);
const val = async (role, sql, args) => Object.values((await as(role, sql, args))[0])[0];
const request = (sql, role = 'agent') => val(role, 'select gate.request($1)', [sql]);
async function approved(sql) {
  const id = await request(sql);
  await as('connector', 'select gate.mark_sent($1, $2)', [id, `apr_${id}`]);
  assert.equal(await val('connector', "select gate.decide($1, $2, 'approved', 'Mei', null)", [id, `apr_${id}`]), true);
  return id;
}
const run = (id) => val('connector', 'select gate.run($1)', [id]);
const status = async (id) => (await as('agent', 'select * from gate.status($1)', [id]))[0];
const count = () => val('owner', 'select count(*)::int from orders');

before(async () => {
  db = await freshDatabase('gatetest');
  await once(db.url('owner'), 'update gate.settings set max_waiting = 1000');
});
after(() => db?.cleanup());

test('a requester reads, but cannot write or touch the gate', async () => {
  assert.equal(await val('agent', 'select count(*)::int from orders'), 20);
  for (const sql of ['delete from orders', 'drop table orders', 'select * from gate.requests', 'update gate.settings set expires_minutes = 1',
    'select gate.run(1)', "select gate.decide(1, 'x', 'approved', null, null)", "select gate.mark_sent(1, 'x')", 'select * from gate.claim()',
    'select * from gate.open_requests()', "select gate.allow_connector('gatetest_agent')", 'select * from gate.check()']) {
    await assert.rejects(as('agent', sql), /permission denied|must be owner/, sql);
  }
});

test('the connector carries decisions but has no access of its own', async () => {
  for (const sql of ['select * from orders', 'delete from orders', 'select * from gate.requests', "select gate.request('select 1')"]) {
    await assert.rejects(as('connector', sql), /permission denied/, sql);
  }
});

test('nothing runs before approval, and an approved statement runs once', async () => {
  const id = await request('delete from orders where id <= 5');
  assert.equal(await run(id), 'pending');
  await as('connector', "select gate.mark_sent($1, 'apr_a')", [id]);
  assert.equal(await run(id), 'sent');
  assert.equal(await val('connector', "select gate.decide($1, 'apr_other', 'approved', null, null)", [id]), false);
  assert.equal(await val('connector', "select gate.decide($1, 'apr_a', 'approved', 'Mei', 'ok')", [id]), true);
  assert.deepEqual((await Promise.all([run(id), run(id), run(id)])), ['done', 'done', 'done']);
  assert.equal(await count(), 15);
  assert.deepEqual(await status(id), { status: 'done', rows_changed: '5', decided_by: 'Mei', comment: 'ok', question: null, error: null });
});

test('at most once: a second run does not repeat the change', async () => {
  const id = await approved("insert into orders values ((select max(id) + 1 from orders), 'new')");
  await run(id);
  const n = await count();
  assert.equal(await run(id), 'done');
  assert.equal(await count(), n);
});

test('a rejected or cancelled request never runs', async () => {
  const id = await request('drop table orders');
  await as('connector', "select gate.mark_sent($1, 'apr_r')", [id]);
  await as('connector', "select gate.decide($1, 'apr_r', 'rejected', 'Mei', 'no')", [id]);
  assert.equal(await val('connector', "select gate.decide($1, 'apr_r', 'approved', null, null)", [id]), false);
  assert.equal(await run(id), 'rejected');
  const c = await request('drop table orders');
  await as('connector', "select gate.mark_sent($1, 'apr_c')", [c]);
  assert.equal(await val('other', 'select gate.cancel($1)', [c]), false);
  assert.equal(await val('agent', 'select gate.cancel($1)', [c]), true);
  assert.equal(await val('connector', "select gate.decide($1, 'apr_c', 'approved', null, null)", [c]), false);
  assert.equal(await run(c), 'cancelled');
});

test('schema changes work; failures roll back and are reported', async () => {
  assert.equal(await run(await approved('alter table orders add column note text')), 'done');
  const before = await count();
  const id = await approved('delete from orders; select 1/0');
  assert.equal(await run(id), 'failed');
  assert.equal(await count(), before);
  assert.match((await status(id)).error, /division by zero/);
  const commit = await approved('delete from orders; commit');
  assert.equal(await run(commit), 'failed');
  assert.equal(await count(), before);
});

test('a check deferred to commit fails the request instead of leaving it open', async () => {
  await as('owner', 'create table lines (order_id int references orders deferrable initially deferred)');
  const id = await approved('insert into lines values (999)');
  assert.equal(await run(id), 'failed');
  assert.match((await status(id)).error, /foreign key/);
});

test('an old approval is not used', async () => {
  const id = await approved('delete from orders');
  await as('owner', "update gate.requests set decided_at = now() - interval '1 hour' where id = $1", [id]);
  const n = await count();
  assert.equal(await run(id), 'expired');
  assert.equal(await count(), n);
});

test('a changed statement does not run', async () => {
  const id = await approved('select 1');
  await as('owner', "update gate.requests set sql = 'delete from orders' where id = $1", [id]);
  assert.equal(await run(id), 'failed');
});

test('requests an approver could not judge are refused', async () => {
  for (const [sql, why] of [['  ', /no SQL/], [null, /no SQL/], ['x'.repeat(3001), /3000/], ['select 1 -- \u202e', /invisible/],
    ['select 1 --\rdelete from orders', /invisible/], ['select\u200b1', /invisible/]]) {
    await assert.rejects(request(sql), why);
  }
  for (const c of [0x7f, 0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x180e, 0x2003, 0x200b, 0x2066, 0x2800, 0x3000, 0x3164, 0xfe0f, 0xfeff,
    0xffa0, 0xe0000, 0xe0041, 0xe007f, 0xe0100, 0xe01ef]) {
    await assert.rejects(request(`delete from orders o${String.fromCodePoint(c)}where`), /invisible/, c.toString(16));
    // In a reason, a space of any kind becomes a plain one.
    const [saved] = await as('agent', 'select gate.request($1, $2) as id', ['select 1', `a${String.fromCodePoint(c)}b`]).catch((err) => {
      assert.match(err.message, /invisible/);
      return [];
    });
    if (saved) assert.equal(await val('owner', 'select reason from gate.requests where id = $1', [saved.id]), 'a b', c.toString(16));
  }
  assert.equal(await val('agent', "select U&'\\3000' = chr(12288)"), true);
  // Postgres 19 no longer has the old string syntax.
  await assert.rejects(as('agent', "set standard_conforming_strings = off; select gate.request('select 1 -- ' || chr(8238))"), /invisible|non-standard string literals/);
  const id = await request("select '中文，。「」', 'é ü ñ 한국어 ไทย Việt 😀'\r\n");
  assert.equal(await val('owner', 'select sql from gate.requests where id = $1', [id]), "select '中文，。「」', 'é ü ñ 한국어 ไทย Việt 😀'");
});

test('one role cannot see or answer for another, or flood the approvers', async () => {
  const id = await request('select 1');
  await assert.rejects(as('other', 'select * from gate.status($1)', [id]), /no request/);
  await as('owner', 'update gate.settings set max_waiting = 2');
  await request('select 1', 'other');
  await request('select 1', 'other');
  await assert.rejects(request('select 1', 'other'), /already have 2/);
  await as('owner', 'update gate.settings set max_waiting = 1000');
});

test('names resolve in the configured schemas, not the caller\'s', async () => {
  await as('owner', 'create schema staging; create table staging.only_here (id int)');
  const id = await approved('delete from only_here');
  assert.equal(await val('connector', 'select gate.run($1)', [id]), 'failed');
  await as('owner', "update gate.settings set search_path = 'public, staging, pg_temp'");
  assert.equal(await run(await approved('delete from only_here')), 'done');
});

test('check() finds the ways around', async () => {
  const problems = async () => (await as('owner', 'select role, problem from gate.check()')).map((r) => `${r.role}: ${r.problem}`);
  assert.deepEqual(await problems(), []);
  await as('owner', 'grant update (status) on orders to gatetest_agent');
  await once(db.adminHere, 'grant gatetest_owner to gatetest_other; grant create on schema public to gatetest_agent');
  const p = await problems();
  assert.ok(p.some((x) => /agent: can change these without approval: public.orders/.test(x)), String(p));
  assert.ok(p.some((x) => /agent: can create objects in public/.test(x)), String(p));
  assert.ok(p.some((x) => /other: is a member of gatetest_owner/.test(x)), String(p));
  await once(db.adminHere, 'grant pg_write_all_data to gatetest_agent');
  assert.ok((await problems()).some((x) => /agent: can change these.*lines/.test(x)));
});
