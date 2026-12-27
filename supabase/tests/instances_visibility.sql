-- Who can read an event: row level security checks for instances, the
-- friends_of_friends flag and friends_of_friends_ids().
--
-- Runs against a LOCAL database that has the SquadQuest schema loaded (see
-- docs/friends-of-friends-visibility.md § Testing). Everything happens inside
-- one transaction that is rolled back, so it leaves nothing behind. Any
-- failed check raises and stops the script (run psql with -v ON_ERROR_STOP=1).
--
-- Invented people only. The host's friendships, and the second hops:
--
--   host ── accepted ─→ friend_a ── accepted ─→ fof_a        both edges "forward"
--   host ←─ accepted ── friend_b ←─ accepted ── fof_b        both edges "backward"
--                       friend_a ── requested → pending_far
--                       friend_a ←─ declined ── declined_far
--   host ── requested → asked ───── accepted ─→ pending_near
--   host ←─ declined ── refused ─── accepted ─→ declined_near
--   stranger ── accepted ─→ stranger_friend                  not connected to the host
begin;

create temporary table people (name text primary key, id uuid not null) on commit drop;

insert into
  people (name, id)
select
  name,
  ('00000000-0000-4000-8000-0000000001' || lpad(ordinality::text, 2, '0'))::uuid
from
  unnest(array[
    'host', 'friend_a', 'friend_b', 'fof_a', 'fof_b', 'pending_far', 'declined_far',
    'asked', 'pending_near', 'refused', 'declined_near', 'stranger', 'stranger_friend'
  ]) with ordinality as t (name, ordinality);

insert into
  auth.users (id, aud, role)
select
  id, 'authenticated', 'authenticated'
from
  people;

insert into
  public.profiles (id, first_name, last_name, phone)
select
  id, name, 'Example', '+155555502' || right(id::text, 2)
from
  people;

insert into
  public.friends (requester, requestee, status)
select
  a.id, b.id, edge.status::public.friend_status
from
  (values
    ('host', 'friend_a', 'accepted'),
    ('friend_b', 'host', 'accepted'),
    ('friend_a', 'fof_a', 'accepted'),
    ('fof_b', 'friend_b', 'accepted'),
    ('friend_a', 'pending_far', 'requested'),
    ('declined_far', 'friend_a', 'declined'),
    ('host', 'asked', 'requested'),
    ('asked', 'pending_near', 'accepted'),
    ('refused', 'host', 'declined'),
    ('refused', 'declined_near', 'accepted'),
    ('stranger', 'stranger_friend', 'accepted')
  ) as edge (requester, requestee, status)
  join people a on a.name = edge.requester
  join people b on b.name = edge.requestee;

insert into
  public.instances (title, created_by, status, visibility, friends_of_friends, location_description, rally_point)
select
  event.title, people.id, event.status::public.instance_status,
  event.visibility::public.instance_visibility, event.flag, 'Somewhere', 'POINT(-75.16 39.95)'
from
  people,
  (values
    ('fof', 'live', 'friends', true),
    ('fof canceled', 'canceled', 'friends', true),
    ('fof draft', 'draft', 'friends', true),
    ('friends', 'live', 'friends', false),
    ('private', 'live', 'private', false),
    ('public', 'live', 'public', false)
  ) as event (title, status, visibility, flag)
where
  people.name = 'host';

-- What each person sees of the host's events, and whether the host is in
-- the set friends_of_friends_ids() returns to them.
create temporary table expected (name text, titles text, second_degree boolean) on commit drop;

insert into
  expected
values
  ('host', 'fof, fof canceled, fof draft, friends, private, public', false),
  ('friend_a', 'fof, fof canceled, friends, public', false),
  ('friend_b', 'fof, fof canceled, friends, public', false),
  ('fof_a', 'fof, fof canceled, public', true),
  ('fof_b', 'fof, fof canceled, public', true),
  ('pending_far', 'public', false),
  ('declined_far', 'public', false),
  ('asked', 'public', false),
  ('pending_near', 'public', false),
  ('refused', 'public', false),
  ('declined_near', 'public', false),
  ('stranger', 'public', false),
  ('stranger_friend', 'public', false);

do $$
declare
  person record;
  host uuid := (select id from people where name = 'host');
  seen text;
  second_degree boolean;
  includes_self boolean;
begin
  assert (select count(*) from people) = (select count(*) from expected), 'every person is checked';

  for person in select p.id, e.* from expected e join people p using (name) loop
    perform
      set_config('request.jwt.claims', json_build_object('sub', person.id, 'role', 'authenticated')::text, true),
      -- older auth.uid() reads the single claim
      set_config('request.jwt.claim.sub', person.id::text, true);
    set local role authenticated;

    select string_agg(title, ', ' order by title collate "C") into seen
      from public.instances where created_by = host;
    second_degree := host in (select public.friends_of_friends_ids());
    includes_self := person.id in (select public.friends_of_friends_ids());

    reset role;

    assert seen = person.titles, format('%s sees "%s", expected "%s"', person.name, seen, person.titles);
    assert second_degree = person.second_degree, format('%s: second degree is %s', person.name, second_degree);
    assert not includes_self, format('%s is in their own set', person.name);
  end loop;
end $$;

-- ── an RSVP keeps access after the friendship ends ───────────────────
insert into
  public.instance_members (instance, member, created_by, status)
select
  i.id, p.id, p.id, 'yes'
from
  public.instances i, people p
where
  i.title = 'fof' and i.created_by = (select id from people where name = 'host')
  and p.name = 'fof_a';

delete from public.friends
where
  requester = (select id from people where name = 'friend_a')
  and requestee = (select id from people where name = 'fof_a');

select
  set_config('request.jwt.claims', json_build_object('sub', id, 'role', 'authenticated')::text, true),
  set_config('request.jwt.claim.sub', id::text, true)
from
  people
where
  name = 'fof_a';

set local role authenticated;

do $$
begin
  assert (select string_agg(title, ', ' order by title collate "C") from public.instances
          where title in ('fof', 'fof canceled', 'friends')) = 'fof',
    'only the event they answered stays readable';
end $$;

reset role;

-- ── anonymous ────────────────────────────────────────────────────────
select
  set_config('request.jwt.claims', '{"role":"anon"}', true),
  set_config('request.jwt.claim.sub', '', true);

set local role anon;

do $$
begin
  assert (select string_agg(title, ', ') from public.instances
          where title in ('fof', 'fof canceled', 'fof draft', 'friends', 'private', 'public')) = 'public',
    'anon sees only the public event';
  begin
    perform public.friends_of_friends_ids();
    raise exception 'FAIL: anon called friends_of_friends_ids';
  exception when insufficient_privilege then null;
  end;
end $$;

reset role;

-- ── the flag, written as the host ────────────────────────────────────
select
  set_config('request.jwt.claims', json_build_object('sub', id, 'role', 'authenticated')::text, true),
  set_config('request.jwt.claim.sub', id::text, true)
from
  people
where
  name = 'host';

set local role authenticated;

do $$
declare
  level public.instance_visibility;
  event record;
begin
  -- only together with friends visibility, on insert and on update
  foreach level in array array['private', 'public', null]::public.instance_visibility[] loop
    begin
      insert into public.instances (title, visibility, friends_of_friends, location_description, rally_point)
      values ('bad', level, true, 'Somewhere', 'POINT(-75.16 39.95)');
      raise exception 'FAIL: flag accepted on a new % event', level;
    exception when check_violation then null;
    end;
  end loop;
  begin
    update public.instances set friends_of_friends = true where title = 'public' and created_by = auth.uid();
    raise exception 'FAIL: flag accepted on an existing public event';
  exception when check_violation then null;
  end;

  -- An app from before the flag saves with an upsert that does not name the
  -- column. Same level: the flag stays.
  select * into event from public.instances where title = 'fof' and created_by = auth.uid();
  insert into public.instances as i (id, title, visibility, location_description, rally_point)
  values (event.id, 'fof edited', 'friends', 'Elsewhere', event.rally_point)
  on conflict (id) do update set
    id = excluded.id, title = excluded.title, visibility = excluded.visibility,
    location_description = excluded.location_description, rally_point = excluded.rally_point;
  assert (select friends_of_friends and title = 'fof edited' from public.instances where id = event.id),
    'an old app''s edit keeps the flag';

  -- Another level: the save goes through and the flag is cleared for good.
  insert into public.instances as i (id, title, visibility, location_description, rally_point)
  values (event.id, 'fof edited', 'public', 'Elsewhere', event.rally_point)
  on conflict (id) do update set
    id = excluded.id, title = excluded.title, visibility = excluded.visibility,
    location_description = excluded.location_description, rally_point = excluded.rally_point;
  assert (select visibility = 'public' and not friends_of_friends from public.instances where id = event.id),
    'an old app moving the event to public clears the flag';
  update public.instances set visibility = 'friends' where id = event.id;
  assert (select not friends_of_friends from public.instances where id = event.id),
    'going back to friends does not bring the flag back';
end $$;

reset role;

select
  'instances_visibility: all checks passed' as result;

rollback;
