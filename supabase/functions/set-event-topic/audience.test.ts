// deno test supabase/functions/set-event-topic/audience.test.ts
import { getPushAudience } from "./audience.ts";

const cases: [string, Parameters<typeof getPushAudience>[0], string | null][] =
  [
    ["public", { status: "live", visibility: "public" }, "public"],
    ["friends", { status: "live", visibility: "friends" }, "friends"],
    [
      "friends of friends: still only the host's friends",
      {
        status: "live",
        visibility: "friends",
        friends_of_friends: true,
      } as Parameters<typeof getPushAudience>[0],
      "friends",
    ],
    ["private", { status: "live", visibility: "private" }, null],
    ["unknown visibility", { status: "live", visibility: "new-value" }, null],
    ["no visibility", { status: "live", visibility: null }, null],
    ["draft", { status: "draft", visibility: "public" }, null],
    ["canceled", { status: "canceled", visibility: "friends" }, null],
  ];

for (const [name, event, expected] of cases) {
  Deno.test(name, () => {
    const actual = getPushAudience(event);
    if (actual !== expected) {
      throw new Error(`expected ${expected}, got ${actual}`);
    }
  });
}
