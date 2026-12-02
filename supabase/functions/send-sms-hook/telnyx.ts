// Telnyx Verify: send a caller-supplied code by SMS.
//
// POST https://api.telnyx.com/v2/verifications/sms
//   Authorization: Bearer <TELNYX_API_KEY>
//   { "phone_number": "+1…", "verify_profile_id": "<uuid>", "custom_code": "123456" }
// 200 -> { "data": { "id", "status", … } }; errors -> { "errors": [{ "code", "title", "detail" }] }
// https://developers.telnyx.com/api-reference/verify/trigger-sms-verification
//
// Only delivery. GoTrue checks the code at /verify, so Telnyx's verify-code
// endpoint is never called. No Deno or Supabase imports: `fetch` is
// injected so handler.test.ts can mock it.

import type { SmsSender, TelnyxResult } from "./handler.ts";

export const TELNYX_VERIFY_SMS_URL =
  "https://api.telnyx.com/v2/verifications/sms";
/** GoTrue gives the whole hook 5 seconds (DefaultHTTPHookTimeout). */
export const TELNYX_TIMEOUT_MS = 4000;

export interface TelnyxConfig {
  apiKey: string;
  verifyProfileId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function classifyTelnyxStatus(
  status: number,
): Extract<TelnyxResult, { ok: false }>["kind"] {
  if (status === 401 || status === 403 || status === 404) return "auth";
  if (status === 402) return "funds";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  return "rejected";
}

export function createTelnyxSender(config: TelnyxConfig): SmsSender {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? TELNYX_TIMEOUT_MS;

  return {
    async send(phone: string, code: string): Promise<TelnyxResult> {
      if (!config.apiKey || !config.verifyProfileId) {
        return {
          ok: false,
          kind: "auth",
          http_status: null,
          code: null,
          title: "TELNYX_API_KEY or TELNYX_VERIFY_PROFILE_ID not set",
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await doFetch(TELNYX_VERIFY_SMS_URL, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body: JSON.stringify({
            phone_number: phone,
            verify_profile_id: config.verifyProfileId,
            custom_code: code,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        const aborted = (error as Error)?.name === "AbortError";
        return {
          ok: false,
          kind: "unavailable",
          http_status: null,
          code: null,
          title: aborted
            ? `timeout after ${timeoutMs}ms`
            : String((error as Error)?.message ?? error).slice(0, 200),
        };
      } finally {
        clearTimeout(timer);
      }

      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        // non-JSON body; classified by status below
      }

      if (res.ok) {
        const data =
          (body as { data?: { id?: string; status?: string } } | null)?.data;
        return {
          ok: true,
          verification_id: data?.id ?? null,
          status: data?.status ?? null,
        };
      }

      const first =
        (body as { errors?: Array<{ code?: string; title?: string }> } | null)
          ?.errors?.[0];
      return {
        ok: false,
        kind: classifyTelnyxStatus(res.status),
        http_status: res.status,
        code: first?.code ?? null,
        title: first?.title ?? null,
      };
    },
  };
}
