// Who gets the "event posted" push. Kept apart from index.ts so it can be
// tested without a database.

type PushAudience = "public" | "friends";

/**
 * Which of the topic's subscribers to notify: everyone, only the host's
 * accepted friends, or nobody (null).
 *
 * Friends-of-friends events are friends events here, on purpose: friends of
 * friends find them in the app and are not notified
 * (docs/friends-of-friends-visibility.md).
 */
function getPushAudience(
  event: { status: string; visibility: string | null },
): PushAudience | null {
  if (event.status != "live") return null;

  switch (event.visibility) {
    case "public":
      return "public";
    case "friends":
      return "friends";
    default:
      // private, and any visibility this function doesn't know about yet
      return null;
  }
}

export type { PushAudience };
export { getPushAudience };
