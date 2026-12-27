# Friends of friends events

A fourth audience for events, between Friends and Public. The host's friends
**and their friends** can see the event and RSVP to it. The event form's
"Who" picker offers it as **Friends of friends**: "Your friends and their
friends can see this event". Event cards and the event info line show it with
its own icon.

"Friend" always means an accepted friendship, whichever side sent the request.

## What it adds

| Object | File |
| --- | --- |
| column `instances.friends_of_friends`, its check constraint and the trigger `instance_clear_friends_of_friends` | `supabase/tables/instances_friends_of_friends.sql` |
| function `friends_of_friends_ids()` | same file |
| index `friends_requestee_idx` | same file |
| extended read policy for friends events | `supabase/policies/instances.sql` |
| RSVP access rules | `supabase/functions/rsvp/access.ts` |
| push audience rules | `supabase/functions/set-event-topic/audience.ts` |
| `InstanceAudience`, the four choices the app shows | `lib/models/instance.dart` |
| tests | `supabase/tests/instances_visibility.sql`, `access.test.ts` and `audience.test.ts` next to the functions, `test/models/instance_test.dart`, `test/ui/event_form/`, `test/ui/core/` |

## How it is stored

| Choice in the app | `visibility` | `friends_of_friends` |
| --- | --- | --- |
| Private | `private` | false |
| Friends | `friends` | false |
| Friends of friends | `friends` | **true** |
| Public | `public` | false |

It is a flag and not a new `instance_visibility` value because installed apps
look the value up strictly: one event with a value they don't know would fail
their whole event list. They ignore a column they don't know.

The flag means something only on a friends event. The check constraint
`instances_friends_of_friends_visibility` rejects it on any other level,
including a null `visibility`.

From this version on, the app reads a visibility it doesn't know as private
instead of failing.

## Who can do what

"Second degree" is an accepted friend of an accepted friend of the host.

| Enforcement point | Host | Friend | Second degree | Anyone else signed in | Signed out |
| --- | --- | --- | --- | --- | --- |
| Read the event (policy on `instances`), `live` or `canceled` | yes | yes | **yes, when flagged** | only with an RSVP or invitation | no |
| Read the event as a `draft` | yes | no | no | no | no |
| RSVP (`rsvp` function) | yes | yes | **yes, when flagged** | only with an RSVP or invitation | no |
| "Event posted" push (`set-event-topic` function) | no | yes, if subscribed to the topic | no | no | no |
| Chat (policies on `event_messages`) | with an RSVP or invitation | same | same | same | no |
| Live location (policy on `location_points`) | their own friends' only | same | same | same | no |

### `friends_of_friends_ids()`

Returns the ids of the hosts whose flagged events the caller may see. The read
policy and the `rsvp` function both use it, so the rule is written once.

- `SECURITY DEFINER`, because nobody can read a friendship between two other
  people. It takes no argument and answers only for `auth.uid()`, so it can't
  be used to look into someone else's friendships.
- Executable by `authenticated`, not by `anon`.
- It returns ids only, of people `get-friends-network` already lists for the
  same caller.
- It does not use the `friends_network` view, which also counts friend
  requests that have not been accepted.
- The policy uses it as `created_by IN (SELECT friends_of_friends_ids())`, so
  Postgres runs it once per query, not once per event.

### Functions

- `rsvp` checks for an accepted friendship, then, on a flagged event, calls
  `friends_of_friends_ids()` with the caller's own login. A visibility it
  doesn't know is refused.
- `rsvp` reads what it needs to notify the host (`fcm_token`, notification
  settings) as the service role. It used to read the host's profile as the
  caller, which fails for anyone who isn't the host's friend: their RSVP was
  saved and then answered with an error. This also affected public events.
- `_shared/supabase.ts` makes one client per request for calls made as the
  caller, so the login used is always that of the current request.
- `set-event-topic` sends no push for a visibility it doesn't know.

## Unchanged on purpose

- **Live location** stays between direct friends.
- **Invitations** still need a direct friendship between the inviter and the
  person invited.
- **Pushes**: posting a flagged event notifies the host's friends, as for any
  friends event. Second-degree people find it in the app. Notification
  settings and their wording are the same.
- **The attendee list** follows the same rules. Second-degree viewers see
  first names, and "Friend of …" where they have a friend in common.
- **Chat** still needs an RSVP or an invitation.
- **An RSVP keeps access**: someone who answered can still open the event if a
  friendship on the path ends later, as for friends events today.
- **The home feed** lists these events with the other non-public ones.
- **The signed-out event page** shows public events only.

A pending or declined friend request directly between the viewer and the host
does not matter either way: the viewer sees a flagged event only if they have
an accepted friend in common, and sees it if they do.

## Older app versions

- **Reading**: the event shows as "Friends Only". Second-degree people on an
  old version see it too, since the database decides.
- **Editing without changing the level**: the flag stays. The app saves with
  an upsert that sends only the columns it knows (`Instance.toMap()`,
  `InstancesController.save()`), and Postgres updates only those.
- **Changing the level to Private or Public**: the flag is cleared. The app
  doesn't send the column, so without help the check constraint would reject
  the save. The trigger `instance_clear_friends_of_friends` clears it.
- **Duplicating**: the copy is friends-only, because the old app doesn't know
  about the flag. A current app copies the level.

An old app can't narrow a flagged event to friends only by itself, because it
already shows it as "Friends Only". Changing it to Private and back to Friends,
saving each time, does it.

## How this reaches production

There is no migration tool on `v1`; see
[How SQL and functions reach production on v1](guest-rsvp.md#how-sql-and-functions-reach-production-on-v1).
Run on the production host, from the v1 checkout's `supabase/` directory,
after this branch is merged to `v1`. **The order matters: SQL, then functions,
then the app.**

1. Back up: `docker compose exec -T db pg_dump -U postgres -Fc postgres > ~/pre-friends-of-friends-$(date +%F).dump`
2. Apply the SQL from the fetched branch, without pulling yet. The column,
   constraint, function, index and policy go in together, in one transaction:

   ```bash
   git fetch origin
   { git show origin/v1:supabase/tables/instances_friends_of_friends.sql
     echo 'drop policy "Creator & friends & members can read friends instances" on public.instances;'
     git show origin/v1:supabase/policies/instances.sql \
       | sed -n '/^create policy "Creator & friends & members can read friends instances"/,/^  );$/p'
   } | docker compose exec -T db psql -v ON_ERROR_STOP=1 --no-password --no-psqlrc \
         -U postgres --single-transaction
   docker compose exec -T db psql -U postgres -c "NOTIFY pgrst, 'reload schema'"
   ```

3. Check it (expect `t|f|t`: signed-in users can run the function, `anon`
   can't, and the policy uses it):

   ```bash
   docker compose exec -T db psql -U postgres -tAc "
     select has_function_privilege('authenticated', 'public.friends_of_friends_ids()', 'execute'),
            has_function_privilege('anon', 'public.friends_of_friends_ids()', 'execute'),
            exists (select 1 from pg_policies where tablename = 'instances'
                    and qual like '%friends_of_friends_ids%')"
   ```

4. `git pull` on `v1`. The new functions are live for new workers right away;
   a worker that is already running keeps the old code for up to a minute.
5. Smoke test with the app version people already have: post a friends event,
   edit it, and RSVP to it from a friend's account.
6. Release the app (web, Android, iOS) with the updated privacy policy.
7. Smoke test with the new version: post a Friends of friends event, open it
   and RSVP from the account of a friend's friend, and check that an account
   with no friend in common doesn't see it.

Why each step is safe:

- After step 2 nothing is flagged and no released app can set the flag. If a
  flag were set by hand at this point, the read policy already understands it
  and the old `rsvp` function refuses second-degree people.
- The new functions also work without the SQL: a missing flag reads as false.
- The new app must not come before step 2. It sends `friends_of_friends` with
  every save, and the API refuses a column it doesn't know, so no event could
  be saved. The same goes for preview builds of this branch used against
  production.

## Rollback

Each step stands alone; stop at the one that is enough.

1. **Turn it off.** Flagged events become friends-only at once, for reading
   and for new RSVPs. Nothing is lost, and every app version keeps working:

   ```bash
   docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -c "
     create or replace function public.friends_of_friends_ids() returns setof uuid
     as 'select null::uuid where false'
     language sql stable security definer set search_path = public, pg_temp;"
   ```

   People who already answered keep access through their RSVP. The app still
   offers the choice, which now acts like Friends. To turn it back on, run the
   `CREATE FUNCTION` statement from
   `supabase/tables/instances_friends_of_friends.sql` again as `CREATE OR
   REPLACE FUNCTION`.
2. **Take the choice out of the app** with a new release.
3. **Revert the functions**: revert the merge on `v1` and `git pull`. This
   also undoes the RSVP and per-request client fixes, so prefer step 1.
4. **Remove the SQL**, only if no app version that sends the column was ever
   released. Otherwise every save from those versions fails; leave the
   column in place. This restores the read policy from the commit before this
   change (`5acc6b7`):

   ```bash
   { echo 'drop policy "Creator & friends & members can read friends instances" on public.instances;'
     git show 5acc6b7:supabase/policies/instances.sql \
       | sed -n '/^create policy "Creator & friends & members can read friends instances"/,/^  );$/p'
     echo 'drop function public.friends_of_friends_ids();'
     echo 'drop trigger instance_clear_friends_of_friends on public.instances;'
     echo 'drop function public.instances_clear_friends_of_friends();'
     echo 'drop index public.friends_requestee_idx;'
     echo 'alter table public.instances drop column friends_of_friends;'
   } | docker compose exec -T db psql -v ON_ERROR_STOP=1 --no-password --no-psqlrc \
         -U postgres --single-transaction
   docker compose exec -T db psql -U postgres -c "NOTIFY pgrst, 'reload schema'"
   ```

   The constraint goes with the column.

## Testing

- **Read policy, constraint and old-app edits**: against a local database with
  the schema loaded (`./squadquest-init.sh` on the local stack), from
  `supabase/`:
  `docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres < tests/instances_visibility.sql`.
  The script runs in a transaction it rolls back and prints
  `instances_visibility: all checks passed`.
- **Function rules**: from the repository root,
  `deno test supabase/functions/rsvp/access.test.ts supabase/functions/set-event-topic/audience.test.ts`
- **App**: `flutter test test/models test/ui/event_form test/ui/core`
