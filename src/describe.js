// What the approver reads. The statement goes last and unchanged, so nothing
// written inside it can pass for a line of ours.

const cut = (s, n) => ([...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s);

/** The statements in sql as lists of upper-case words, without strings, quoted names and comments. */
export function statements(sql) {
  const token = /--[^\n]*|\/\*|\bE'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|;/gi;
  const out = [[]];
  let m;
  while ((m = token.exec(sql))) {
    const t = m[0];
    if (t === '/*') {
      // Postgres block comments nest.
      let depth = 1;
      const mark = /\/\*|\*\//g;
      mark.lastIndex = token.lastIndex;
      let c;
      while (depth > 0 && (c = mark.exec(sql))) depth += c[0] === '/*' ? 1 : -1;
      token.lastIndex = depth > 0 ? sql.length : mark.lastIndex;
    } else if (t[0] === '$') {
      const end = sql.indexOf(t, token.lastIndex);
      token.lastIndex = end < 0 ? sql.length : end + t.length;
    } else if (t === ';') out.push([]);
    else if (/^[A-Za-z_\u0080-\uffff]/.test(t) && !t.includes("'")) out.at(-1).push(t.toUpperCase());
  }
  return out.filter((s) => s.length);
}

const FILLER = new Set(['OR', 'REPLACE', 'TEMP', 'TEMPORARY', 'UNIQUE', 'UNLOGGED', 'MATERIALIZED']);

function kind(words) {
  if (words[0] === 'WITH') return ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].find((w) => words.includes(w)) ?? 'WITH';
  if (['CREATE', 'ALTER', 'DROP'].includes(words[0])) return [words[0], words.slice(1).find((w) => !FILLER.has(w))].filter(Boolean).join(' ');
  return words[0];
}

/** Hints for the approver. They help a person read; they do not decide anything. */
export function warnings(sql) {
  const out = new Set();
  const list = statements(sql);
  if (list.length > 1) out.add(`${list.length} statements, run together`);
  for (const words of list) {
    const k = kind(words);
    if ((k === 'DELETE' || k === 'UPDATE') && !words.includes('WHERE')) out.add(`${k} without WHERE changes every row`);
    if (/^(DROP|TRUNCATE)/.test(k)) out.add(`${k} cannot be undone`);
    if (/^(GRANT|REVOKE)$|(ROLE|USER)$|POLICY$/.test(k) || words.includes('OWNER')) out.add('Changes who can access what');
    if (k === 'DO' || /(FUNCTION|PROCEDURE|TRIGGER|RULE|EXTENSION)$/.test(k)) out.add(`${k} contains or installs code; read it closely`);
    if (k === 'COPY') out.add('COPY can read or write files and run programs on the server');
  }
  if (/\bgate\b/i.test(sql)) out.add('Mentions the approval gate itself');
  return [...out];
}

export function approvalBody(r, { label, approvers }, now = Date.now()) {
  const kinds = [...new Set(statements(r.sql).map(kind))].join(', ') || 'SQL';
  const lines = [`Database: ${label}`, `Requested by: ${cut(r.requested_by, 63)} (request ${r.id})`];
  for (const w of warnings(r.sql).slice(0, 5)) lines.push(`Warning: ${cut(w, 80)}`);
  if (r.reason) lines.push(`Reason given: ${r.reason}`);
  lines.push('', 'SQL that will run:', r.sql);
  return {
    title: cut(`${cut(kinds, 100)} on ${label}`, 200),
    details: lines.join('\n'),
    options: ['Approve', 'Reject'],
    expires_in_minutes: Math.min(10080, Math.max(1, Math.ceil((new Date(r.expires_at) - now) / 60000))),
    agent: cut(`Postgres: ${r.requested_by}`, 60),
    ...(approvers.length && { approvers }),
  };
}
