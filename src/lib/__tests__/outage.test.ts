import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findOutage } from "@/lib/outage";

/**
 * To the browser a paused project looks exactly like no internet: a fetch that
 * throws. What matters is that the two are told apart, that a short silence
 * does not close the app, and that a request nobody answers is given up on.
 */
type Reply = number | "nothing" | "hangs";

const BACKEND = "https://project.supabase.test";

const h = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
}));

/** What the backend says to the first and to every later request, and what the app's own address says. */
function world({ backend, ownAddress }: { backend: [Reply, Reply]; ownAddress: Reply }) {
  let asked = 0;
  h.fetch.mockImplementation((url, { signal }) => {
    const reply = url.startsWith(BACKEND) ? backend[Math.min(asked++, 1)] : ownAddress;
    if (typeof reply === "number") return Promise.resolve(new Response(null, { status: reply }));
    if (reply === "nothing") return Promise.reject(new TypeError("Failed to fetch"));
    return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("", "TimeoutError")));
    });
  });
}

/** The verdict, and how long it took on the fake clock. */
async function check() {
  const from = Date.now();
  const verdict = findOutage().then((outage) => ({ outage, ms: Date.now() - from }));
  await vi.runAllTimersAsync();
  return verdict;
}

beforeEach(() => {
  vi.useFakeTimers();
  // The real one runs on a clock of its own, which the fake timers do not reach.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  vi.stubEnv("VITE_SUPABASE_URL", BACKEND);
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  vi.stubEnv("BASE_URL", "/");
  vi.stubGlobal("fetch", h.fetch);
});

afterEach(() => {
  h.fetch.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("findOutage", () => {
  it("costs one request when the backend answers", async () => {
    world({ backend: [200, 200], ownAddress: 200 });
    expect(await check()).toMatchObject({ outage: null, ms: 0 });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it.each<[Reply, Reply, string]>([
    ["nothing", 200, "backend"],
    ["nothing", "nothing", "internet"],
    ["hangs", 200, "backend"],
    ["hangs", "hangs", "internet"],
  ])(
    "backend: %s, own address: %s, so what is out is the %s",
    async (reply, ownAddress, outage) => {
      world({ backend: [reply, reply], ownAddress });
      expect(await check()).toMatchObject({ outage });
    },
  );

  // A 401 or 404 means a changed grant or table, not an outage: the app has to
  // open and say what is wrong itself.
  it.each([
    [401, null],
    [404, null],
    [500, "backend"],
    [503, "backend"],
    [540, "backend"],
  ])("a backend that says %i: %s", async (status, outage) => {
    world({ backend: [status, status], ownAddress: 200 });
    expect(await check()).toMatchObject({ outage });
  });

  it("forgives a short silence, as when a phone is waking up", async () => {
    world({ backend: ["nothing", 200], ownAddress: "nothing" });
    expect(await check()).toMatchObject({ outage: null });
  });

  it("gives up on a Wi-Fi that never answers within half a minute", async () => {
    world({ backend: ["hangs", "hangs"], ownAddress: "hangs" });
    expect((await check()).ms).toBeLessThan(30_000);
  });

  it("asks the database, with the publishable key and never from a cache", async () => {
    world({ backend: [200, 200], ownAddress: 200 });
    await check();
    expect(h.fetch).toHaveBeenCalledWith(
      `${BACKEND}/rest/v1/profiles?select=id&limit=1`,
      expect.objectContaining({
        method: "HEAD",
        headers: { apikey: "sb_publishable_test" },
        cache: "no-store",
      }),
    );
  });
});
