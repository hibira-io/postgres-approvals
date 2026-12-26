-- postgres-approvals 0.1.0
-- https://github.com/hibira-io/postgres-approvals
--
-- Install as the role that owns your tables, not as a superuser: approved
-- statements run with the rights of the role that installs this file.
-- Plain SQL and PL/pgSQL, no C, so it also installs on managed Postgres.

create schema gate;
comment on schema gate is 'postgres-approvals: changes wait until a person approves them, then run once';

-- One row. Only the owner can change it, so a requester cannot choose who
-- approves or how long an approval stays good.
create table gate.settings (
  only_row boolean primary key default true check (only_row),
  label text not null default current_database() check (length(label) between 1 and 60),
  approvers text[] not null default '{}',
  expires_minutes int not null default 60 check (expires_minutes between 1 and 10080),
  run_within_minutes int not null default 15 check (run_within_minutes between 1 and 10080),
  max_waiting int not null default 20 check (max_waiting > 0),
  search_path text not null default 'public, pg_temp',
  statement_timeout text not null default '5min',
  lock_timeout text not null default '10s'
);

-- Inserting replaces the row, so restoring a dump keeps the saved settings.
create function gate.replace_settings() returns trigger language plpgsql
set search_path = pg_catalog, pg_temp
as $$ begin delete from gate.settings; return new; end $$;
create trigger replace_settings before insert on gate.settings for each row execute function gate.replace_settings();
insert into gate.settings default values;

comment on column gate.settings.label is 'Name of this database on the approval page';
comment on column gate.settings.approvers is 'Emails or group slugs of the Approvals workspace; empty means any approver';
comment on column gate.settings.run_within_minutes is 'An approval that could not run within this time is no longer used';
comment on column gate.settings.max_waiting is 'Requests one role may have waiting at the same time';

create table gate.requests (
  id bigint generated always as identity primary key,
  sql text not null,
  sha256 text not null,
  reason text,
  requested_by text not null,
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null,
  status text not null default 'pending' check (status in
    ('pending', 'sent', 'approved', 'rejected', 'expired', 'cancelled', 'done', 'failed')),
  approval_id text unique,
  claimed_until timestamptz,
  decided_by text,
  decided_at timestamptz,
  comment text,
  question text,
  reply text,
  finished_at timestamptz,
  rows_changed bigint,
  error text
);
create index requests_open on gate.requests (status, id) where status in ('pending', 'sent', 'approved');

-- ---------------------------------------------------------------------------
-- For requesters
-- ---------------------------------------------------------------------------

create function gate.request(sql text, reason text default null) returns bigint
language plpgsql security definer
set search_path = pg_catalog, pg_temp set standard_conforming_strings = on
as $$
declare
  -- Characters that can make a statement look different from what it is on
  -- the approval page: controls, bidirectional overrides, zero-width marks,
  -- fillers, variation selectors, tag characters, and spaces that Postgres
  -- reads as part of a name ("o where" with one of them is a single alias).
  hidden constant text := '[\u0001-\u0008\u000B-\u001F\u007F-\u00A0\u00AD\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180B-\u180F'
    '\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\U0001D173-\U0001D17A\U000E0000-\U000E0FFF]';
  q text := btrim(replace(request.sql, E'\r\n', E'\n'), E' \t\n');
  why text := nullif(btrim(regexp_replace(coalesce(request.reason, ''), '\s+', ' ', 'g')), '');
  s gate.settings;
  new_id bigint;
begin
  if coalesce(q, '') = '' then
    raise exception 'There is no SQL to approve.' using errcode = 'invalid_parameter_value';
  end if;
  if length(q) > 3000 then
    raise exception 'The statement is % characters; at most 3000 fit on the approval page.', length(q)
      using errcode = 'invalid_parameter_value', hint = 'Split it into several requests.';
  end if;
  if length(why) > 300 then
    raise exception 'The reason is at most 300 characters.' using errcode = 'invalid_parameter_value';
  end if;
  if q ~ hidden or why ~ hidden then
    raise exception 'The text has invisible or control characters, which an approver could not see.'
      using errcode = 'invalid_parameter_value',
        hint = 'If the data needs one, write it as an escape, such as U&''\3000''.';
  end if;
  select * into strict s from gate.settings;
  perform pg_advisory_xact_lock(hashtext('gate.request'), hashtext(session_user));
  if (select count(*) from gate.requests r
      where r.requested_by = session_user and r.status in ('pending', 'sent') and r.expires_at > now()) >= s.max_waiting then
    raise exception 'You already have % requests waiting for approval.', s.max_waiting
      using errcode = 'configuration_limit_exceeded';
  end if;
  insert into gate.requests (sql, sha256, reason, requested_by, expires_at)
  values (q, encode(sha256(convert_to(q, 'UTF8')), 'hex'), why, session_user, now() + make_interval(mins => s.expires_minutes))
  returning requests.id into new_id;
  return new_id;
end $$;

-- The caller's own request. With wait_seconds (at most 25) it returns as soon
-- as the request is finished or an approver asks a question.
create function gate.status(id bigint, wait_seconds int default 0)
returns table (status text, rows_changed bigint, decided_by text, comment text, question text, error text)
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
#variable_conflict use_column
declare
  until timestamptz := clock_timestamp() + make_interval(secs => least(greatest(coalesce(wait_seconds, 0), 0), 25));
  r gate.requests;
begin
  loop
    select * into r from gate.requests q where q.id = status.id and q.requested_by = session_user;
    if not found then
      raise exception 'You have no request %.', status.id using errcode = 'no_data_found';
    end if;
    exit when r.status not in ('pending', 'sent', 'approved') or r.question is not null or clock_timestamp() >= until;
    perform pg_sleep(0.5);
  end loop;
  return query select r.status, r.rows_changed, r.decided_by, r.comment, r.question, r.error;
end $$;

create function gate.cancel(id bigint) returns boolean
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  update gate.requests r set status = 'cancelled', finished_at = now(), question = null, reply = null
  where r.id = cancel.id and r.requested_by = session_user and r.status in ('pending', 'sent');
  return found;
end $$;

-- Answers an approver's question.
create function gate.reply(id bigint, message text) returns boolean
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  if length(btrim(coalesce(message, ''))) not between 1 and 2000 then
    raise exception 'The message must have 1 to 2000 characters.' using errcode = 'invalid_parameter_value';
  end if;
  update gate.requests r set reply = btrim(message), question = null
  where r.id = reply.id and r.requested_by = session_user and r.status = 'sent' and r.question is not null;
  return found;
end $$;

-- ---------------------------------------------------------------------------
-- For the connector
-- ---------------------------------------------------------------------------

-- Requests to send to Hibira. A claim lasts a minute, so two connectors do
-- not send the same one and a crashed one does not lose it.
create function gate.claim() returns setof gate.requests
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  update gate.requests r set status = 'expired', finished_at = now()
  where (r.status = 'pending' and r.expires_at <= now())
     or (r.status = 'sent' and r.expires_at <= now() - interval '7 days');
  return query
    update gate.requests r set claimed_until = now() + interval '1 minute'
    where r.id in (
      select c.id from gate.requests c
      where c.status = 'pending' and (c.claimed_until is null or c.claimed_until < now())
      order by c.id limit 10 for update skip locked)
    returning r.*;
end $$;

create function gate.connector_settings() returns table (label text, approvers text[], statement_timeout text)
language sql stable security definer
set search_path = pg_catalog, pg_temp
as $$ select s.label, s.approvers, s.statement_timeout from gate.settings s $$;

create function gate.open_requests() returns setof gate.requests
language sql stable security definer
set search_path = pg_catalog, pg_temp
as $$ select * from gate.requests r where r.status in ('sent', 'approved') order by r.id $$;

create function gate.mark_sent(id bigint, approval_id text) returns boolean
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  update gate.requests r set status = 'sent', approval_id = mark_sent.approval_id, claimed_until = null, error = null
  where r.id = mark_sent.id and r.status = 'pending';
  return found;
end $$;

-- Hibira could not take the request: try again later, or give up.
create function gate.send_failed(id bigint, error text, retry_seconds int) returns void
language sql security definer
set search_path = pg_catalog, pg_temp
as $$
  update gate.requests r set
    error = left(send_failed.error, 1000),
    status = case when retry_seconds is null then 'failed' else r.status end,
    finished_at = case when retry_seconds is null then now() end,
    claimed_until = now() + make_interval(secs => retry_seconds)
  where r.id = send_failed.id and r.status = 'pending'
$$;

-- Records the person's decision. approval_id must be the one that was sent
-- for this request.
create function gate.decide(id bigint, approval_id text, decision text, decided_by text, comment text) returns boolean
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  if decision is null or decision not in ('approved', 'rejected', 'expired') then
    raise exception 'unknown decision %', decision using errcode = 'invalid_parameter_value';
  end if;
  update gate.requests r set
    status = decision, decided_by = decide.decided_by, comment = decide.comment, question = null, reply = null,
    decided_at = now(), finished_at = case when decision <> 'approved' then now() end
  where r.id = decide.id and r.approval_id = decide.approval_id and r.status = 'sent';
  return found;
end $$;

create function gate.set_question(id bigint, question text) returns void
language sql security definer
set search_path = pg_catalog, pg_temp
as $$
  update gate.requests r set question = left(set_question.question, 2000)
  where r.id = set_question.id and r.status = 'sent' and r.reply is null
$$;

create function gate.reply_sent(id bigint) returns void
language sql security definer
set search_path = pg_catalog, pg_temp
as $$ update gate.requests r set reply = null where r.id = reply_sent.id $$;

-- Runs an approved request once and returns its new status. The statement and
-- the 'done' mark are one transaction: a crash undoes both.
create function gate.run(id bigint) returns text
language plpgsql security definer
set search_path = pg_catalog, pg_temp set standard_conforming_strings = on
as $$
declare
  r gate.requests;
  s gate.settings;
  n bigint;
  problem text;
begin
  select * into r from gate.requests q where q.id = run.id for update;
  if not found then
    raise exception 'no request %', run.id using errcode = 'no_data_found';
  end if;
  if r.status <> 'approved' then
    return r.status;
  end if;
  select * into strict s from gate.settings;
  if r.decided_at < now() - make_interval(mins => s.run_within_minutes) then
    update gate.requests q set status = 'expired', finished_at = now(),
      error = 'Approved, but it could not run in time. Ask again.' where q.id = run.id;
    return 'expired';
  end if;
  if r.sha256 <> encode(sha256(convert_to(r.sql, 'UTF8')), 'hex') then
    update gate.requests q set status = 'failed', finished_at = now(),
      error = 'The stored SQL is not the SQL that was sent for approval.' where q.id = run.id;
    return 'failed';
  end if;
  begin
    perform set_config('lock_timeout', s.lock_timeout, true);
    perform set_config('search_path', s.search_path, true);
    execute r.sql;
    get diagnostics n = row_count;
    -- Deferred checks must fail here, not after the request is marked done.
    set constraints all immediate;
  exception when others or query_canceled then
    problem := sqlerrm;
  end;
  perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  if problem is not null then
    update gate.requests q set status = 'failed', finished_at = now(), error = left(problem, 1000) where q.id = run.id;
    return 'failed';
  end if;
  update gate.requests q set status = 'done', finished_at = now(), rows_changed = n where q.id = run.id;
  return 'done';
end $$;

-- ---------------------------------------------------------------------------
-- For the owner
-- ---------------------------------------------------------------------------

create function gate.allow_requester(role regrole) returns void
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if (select rolsuper from pg_roles where oid = role) then
    raise exception '% is a superuser, so nothing here can hold it back.', role;
  end if;
  execute format('grant usage on schema gate to %s', role);
  execute format('grant execute on function gate.request(text, text), gate.status(bigint, int), gate.cancel(bigint), gate.reply(bigint, text) to %s', role);
end $$;

create function gate.allow_connector(role regrole) returns void
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  execute format('grant usage on schema gate to %s', role);
  execute format('grant execute on function gate.claim(), gate.connector_settings(), gate.open_requests(), gate.mark_sent(bigint, text), '
    'gate.send_failed(bigint, text, int), gate.decide(bigint, text, text, text, text), gate.set_question(bigint, text), '
    'gate.reply_sent(bigint), gate.run(bigint) to %s', role);
end $$;

-- Lists ways around the gate that Postgres permissions still allow.
-- No rows means none of the known ones.
create function gate.check() returns table (role text, problem text)
language plpgsql stable
set search_path = pg_catalog, pg_temp
as $$
declare
  owner oid := (select p.proowner from pg_proc p where p.oid = 'gate.run(bigint)'::regprocedure);
  paths text[] := (select string_to_array(replace(s.search_path, ' ', ''), ',') from gate.settings s);
  a record;
  found_names text;
begin
  if (select rolsuper from pg_roles where oid = owner) then
    role := pg_get_userbyid(owner);
    problem := 'is a superuser and owns the gate, so approved statements run as superuser';
    return next;
  end if;
  for a in
    select r.oid, r.rolname::text as name from pg_roles r
    where not r.rolsuper and r.oid <> owner and r.rolname not like 'pg\_%'
      and has_function_privilege(r.oid, 'gate.request(text, text)', 'execute')
    order by r.rolname
  loop
    role := a.name;
    if pg_has_role(a.oid, owner, 'member') then
      problem := format('is a member of %s and can act as it', pg_get_userbyid(owner));
      return next;
      continue;
    end if;
    if has_function_privilege(a.oid, 'gate.decide(bigint, text, text, text, text)', 'execute') then
      problem := 'can record decisions, so it can approve its own requests';
      return next;
    end if;
    select string_agg(c.oid::regclass::text, ', ' order by c.oid::regclass::text) into found_names
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'f') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\_%'
      and (pg_has_role(a.oid, c.relowner, 'member')
        or has_table_privilege(a.oid, c.oid, 'insert, update, delete, truncate, trigger')
        or has_any_column_privilege(a.oid, c.oid, 'insert, update'));
    if found_names is not null then
      problem := 'can change these without approval: ' || left(found_names, 500);
      return next;
    end if;
    select string_agg(n.nspname, ', ' order by n.nspname) into found_names
    from pg_namespace n where n.nspname = any (paths) and has_schema_privilege(a.oid, n.oid, 'create');
    if found_names is not null then
      problem := format('can create objects in %s, where approved statements look up names', found_names);
      return next;
    end if;
  end loop;
end $$;

revoke all on all functions in schema gate from public;

-- Keep settings and history in pg_dump when installed with CREATE EXTENSION.
do $$
begin
  if exists (select from pg_extension where extname = 'postgres_approvals') then
    perform pg_extension_config_dump('gate.settings', '');
    perform pg_extension_config_dump('gate.requests', '');
    perform pg_extension_config_dump('gate.requests_id_seq', '');
  end if;
end $$;
