import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The consent page AI apps send a member to. What matters most: an approval
 * only ever leaves for an address on the allow list, a kid or an unknown app
 * is denied without following Auth's redirect, and the details are asked for
 * once.
 *
 * Mocked at the module boundary with standalone factories: `@/lib/supabase`
 * throws at import time without the Vite env vars (fine locally, fatal on CI).
 */
type ApiResult = { data: unknown; error: { status?: number } | null };

const h = vi.hoisted(() => ({
  auth: { session: null as unknown, loading: false },
  profile: {
    profile: { first_name: "Nikola", last_name: null } as {
      first_name: string | null;
      last_name: string | null;
    } | null,
    family: { connected_apps_enabled: true } as { connected_apps_enabled: boolean } | null,
    isFamilyKnown: true,
    isLoading: false,
  },
  getDetails: vi.fn<(id: string) => Promise<ApiResult>>(),
  approve: vi.fn<(id: string, options: unknown) => Promise<ApiResult>>(),
  deny: vi.fn<(id: string, options: unknown) => Promise<ApiResult>>(),
  navigate: vi.fn<(options: unknown) => void>(),
  redirectedTo: null as unknown,
  assign: vi.fn<(url: string) => void>(),
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      oauth: {
        getAuthorizationDetails: h.getDetails,
        approveAuthorization: h.approve,
        denyAuthorization: h.deny,
      },
    },
  },
}));

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => h.auth }));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => h.profile }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
  Navigate: (props: unknown) => {
    h.redirectedTo = props;
    return null;
  },
  useNavigate: () => h.navigate,
}));

const { ConsentScreen } = await import("@/components/oauth/ConsentScreen");

const ID = "k7xg2mq9p4";
const MEMBER_SESSION = { user: { email: "nikola@example.com", app_metadata: {} } };
const KID_SESSION = {
  user: {
    email: null,
    app_metadata: { kid: true, kid_profile_id: "kid-1", family_id: "fam-1" },
  },
};

function details(redirectUri: string) {
  return {
    data: {
      authorization_id: ID,
      redirect_uri: redirectUri,
      client: { id: "client-1", name: "Claude", uri: "", logo_uri: "" },
      user: { id: "user-1", email: "nikola@example.com" },
      scope: "",
    },
    error: null,
  };
}

beforeEach(() => {
  h.auth = { session: MEMBER_SESSION, loading: false };
  h.profile = {
    profile: { first_name: "Nikola", last_name: null },
    family: { connected_apps_enabled: true },
    isFamilyKnown: true,
    isLoading: false,
  };
  h.getDetails.mockReset();
  h.approve.mockReset();
  h.deny.mockReset();
  h.deny.mockResolvedValue({ data: { redirect_url: "x" }, error: null });
  h.navigate.mockReset();
  h.assign.mockReset();
  h.redirectedTo = null;
  vi.stubGlobal("location", { ...window.location, assign: h.assign });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ConsentScreen - before asking Auth", () => {
  it("refuses an id that is not the shape Auth issues", () => {
    render(<ConsentScreen authorizationId="../evil" />);
    expect(screen.getByText(/link za povezivanje nije ispravan/)).toBeInTheDocument();
    expect(h.getDetails).not.toHaveBeenCalled();
  });

  it("sends a member without a session to the login page, keeping the id", () => {
    h.auth = { session: null, loading: false };
    render(<ConsentScreen authorizationId={ID} />);
    expect(h.redirectedTo).toMatchObject({ to: "/login", search: { authorization_id: ID } });
    expect(h.getDetails).not.toHaveBeenCalled();
  });

  it("denies a kid session without following the redirect", async () => {
    h.auth = { session: KID_SESSION, loading: false };
    h.getDetails.mockResolvedValue(details("https://claude.ai/api/mcp/auth_callback"));
    render(<ConsentScreen authorizationId={ID} />);
    expect(screen.getByText("Dečiji nalog ne može da poveže AI aplikacije.")).toBeInTheDocument();
    await waitFor(() => expect(h.deny).toHaveBeenCalledWith(ID, { skipBrowserRedirect: true }));
    // Auth answers 404 to a deny sent before the details call.
    expect(h.getDetails).toHaveBeenCalledTimes(1);
    expect(h.getDetails.mock.invocationCallOrder[0]).toBeLessThan(
      h.deny.mock.invocationCallOrder[0],
    );
    expect(h.assign).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Zatvori" }));
    expect(h.navigate).toHaveBeenCalledWith({ to: "/kid" });
  });
});

describe("ConsentScreen - the request", () => {
  it("asks for the details once, and shows who asks as whom", async () => {
    h.getDetails.mockResolvedValue(details("https://claude.ai/api/mcp/auth_callback"));
    render(<ConsentScreen authorizationId={ID} />);

    await screen.findByRole("button", { name: "Dozvoli pristup" });
    expect(h.getDetails).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/traži pristup kao/)).toHaveTextContent(
      "Claude (claude.ai) traži pristup kao Nikola.",
    );
    expect(screen.getByText(/Nikad ne može ništa da obriše/)).toBeInTheDocument();
  });

  it("follows an earlier approval to an allowed address", async () => {
    const url = "https://claude.ai/api/mcp/auth_callback?code=abc&state=xyz";
    h.getDetails.mockResolvedValue({ data: { redirect_url: url }, error: null });
    render(<ConsentScreen authorizationId={ID} />);
    await waitFor(() => expect(h.assign).toHaveBeenCalledWith(url));
  });

  it("does not follow an earlier approval to an unknown address", async () => {
    h.getDetails.mockResolvedValue({
      data: { redirect_url: "https://evil.example/cb?code=abc" },
      error: null,
    });
    render(<ConsentScreen authorizationId={ID} />);
    expect(
      await screen.findByText("Aplikacija sa adrese evil.example nije podržana."),
    ).toBeInTheDocument();
    expect(h.assign).not.toHaveBeenCalled();
  });

  it("denies an app whose redirect is not on the allow list, and stays", async () => {
    h.getDetails.mockResolvedValue(details("https://www.cursor.com/api/mcp/auth_callback"));
    render(<ConsentScreen authorizationId={ID} />);
    expect(
      await screen.findByText("Aplikacija sa adrese www.cursor.com nije podržana."),
    ).toBeInTheDocument();
    expect(h.deny).toHaveBeenCalledWith(ID, { skipBrowserRedirect: true });
    expect(h.assign).not.toHaveBeenCalled();
  });

  it.each([404, 400])("treats a %i as an expired request", async (status) => {
    h.getDetails.mockResolvedValue({ data: null, error: { status } });
    render(<ConsentScreen authorizationId={ID} />);
    expect(await screen.findByText(/Zahtev je istekao/)).toBeInTheDocument();
  });
});

describe("ConsentScreen - the family switch", () => {
  it("refuses while the switch is off, and Zatvori denies and leaves for the app", async () => {
    h.profile = { ...h.profile, family: { connected_apps_enabled: false } };
    h.getDetails.mockResolvedValue(details("https://chatgpt.com/connector/oauth/c1"));
    h.deny.mockResolvedValue({
      data: { redirect_url: "https://chatgpt.com/connector/oauth/c1?error=access_denied" },
      error: null,
    });
    render(<ConsentScreen authorizationId={ID} />);

    expect(await screen.findByText(/Povezane aplikacije su isključene/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dozvoli pristup" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Zatvori" }));
    await waitFor(() =>
      expect(h.assign).toHaveBeenCalledWith(
        "https://chatgpt.com/connector/oauth/c1?error=access_denied",
      ),
    );
  });
});

describe("ConsentScreen - the decision", () => {
  it("approves once, then leaves for the app", async () => {
    h.getDetails.mockResolvedValue(details("http://localhost:33418/callback"));
    let finish: (value: ApiResult) => void = () => {};
    h.approve.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<ConsentScreen authorizationId={ID} />);

    const allow = await screen.findByRole("button", { name: "Dozvoli pristup" });
    fireEvent.click(allow);
    // Both buttons wait while the call runs: a double tap cannot approve twice.
    expect(allow).toBeDisabled();
    expect(screen.getByRole("button", { name: "Odbij" })).toBeDisabled();
    fireEvent.click(allow);
    expect(h.approve).toHaveBeenCalledTimes(1);
    expect(h.approve).toHaveBeenCalledWith(ID, { skipBrowserRedirect: true });

    finish({ data: { redirect_url: "http://localhost:33418/callback?code=abc" }, error: null });
    await waitFor(() =>
      expect(h.assign).toHaveBeenCalledWith("http://localhost:33418/callback?code=abc"),
    );
  });

  it("refuses with Odbij and leaves for the app", async () => {
    h.getDetails.mockResolvedValue(details("https://claude.ai/api/mcp/auth_callback"));
    h.deny.mockResolvedValue({
      data: { redirect_url: "https://claude.ai/api/mcp/auth_callback?error=access_denied" },
      error: null,
    });
    render(<ConsentScreen authorizationId={ID} />);

    fireEvent.click(await screen.findByRole("button", { name: "Odbij" }));
    await waitFor(() =>
      expect(h.assign).toHaveBeenCalledWith(
        "https://claude.ai/api/mcp/auth_callback?error=access_denied",
      ),
    );
    expect(h.approve).not.toHaveBeenCalled();
  });
});
