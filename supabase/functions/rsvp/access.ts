// Who may RSVP to an event. Kept apart from index.ts so it can be tested
// without a database. The rules mirror the read policies on instances
// (supabase/policies/instances.sql); see docs/friends-of-friends-visibility.md.

interface AccessEvent {
  created_by: string;
  visibility: string | null;
  friends_of_friends?: boolean;
}

interface AccessUser {
  id: string;
  /** Whether the user already has an RSVP or invitation to the event. */
  hasRsvp: boolean;
}

interface AccessLookups {
  /** Is the user an accepted friend of the event's host? */
  isFriend(): Promise<boolean>;
  /** Is the user an accepted friend of an accepted friend of the host? */
  isFriendOfFriend(): Promise<boolean>;
}

interface AccessDenial {
  message: string;
  errorId: string;
}

/** Returns null when the user may RSVP, or why they may not. */
async function checkRsvpAccess(
  event: AccessEvent,
  user: AccessUser,
  lookups: AccessLookups,
): Promise<AccessDenial | null> {
  // the creator and people invited (or already RSVP'd) always can
  const isInvolved = event.created_by == user.id || user.hasRsvp;

  switch (event.visibility) {
    case "private":
      return isInvolved ? null : {
        message: "This event is private and you were not invited yet",
        errorId: "not-invited",
      };

    case "friends":
      if (isInvolved || await lookups.isFriend()) return null;

      if (!event.friends_of_friends) {
        return {
          message:
            "This event is for friends only and you are not on the host's friends list",
          errorId: "not-invited-or-friends",
        };
      }

      return await lookups.isFriendOfFriend() ? null : {
        message:
          "This event is for friends of friends and you don't have a friend in common with the host",
        errorId: "not-invited-or-friends",
      };

    case "public":
      return null;

    default:
      // a visibility this function doesn't know about yet
      return {
        message: "You can't RSVP to this event",
        errorId: "unsupported-visibility",
      };
  }
}

export type { AccessDenial, AccessEvent, AccessLookups, AccessUser };
export { checkRsvpAccess };
