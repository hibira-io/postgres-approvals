// Tests need a Postgres superuser connection in TEST_DATABASE_URL. Every
// test file gets a database of its own, owned by an ordinary role.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import pg from 'pg';

export const admin = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:pw@localhost:5432/postgres';
export const installSql = readFileSync(new URL('../sql/postgres_approvals--0.1.0.sql', import.meta.url), 'utf8');

export async function once(url, sql, args) {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    return await db.query(sql, args);
  } finally {
    await db.end();
  }
}

export async function freshDatabase(prefix) {
  const roles = ['owner', 'agent', 'other', 'connector'];
  const cleanup = async () => {
    await once(admin, `drop database if exists ${prefix}_db with (force)`);
    for (const r of roles) await once(admin, `drop role if exists ${prefix}_${r}`);
  };
  await cleanup();
  for (const r of roles) await once(admin, `create role ${prefix}_${r} login password 'pw'`);
  await once(admin, `create database ${prefix}_db owner ${prefix}_owner`);
  const url = (role) => {
    const u = new URL(admin);
    u.username = `${prefix}_${role}`;
    u.password = 'pw';
    u.pathname = `/${prefix}_db`;
    return u.href;
  };
  const adminHere = new URL(admin);
  adminHere.pathname = `/${prefix}_db`;
  // The default before Postgres 15; the README asks for this too.
  await once(adminHere.href, `revoke create on schema public from public; grant all on schema public to ${prefix}_owner`);
  await once(url('owner'), `${installSql}
    create table orders (id int primary key, status text);
    insert into orders select g, 'paid' from generate_series(1, 20) g;
    grant select on orders to ${prefix}_agent;
    select gate.allow_requester('${prefix}_agent'), gate.allow_requester('${prefix}_other'), gate.allow_connector('${prefix}_connector')`);
  return { url, adminHere: adminHere.href, cleanup, role: (r) => `${prefix}_${r}` };
}

/** A stand-in for the Hibira Approvals REST API. */
export async function fakeHibira() {
  const approvals = new Map();
  let made = 0;
  const state = { approvals, fail: null, last: null, replies: [] };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'Bearer apk_test') return send(401, { error: 'bad key' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/v1/workspace') return send(200, { name: 'Ops' });
    if (req.method === 'POST' && url.pathname === '/v1/requests') {
      if (state.fail) return send(state.fail, { error: 'told to fail' });
      const approval_id = `apr_${++made}`;
      const a = { approval_id, status: 'pending', ...state.instant };
      approvals.set(approval_id, a);
      state.last = { approval_id, body: JSON.parse(raw) };
      return send(201, a);
    }
    const [, , , id, what] = url.pathname.split('/');
    const a = approvals.get(id);
    if (!a) return send(404, { error: 'no approval' });
    if (what === 'replies') {
      state.replies.push(JSON.parse(raw).message);
      a.awaiting_reply = false;
      return send(200, a);
    }
    send(200, a);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => { server.closeAllConnections(); server.close(); };
  return state;
}

export async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
