-- "Friends of friends" events: a flag on friends-only events that also lets
-- accepted friends of the host's accepted friends read (and RSVP to) them.
-- See docs/friends-of-friends-visibility.md.
--
-- Changes objects that earlier files created, so this file must run after
-- instances and friends. squadquest-init.sh runs instances first and the rest
-- of tables/*.sql in glob order, where "friends" sorts before "instances_".
-- On a running database, apply it by hand together with the read policy in
-- policies/instances.sql (docs/friends-of-friends-visibility.md § How this
-- reaches production).

-- 1. The flag. Not a new instance_visibility value: installed apps look the
-- value up strictly and would fail their whole event list on one they do not
-- know. They ignore a column they do not know.
alter table public.instances
add column friends_of_friends boolean not null default false,
-- IS NOT DISTINCT FROM because visibility is nullable, and a CHECK that
-- evaluates to NULL passes
add constraint instances_friends_of_friends_visibility check (
  not friends_of_friends
  or visibility is not distinct from 'friends'
);

-- 2. Apps from before the flag save an event without naming the column, so
-- moving a flagged event to private or public from one of them would leave
-- the flag set and fail the constraint. Clear it for them. A write that sets
-- the flag itself on an event that is not friends-only is still rejected.
CREATE FUNCTION public.instances_clear_friends_of_friends () RETURNS TRIGGER AS $$
BEGIN
  IF OLD.friends_of_friends
    AND NEW.visibility IS DISTINCT FROM 'friends'
  THEN
    NEW.friends_of_friends = false;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE TRIGGER instance_clear_friends_of_friends BEFORE
UPDATE OF visibility ON public.instances FOR EACH ROW
EXECUTE FUNCTION public.instances_clear_friends_of_friends ();

-- 3. Looking up a user's friends in both directions. (requester, requestee)
-- is already indexed by its unique constraint.
create index friends_requestee_idx on public.friends (requestee);

-- 4. The hosts whose flagged events the caller may see: accepted friends of
-- the caller's accepted friends. Someone who is also a direct friend can be
-- in the set; the caller never is.
--
-- SECURITY DEFINER because a user cannot read the friendships between two
-- other people. It takes no argument on purpose: it only ever answers for
-- auth.uid(). Do not use the friends_network view for access: it also counts
-- requests that have not been accepted.
CREATE FUNCTION public.friends_of_friends_ids () RETURNS SETOF uuid AS $$
  WITH direct_friends AS (
    SELECT requestee AS id
    FROM public.friends
    WHERE requester = auth.uid() AND status = 'accepted'
    UNION
    SELECT requester
    FROM public.friends
    WHERE requestee = auth.uid() AND status = 'accepted'
  )
  SELECT f.requestee
  FROM direct_friends d
  JOIN public.friends f ON f.requester = d.id
  WHERE f.status = 'accepted' AND f.requestee <> auth.uid()
  UNION
  SELECT f.requester
  FROM direct_friends d
  JOIN public.friends f ON f.requestee = d.id
  WHERE f.status = 'accepted' AND f.requester <> auth.uid();
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION public.friends_of_friends_ids ()
FROM
  public,
  anon;

GRANT
EXECUTE ON FUNCTION public.friends_of_friends_ids () TO authenticated;
