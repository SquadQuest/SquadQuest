import {
  createClient,
  SupabaseClient,
  User,
} from "https://esm.sh/@supabase/supabase-js";

import { HttpError } from "./http.ts";

let serviceRoleSupabaseClient: SupabaseClient | null;
function getServiceRoleSupabaseClient() {
  if (serviceRoleSupabaseClient) return serviceRoleSupabaseClient;

  return serviceRoleSupabaseClient = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    {
      global: {
        headers: {
          Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
      },
    },
  );
}

// One client per request, never per worker: it carries the caller's JWT, and
// a worker can serve requests from more than one caller.
const anonSupabaseClients = new WeakMap<Request, SupabaseClient>();
function getAnonSupabaseClient(request: Request): SupabaseClient {
  const existingClient = anonSupabaseClients.get(request);
  if (existingClient) return existingClient;

  const client = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    {
      global: {
        headers: { Authorization: request.headers.get("Authorization")! },
      },
    },
  );

  anonSupabaseClients.set(request, client);
  return client;
}

const authorizationHeaderRegexp =
  /^Bearer ([A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]{2,}){2})$/;

async function getSupabaseUser(
  request: Request,
) {
  const authHeader = request.headers.get("Authorization");

  if (authHeader == null) {
    throw new HttpError("Request missing required header: Authorization", 401);
  }

  if (!authorizationHeaderRegexp.test(authHeader)) {
    throw new HttpError(
      "Authorization header must be in the format 'Bearer {jwt}'",
      401,
    );
  }

  const token = authHeader.replace(authorizationHeaderRegexp, "$1");

  const { data } = await getAnonSupabaseClient(request).auth.getUser(token);
  return data.user;
}

async function getSupabaseUserProfile(
  request: Request,
  userId?: string | null,
) {
  const { data, error } = await getAnonSupabaseClient(request)
    .from("profiles")
    .select("*")
    .eq("id", userId ?? (await getSupabaseUser(request))!.id)
    .single();

  if (error) {
    throw new HttpError(`Error getting user profile: ${error.message}`, 500);
  }

  return data;
}

export {
  getAnonSupabaseClient,
  getServiceRoleSupabaseClient,
  getSupabaseUser,
  getSupabaseUserProfile,
};
