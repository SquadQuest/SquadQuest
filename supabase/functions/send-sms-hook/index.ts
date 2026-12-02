// send-sms-hook: Supabase Auth "Send SMS hook" that delivers GoTrue's login
// codes through Telnyx Verify, with US/Canada-only numbers and daily
// ceilings per phone and in total. Called by GoTrue only, authenticated by
// the Standard Webhooks signature (SEND_SMS_HOOK_SECRET, the same value as
// GOTRUE_HOOK_SEND_SMS_SECRETS). Inert until GoTrue is pointed at it and
// the secret is set: without a secret every request is refused with 401.
// Design and runbook: docs/sms-login.md.
import { serve } from "../_shared/http.ts";
import { getServiceRoleSupabaseClient } from "../_shared/supabase.ts";
import { createHandler, ReserveResult, SendCounter } from "./handler.ts";
import { createTelnyxSender } from "./telnyx.ts";

function intEnv(name: string, fallback: number): number {
  const value = Number(Deno.env.get(name));
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

const supabase = getServiceRoleSupabaseClient();

const counter: SendCounter = {
  async reserve(phone, perPhoneLimit, globalLimit) {
    // tables/sms_send_counts.sql
    const { data } = await supabase
      .rpc("sms_send_reserve", {
        p_phone: phone,
        p_per_phone_limit: perPhoneLimit,
        p_global_limit: globalLimit,
      })
      .throwOnError();
    return data as ReserveResult;
  },
};

serve(createHandler({
  config: {
    secret: Deno.env.get("SEND_SMS_HOOK_SECRET") ?? "",
    perPhoneDailyLimit: intEnv("SMS_HOOK_PER_PHONE_DAILY_LIMIT", 5),
    globalDailyLimit: intEnv("SMS_HOOK_GLOBAL_DAILY_LIMIT", 100),
  },
  counter,
  sender: createTelnyxSender({
    apiKey: Deno.env.get("TELNYX_API_KEY") ?? "",
    verifyProfileId: Deno.env.get("TELNYX_VERIFY_PROFILE_ID") ?? "",
  }),
  // one JSON line per request; `docker compose logs functions` shows them
  log: (entry) => console.log(JSON.stringify(entry)),
}));
