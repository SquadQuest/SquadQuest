# SMS login through Telnyx Verify

The app logs people in with a code texted to their phone. This moves the
texting from Twilio Verify to **Telnyx Verify**, through GoTrue's **Send SMS
hook**, and adds abuse controls in front of it.

Status: built, **off**. Nothing changes on the running stack until an
operator follows [Cutover](#cutover). Production stays on the v1 stack
(self-hosted Supabase, `supabase/docker-compose.yml`).

## Why

On November 18, 2026 the Twilio Verify service behind SMS login was hit by
SMS pumping: about 150,000 code requests to foreign numbers in under an
hour, paid for by prepaid auto-recharge. SMS login has been off since. Two
things let it happen: any number in the world could ask for a code, and
nothing in our stack capped how many codes went out.

## How it works

1. The app calls `supabase.auth.signInWithOtp(phone: …)`
   (`lib/controllers/auth.dart`), which is `POST /auth/v1/otp`. Unchanged.
2. GoTrue generates a 6-digit code, stores its hash on the user, and, with
   the hook on, POSTs `{ user, sms: { otp } }` to the `send-sms-hook` edge
   function, signed with the hook secret.
3. `send-sms-hook` checks the signature, the number and the daily ceilings,
   then asks Telnyx Verify to text that exact code (`custom_code`).
4. The app calls `verifyOTP`; **GoTrue** checks the code against its own
   hash. Telnyx's verify-code endpoint is never called: Telnyx only
   delivers.

With the hook off, GoTrue goes back to its SMS provider settings
(`SMS_PROVIDER`, `TWILIO_VERIFY_*`), exactly as before.

## What it adds

| Object | File |
| --- | --- |
| edge function `send-sms-hook` | `supabase/functions/send-sms-hook/{index,handler,telnyx}.ts` |
| function tests | `supabase/functions/send-sms-hook/handler.test.ts` |
| table `sms_send_counts` + function `sms_send_reserve()` | `supabase/tables/sms_send_counts.sql` |
| SQL test | `supabase/tests/sms_send_counts.sql` |
| JWT exemption for `send-sms-hook` in the router | `supabase/functions/main/index.ts` |
| hook, OTP expiry, SMS rate limit, CAPTCHA and Telnyx settings, all read from `.env` with defaults that leave the hook off | `supabase/docker-compose.yml`, `supabase/.env.example` |

## Abuse controls

Each layer stands on its own; none depends on CAPTCHA.

| Control | Where | Setting |
| --- | --- | --- |
| Only US and Canadian numbers: `+1`, 10 digits, valid NANP area code and exchange, and not one of the other NANP countries (Jamaica, Dominican Republic, Bahamas and the rest of the Caribbean +1 codes, a common pumping target) | hook | code (`checkPhone`) |
| Per-phone ceiling per UTC day | hook + `sms_send_counts` | `SMS_HOOK_PER_PHONE_DAILY_LIMIT` (default 5) |
| Global ceiling per UTC day | hook + `sms_send_counts` | `SMS_HOOK_GLOBAL_DAILY_LIMIT` (default 100) |
| Fail closed: no secret, bad signature, counter error or Telnyx error means no send | hook | code |
| One JSON log line per request (outcome, reason, masked number `+1215•••0100`, user id, counts, Telnyx status). The code is never logged | hook | `docker compose logs functions` |
| Project-wide SMS sends per hour | GoTrue | `RATE_LIMIT_SMS_SENT` (default lowered 30 → 10) |
| One code per user per minute | GoTrue | `GOTRUE_SMS_MAX_FREQUENCY` (default 60s, unchanged) |
| Destinations allowlist: US and CA only | Telnyx profile | console (operator checklist) |
| Daily spend limit on | Telnyx profile | console (operator checklist) |
| No auto-recharge | Telnyx billing | console (operator checklist) |
| Turnstile CAPTCHA on the send-code call | GoTrue + app | off; needs an app release ([follow-up](#captcha-follow-up)) |

A refusal counts nothing. The counter counts reserved sends before Telnyx is
called, so a Telnyx failure still uses one of the day's sends; that errs on
the side of spending less.

Messages the app shows: an unsupported number gets "SMS login is only
available for US and Canadian phone numbers." (400); the per-phone ceiling
gets 429; the global ceiling, a Telnyx outage, bad Telnyx credentials or an
exhausted spend limit all get the same 503 "temporarily unavailable", so a
caller cannot tell them apart.

## GoTrue facts this relies on (v2.171.0)

Read from the `supabase/auth` source at tag `v2.171.0`, the image in
`docker-compose.yml`:

- **Hook URI** (`internal/conf/configuration.go`,
  `ValidateExtensibilityPoint`): `pg-functions://`, `https://` to any host,
  or `http://` **only** to `localhost`, `127.0.0.1`, `::1` or
  `host.docker.internal`. So `http://functions:9000/…` or
  `http://kong:8000/…` inside the compose network is rejected at startup.
  The two usable URIs are
  `http://host.docker.internal:8000/functions/v1/send-sms-hook` (Kong's
  published port on the host; `extra_hosts` on the `auth` service maps the
  name on Linux) and `https://<supabase host>/functions/v1/send-sms-hook`
  (through Caddy, as the app reaches it).
- **Request** (`internal/hooks/v0hooks/manager.go`, `runHTTPHook`): POST with
  `webhook-id`, `webhook-timestamp` and `webhook-signature` headers
  (Standard Webhooks, HMAC-SHA256, one `v1,<sig>` per secret joined by
  `", "`) and **no** `Authorization` header. 5-second timeout, up to 3
  attempts on network errors.
- **Response** (same file, and `InvokeHook`): must be 200/202/204 with
  `Content-Type: application/json`. The body is parsed as JSON, so an empty
  body fails; the hook answers `{}`. `{"error":{"http_code","message"}}`
  with status 200 becomes that HTTP error for the app. A 400 or 401 status
  is reported as a generic 500 and the message is lost; 429/503 with
  `retry-after` makes GoTrue retry. So the hook always answers 200 to
  GoTrue.
- **Payload** (`v0hooks.SendSMSInput`): `user` (with `phone` as digits
  without `+`, e.g. `15555550100`, and `new_phone` during a phone change)
  and `sms.otp`.
- **Verification with the hook on** (`internal/api/verify.go`): GoTrue
  calls Twilio Verify's check only when `!Hook.SendSMS.Enabled &&
  provider == twilio_verify`; with the hook on it checks its own hash. So
  `SMS_PROVIDER=twilio_verify` may stay set: the hook takes over sending and
  checking moves to GoTrue. GoTrue does not validate the SMS provider
  settings at startup (`Sms` is not in `GlobalConfiguration.Validate`).
- **SMS rate limit** (`internal/api/phone.go`): `RATE_LIMIT_SMS_SENT` is
  applied only when `GOTRUE_SMS_AUTOCONFIRM` is **false**.
  `.env.example` sets `ENABLE_PHONE_AUTOCONFIRM=true`; if production does
  too, this GoTrue limit does nothing and the hook's ceilings are the only
  count. Check before relying on it.
- **Code expiry**: GoTrue's own codes expire after `GOTRUE_SMS_OTP_EXP`
  seconds, default 60. With Twilio Verify, Twilio owned expiry (about 10
  minutes). The runbook sets 300.
- **CAPTCHA** (`internal/api/api.go`, `middleware.go`): once on, required
  on `/otp`, `/signup`, `/resend`, `/magiclink` and `/token` (password
  grant included; refresh-token grants are exempt).

Supabase's hook docs:
<https://supabase.com/docs/guides/auth/auth-hooks/send-sms-hook>.
Their examples return non-200 statuses for errors; at v2.171.0 that loses
the message, hence the 200-only rule above.

## Telnyx

`POST https://api.telnyx.com/v2/verifications/sms`, `Authorization: Bearer
<API key>`, body `{ phone_number, verify_profile_id, custom_code }`; 200
returns `data.id` and `data.status`; errors return
`{ errors: [{ code, title, detail }] }`
(<https://developers.telnyx.com/api-reference/verify/trigger-sms-verification>).

Mapping: 401/403/404 → `auth`, 402 → `funds`, 429 → `rate_limited`, other
4xx → `rejected` (shown as "We could not send a code to this number."),
5xx/timeout (4 seconds)/network → `unavailable`.

Profile settings
(<https://developers.telnyx.com/api-reference/verify/update-verify-profile.md>):
`sms.whitelisted_destinations` (ISO country codes; `["*"]` allows all),
`daily_spend_limit_enabled`, `daily_spend_limit` (USD).

Open: whether Telnyx prices or treats a `custom_code` verification
differently from one where Telnyx makes the code, and what Telnyx's
default message template says about expiry (match it to `SMS_OTP_EXP`).

## Configuration

All in the production host's `supabase/.env` (the root `.env` next to
`docker-compose.yml`), never in git.

| Variable | Used by | Value |
| --- | --- | --- |
| `SEND_SMS_HOOK_ENABLED` | auth | `true` to turn the hook on; default `false` |
| `SEND_SMS_HOOK_URI` | auth | see [GoTrue facts](#gotrue-facts-this-relies-on-v21710) |
| `SEND_SMS_HOOK_SECRET` | auth + functions | `v1,whsec_<base64 of 32 random bytes>` |
| `TELNYX_API_KEY` | functions | Telnyx API key |
| `TELNYX_VERIFY_PROFILE_ID` | functions | the Verify profile's id |
| `SMS_HOOK_PER_PHONE_DAILY_LIMIT` | functions | default 5 |
| `SMS_HOOK_GLOBAL_DAILY_LIMIT` | functions | default 100; `0` refuses every send |
| `SMS_OTP_EXP` | auth | seconds; default 60, runbook 300 |
| `RATE_LIMIT_SMS_SENT` | auth | per hour; default 10 |
| `CAPTCHA_ENABLED`, `CAPTCHA_PROVIDER`, `CAPTCHA_SECRET` | auth | off until the app sends a token |

The functions container takes these from the root `.env` through
`docker-compose.yml`, like the existing `TWILIO_*` values; the main router
passes its whole environment to each function worker.

## Cutover

Run on the production host, from the v1 checkout's `supabase/` directory,
after this branch is merged to `v1`.

1. **Telnyx console**, on the Verify profile:
   - SMS destinations allowlist: `US`, `CA` only (no `*`).
   - Daily spend limit: on, set to a small number of dollars.
   - Billing: auto-recharge **off**; keep a small prepaid balance.
   - Note the profile id and create an API key for this use.
2. Update the checkout: `git pull` on `v1`. `functions/send-sms-hook/`
   becomes reachable at once, and refuses everything (401) until its secret
   is set.
3. Back up: `docker compose exec -T db pg_dump -U postgres -Fc postgres > ~/pre-sms-hook-$(date +%F).dump`
4. Create the counter table and function:

   ```bash
   docker compose exec -T db psql -v ON_ERROR_STOP=1 --no-password --no-psqlrc \
     -U postgres --single-transaction < tables/sms_send_counts.sql
   docker compose exec -T db psql -U postgres -c "NOTIFY pgrst, 'reload schema'"
   ```

5. Check the JWT mode: `grep FUNCTIONS_VERIFY_JWT .env`. Either value works
   with this branch (the router exempts `send-sms-hook`), but the router
   change only loads when the `functions` container restarts (step 7).
6. In `.env`, set:

   ```bash
   SEND_SMS_HOOK_SECRET="v1,whsec_$(openssl rand -base64 32)"   # generate once, paste the value
   TELNYX_API_KEY=...
   TELNYX_VERIFY_PROFILE_ID=...
   SMS_HOOK_PER_PHONE_DAILY_LIMIT=5
   SMS_HOOK_GLOBAL_DAILY_LIMIT=100
   SMS_OTP_EXP=300
   RATE_LIMIT_SMS_SENT=10
   SEND_SMS_HOOK_URI=http://host.docker.internal:8000/functions/v1/send-sms-hook
   SEND_SMS_HOOK_ENABLED=false        # still off for now
   ```

   (Use `KONG_HTTP_PORT` instead of `8000` if it differs.)
7. Restart functions with the new environment and router:
   `docker compose up -d functions`
8. Check the auth container can reach the hook, and that an unsigned call
   is refused (expect `401` and `{"error":"unauthorized"}`):

   ```bash
   docker compose up -d auth        # picks up extra_hosts, hook still off
   docker compose exec auth wget -S -O- --post-data='{}' \
     --header='Content-Type: application/json' "$(grep ^SEND_SMS_HOOK_URI= .env | cut -d= -f2-)"
   ```

   If it cannot connect, switch `SEND_SMS_HOOK_URI` to the `https://` form
   (`https://<supabase host>/functions/v1/send-sms-hook`) and repeat.
9. Turn the hook on: `SEND_SMS_HOOK_ENABLED=true` in `.env`, then
   `docker compose up -d auth`. If `SMS_PROVIDER`/`ENABLE_PHONE_SIGNUP` were
   changed to switch SMS off after the incident, set phone signup back on
   now. `docker compose logs auth | tail` must show no config error.
10. One test: log in from the app with the owner's own phone. Expect one
    text, a successful login, and one line in
    `docker compose logs functions | grep sms_hook` with `"outcome":"sent"`.
11. Watch for a day: `docker compose logs functions | grep '"event":"sms_hook"'`
    and the counters:
    `docker compose exec -T db psql -U postgres -c "select * from sms_send_counts order by day desc, sent desc limit 20"`.

## Rollback

Each step stands alone; stop at the one that is enough.

1. **Stop all sends, keep everything else** (the reviewer's password login
   keeps working): `SMS_HOOK_GLOBAL_DAILY_LIMIT=0` in `.env`, then
   `docker compose up -d functions`. Every code request gets 503.
2. **Hook off**: `SEND_SMS_HOOK_ENABLED=false`, `docker compose up -d auth`.
   GoTrue goes back to the `SMS_PROVIDER` settings (Twilio Verify), i.e.
   the state before cutover.
3. **SMS login off entirely**: whatever production used after the incident
   (for example `ENABLE_PHONE_SIGNUP=false`, which also stops the phone +
   password test login), then `docker compose up -d auth`.
4. **Remove the objects**:

   ```bash
   docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres --single-transaction -c "
     drop function public.sms_send_reserve(text, integer, integer);
     drop table public.sms_send_counts;"
   docker compose exec -T db psql -U postgres -c "NOTIFY pgrst, 'reload schema'"
   ```

   Then revert the merge on `v1` and `git pull`.

## Testing

- **Function**: `deno test supabase/functions/send-sms-hook/handler.test.ts`
  (in-memory counter, mocked Telnyx `fetch`, no network). Without a local
  Deno:
  `docker run --rm --network none -v "$PWD/supabase/functions:/fn:ro" -w /fn denoland/deno:2.1.4 test --no-remote send-sms-hook/handler.test.ts`
- **Ceilings**: against a local database with the schema loaded:
  `docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres < tests/sms_send_counts.sql`;
  prints `sms_send_counts: all checks passed`.

## CAPTCHA follow-up

GoTrue's Turnstile check is ready in config (`CAPTCHA_*`, off). Turning it
on before the app sends a token breaks login for every installed build,
including the store reviewer's password login. The app change:

- Add a Turnstile widget to the phone step (`lib/ui/login/widgets/phone_form.dart`),
  e.g. a WebView-based Turnstile package for Flutter, with a Turnstile site
  key for the app's domains.
- Pass its token: in `lib/controllers/auth.dart`,
  `supabase.auth.signInWithOtp(phone: phone, captchaToken: token)` (and
  `signInWithPassword(…, captchaToken: token)` for the test phone).
  `gotrue` 2.18.0 (in `pubspec.lock`) already takes `captchaToken`.
- Ship that build, set a minimum supported version so older builds are
  told to update, then set `CAPTCHA_ENABLED=true` and `CAPTCHA_SECRET`.

## Known risks

- **High-cost ranges inside +1 are not blocked.** The
  hook blocks the other NANP countries; Telnyx's allowlist is the second
  check. A US or Canadian number that passes the NANP check is sent to,
  whatever it costs; the ceilings and the spend limit bound the total.
- **Counters are per UTC day**, so a burst just before and just after
  midnight UTC can reach twice the per-phone ceiling.
- **The global ceiling is shared by real users and attackers.** Under
  attack, real users are refused once it is reached. That is the intended
  trade: bounded cost over availability.
- **Phone change by SMS is refused.** The app does not use it; the hook
  answers 400 rather than texting a code meant for a new number to the old
  one.
