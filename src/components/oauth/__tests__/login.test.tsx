import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The login page's one search param, `authorization_id` (plan 019, 6.3 step
 * 2): the only way back to an AI app's consent after sign-in, so it only ever
 * leads to `/oauth/consent` and never becomes a general redirect.
 *
 * The real route runs in a real router, so the URL goes through the router's
 * search parsing and the route's `validateSearch` as in the app. It lives next
 * to the consent page's test because a file under `src/routes` would become a
 * route. `@/hooks/useAuth` is mocked with a standalone factory: the real one
 * imports `@/lib/supabase`, which throws without the Vite env vars (fine
 * locally, fatal on CI).
 */
const h = vi.hoisted(() => ({
  session: null as unknown,
  signIn: vi.fn<(email: string, password: string) => Promise<{ error: Error | null }>>(),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ session: h.session, loading: false, signIn: h.signIn }),
}));

const { Route: LoginRoute } = await import("@/routes/login");

const ID = "k7xg2mq9p4";

// The tree `routeTree.gen.ts` builds around the login route, with stand-ins
// for home and the consent page. The cast is the generated file's own: a file
// route's id, path and parent are not part of `update`'s type.
const rootRoute = createRootRoute();
const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
const consentRoute = createRoute({ getParentRoute: () => rootRoute, path: "/oauth/consent" });
LoginRoute.update({
  id: "/login",
  path: "/login",
  getParentRoute: () => rootRoute,
} as unknown as Parameters<typeof LoginRoute.update>[0]);
const routeTree = rootRoute.addChildren([homeRoute, LoginRoute, consentRoute]);

function renderAt(url: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  render(<RouterProvider router={router} />);
  return router;
}

async function signIn() {
  fireEvent.change(await screen.findByLabelText("Email"), {
    target: { value: "member@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Lozinka"), { target: { value: "secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Prijavi se" }));
}

beforeEach(() => {
  h.session = null;
  h.signIn.mockReset();
  h.signIn.mockResolvedValue({ error: null });
  // The router scrolls to the top on every navigation; jsdom has no scrolling.
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});

describe("login: authorization_id", () => {
  it("keeps a valid id and lands on the consent page after sign-in", async () => {
    const router = renderAt(`/login?authorization_id=${ID}`);
    await signIn();
    await waitFor(() =>
      expect(router.state.location.href).toBe(`/oauth/consent?authorization_id=${ID}`),
    );
    expect(h.signIn).toHaveBeenCalledWith("member@example.com", "secret");
  });

  // The router parses search values as JSON, so these arrive as a number and
  // an object. `validateSearch` keeps a string only.
  it.each([
    ["a number", "123"],
    ["an object", encodeURIComponent(JSON.stringify({ to: "https://evil.example" }))],
  ])("drops %s and lands on home after sign-in", async (_kind, value) => {
    const router = renderAt(`/login?authorization_id=${value}`);
    await signIn();
    await waitFor(() => expect(router.state.location.href).toBe("/"));
  });

  // Any other string goes to the consent page, which refuses it there ("refuses
  // an id that is not the shape Auth issues" in ConsentScreen.test.tsx).
  it("takes a string that is not an id to the consent page, never to its address", async () => {
    const router = renderAt(
      `/login?authorization_id=${encodeURIComponent("https://evil.example")}`,
    );
    await signIn();
    await waitFor(() => expect(router.state.location.pathname).toBe("/oauth/consent"));
    expect(router.state.location.search).toEqual({ authorization_id: "https://evil.example" });
  });

  it("sends a member who is already signed in straight to the consent page", async () => {
    h.session = { user: { id: "user-1" } };
    const router = renderAt(`/login?authorization_id=${ID}`);
    await waitFor(() =>
      expect(router.state.location.href).toBe(`/oauth/consent?authorization_id=${ID}`),
    );
    expect(h.signIn).not.toHaveBeenCalled();
  });
});
