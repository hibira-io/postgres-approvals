#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Connector } from './src/connector.js';

const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
const usage = `postgres-approvals ${version}

  postgres-approvals sql       print the SQL that installs the gate
  postgres-approvals connect   carry requests to Hibira Approvals and run what is approved

connect reads:
  DATABASE_URL            connection string of the connector role
  HIBIRA_APPROVALS_KEY    workspace API key with write access (apk_…)
  HIBIRA_APPROVALS_URL    only for a different server`;

const command = process.argv[2];
if (command === 'sql') {
  process.stdout.write(`begin;\n${readFileSync(new URL(`sql/postgres_approvals--${version}.sql`, import.meta.url), 'utf8')}commit;\n`);
} else if (command === 'connect') {
  try {
    const connector = new Connector({
      databaseUrl: process.env.DATABASE_URL,
      key: process.env.HIBIRA_APPROVALS_KEY,
      baseUrl: process.env.HIBIRA_APPROVALS_URL || undefined,
    });
    const { workspace, label } = await connector.check();
    console.error(`connected: ${label} asks the workspace "${workspace}"`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => connector.stop());
    await connector.run();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
} else {
  console.log(usage);
  process.exit(!command || ['help', '--help', '-h'].includes(command) ? 0 : 2);
}
