import { NextResponse } from "next/server";
import {
  MOBILE_TOKEN_TTL_SECONDS,
  getMobileUser,
  signMobileToken,
} from "@/lib/mobile-auth";

export const runtime = "nodejs";

/** Silent refresh, online only (Planning.md §4.5). */
export async function POST(request: Request) {
  const user = await getMobileUser(request);
  if (!user) {
    return NextResponse.json(
      { error: "Session expired. Please sign in again." },
      { status: 401 }
    );
  }
  const token = signMobileToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    stationId: user.stationId,
    deviceId: user.deviceId,
  });
  return NextResponse.json({
    token,
    expiresInSeconds: MOBILE_TOKEN_TTL_SECONDS,
  });
}
