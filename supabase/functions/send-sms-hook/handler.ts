// Request handling for the send-sms-hook function, kept free of Deno and
// Supabase imports so it can be tested with an in-memory store and a fake
// Telnyx sender (handler.test.ts). index.ts wires it to the service-role
// client and the real Telnyx API.
//
// GoTrue calls this hook (Supabase Auth "Send SMS hook") instead of its own
// SMS provider when GOTRUE_HOOK_SEND_SMS_ENABLED is true. GoTrue generates
// the code, keeps its hash and checks it at /verify; this function only
// delivers it. Design, abuse controls and the operator runbook:
// docs/sms-login.md.
//
// Response rules, from GoTrue v2.171.0 internal/hooks/v0hooks/manager.go
// (runHTTPHook / InvokeHook):
// - Every answer is HTTP 200 with Content-Type application/json. A body of
//   `{}` means "sent". An empty body fails JSON parsing in GoTrue, so it is
//   never used.
// - A refusal is `{ "error": { "http_code": n, "message": "..." } }` with
//   HTTP 200. GoTrue passes http_code and message on to the app. A non-200
//   status would lose both (400 becomes "Invalid payload sent to hook", 401
//   "Hook requires authorization token", 429/503 with retry-after make
//   GoTrue call again), so the hook never answers one.
//
// The OTP is never logged, stored or returned.

/** What GoTrue v2.171.0 posts (v0hooks.SendSMSInput). Only the fields used. */
export interface SendSmsInput {
  user?: {
    id?: string;
    /** digits without "+", as GoTrue stores it, e.g. "15555550100" */
    phone?: string;
    /** set while a phone change is pending (models.User.PhoneChange) */
    new_phone?: string;
  };
  sms?: { otp?: string };
}

export interface HookError {
  http_code: number;
  message: string;
}

export type ReserveOutcome = "ok" | "phone_limit" | "global_limit";

export interface ReserveResult {
  outcome: ReserveOutcome;
  /** sends counted today for this phone, including this one when ok */
  phone_sent: number;
  /** sends counted today in total, including this one when ok */
  global_sent: number;
}

/** The daily ceilings. index.ts implements it with sms_send_reserve(). */
export interface SendCounter {
  /**
   * Atomically checks both ceilings for today (UTC) and, only if both have
   * room, counts one send. Nothing is counted for a refusal.
   */
  reserve(
    phone: string,
    perPhoneLimit: number,
    globalLimit: number,
  ): Promise<ReserveResult>;
}

export type TelnyxResult =
  | { ok: true; verification_id: string | null; status: string | null }
  | {
    ok: false;
    /**
     * rejected: Telnyx refused this number or request (4xx other than
     *   the ones below), e.g. a destination outside the profile allowlist
     * auth: the API key or profile is wrong (401/403/404)
     * funds: payment required or spend limit reached (402)
     * rate_limited: Telnyx throttled us (429)
     * unavailable: 5xx, network error or timeout
     */
    kind: "rejected" | "auth" | "funds" | "rate_limited" | "unavailable";
    http_status: number | null;
    /** Telnyx's errors[0].code / title, for the log only */
    code: string | null;
    title: string | null;
  };

export interface SmsSender {
  /** Sends `code` to `phone` (E.164) through Telnyx Verify. */
  send(phone: string, code: string): Promise<TelnyxResult>;
}

export interface LogEntry {
  event: "sms_hook";
  outcome: "sent" | "refused" | "failed";
  reason: string;
  /** "+1215•••0100": area code and last four only */
  phone?: string;
  user_id?: string;
  webhook_id?: string;
  phone_sent?: number;
  global_sent?: number;
  telnyx_status?: string | null;
  telnyx_http_status?: number | null;
  telnyx_code?: string | null;
  telnyx_title?: string | null;
  verification_id?: string | null;
}

export interface HookConfig {
  /** GOTRUE_HOOK_SEND_SMS_SECRETS value, "v1,whsec_<base64>"; may be empty */
  secret: string;
  perPhoneDailyLimit: number;
  globalDailyLimit: number;
  /** Largest accepted clock skew of webhook-timestamp, in seconds. */
  toleranceSeconds?: number;
}

export interface HookDeps {
  config: HookConfig;
  counter: SendCounter;
  sender: SmsSender;
  log: (entry: LogEntry) => void;
  /** current time in ms, for the signature timestamp check */
  now?: () => number;
}

export const DEFAULT_TOLERANCE_SECONDS = 5 * 60;
/** GoTrue's own payload limit is far smaller; this bounds what we read. */
export const MAX_BODY_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// Phone numbers

/**
 * Countries that share +1 with the US and Canada (NANP), by area code.
 * SMS pumping commonly targets these premium-rate destinations, so the hook
 * refuses them even though they start with +1. US territories (Puerto Rico,
 * Guam, US Virgin Islands, American Samoa, Northern Marianas) are not
 * listed: they are US numbers. Source: NANPA's list of NANP countries.
 */
export const NON_US_CA_NANP_AREA_CODES: ReadonlySet<string> = new Set([
  "242", // Bahamas
  "246", // Barbados
  "264", // Anguilla
  "268", // Antigua and Barbuda
  "284", // British Virgin Islands
  "345", // Cayman Islands
  "441", // Bermuda
  "473", // Grenada
  "649", // Turks and Caicos
  "658", // Jamaica
  "664", // Montserrat
  "721", // Sint Maarten
  "758", // Saint Lucia
  "767", // Dominica
  "784", // Saint Vincent and the Grenadines
  "809", // Dominican Republic
  "829", // Dominican Republic
  "849", // Dominican Republic
  "868", // Trinidad and Tobago
  "869", // Saint Kitts and Nevis
  "876", // Jamaica
]);

// +1, then a NANP area code and exchange (each starts 2-9), then 4 digits
const NANP = /^\+1([2-9]\d{2})[2-9]\d{2}\d{4}$/;

export type PhoneCheck =
  | { ok: true; e164: string }
  | {
    ok: false;
    reason: "phone_missing" | "phone_not_nanp" | "phone_not_us_ca";
  };

/**
 * Accepts only US and Canadian numbers: "+1" (GoTrue sends the digits
 * without "+"; both forms are accepted) followed by 10 digits that form a
 * valid NANP number outside the non-US/CA NANP countries.
 */
export function checkPhone(raw: string | null | undefined): PhoneCheck {
  if (!raw) return { ok: false, reason: "phone_missing" };
  const e164 = raw.startsWith("+") ? raw : `+${raw}`;
  const match = NANP.exec(e164);
  if (!match) return { ok: false, reason: "phone_not_nanp" };
  if (NON_US_CA_NANP_AREA_CODES.has(match[1])) {
    return { ok: false, reason: "phone_not_us_ca" };
  }
  return { ok: true, e164 };
}

/** "+12155550100" -> "+1215•••0100". Never logs a whole number. */
export function maskPhone(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 8) return "•••";
  return `+${digits.slice(0, 4)}•••${digits.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Standard Webhooks signature (https://www.standardwebhooks.com/), as GoTrue
// signs it: HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<body>" with
// the base64-decoded secret after "v1,whsec_", sent as "v1,<base64>". GoTrue
// joins several signatures with ", " (one per configured secret).

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function sign(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    base64ToBytes(secret.replace(/^v1,/, "").replace(/^whsec_/, "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`),
  );
  return `v1,${bytesToBase64(new Uint8Array(mac))}`;
}

export type SignatureCheck =
  | { ok: true }
  | {
    ok: false;
    reason:
      | "no_secret"
      | "missing_headers"
      | "stale_timestamp"
      | "bad_signature";
  };

export async function verifySignature(
  secret: string,
  headers: Headers,
  body: string,
  nowMs: number,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
): Promise<SignatureCheck> {
  if (!/^v1,whsec_[A-Za-z0-9+/=]+$/.test(secret)) {
    return { ok: false, reason: "no_secret" };
  }
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures) {
    return { ok: false, reason: "missing_headers" };
  }
  const ts = Number(timestamp);
  if (
    !/^\d+$/.test(timestamp) || Math.abs(nowMs / 1000 - ts) > toleranceSeconds
  ) {
    return { ok: false, reason: "stale_timestamp" };
  }
  let expected: string;
  try {
    expected = await sign(secret, id, timestamp, body);
  } catch {
    return { ok: false, reason: "no_secret" };
  }
  // "v1,AAA, v1,BBB" -> ["v1,AAA", "v1,BBB"] (base64 never contains ",")
  for (const candidate of signatures.split(" ")) {
    const sig = candidate.trim().replace(/,$/, "");
    if (sig && timingSafeEqual(sig, expected)) return { ok: true };
  }
  return { ok: false, reason: "bad_signature" };
}

// ---------------------------------------------------------------------------
// Messages the app shows. Kept short and free of detail an attacker could
// use to tell the ceilings or the provider state apart from each other.

export const MESSAGES = {
  notUsCa: "SMS login is only available for US and Canadian phone numbers.",
  phoneLimit:
    "Too many codes were sent to this number today. Try again tomorrow.",
  unavailable: "SMS login is temporarily unavailable. Try again later.",
  rejected: "We could not send a code to this number.",
  busy: "Too many requests. Try again in a few minutes.",
  phoneChange: "Changing your phone number by SMS is not supported.",
} as const;

/** Maps a failed Telnyx send to what GoTrue returns to the app. */
export function hookErrorForTelnyx(
  result: Extract<TelnyxResult, { ok: false }>,
): HookError {
  switch (result.kind) {
    case "rejected":
      return { http_code: 400, message: MESSAGES.rejected };
    case "rate_limited":
      return { http_code: 429, message: MESSAGES.busy };
    case "auth":
    case "funds":
    case "unavailable":
      return { http_code: 503, message: MESSAGES.unavailable };
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function refuse(error: HookError): Response {
  return json({ error });
}

export function createHandler(
  deps: HookDeps,
): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => Date.now());

  return async (req: Request): Promise<Response> => {
    const webhookId = req.headers.get("webhook-id") ?? undefined;

    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "method_not_allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json" },
      });
    }

    const length = Number(req.headers.get("content-length") ?? "0");
    if (length > MAX_BODY_BYTES) {
      deps.log({
        event: "sms_hook",
        outcome: "refused",
        reason: "body_too_large",
        webhook_id: webhookId,
      });
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    const body = await req.text();
    if (body.length > MAX_BODY_BYTES) {
      deps.log({
        event: "sms_hook",
        outcome: "refused",
        reason: "body_too_large",
        webhook_id: webhookId,
      });
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Anyone can reach /functions/v1/send-sms-hook, so nothing happens
    // before the signature checks out. An unsigned caller gets a bare 401
    // (it is not GoTrue, so GoTrue's response rules do not apply).
    const sig = await verifySignature(
      deps.config.secret,
      req.headers,
      body,
      now(),
      deps.config.toleranceSeconds,
    );
    if (!sig.ok) {
      deps.log({
        event: "sms_hook",
        outcome: "refused",
        reason: `signature_${sig.reason}`,
        webhook_id: webhookId,
      });
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    let input: SendSmsInput;
    try {
      input = JSON.parse(body);
    } catch {
      deps.log({
        event: "sms_hook",
        outcome: "failed",
        reason: "bad_json",
        webhook_id: webhookId,
      });
      return refuse({ http_code: 500, message: MESSAGES.unavailable });
    }

    const userId = input.user?.id;
    const base = {
      event: "sms_hook" as const,
      user_id: userId,
      webhook_id: webhookId,
    };
    const otp = input.sms?.otp;

    if (typeof otp !== "string" || !/^\d{6,10}$/.test(otp)) {
      deps.log({ ...base, outcome: "failed", reason: "bad_otp_shape" });
      return refuse({ http_code: 500, message: MESSAGES.unavailable });
    }

    // GoTrue sends the same payload for a phone change (the code must go to
    // new_phone, which the app never uses). Refuse rather than text the old
    // number a code meant for the new one.
    if (input.user?.new_phone) {
      deps.log({
        ...base,
        outcome: "refused",
        reason: "phone_change",
        phone: maskPhone(input.user.new_phone),
      });
      return refuse({ http_code: 400, message: MESSAGES.phoneChange });
    }

    const phone = checkPhone(input.user?.phone);
    if (!phone.ok) {
      deps.log({
        ...base,
        outcome: "refused",
        reason: phone.reason,
        phone: maskPhone(input.user?.phone),
      });
      return refuse({ http_code: 400, message: MESSAGES.notUsCa });
    }
    const masked = maskPhone(phone.e164);

    let reserved: ReserveResult;
    try {
      reserved = await deps.counter.reserve(
        phone.e164,
        deps.config.perPhoneDailyLimit,
        deps.config.globalDailyLimit,
      );
    } catch (error) {
      // fail closed: no counter, no send
      deps.log({
        ...base,
        outcome: "failed",
        reason: `counter_error: ${
          String((error as Error)?.message ?? error).slice(0, 200)
        }`,
        phone: masked,
      });
      return refuse({ http_code: 503, message: MESSAGES.unavailable });
    }

    const counts = {
      phone_sent: reserved.phone_sent,
      global_sent: reserved.global_sent,
    };
    if (reserved.outcome === "phone_limit") {
      deps.log({
        ...base,
        ...counts,
        outcome: "refused",
        reason: "phone_daily_limit",
        phone: masked,
      });
      return refuse({ http_code: 429, message: MESSAGES.phoneLimit });
    }
    if (reserved.outcome === "global_limit") {
      deps.log({
        ...base,
        ...counts,
        outcome: "refused",
        reason: "global_daily_limit",
        phone: masked,
      });
      return refuse({ http_code: 503, message: MESSAGES.unavailable });
    }

    let result: TelnyxResult;
    try {
      result = await deps.sender.send(phone.e164, otp);
    } catch (error) {
      result = {
        ok: false,
        kind: "unavailable",
        http_status: null,
        code: null,
        title: String((error as Error)?.message ?? error).slice(0, 200),
      };
    }

    if (!result.ok) {
      deps.log({
        ...base,
        ...counts,
        outcome: "failed",
        reason: `telnyx_${result.kind}`,
        phone: masked,
        telnyx_http_status: result.http_status,
        telnyx_code: result.code,
        telnyx_title: result.title,
      });
      return refuse(hookErrorForTelnyx(result));
    }

    deps.log({
      ...base,
      ...counts,
      outcome: "sent",
      reason: "ok",
      phone: masked,
      telnyx_status: result.status,
      verification_id: result.verification_id,
    });
    return json({});
  };
}
