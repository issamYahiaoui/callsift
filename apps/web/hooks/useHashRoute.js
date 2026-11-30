"use client";

import { useEffect, useState } from "react";

/** #/ -> list · #/new -> wizard · #/b/<id> -> detail */
export function parseHash(hash) {
  if (hash.startsWith("#/b/")) return { name: "batch", id: hash.slice(4) };
  if (hash === "#/new") return { name: "new" };
  return { name: "list" };
}

export function useHashRoute() {
  const [route, setRoute] = useState({ name: "list" });
  useEffect(() => {
    const sync = () => setRoute(parseHash(location.hash || "#/"));
    sync();                                    // after mount: no server/client mismatch
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  return route;
}
