/**
 * Can the app reach its data, and if not, why? `OutageGate` asks when the app
 * opens, so that nobody is left in front of a skeleton.
 *
 * Supabase can pause the project, and the browser cannot see that it did: the
 * address leaves DNS, and the 540 it sends until then has no CORS headers. To
 * the app both look exactly like no internet, a `fetch` that fails. The app is
 * hosted apart from the backend, so its own address tells the two apart.
 */

/** What cannot be reached: only the backend, or the internet itself. */
export type Outage = "backend" | "internet";

/** A Wi-Fi without internet can hold a request for minutes, so no answer by then counts as none. */
const ANSWER_LIMIT_MS = 10_000;
/** The first requests of a phone that is waking up can fail by themselves, so a silence is checked again. */
const SECOND_LOOK_MS = 2_000;

/** What the address answers, or null when nothing comes back. */
async function ask(url: string, headers?: Record<string, string>): Promise<Response | null> {
  try {
    return await fetch(url, {
      method: "HEAD",
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
    });
  } catch {
    return null;
  }
}

/**
 * The request goes through to the database, not just to the gateway in front
 * of it. It carries no session, so RLS leaves the answer empty.
 */
async function backendAnswers(): Promise<boolean> {
  const answer = await ask(
    `${import.meta.env.VITE_SUPABASE_URL}/rest/v1/profiles?select=id&limit=1`,
    { apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY },
  );
  // Not `answer.ok`: a 401 after a changed grant is an answer, not an outage.
  return answer !== null && answer.status < 500;
}

/** Null when the backend answers, on the first or on the second look. */
export async function findOutage(): Promise<Outage | null> {
  if (await backendAnswers()) return null;
  await new Promise((resolve) => window.setTimeout(resolve, SECOND_LOOK_MS));
  const [answers, ownAddress] = await Promise.all([
    backendAnswers(),
    ask(import.meta.env.BASE_URL),
  ]);
  if (answers) return null;
  return ownAddress ? "backend" : "internet";
}
