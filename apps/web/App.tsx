"use client";

import { useCallback, useEffect, useState } from "react";
import { ApiError, getMe } from "./lib/api";
import { initTheme } from "./lib/theme";
import { useHashRoute } from "./hooks/useHashRoute";
import { Shell } from "./components/Shell";
import { Card, CardContent } from "./components/ui/card";
import { Button } from "./components/ui/button";
import { Login } from "./views/Login";
import { BatchList } from "./views/BatchList";
import { NewBatch } from "./views/NewBatch";
import { BatchDetail } from "./views/BatchDetail";

/** null while unknown, so we never flash the login form at an authenticated user. */
function useSession() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [fatal, setFatal] = useState<Error | null>(null);

  const check = useCallback(async () => {
    try {
      await getMe();
      setAuthed(true);
      setFatal(null);
    } catch (err) {
      // Only a real 401 means "logged out" — a 500 or an offline blip must not
      // masquerade as one and bounce the user to a login form.
      if (err instanceof ApiError && err.status === 401) {
        setAuthed(false);
        setFatal(null);
      } else setFatal(err instanceof Error ? err : new Error(String(err)));
    }
  }, []);

  // `check` sets state only after the /api/me request resolves, not synchronously.
  useEffect(() => {
    initTheme();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    check();
  }, [check]);
  return { authed, fatal, check, signOut: () => setAuthed(false) };
}

export function App() {
  const route = useHashRoute();
  const { authed, fatal, check, signOut } = useSession();

  if (fatal) {
    return (
      <Shell>
        <Card>
          <CardContent className="space-y-3">
            <h1 className="text-lg font-semibold">Something went wrong</h1>
            <p className="text-sm font-medium text-destructive" role="alert">
              {fatal.message}
            </p>
            <Button onClick={check}>Retry</Button>
          </CardContent>
        </Card>
      </Shell>
    );
  }
  if (authed === null) return null;
  if (!authed) return <Login onSignedIn={check} />;

  return (
    <Shell onSignOut={signOut}>
      {route.name === "new" ? (
        <NewBatch />
      ) : route.name === "batch" ? (
        <BatchDetail id={route.id} />
      ) : (
        <BatchList />
      )}
    </Shell>
  );
}
