// Database, connector and a stand-in for the Hibira API together.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { Connector } from '../src/connector.js';
import { fakeHibira, freshDatabase, once, until } from './helpers.js';

let db, hibira, connector, running;
const as = (role, sql, args) => once(db.url(role), sql, args).then((r) => r.rows);
const request = async (sql, reason = null) => (await as('agent', 'select gate.request($1, $2) id', [sql, reason]))[0].id;
const status = async (id, wait = 0) => (await as('agent', 'select * from gate.status($1, $2)', [id, wait]))[0];
const sent = (id) => until('sent', async () => (await as('owner', "select approval_id from gate.requests where id = $1 and status = 'sent'", [id]))[0]?.approval_id);
const start = () => {
  connector = new Connector({ databaseUrl: db.url('connector'), key: 'apk_test', baseUrl: hibira.url, pollMs: 50, waitSeconds: 0, log: () => {} });
  running = connector.run();
};
const stop = async () => { connector.stop(); await running; };

before(async () => {
  db = await freshDatabase('conntest');
  hibira = await fakeHibira();
  start();
});
after(async () => {
  await stop();
  hibira.close();
  await db.cleanup();
});

test('approve: runs once and the requester hears it', async () => {
  const id = await request('delete from orders where id <= 5', 'old rows');
  const apr = await sent(id);
  assert.match(hibira.last.body.details, /Reason given: old rows\n\nSQL that will run:\ndelete from orders where id <= 5$/);
  const waiting = status(id, 20);
  Object.assign(hibira.approvals.get(apr), { status: 'approved', answered_by: { name: 'Mei Lin' }, comment: 'fine' });
  const s = await waiting;
  assert.deepEqual([s.status, s.rows_changed, s.decided_by, s.comment], ['done', '5', 'Mei Lin', 'fine']);
});

test('reject, and an approval Hibira no longer knows', async () => {
  const a = await request('drop table orders');
  Object.assign(hibira.approvals.get(await sent(a)), { status: 'rejected', comment: 'no' });
  assert.equal((await status(a, 20)).status, 'rejected');
  const b = await request('drop table orders');
  hibira.approvals.delete(await sent(b));
  assert.equal((await status(b, 20)).status, 'expired');
  assert.equal((await as('agent', 'select count(*)::int n from orders'))[0].n, 15);
});

test('an approver\'s question reaches the requester and the reply goes back', async () => {
  const id = await request('delete from orders where id = 6');
  const a = hibira.approvals.get(await sent(id));
  Object.assign(a, { awaiting_reply: true, discussion: [{ text: 'Why this one?' }] });
  assert.equal((await status(id, 20)).question, 'Why this one?');
  await as('agent', 'select gate.reply($1, $2)', [id, 'Duplicate of 5']);
  await until('reply', () => hibira.replies.includes('Duplicate of 5'));
  a.status = 'approved';
  assert.equal((await status(id, 20)).status, 'done');
});

test('a rule that approves at once', async () => {
  hibira.instant = { status: 'approved', auto_rule: { name: 'small' } };
  const id = await request('delete from orders where id = 7');
  const s = await status(id, 20);
  hibira.instant = undefined;
  assert.deepEqual([s.status, s.decided_by], ['done', 'rule: small']);
});

test('Hibira refuses or is down: nothing runs, and the reason shows', async () => {
  hibira.fail = 400;
  const bad = await status(await request('delete from orders'), 20);
  assert.equal(bad.status, 'failed');
  hibira.fail = 402;
  const id = await request('delete from orders');
  await until('error shown', async () => /402/.test((await status(id)).error));
  assert.equal((await status(id)).status, 'pending');
  hibira.fail = null;
});

test('a decision made while the connector was down is picked up', async () => {
  const id = await request("update orders set status = 'x' where id = 8");
  const apr = await sent(id);
  await stop();
  hibira.approvals.get(apr).status = 'approved';
  start();
  assert.equal((await status(id, 20)).status, 'done');
});

test('an approved statement leaves no settings behind and obeys the timeout', async () => {
  await as('owner', "update gate.settings set statement_timeout = '300ms'");
  hibira.instant = { status: 'approved' };
  const slow = await status(await request('select pg_sleep(20)'), 20);
  assert.equal(slow.status, 'failed');
  assert.match(slow.error, /timeout/);
  await status(await request("select set_config('search_path', 'pg_temp', false)"), 20);
  const next = await status(await request('delete from orders where id = 9'), 20);
  hibira.instant = undefined;
  assert.equal(next.status, 'done');
});

test('the command connects, and explains a wrong key', async () => {
  const cli = (key) => spawn(process.execPath, ['bin.js', 'connect'], {
    env: { ...process.env, DATABASE_URL: db.url('connector'), HIBIRA_APPROVALS_KEY: key, HIBIRA_APPROVALS_URL: hibira.url, NO_PROXY: '*' },
  });
  const read = (p) => new Promise((resolve) => {
    let out = '';
    p.stderr.on('data', (d) => { out += d; if (/connected:/.test(out)) p.kill('SIGTERM'); });
    p.on('exit', (code) => resolve({ code, out }));
  });
  const good = await read(cli('apk_test'));
  assert.match(good.out, /connected: conntest_db asks the workspace "Ops"/);
  assert.equal(good.code, 0);
  const bad = await read(cli('apk_wrong'));
  assert.match(bad.out, /401: bad key/);
  assert.equal(bad.code, 1);
});
