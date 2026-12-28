import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";

/**
 * Mobile JWT auth (Planning.md §4.5).
 *
 * Deliberately separate from the web Auth.js cookie flow, which must not
 * change. HS256 is implemented with node:crypto so no new dependency is
 * introduced; set MOBILE_JWT_SECRET in production.
 */

export const MOBILE_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const SECRET =
  process.env.MOBILE_JWT_SECRET ??
  process.env.AUTH_SECRET ??
  "nyawit-mobile-dev-secret-change-me";

export interface MobileTokenClaims {
  sub: string;
  email: string;
  name: string;
  role: string;
  stationId: string;
  deviceId: string | null;
}

export interface MobileUser extends MobileTokenClaims {
  id: string;
  status: string;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64url(part: string): Buffer {
  return Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function sign(data: string): string {
  return base64url(createHmac("sha256", SECRET).update(data).digest());
}

export function signMobileToken(claims: MobileTokenClaims): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      ...claims,
      iat: now,
      exp: now + MOBILE_TOKEN_TTL_SECONDS,
    })
  );
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign(unsigned)}`;
}

export interface VerifiedMobileToken extends MobileTokenClaims {
  iat: number;
  exp: number;
}

export function verifyMobileToken(token: string): VerifiedMobileToken | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  const expected = sign(`${header}.${payload}`);
  const given = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fromBase64url(payload).toString("utf8"));
    if (typeof parsed.exp !== "number" || parsed.exp * 1000 <= Date.now()) {
      return null;
    }
    if (!parsed.sub || !parsed.stationId) return null;
    return parsed as VerifiedMobileToken;
  } catch {
    return null;
  }
}

/**
 * Guard for /api/mobile/v1/* routes. Returns the DB user when the Bearer
 * token is valid, the account is AKTIF, and the claims still match a
 * station-scoped Admin Lokasi. Returns null otherwise (route answers 401).
 */
export async function getMobileUser(
  request: Request
): Promise<MobileUser | null> {
  const header = request.headers.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) return null;

  const claims = verifyMobileToken(token);
  if (!claims) return null;

  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      status: true,
      stationId: true,
    },
  });
  if (!user || user.status !== "AKTIF") return null;
  if (user.role === "SUPER_ADMIN" || !user.stationId) return null;
  if (user.stationId !== claims.stationId) return null;

  return {
    id: user.id,
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    stationId: user.stationId,
    status: user.status,
    deviceId: claims.deviceId ?? null,
  };
}
