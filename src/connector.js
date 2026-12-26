// Carries requests from the database to Hibira Approvals and the decisions
// back. It only makes outgoing connections, and keeps no state: everything it
// needs after a restart is in gate.requests.

import pg from 'pg';
import { approvalBody } from './describe.js';
import { Hibira, HibiraError } from './hibira.js';

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
  const t = setTimeout(done, ms);
  signal.addEventListener('abort', done);
});

export class Connector {
  #watching = new Map();
  #stop = new AbortController();

  /**
   * @param {{ databaseUrl: string, key: string, baseUrl?: string, pollMs?: number,
   *   waitSeconds?: number, log?: (line: string) => void }} opts
   */
  constructor({ databaseUrl, key, baseUrl, pollMs = 2000, waitSeconds = 25, log = console.error }) {
    if (!databaseUrl) throw new Error('DATABASE_URL is required: the connector role\'s connection string.');
    this.databaseUrl = databaseUrl;
    this.hibira = new Hibira({ key, baseUrl });
    this.pollMs = pollMs;
    this.waitSeconds = waitSeconds;
    this.log = log;
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 4, application_name: 'postgres-approvals' });
    // A dropped idle connection is replaced on the next query.
    this.pool.on('error', (err) => this.log(`database connection lost: ${err.message}`));
  }

  /** Fails early when the key or the database permissions are wrong. */
  async check() {
    const { name } = await this.hibira.workspace();
    const { rows: [s] } = await this.pool.query('select label from gate.connector_settings()');
    return { workspace: name, label: s.label };
  }

  /** Runs until stop(). */
  async run() {
    while (!this.#stop.signal.aborted) {
      try {
        await this.#round();
      } catch (err) {
        this.log(`will retry: ${err.message}`);
        await sleep(5000, this.#stop.signal);
      }
      await sleep(this.pollMs, this.#stop.signal);
    }
    await Promise.allSettled(this.#watching.values());
    await this.pool.end();
  }

  stop() {
    this.#stop.abort();
  }

  async #round() {
    const { rows: claimed } = await this.pool.query('select * from gate.claim()');
    if (claimed.length) {
      const { rows: [settings] } = await this.pool.query('select * from gate.connector_settings()');
      for (const r of claimed) await this.#send(r, settings);
    }
    const { rows: open } = await this.pool.query('select * from gate.open_requests()');
    for (const r of open) {
      if (this.#watching.has(r.id)) continue;
      const watch = this.#follow(r)
        .catch(async (err) => {
          this.log(`request ${r.id}, will retry: ${err.message}`);
          await sleep(5000, this.#stop.signal);
        })
        .finally(() => this.#watching.delete(r.id));
      this.#watching.set(r.id, watch);
    }
  }

  async #send(r, settings) {
    let approval;
    try {
      approval = await this.hibira.create(approvalBody(r, settings));
    } catch (err) {
      // A 400 will not get better by itself; anything else may.
      const retry = err instanceof HibiraError && err.status === 400 ? null : 30;
      await this.pool.query('select gate.send_failed($1, $2, $3)', [r.id, err.message, retry]);
      this.log(`request ${r.id} was not sent${retry ? ', will retry' : ''}: ${err.message}`);
      return;
    }
    await this.pool.query('select gate.mark_sent($1, $2)', [r.id, approval.approval_id]);
    this.log(`request ${r.id} from ${r.requested_by} waits for approval (${approval.approval_id})`);
  }

  async #follow(r) {
    if (r.status === 'approved') return this.#execute(r.id);
    if (r.reply) {
      try {
        await this.hibira.reply(r.approval_id, r.reply);
      } catch (err) {
        // 409: decided or no longer waiting for a reply.
        if (err.status !== 409) throw err;
      }
      await this.pool.query('select gate.reply_sent($1)', [r.id]);
      return;
    }
    let a;
    try {
      // With a question open, look again soon so that a reply is sent quickly.
      a = await this.hibira.get(r.approval_id, r.question ? 0 : this.waitSeconds);
    } catch (err) {
      if (err.status !== 404) throw err;
      a = { status: 'expired' };
    }
    if (a.status === 'pending') {
      const question = a.awaiting_reply ? a.discussion?.at(-1)?.text : undefined;
      if (question && question !== r.question) await this.pool.query('select gate.set_question($1, $2)', [r.id, question]);
      return;
    }
    // Any answer but the first option comes back as "rejected".
    const decision = ['approved', 'expired'].includes(a.status) ? a.status : 'rejected';
    const by = a.answered_by?.name || a.answered_by?.email || (a.auto_rule && `rule: ${a.auto_rule.name}`) || null;
    const { rows: [{ decide }] } = await this.pool.query('select gate.decide($1, $2, $3, $4, $5)', [r.id, r.approval_id, decision, by, a.comment ?? null]);
    if (!decide) return;
    this.log(`request ${r.id} ${decision}${by ? ` by ${by}` : ''}`);
    if (decision === 'approved') await this.#execute(r.id);
  }

  // A connection of its own, so that nothing an approved statement sets stays
  // behind for the next one.
  async #execute(id) {
    const db = new pg.Client({ connectionString: this.databaseUrl, application_name: 'postgres-approvals run' });
    db.on('error', () => {});
    await db.connect();
    try {
      // One transaction, so it also works through a transaction-mode pooler.
      await db.query('begin');
      await db.query("select set_config('statement_timeout', statement_timeout, true) from gate.connector_settings()");
      const { rows: [{ run }] } = await db.query('select gate.run($1)', [id]);
      await db.query('commit');
      this.log(`request ${id} ${run}`);
    } finally {
      await db.end();
    }
  }
}
