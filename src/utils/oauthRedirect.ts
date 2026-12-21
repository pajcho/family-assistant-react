/**
 * Where the consent page (`/oauth/consent`, plan 019 6.3) lets an OAuth
 * approval go. An AI app registers itself, so its name and its redirect URIs
 * are whatever it says they are; this list is what keeps an approval from
 * being carried off to a host we do not know. A change here is a Pages
 * release.
 *
 * The AI apps behind each entry:
 *   - https://claude.ai/api/mcp/auth_callback: the Claude app (web, desktop,
 *     mobile) and `claude mcp add --web`.
 *   - https://chatgpt.com/connector/oauth/<id>: ChatGPT today, one callback
 *     per connection.
 *   - https://chatgpt.com/connector_platform_oauth_redirect: ChatGPT once
 *     Supabase returns `iss` (supabase/auth #2944).
 *   - http or https on localhost, 127.0.0.1 or [::1], any port and path:
 *     Claude Code, Codex CLI, Cursor desktop, MCP Inspector.
 *
 * Anything else is refused, Cursor's cloud callback (www.cursor.com) on
 * purpose. Matching the path too means an open redirect elsewhere on those
 * sites cannot carry an approval away.
 */

const EXACT = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

const CHATGPT_ORIGIN = "https://chatgpt.com";
const CHATGPT_CONNECTOR_PATH = /^\/connector\/oauth\/[^/]+$/;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

/** Whether an AI app's registered redirect URI is one the consent page serves. */
export function isAllowedRedirect(uri: string): boolean {
  const url = parse(uri);
  if (!url || url.username || url.password) return false;
  if (EXACT.has(url.href)) return true;
  if (url.origin === CHATGPT_ORIGIN && CHATGPT_CONNECTOR_PATH.test(url.pathname)) return true;
  return (
    (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname)
  );
}

/**
 * Whether a redirect Auth hands back (the registered URI plus `code` and
 * `state`, or an `error`) may be followed: the same check, without its query.
 */
export function isAllowedRedirectUrl(redirectUrl: string): boolean {
  const url = parse(redirectUrl);
  if (!url) return false;
  url.search = "";
  url.hash = "";
  return isAllowedRedirect(url.href);
}

/**
 * The host to show the member: the part of the address an app cannot fake,
 * unlike its self-declared name. The raw text when it does not parse.
 */
export function redirectHost(uri: string): string {
  return parse(uri)?.host || uri;
}
