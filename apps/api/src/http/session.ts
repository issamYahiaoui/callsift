// Session auth built on Hono's signed cookies (HMAC-SHA256 under the hood) —
// no hand-rolled crypto beyond the constant-time credential compare.
import type { Context, Next } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { timingSafeEqual } from "hono/utils/buffer";
import { jsonError } from "./http-errors";

const COOKIE = "sess";

/** Constant-time credential comparison (Hono hashes both sides before comparing). */
export const safeEqual = (a: string, b: string) => timingSafeEqual(a, b);

export async function mintCookie(c: Context, secret: string, maxAgeS: number): Promise<void> {
  const expiresAt = Math.floor(Date.now() / 1000) + maxAgeS;
  await setSignedCookie(c, COOKIE, String(expiresAt), secret, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: maxAgeS,
  });
}

export function clearCookie(c: Context): void {
  deleteCookie(c, COOKIE, { path: "/" });
}

/** A valid session is a correctly signed, unexpired cookie. No server-side state. */
export async function verifySession(c: Context, secret: string): Promise<boolean> {
  const value = await getSignedCookie(c, secret, COOKIE);
  return typeof value === "string" && Number(value) > Date.now() / 1000;
}

export function authMiddleware(secretOf: (c: Context) => string) {
  return async (c: Context, next: Next) => {
    if (!(await verifySession(c, secretOf(c))))
      return jsonError(c, 401, "unauthorized", "Login required");
    await next();
  };
}
