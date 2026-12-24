import type { ReactNode } from "react";
import { UserGroupIcon } from "@heroicons/react/24/outline";

/**
 * The brand screen, like the login page: always blue whatever accent the
 * member picked, since this is the app's identity and runs outside the app
 * frame.
 */
export function BrandScreen({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="relative flex h-[100dvh] flex-col overflow-y-auto bg-background text-foreground">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(320px_220px_at_85%_-40px,var(--color-blue-100),transparent),radial-gradient(260px_200px_at_-60px_30%,var(--color-blue-100),transparent)] dark:bg-[radial-gradient(320px_220px_at_85%_-40px,var(--color-blue-950),transparent),radial-gradient(260px_200px_at_-60px_30%,var(--color-blue-950),transparent)]" />
      <main className="relative mx-auto flex w-full max-w-md flex-1 flex-col px-6 pt-[calc(env(safe-area-inset-top)+3.5rem)] pb-[calc(env(safe-area-inset-bottom)+1.5rem)]">
        <div className="flex size-[74px] items-center justify-center rounded-2xl bg-blue-600 text-white shadow-[0_14px_30px_-12px_var(--color-blue-600)]">
          <UserGroupIcon className="size-9" />
        </div>
        <h1 className="mt-4 text-[28px] leading-tight font-bold tracking-tight">{title}</h1>
        {children}
      </main>
    </div>
  );
}
