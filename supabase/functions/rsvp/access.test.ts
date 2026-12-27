// deno test supabase/functions/rsvp/access.test.ts
import { AccessLookups, checkRsvpAccess } from "./access.ts";

const HOST = "host";
const USER = "user";

function assertEquals(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw new Error(`expected ${expected}, got ${actual}`);
  }
}

function lookups(friend: boolean, friendOfFriend: boolean) {
  const calls: string[] = [];
  const stub: AccessLookups = {
    isFriend: () => {
      calls.push("friend");
      return Promise.resolve(friend);
    },
    isFriendOfFriend: () => {
      calls.push("friendOfFriend");
      return Promise.resolve(friendOfFriend);
    },
  };
  return { stub, calls };
}

type Case = {
  name: string;
  visibility: string | null;
  flag?: boolean;
  user?: string;
  hasRsvp?: boolean;
  friend?: boolean;
  friendOfFriend?: boolean;
  /** Expected error id; undefined when the RSVP is allowed. */
  denied?: string;
  calls: string;
};

const cases: Case[] = [
  // private
  { name: "private: host", visibility: "private", user: HOST, calls: "" },
  { name: "private: invited", visibility: "private", hasRsvp: true, calls: "" },
  {
    name: "private: a friend who was not invited",
    visibility: "private",
    friend: true,
    denied: "not-invited",
    calls: "",
  },
  // friends
  { name: "friends: host", visibility: "friends", user: HOST, calls: "" },
  { name: "friends: invited", visibility: "friends", hasRsvp: true, calls: "" },
  {
    name: "friends: friend",
    visibility: "friends",
    friend: true,
    calls: "friend",
  },
  {
    name: "friends: second degree, flag off, is never looked up",
    visibility: "friends",
    flag: false,
    friendOfFriend: true,
    denied: "not-invited-or-friends",
    calls: "friend",
  },
  {
    name: "friends: second degree, column missing",
    visibility: "friends",
    friendOfFriend: true,
    denied: "not-invited-or-friends",
    calls: "friend",
  },
  // friends of friends
  {
    name: "friends of friends: friend",
    visibility: "friends",
    flag: true,
    friend: true,
    calls: "friend",
  },
  {
    name: "friends of friends: second degree",
    visibility: "friends",
    flag: true,
    friendOfFriend: true,
    calls: "friend,friendOfFriend",
  },
  {
    name: "friends of friends: stranger",
    visibility: "friends",
    flag: true,
    denied: "not-invited-or-friends",
    calls: "friend,friendOfFriend",
  },
  {
    name: "private with a stray flag: second degree",
    visibility: "private",
    flag: true,
    friendOfFriend: true,
    denied: "not-invited",
    calls: "",
  },
  // public
  { name: "public: stranger", visibility: "public", calls: "" },
  // anything else is denied, whoever asks
  {
    name: "unknown visibility: friend with an RSVP",
    visibility: "something-new",
    hasRsvp: true,
    friend: true,
    friendOfFriend: true,
    denied: "unsupported-visibility",
    calls: "",
  },
  {
    name: "no visibility",
    visibility: null,
    denied: "unsupported-visibility",
    calls: "",
  },
];

for (const c of cases) {
  Deno.test(c.name, async () => {
    const { stub, calls } = lookups(
      c.friend ?? false,
      c.friendOfFriend ?? false,
    );
    const denial = await checkRsvpAccess(
      {
        created_by: HOST,
        visibility: c.visibility,
        friends_of_friends: c.flag,
      },
      { id: c.user ?? USER, hasRsvp: c.hasRsvp ?? false },
      stub,
    );
    assertEquals(denial?.errorId, c.denied);
    assertEquals(calls.join(), c.calls);
  });
}
