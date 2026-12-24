import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { toast } from "sonner";

import { BrandScreen } from "@/components/common/BrandScreen";
import { KidAuthMessage, KidAuthScreen } from "@/components/kid/KidAuthScreen";
import { Button } from "@/components/ui/button";
import { findOutage } from "@/lib/outage";
import type { Outage } from "@/lib/outage";
import { isKidLinkPath, isKidShellPath } from "@/types/kid";

/**
 * The waits between the checks the outage screen makes by itself. Short at
 * first, so a gap of a few seconds does not become half a minute. The last one
 * repeats, and is short too: on a Wi-Fi without internet a check alone takes 22 s.
 */
const RECHECK_AFTER_MS = [3_000, 5_000, 10_000];

const COPY: Record<
  Outage,
  { title: string; text: string; kid: { emoji: string; title: string; text: string } }
> = {
  backend: {
    title: "Aplikacija trenutno nije dostupna",
    text: "Server ne odgovara, pa podaci ne mogu da se učitaju. Čim proradi, aplikacija će se sama otvoriti.",
    kid: {
      emoji: "😴",
      title: "Aplikacija se odmara",
      text: "Čim se odmori, sama će se otvoriti.",
    },
  },
  internet: {
    title: "Nema internet veze",
    text: "Proveri Wi-Fi ili mobilne podatke. Čim se internet vrati, aplikacija će se sama otvoriti.",
    kid: {
      emoji: "📡",
      title: "Nema interneta",
      text: "Zamoli mamu ili tatu da provere Wi-Fi. Čim se internet vrati, aplikacija će se sama otvoriti.",
    },
  },
};

/**
 * Shows the outage screen instead of the app when the app cannot reach its
 * data, so nobody is left looking at a skeleton. It asks as the app opens, and
 * when a child's QR link is left. The app renders in the meantime. A failure
 * later on leaves the app on screen, with everything already loaded or typed.
 */
export function OutageGate({ children }: { children: ReactNode }) {
  const [outage, setOutage] = useState<Outage | null>(null);
  const isKidLink = useRouterState({ select: (state) => isKidLinkPath(state.location.pathname) });

  useEffect(() => {
    // The page of a child's QR link loads nothing, and keeps the one-time code
    // only in memory: the reload would lose it. The check waits for the next page.
    if (isKidLink) return;
    let isCurrent = true;
    let hasTyped = false;
    const onInput = () => {
      hasTyped = true;
    };
    window.addEventListener("input", onInput);
    void findOutage().then((found) => {
      if (!isCurrent || !found) return;
      // On a Wi-Fi without internet the answer takes 22 s, long enough to type
      // an expense. The screen would throw it away, so then a toast has to do.
      if (hasTyped) toast.error(COPY[found].title);
      else setOutage(found);
    });
    return () => {
      isCurrent = false;
      window.removeEventListener("input", onInput);
    };
  }, [isKidLink]);

  return outage ? <OutageScreen outage={outage} onChange={setOutage} /> : children;
}

/**
 * Asks again after every wait in RECHECK_AFTER_MS, when the phone gets back
 * online, when the app returns to the foreground, and on the button. The reason
 * can change: the internet comes back and the backend is still down. Once the
 * backend answers, a reload starts the app over: what failed while it was
 * opening, the session included, is read again.
 */
function OutageScreen({
  outage,
  onChange,
}: {
  outage: Outage;
  onChange: (outage: Outage) => void;
}) {
  const isKid = useRouterState({ select: (state) => isKidShellPath(state.location.pathname) });
  const [round, setRound] = useState(0);
  const [isRetrying, setIsRetrying] = useState(false);

  const recheck = useCallback(async () => {
    const found = await findOutage();
    if (found) onChange(found);
    else window.location.reload();
    return found;
  }, [onChange]);

  useEffect(() => {
    const wait = RECHECK_AFTER_MS[Math.min(round, RECHECK_AFTER_MS.length - 1)];
    const timer = window.setTimeout(async () => {
      if (await recheck()) setRound(round + 1);
    }, wait);
    return () => window.clearTimeout(timer);
  }, [recheck, round]);

  useEffect(() => {
    const check = () => void recheck();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") check();
    };
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [recheck]);

  // Only a tap shows on the button: the checks above are frequent, and on a
  // Wi-Fi without internet so slow that it could hardly ever be tapped.
  async function retry() {
    setIsRetrying(true);
    if (await recheck()) setIsRetrying(false);
  }

  const copy = COPY[outage];

  if (isKid) {
    return (
      <KidAuthScreen emoji={copy.kid.emoji} title={copy.kid.title} subtitle="Nije do tebe 💛">
        <KidAuthMessage>{copy.kid.text}</KidAuthMessage>
        <button
          type="button"
          onClick={() => void retry()}
          disabled={isRetrying}
          className="kid-on-gradient mt-5 w-full max-w-[300px] rounded-[18px] bg-white px-4 py-3.5 text-[16.5px] font-bold text-[var(--k-accent-strong)] shadow-lg transition-transform duration-100 active:scale-[0.96] disabled:opacity-70"
        >
          {isRetrying ? "Proveravam…" : "Probaj ponovo"}
        </button>
      </KidAuthScreen>
    );
  }

  return (
    <BrandScreen title={copy.title}>
      <p className="mt-6 text-[15px] leading-relaxed font-normal">{copy.text}</p>
      <Button
        className="mt-6 h-12 w-full bg-blue-600 text-base font-bold text-white hover:bg-blue-700"
        disabled={isRetrying}
        onClick={() => void retry()}
      >
        {isRetrying ? "Proveravam…" : "Pokušaj ponovo"}
      </Button>
    </BrandScreen>
  );
}
