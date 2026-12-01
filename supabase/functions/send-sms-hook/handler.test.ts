// Tests for the send-sms-hook handler and the Telnyx sender, with an
// in-memory counter and a mocked fetch. No network, no database: run with
//
//   deno test supabase/functions/send-sms-hook/handler.test.ts
//
// Invented numbers (555-01xx) and a made-up secret only.
import {
  checkPhone,
  createHandler,
  hookErrorForTelnyx,
  LogEntry,
  maskPhone,
  MESSAGES,
  ReserveResult,
  SendCounter,
  sign,
  SmsSender,
  TelnyxResult,
  verifySignature,
} from "./handler.ts";
import {
  classifyTelnyxStatus,
  createTelnyxSender,
  TELNYX_VERIFY_SMS_URL,
} from "./telnyx.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function assertEquals(actual: unknown, expected: unknown, message = "") {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(
      `assertion failed: ${message}\n  actual:   ${a}\n  expected: ${e}`,
    );
  }
}

// "v1,whsec_" + base64 of 32 bytes 0x01..0x20; not a real secret
const SECRET = "v1,whsec_" +
  btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1)));
const OTHER_SECRET = "v1,whsec_" + btoa("a different made-up secret value");
const NOW = 1_800_000_000_000; // fixed clock, ms
const OTP = "123456";
const PHONE = "15555550100"; // as GoTrue sends it, without "+"
const USER = "00000000-0000-4000-8000-0000000000c1";

class MemoryCounter implements SendCounter {
  perPhone = new Map<string, number>();
  global = 0;
  calls = 0;
  fail = false;
  reserve(
    phone: string,
    perPhoneLimit: number,
    globalLimit: number,
  ): Promise<ReserveResult> {
    this.calls++;
    if (this.fail) return Promise.reject(new Error("db down"));
    const mine = this.perPhone.get(phone) ?? 0;
    if (mine >= perPhoneLimit) {
      return Promise.resolve({
        outcome: "phone_limit",
        phone_sent: mine,
        global_sent: this.global,
      });
    }
    if (this.global >= globalLimit) {
      return Promise.resolve({
        outcome: "global_limit",
        phone_sent: mine,
        global_sent: this.global,
      });
    }
    this.perPhone.set(phone, mine + 1);
    this.global++;
    return Promise.resolve({
      outcome: "ok",
      phone_sent: mine + 1,
      global_sent: this.global,
    });
  }
}

class FakeSender implements SmsSender {
  sent: Array<{ phone: string; code: string }> = [];
  result: TelnyxResult = {
    ok: true,
    verification_id: "11111111-1111-4111-8111-111111111111",
    status: "pending",
  };
  throws = false;
  send(phone: string, code: string): Promise<TelnyxResult> {
    if (this.throws) return Promise.reject(new Error("boom"));
    this.sent.push({ phone, code });
    return Promise.resolve(this.result);
  }
}

interface Harness {
  handler: (req: Request) => Promise<Response>;
  counter: MemoryCounter;
  sender: FakeSender;
  logs: LogEntry[];
}

function harness(
  opts: { secret?: string; perPhone?: number; global?: number } = {},
): Harness {
  const counter = new MemoryCounter();
  const sender = new FakeSender();
  const logs: LogEntry[] = [];
  const handler = createHandler({
    config: {
      secret: opts.secret ?? SECRET,
      perPhoneDailyLimit: opts.perPhone ?? 3,
      globalDailyLimit: opts.global ?? 10,
    },
    counter,
    sender,
    log: (e) => logs.push(e),
    now: () => NOW,
  });
  return { handler, counter, sender, logs };
}

function payload(
  phone: string | null = PHONE,
  extra: Record<string, unknown> = {},
) {
  return JSON.stringify({
    user: { id: USER, aud: "authenticated", role: "", phone, ...extra },
    sms: { otp: OTP },
  });
}

async function signedRequest(
  body: string,
  opts: {
    secret?: string;
    id?: string;
    timestamp?: number;
    signature?: string;
  } = {},
): Promise<Request> {
  const id = opts.id ?? "msg_0001";
  const timestamp = String(opts.timestamp ?? Math.floor(NOW / 1000));
  const signature = opts.signature ??
    await sign(opts.secret ?? SECRET, id, timestamp, body);
  return new Request("http://functions:9000/send-sms-hook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": signature,
    },
    body,
  });
}

async function call(h: Harness, req: Request) {
  const res = await h.handler(req);
  const text = await res.text();
  return {
    status: res.status,
    type: res.headers.get("content-type"),
    body: text ? JSON.parse(text) : null,
  };
}

/** The OTP must never appear in any log entry. */
function assertNoOtpLogged(logs: LogEntry[]) {
  for (const entry of logs) {
    assert(
      !JSON.stringify(entry).includes(OTP),
      `OTP leaked into log: ${JSON.stringify(entry)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// phone validation

Deno.test("checkPhone accepts US and Canadian numbers with or without +", () => {
  assertEquals(checkPhone("15555550100"), { ok: true, e164: "+15555550100" });
  assertEquals(checkPhone("+15555550100"), { ok: true, e164: "+15555550100" });
  // a Canadian area code (Toronto), invented line
  assertEquals(checkPhone("14165550100"), { ok: true, e164: "+14165550100" });
  // a US territory (Puerto Rico) is a US number
  assertEquals(checkPhone("17875550100"), { ok: true, e164: "+17875550100" });
});

Deno.test("checkPhone refuses anything that is not +1 and 10 digits", () => {
  assertEquals(checkPhone(undefined), { ok: false, reason: "phone_missing" });
  assertEquals(checkPhone(""), { ok: false, reason: "phone_missing" });
  for (
    const bad of [
      "445555550100", // UK
      "+445555550100",
      "5555550100", // no country code
      "1555555010", // 9 digits after 1
      "155555501000", // 11 digits after 1
      "+1 555 555 0100", // spaces
      "11555550100", // area code starts with 1
      "10555550100", // area code starts with 0
      "15551550100", // exchange starts with 1
      "1555555O100", // letter O
    ]
  ) {
    assertEquals(checkPhone(bad).ok, false, `refuses ${bad}`);
  }
});

Deno.test("checkPhone refuses +1 numbers in other NANP countries", () => {
  for (const area of ["876", "809", "829", "849", "268", "242", "441", "868"]) {
    assertEquals(checkPhone(`1${area}5550100`), {
      ok: false,
      reason: "phone_not_us_ca",
    }, area);
  }
});

Deno.test("maskPhone keeps only the area code and last four", () => {
  assertEquals(maskPhone("15555550100"), "+1555•••0100");
  assertEquals(maskPhone("+15555550100"), "+1555•••0100");
  assertEquals(maskPhone(undefined), undefined);
  assertEquals(maskPhone("12"), "•••");
});

// ---------------------------------------------------------------------------
// signature

Deno.test("verifySignature accepts GoTrue's format, including a list", async () => {
  const body = payload();
  const ts = String(Math.floor(NOW / 1000));
  const good = await sign(SECRET, "msg_1", ts, body);
  const other = await sign(OTHER_SECRET, "msg_1", ts, body);
  const headers = (signature: string) =>
    new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": signature,
    });

  assertEquals(await verifySignature(SECRET, headers(good), body, NOW), {
    ok: true,
  });
  // GoTrue joins one signature per configured secret with ", "
  assertEquals(
    await verifySignature(SECRET, headers(`${other}, ${good}`), body, NOW),
    { ok: true },
  );
  assertEquals(await verifySignature(SECRET, headers(other), body, NOW), {
    ok: false,
    reason: "bad_signature",
  });
});

Deno.test("verifySignature refuses a tampered body, stale time, no headers, no secret", async () => {
  const body = payload();
  const ts = Math.floor(NOW / 1000);
  const good = await sign(SECRET, "msg_1", String(ts), body);
  const h = (timestamp: number, signature = good) =>
    new Headers({
      "webhook-id": "msg_1",
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature,
    });

  assertEquals(
    await verifySignature(SECRET, h(ts), payload("15555550199"), NOW),
    {
      ok: false,
      reason: "bad_signature",
    },
  );
  assertEquals(await verifySignature(SECRET, h(ts - 301), body, NOW), {
    ok: false,
    reason: "stale_timestamp",
  });
  assertEquals(await verifySignature(SECRET, h(ts + 301), body, NOW), {
    ok: false,
    reason: "stale_timestamp",
  });
  assertEquals(await verifySignature(SECRET, new Headers(), body, NOW), {
    ok: false,
    reason: "missing_headers",
  });
  assertEquals(await verifySignature("", h(ts), body, NOW), {
    ok: false,
    reason: "no_secret",
  });
  assertEquals(await verifySignature("not-a-secret", h(ts), body, NOW), {
    ok: false,
    reason: "no_secret",
  });
});

Deno.test("an unsigned or wrongly signed request gets 401 and sends nothing", async () => {
  const h = harness();
  const body = payload();

  const unsigned = new Request("http://functions:9000/send-sms-hook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  assertEquals((await call(h, unsigned)).status, 401);

  const wrong = await signedRequest(body, { secret: OTHER_SECRET });
  assertEquals((await call(h, wrong)).status, 401);

  assertEquals(h.counter.calls, 0, "counter untouched");
  assertEquals(h.sender.sent.length, 0, "nothing sent");
  assertEquals(h.logs.map((l) => l.reason), [
    "signature_missing_headers",
    "signature_bad_signature",
  ]);
  assertNoOtpLogged(h.logs);
});

Deno.test("with no secret configured every request is refused (inert until set up)", async () => {
  const h = harness({ secret: "" });
  const res = await call(h, await signedRequest(payload()));
  assertEquals(res.status, 401);
  assertEquals(h.sender.sent.length, 0);
  assertEquals(h.logs[0].reason, "signature_no_secret");
});

Deno.test("GET is refused", async () => {
  const h = harness();
  const res = await h.handler(
    new Request("http://functions:9000/send-sms-hook"),
  );
  assertEquals(res.status, 405);
});

// ---------------------------------------------------------------------------
// the happy path and refusals, through the handler

Deno.test("a valid request sends the code through Telnyx and answers 200 {}", async () => {
  const h = harness();
  const res = await call(h, await signedRequest(payload()));
  assertEquals(res, { status: 200, type: "application/json", body: {} });
  assertEquals(h.sender.sent, [{ phone: "+15555550100", code: OTP }]);
  assertEquals(h.logs.length, 1);
  const log = h.logs[0];
  assertEquals(
    [
      log.outcome,
      log.reason,
      log.phone,
      log.user_id,
      log.webhook_id,
      log.phone_sent,
      log.global_sent,
    ],
    ["sent", "ok", "+1555•••0100", USER, "msg_0001", 1, 1],
  );
  assertNoOtpLogged(h.logs);
});

Deno.test("a non-US/CA number is refused in the hook's error shape with HTTP 200", async () => {
  const h = harness();
  for (const phone of ["445555550100", "18765550100", null]) {
    const res = await call(h, await signedRequest(payload(phone)));
    assertEquals(res.status, 200, `status for ${phone}`);
    assertEquals(res.body, {
      error: { http_code: 400, message: MESSAGES.notUsCa },
    }, `body for ${phone}`);
  }
  assertEquals(h.counter.calls, 0, "refused before counting");
  assertEquals(h.sender.sent.length, 0);
  assertEquals(h.logs.map((l) => [l.outcome, l.reason]), [
    ["refused", "phone_not_nanp"],
    ["refused", "phone_not_us_ca"],
    ["refused", "phone_missing"],
  ]);
  assertNoOtpLogged(h.logs);
});

Deno.test("a pending phone change is refused", async () => {
  const h = harness();
  const res = await call(
    h,
    await signedRequest(payload(PHONE, { new_phone: "15555550101" })),
  );
  assertEquals(res.body, {
    error: { http_code: 400, message: MESSAGES.phoneChange },
  });
  assertEquals(h.sender.sent.length, 0);
});

Deno.test("a malformed OTP is a failure, not a send", async () => {
  const h = harness();
  const body = JSON.stringify({
    user: { id: USER, phone: PHONE },
    sms: { otp: "12ab" },
  });
  const res = await call(h, await signedRequest(body));
  assertEquals(res.body, {
    error: { http_code: 500, message: MESSAGES.unavailable },
  });
  assertEquals(h.sender.sent.length, 0);
  assertEquals(h.logs[0].reason, "bad_otp_shape");
  assert(
    !JSON.stringify(h.logs).includes("12ab"),
    "malformed OTP not logged either",
  );
});

// ---------------------------------------------------------------------------
// ceilings

Deno.test("the per-phone daily ceiling refuses with 429 and sends nothing more", async () => {
  const h = harness({ perPhone: 2, global: 10 });
  for (let i = 0; i < 2; i++) {
    assertEquals(
      (await call(h, await signedRequest(payload()))).body,
      {},
      `send ${i + 1}`,
    );
  }
  const res = await call(h, await signedRequest(payload()));
  assertEquals(res.body, {
    error: { http_code: 429, message: MESSAGES.phoneLimit },
  });
  assertEquals(h.sender.sent.length, 2);
  // another number is still fine
  assertEquals(
    (await call(h, await signedRequest(payload("15555550101")))).body,
    {},
  );
  const refused = h.logs.find((l) => l.reason === "phone_daily_limit")!;
  assertEquals([refused.outcome, refused.phone_sent, refused.global_sent], [
    "refused",
    2,
    2,
  ]);
  assertNoOtpLogged(h.logs);
});

Deno.test("the global daily ceiling refuses everyone with 503", async () => {
  const h = harness({ perPhone: 5, global: 3 });
  for (const n of ["0100", "0101", "0102"]) {
    assertEquals(
      (await call(h, await signedRequest(payload(`1555555${n}`)))).body,
      {},
      n,
    );
  }
  const res = await call(h, await signedRequest(payload("15555550103")));
  assertEquals(res.body, {
    error: { http_code: 503, message: MESSAGES.unavailable },
  });
  assertEquals(h.sender.sent.length, 3);
  assertEquals(h.logs.at(-1)!.reason, "global_daily_limit");
});

Deno.test("if the counter fails the hook fails closed", async () => {
  const h = harness();
  h.counter.fail = true;
  const res = await call(h, await signedRequest(payload()));
  assertEquals(res.body, {
    error: { http_code: 503, message: MESSAGES.unavailable },
  });
  assertEquals(h.sender.sent.length, 0);
  assert(
    h.logs[0].reason.startsWith("counter_error"),
    "logged as counter_error",
  );
});

// ---------------------------------------------------------------------------
// Telnyx error mapping

Deno.test("Telnyx failures map to the hook error shape", async () => {
  const cases: Array<[TelnyxResult & { ok: false }, number, string]> = [
    [
      {
        ok: false,
        kind: "rejected",
        http_status: 400,
        code: "10015",
        title: "Bad Request",
      },
      400,
      MESSAGES.rejected,
    ],
    [
      {
        ok: false,
        kind: "rate_limited",
        http_status: 429,
        code: null,
        title: null,
      },
      429,
      MESSAGES.busy,
    ],
    [
      {
        ok: false,
        kind: "auth",
        http_status: 401,
        code: "10009",
        title: "Authentication failed",
      },
      503,
      MESSAGES.unavailable,
    ],
    [
      { ok: false, kind: "funds", http_status: 402, code: null, title: null },
      503,
      MESSAGES.unavailable,
    ],
    [
      {
        ok: false,
        kind: "unavailable",
        http_status: 502,
        code: null,
        title: null,
      },
      503,
      MESSAGES.unavailable,
    ],
  ];
  for (const [result, code, message] of cases) {
    assertEquals(
      hookErrorForTelnyx(result),
      { http_code: code, message },
      result.kind,
    );
    const h = harness();
    h.sender.result = result;
    const res = await call(h, await signedRequest(payload()));
    assertEquals(res, {
      status: 200,
      type: "application/json",
      body: { error: { http_code: code, message } },
    }, result.kind);
    assertEquals([h.logs[0].outcome, h.logs[0].reason], [
      "failed",
      `telnyx_${result.kind}`,
    ]);
    assertNoOtpLogged(h.logs);
  }
});

Deno.test("a thrown sender error is treated as unavailable", async () => {
  const h = harness();
  h.sender.throws = true;
  const res = await call(h, await signedRequest(payload()));
  assertEquals(res.body, {
    error: { http_code: 503, message: MESSAGES.unavailable },
  });
  assertEquals(h.logs[0].reason, "telnyx_unavailable");
});

Deno.test("classifyTelnyxStatus", () => {
  assertEquals(
    [400, 401, 402, 403, 404, 422, 429, 500, 503].map(classifyTelnyxStatus),
    [
      "rejected",
      "auth",
      "funds",
      "auth",
      "auth",
      "rejected",
      "rate_limited",
      "unavailable",
      "unavailable",
    ],
  );
});

// ---------------------------------------------------------------------------
// the Telnyx sender, with fetch mocked

function mockFetch(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return Promise.resolve(respond(url, init ?? {}));
  }) as typeof fetch;
  return { fn, calls };
}

const PROFILE = "22222222-2222-4222-8222-222222222222";

Deno.test("the sender posts custom_code to Telnyx Verify with the bearer key", async () => {
  const m = mockFetch(() =>
    new Response(
      JSON.stringify({
        data: { id: "v-1", status: "pending", record_type: "verification" },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )
  );
  const sender = createTelnyxSender({
    apiKey: "KEY_TEST",
    verifyProfileId: PROFILE,
    fetch: m.fn,
  });
  const result = await sender.send("+15555550100", OTP);
  assertEquals(result, { ok: true, verification_id: "v-1", status: "pending" });
  assertEquals(m.calls.length, 1);
  assertEquals(m.calls[0].url, TELNYX_VERIFY_SMS_URL);
  assertEquals(m.calls[0].init.method, "POST");
  assertEquals(
    (m.calls[0].init.headers as Record<string, string>)["Authorization"],
    "Bearer KEY_TEST",
  );
  assertEquals(JSON.parse(m.calls[0].init.body as string), {
    phone_number: "+15555550100",
    verify_profile_id: PROFILE,
    custom_code: OTP,
  });
});

Deno.test("the sender classifies Telnyx error responses", async () => {
  for (
    const [status, kind] of [[400, "rejected"], [401, "auth"], [402, "funds"], [
      429,
      "rate_limited",
    ], [500, "unavailable"]] as const
  ) {
    const m = mockFetch(() =>
      new Response(
        JSON.stringify({
          errors: [{ code: "10015", title: "Some error", detail: "…" }],
        }),
        { status },
      )
    );
    const result = await createTelnyxSender({
      apiKey: "K",
      verifyProfileId: PROFILE,
      fetch: m.fn,
    }).send(
      "+15555550100",
      OTP,
    );
    assertEquals(result, {
      ok: false,
      kind,
      http_status: status,
      code: "10015",
      title: "Some error",
    }, String(status));
  }
  // a non-JSON error body still classifies by status
  const m = mockFetch(() =>
    new Response("<html>bad gateway</html>", { status: 502 })
  );
  const result = await createTelnyxSender({
    apiKey: "K",
    verifyProfileId: PROFILE,
    fetch: m.fn,
  }).send("+15555550100", OTP);
  assertEquals(result, {
    ok: false,
    kind: "unavailable",
    http_status: 502,
    code: null,
    title: null,
  });
});

Deno.test("the sender turns network errors and timeouts into unavailable", async () => {
  const failing =
    (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch;
  const r1 = await createTelnyxSender({
    apiKey: "K",
    verifyProfileId: PROFILE,
    fetch: failing,
  }).send("+15555550100", OTP);
  assertEquals([r1.ok, !r1.ok && r1.kind], [false, "unavailable"]);

  const hanging =
    ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")));
      })) as typeof fetch;
  const r2 = await createTelnyxSender({
    apiKey: "K",
    verifyProfileId: PROFILE,
    fetch: hanging,
    timeoutMs: 20,
  }).send(
    "+15555550100",
    OTP,
  );
  assertEquals(r2, {
    ok: false,
    kind: "unavailable",
    http_status: null,
    code: null,
    title: "timeout after 20ms",
  });
});

Deno.test("the sender without credentials does not call Telnyx", async () => {
  const m = mockFetch(() => new Response("{}", { status: 200 }));
  const result = await createTelnyxSender({
    apiKey: "",
    verifyProfileId: PROFILE,
    fetch: m.fn,
  }).send("+15555550100", OTP);
  assertEquals([result.ok, !result.ok && result.kind], [false, "auth"]);
  assertEquals(m.calls.length, 0);
});
