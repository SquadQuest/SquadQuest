-- Daily SMS login-code ceilings for the send-sms-hook edge function: one
-- counter per phone per UTC day, plus one global counter per day under the
-- phone '*'. Only sms_send_reserve() writes here, and only the service role
-- may call it. See docs/sms-login.md.
create table
  public.sms_send_counts (
    day date not null,
    -- E.164 number ("+1…"), or '*' for the day's total
    phone text not null,
    sent integer not null default 0,
    constraint sms_send_counts_pkey primary key (day, phone),
    constraint sms_send_counts_sent_check check (sent >= 0)
  );

alter table public.sms_send_counts enable row level security;

revoke all on public.sms_send_counts
from
  anon,
  authenticated;

-- Check both ceilings for today (UTC) and, only when both have room, count
-- one send for the phone and one for the total, atomically. The global row
-- is locked first, so concurrent calls queue on it and the total can never
-- pass its ceiling. A refusal counts nothing.
--
-- Returns { "outcome": "ok" | "phone_limit" | "global_limit",
--           "phone_sent": n, "global_sent": n } (counts after this call).
-- Also deletes counters older than 35 days, so the table stays small.
create or replace function public.sms_send_reserve (
  p_phone text,
  p_per_phone_limit integer,
  p_global_limit integer
) returns jsonb language plpgsql security definer
set
  search_path = public as $$
declare
  v_day date := (now() at time zone 'utc')::date;
  v_global integer;
  v_phone integer;
begin
  if p_phone is null or p_phone = '*' or p_phone !~ '^\+[1-9][0-9]{6,14}$' then
    raise exception 'bad_request';
  end if;

  insert into sms_send_counts (day, phone) values (v_day, '*') on conflict do nothing;
  select sent into v_global from sms_send_counts where day = v_day and phone = '*' for update;

  insert into sms_send_counts (day, phone) values (v_day, p_phone) on conflict do nothing;
  select sent into v_phone from sms_send_counts where day = v_day and phone = p_phone for update;

  if v_phone >= p_per_phone_limit then
    return jsonb_build_object('outcome', 'phone_limit', 'phone_sent', v_phone, 'global_sent', v_global);
  end if;

  if v_global >= p_global_limit then
    return jsonb_build_object('outcome', 'global_limit', 'phone_sent', v_phone, 'global_sent', v_global);
  end if;

  update sms_send_counts set sent = sent + 1 where day = v_day and phone in ('*', p_phone);

  delete from sms_send_counts where day < v_day - 35;

  return jsonb_build_object('outcome', 'ok', 'phone_sent', v_phone + 1, 'global_sent', v_global + 1);
end;
$$;

revoke all on function public.sms_send_reserve (text, integer, integer)
from
  public,
  anon,
  authenticated;

grant
execute on function public.sms_send_reserve (text, integer, integer) to service_role;
