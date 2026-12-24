import { Link, Outlet, createRootRoute } from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { queryClient } from "@/lib/queryClient";
import { AuthProvider } from "@/hooks/useAuth";
import { ThemeProvider } from "@/hooks/useTheme";
import { usePwaUpdate } from "@/hooks/usePwaUpdate";
import { OutageGate } from "@/components/common/OutageGate";
import { Button } from "@/components/ui/button";

/**
 * Provider order: ThemeProvider outside (affects <html> dark class, no deps),
 * then QueryClientProvider (auth fetches don't go through Query yet, but
 * useProfile does and we want it under the same QueryClient), then
 * AuthProvider (no deps on Query in its public surface).
 */
export const Route = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFound,
});

function RootLayout() {
  // SW registers at the root so the login page is also installable + cached.
  // The hook surfaces a sonner toast when a deploy ships a new bundle.
  usePwaUpdate();
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          {/* The toasts are inside the gate too: when it closes, the screens it
              replaces still report their failed queries. */}
          <OutageGate>
            <Outlet />
            <Toaster richColors position="top-center" />
          </OutageGate>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-muted px-4">
      <div className="max-w-md text-center">
        <p className="text-sm font-normal text-blue-600 dark:text-blue-400">404</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-foreground">
          Stranica nije pronađena
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Tražena stranica ne postoji ili je premeštena.
        </p>
        <div className="mt-6">
          <Button asChild>
            <Link to="/">Nazad na početnu</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
