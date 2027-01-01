import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import type { OAuthAuthorizationDetails } from "@supabase/supabase-js";

import { BrandScreen } from "@/components/common/BrandScreen";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useProfile } from "@/hooks/useProfile";
import { supabase } from "@/lib/supabase";
import { readKidClaims } from "@/types/kid";
import { getDisplayName } from "@/utils/identity";
import { isAllowedRedirect, isAllowedRedirectUrl, redirectHost } from "@/utils/oauthRedirect";

/**
 * The consent page of the OAuth server AI apps connect through (plan 019,
 * 6.3). Supabase Auth sends the member here with `?authorization_id=<id>`;
 * the screen runs these steps in order and stops at the first that refuses:
 *
 *   1. The id has the shape Auth issues.
 *   2. A session; without one, the login page brings the member back.
 *   3. Not a kid: a kid session denies the request (after the details call,
 *      without which Auth cannot find it).
 *   4. The details, asked once per id. An app the member approved before comes
 *      back as a redirect, followed only to an allowed address.
 *   5. A known AI app: its redirect URI passes the allow list, else the
 *      request is denied.
 *   6. The family's switch is on. If the family could not be read, that is not
 *      known: the member can try again, and the request stays open.
 *   7. Consent: the member allows or refuses.
 *
 * A redirect is followed only after `isAllowedRedirectUrl` passes, never by
 * supabase-js itself (every consent call sets `skipBrowserRedirect`).
 */

/** What Auth issues: lowercase letters and digits, not a UUID. */
const AUTHORIZATION_ID = /^[a-z0-9]+$/;

const EXPIRED = "Zahtev je istekao. Pokreni povezivanje ponovo iz aplikacije.";
const FAILED = "Povezivanje nije uspelo. Pokreni ga ponovo iz aplikacije.";
const INVALID = "Ovaj link za povezivanje nije ispravan. Pokreni povezivanje ponovo iz aplikacije.";
const KID_REFUSAL = "Dečiji nalog ne može da poveže AI aplikacije.";
const NOT_READ =
  "Ne mogu da učitam podatke tvoje porodice. Proveri internet vezu i pokušaj ponovo.";
const SWITCH_OFF =
  "Povezane aplikacije su isključene za tvoju porodicu. Uključuje ih administrator porodice: Podešavanja > Povezane aplikacije.";
const MAY_DO =
  "Moći će da čita podatke porodice, da dodaje događaje, zadatke, liste, stavke za kupovinu, plaćanja, troškove, fiskalne račune i prihode, da menja, pomera ili otkazuje događaje i plaćanja, da pomera ili otkazuje termine, da završava i menja zadatke, da ispravlja troškove i prihode i da označava plaćanja kao plaćena. Nikad ne može ništa da obriše.";
const WARNING = "Dozvoli samo vezu koju upravo pokrećeš iz svog Claude-a ili ChatGPT-a.";

function unknownApp(host: string): string {
  return `Aplikacija sa adrese ${host} nije podržana.`;
}

export function ConsentScreen({ authorizationId }: { authorizationId: string | undefined }) {
  const { session, loading } = useAuth();

  if (!authorizationId || !AUTHORIZATION_ID.test(authorizationId)) {
    return <Notice text={INVALID} action={<HomeLink />} />;
  }
  if (loading) return <ConsentFrame />;
  if (!session) {
    return <Navigate to="/login" search={{ authorization_id: authorizationId }} replace />;
  }
  if (readKidClaims(session.user.app_metadata)) {
    return <KidRefusal authorizationId={authorizationId} />;
  }
  return <MemberConsent authorizationId={authorizationId} email={session.user.email ?? null} />;
}

/**
 * Denies the request once, without following its redirect: its host is not
 * checked yet. Auth ties a request to the session on the details call and
 * answers 404 to a deny sent before it, so the details come first.
 */
function KidRefusal({ authorizationId }: { authorizationId: string }) {
  const navigate = useNavigate();
  const denied = useRef(false);
  useEffect(() => {
    if (denied.current) return;
    denied.current = true;
    void (async () => {
      const { error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
      // Expired or already handled: nothing left to deny.
      if (error) return;
      await supabase.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
    })();
  }, [authorizationId]);

  return (
    <Notice
      text={KID_REFUSAL}
      action={
        <Button
          variant="outline"
          className="h-12 w-full"
          onClick={() => void navigate({ to: "/kid" })}
        >
          Zatvori
        </Button>
      }
    />
  );
}

type Request =
  | { kind: "loading" }
  | { kind: "expired" }
  | { kind: "failed" }
  | { kind: "refused"; host: string }
  | { kind: "leaving" }
  | { kind: "consent"; details: OAuthAuthorizationDetails };

/** 404: the request is older than 10 minutes. 400: it was handled already. */
function requestState(error: { status?: number }): Request {
  return error.status === 404 || error.status === 400 ? { kind: "expired" } : { kind: "failed" };
}

/** Leaves for the AI app, only to an address on the allow list. */
function follow(redirectUrl: string): Request {
  if (!isAllowedRedirectUrl(redirectUrl))
    return { kind: "refused", host: redirectHost(redirectUrl) };
  window.location.assign(redirectUrl);
  return { kind: "leaving" };
}

function MemberConsent({
  authorizationId,
  email,
}: {
  authorizationId: string;
  email: string | null;
}) {
  const { profile, family, isFamilyKnown, isLoading: profileLoading, refetch } = useProfile();
  const [request, setRequest] = useState<Request>({ kind: "loading" });
  const [deciding, setDeciding] = useState(false);
  const [retrying, setRetrying] = useState(false);

  // Asked once per id. The ref survives StrictMode's double effect run, and
  // the answer lives in state, which survives it too.
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    if (askedFor.current === authorizationId) return;
    askedFor.current = authorizationId;
    void (async () => {
      const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
      if (error || !data) {
        setRequest(error ? requestState(error) : { kind: "failed" });
        return;
      }
      // Approved before: Auth answers with the redirect straight away.
      if (!("authorization_id" in data)) {
        setRequest(follow(data.redirect_url));
        return;
      }
      if (!isAllowedRedirect(data.redirect_uri)) {
        await supabase.auth.oauth.denyAuthorization(authorizationId, {
          skipBrowserRedirect: true,
        });
        setRequest({ kind: "refused", host: redirectHost(data.redirect_uri) });
        return;
      }
      setRequest({ kind: "consent", details: data });
    })();
  }, [authorizationId]);

  /** Allow or refuse; both return a redirect back to the AI app. */
  async function decide(allow: boolean) {
    setDeciding(true);
    const options = { skipBrowserRedirect: true };
    const { data, error } = allow
      ? await supabase.auth.oauth.approveAuthorization(authorizationId, options)
      : await supabase.auth.oauth.denyAuthorization(authorizationId, options);
    if (error || !data) {
      setRequest(error ? requestState(error) : { kind: "failed" });
      setDeciding(false);
      return;
    }
    setRequest(follow(data.redirect_url));
  }

  /** Reads the profile and the family again, and leaves the request alone. */
  async function retry() {
    setRetrying(true);
    await refetch();
    setRetrying(false);
  }

  switch (request.kind) {
    case "loading":
    case "leaving":
      return <ConsentFrame />;
    case "expired":
      return <Notice text={EXPIRED} action={<HomeLink />} />;
    case "failed":
      return <Notice text={FAILED} action={<HomeLink />} />;
    case "refused":
      return <Notice text={unknownApp(request.host)} action={<HomeLink />} />;
  }

  // While a retry runs, the message below stays.
  if (profileLoading && !retrying) return <ConsentFrame />;

  if (!isFamilyKnown) {
    return (
      <Notice
        text={NOT_READ}
        action={
          <Button
            className="h-12 w-full bg-blue-600 text-base font-bold text-white hover:bg-blue-700"
            disabled={retrying}
            onClick={() => void retry()}
          >
            {retrying ? "Proveravam…" : "Pokušaj ponovo"}
          </Button>
        }
      />
    );
  }

  if (!family?.connected_apps_enabled) {
    return (
      <Notice
        text={SWITCH_OFF}
        action={
          <Button
            variant="outline"
            className="h-12 w-full"
            disabled={deciding}
            onClick={() => void decide(false)}
          >
            Zatvori
          </Button>
        }
      />
    );
  }

  const { details } = request;
  const member = getDisplayName({
    firstName: profile?.first_name ?? null,
    lastName: profile?.last_name ?? null,
    email,
  });

  return (
    <ConsentFrame>
      <p className="mt-6 text-[15px] leading-relaxed font-normal">
        <span className="font-semibold">{details.client.name}</span> (
        {redirectHost(details.redirect_uri)}) traži pristup kao{" "}
        <span className="font-semibold">{member}</span>.
      </p>
      <p className="mt-3 text-sm leading-relaxed font-normal text-muted-foreground">{MAY_DO}</p>
      <p className="mt-4 rounded-lg border border-warn/40 bg-warn-soft px-3.5 py-2.5 text-[13px] leading-snug font-normal text-foreground">
        {WARNING}
      </p>
      <div className="mt-6 space-y-2.5">
        <Button
          className="h-12 w-full bg-blue-600 text-base font-bold text-white hover:bg-blue-700"
          disabled={deciding}
          onClick={() => void decide(true)}
        >
          Dozvoli pristup
        </Button>
        <Button
          variant="outline"
          className="h-12 w-full text-base"
          disabled={deciding}
          onClick={() => void decide(false)}
        >
          Odbij
        </Button>
      </div>
    </ConsentFrame>
  );
}

function HomeLink() {
  return (
    <Button asChild variant="outline" className="h-12 w-full">
      <Link to="/">Na početnu</Link>
    </Button>
  );
}

function Notice({ text, action }: { text: string; action: ReactNode }) {
  return (
    <ConsentFrame>
      <p className="mt-6 text-[15px] leading-relaxed font-normal">{text}</p>
      <div className="mt-6">{action}</div>
    </ConsentFrame>
  );
}

function ConsentFrame({ children }: { children?: ReactNode }) {
  return <BrandScreen title="Povezivanje sa Porodičnim asistentom">{children}</BrandScreen>;
}
