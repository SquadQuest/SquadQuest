-- Checks for the SMS login ceilings (tables/sms_send_counts.sql): the
-- per-phone and global daily ceilings, that a refusal counts nothing, input
-- checking, old-row cleanup, and who may call what.
--
-- Runs against a LOCAL database that has the SquadQuest schema loaded (see
-- docs/sms-login.md § Testing). Everything happens inside one transaction
-- that is rolled back, so it leaves nothing behind. Any failed check raises
-- and stops the script (run psql with -v ON_ERROR_STOP=1).
--
-- Invented numbers only (555-01xx).
begin;

-- start from an empty table inside this transaction
delete from public.sms_send_counts;

do $$
declare
  r jsonb;
begin
  -- per-phone ceiling 2, global ceiling 3
  r := public.sms_send_reserve('+15555550100', 2, 3);
  assert r->>'outcome' = 'ok', 'first send ok, got ' || r::text;
  assert (r->>'phone_sent')::int = 1 and (r->>'global_sent')::int = 1, 'counts after first send, got ' || r::text;

  r := public.sms_send_reserve('+15555550100', 2, 3);
  assert r->>'outcome' = 'ok', 'second send ok, got ' || r::text;

  r := public.sms_send_reserve('+15555550100', 2, 3);
  assert r->>'outcome' = 'phone_limit', 'third send to one phone refused, got ' || r::text;
  assert (r->>'phone_sent')::int = 2 and (r->>'global_sent')::int = 2, 'refusal counts nothing, got ' || r::text;

  r := public.sms_send_reserve('+15555550101', 2, 3);
  assert r->>'outcome' = 'ok', 'another phone still ok, got ' || r::text;
  assert (r->>'global_sent')::int = 3, 'global count is 3, got ' || r::text;

  r := public.sms_send_reserve('+15555550102', 2, 3);
  assert r->>'outcome' = 'global_limit', 'global ceiling reached, got ' || r::text;
  assert (r->>'phone_sent')::int = 0, 'refused phone counted nothing, got ' || r::text;

  assert (select sent from public.sms_send_counts where phone = '*' and day = (now() at time zone 'utc')::date) = 3,
    'stored global total is 3';
end $$;

do $$
declare
  msg text;
begin
  begin
    perform public.sms_send_reserve('*', 5, 5);
    raise exception 'FAIL: reserved the global key as a phone';
  exception when raise_exception then
    get stacked diagnostics msg = message_text;
    assert msg = 'bad_request', 'global key is bad_request, got ' || msg;
  end;

  begin
    perform public.sms_send_reserve('15555550100', 5, 5);
    raise exception 'FAIL: accepted a number without +';
  exception when raise_exception then
    get stacked diagnostics msg = message_text;
    assert msg = 'bad_request', 'no-plus number is bad_request, got ' || msg;
  end;
end $$;

-- counters older than 35 days are removed by the next send
insert into
  public.sms_send_counts (day, phone, sent)
values
  ((now() at time zone 'utc')::date - 40, '+15555550103', 1);

do $$
begin
  perform public.sms_send_reserve('+15555550104', 5, 100);
  assert not exists (select 1 from public.sms_send_counts where phone = '+15555550103'),
    'old counter deleted';
end $$;

-- only the service role may call the function or read the table
set local role anon;

do $$
begin
  begin
    perform public.sms_send_reserve('+15555550105', 5, 5);
    raise exception 'FAIL: anon called sms_send_reserve';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.sms_send_counts;
    raise exception 'FAIL: anon read sms_send_counts';
  exception when insufficient_privilege then
    null;
  end;
end $$;

reset role;

set local role authenticated;

do $$
begin
  begin
    perform public.sms_send_reserve('+15555550105', 5, 5);
    raise exception 'FAIL: authenticated called sms_send_reserve';
  exception when insufficient_privilege then
    null;
  end;
end $$;

reset role;

select
  'sms_send_counts: all checks passed' as result;

rollback;
