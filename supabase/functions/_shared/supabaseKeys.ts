// supabase/functions/_shared/supabaseKeys.ts
//
// The API keys the Supabase platform injects into every edge function. They
// replace the legacy `anon` and `service_role` variables, which still exist but
// carry the deprecated JWT keys.
//
//   SUPABASE_PUBLISHABLE_KEYS  {"default":"sb_publishable_..."}   the public key
//   SUPABASE_SECRET_KEYS       {"default":"sb_secret_..."}        bypasses RLS
//
// Each variable is a JSON object of key name to key; the dashboard names the
// first key of each kind `default`.
//
// Call secretKey() / publishableKey() inside the request handler, not at module
// load: a missing variable then fails one request with a readable error instead
// of the whole function failing to boot.
//
// A key is a credential, so no error here ever contains a key value or the raw
// variable. `pickKey` is pure (no Deno global), so vitest runs it as is.

/**
 * Picks one key out of a JSON object of named keys. Throws a readable error when
 * the variable is missing, is not a JSON object, or has no key with that name
 * (that error lists the names only). Never put the parse error or `raw` into a
 * message: V8 quotes the start of the input in a JSON syntax error.
 */
export function pickKey(
  raw: string | undefined,
  envName: string,
  keyName: string = "default",
): string {
  if (!raw) throw new Error(`${envName} is not set`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${envName} is not valid JSON, expected an object of key names to keys`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${envName} must be a JSON object of key names to keys`);
  }

  const keys = parsed as Record<string, unknown>;
  const key = keys[keyName];
  if (typeof key !== "string" || key === "") {
    const names = Object.keys(keys).join(", ") || "none";
    throw new Error(`${envName} has no key named "${keyName}" (available names: ${names})`);
  }
  return key;
}

/** The secret key: bypasses RLS and can call the Auth admin API. Server side only. */
export function secretKey(): string {
  return pickKey(Deno.env.get("SUPABASE_SECRET_KEYS"), "SUPABASE_SECRET_KEYS");
}

/** The publishable key: for a client that carries the caller's own `Authorization`, so RLS applies. */
export function publishableKey(): string {
  return pickKey(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS"), "SUPABASE_PUBLISHABLE_KEYS");
}
