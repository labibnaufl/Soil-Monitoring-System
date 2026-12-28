import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import {
  MOBILE_TOKEN_TTL_SECONDS,
  signMobileToken,
} from "@/lib/mobile-auth";

export const runtime = "nodejs";

// Simple in-memory login rate limit: 10 failed attempts per 15 minutes
// per email+IP. Good enough for the LAN deployment; move to a shared
// store when more than one instance serves traffic.
const attempts = new Map<string, { count: number; resetAt: number }>();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function isRateLimited(key: string): boolean {
  const entry = attempts.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    attempts.delete(key);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

function recordFailure(key: string) {
  const entry = attempts.get(key);
  if (!entry || Date.now() > entry.resetAt) {
    attempts.set(key, { count: 1, resetAt: Date.now() + WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const email = typeof body?.email === "string" ? body.email.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const deviceId =
      typeof body?.deviceId === "string" && body.deviceId.trim()
        ? body.deviceId.trim()
        : null;

    if (!email || !password) {
      return NextResponse.json(
        { error: "Email and password are required." },
        { status: 400 }
      );
    }

    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "unknown";
    const rateKey = `${ip}:${email.toLowerCase()}`;
    if (isRateLimited(rateKey)) {
      return NextResponse.json(
        { error: "Too many login attempts. Try again later." },
        { status: 429 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        name: true,
        password: true,
        role: true,
        status: true,
        stationId: true,
      },
    });

    const fail = () => {
      recordFailure(rateKey);
      return NextResponse.json(
        { error: "Invalid email or password." },
        { status: 401 }
      );
    };

    if (!user || user.status !== "AKTIF") return fail();

    const passwordValid = await bcrypt.compare(password, user.password);
    if (!passwordValid) return fail();

    if (user.role === "SUPER_ADMIN") {
      return NextResponse.json(
        { error: "Super Admin accounts cannot sign in to the mobile app." },
        { status: 403 }
      );
    }
    if (!user.stationId) {
      return NextResponse.json(
        { error: "This account is not assigned to a station." },
        { status: 403 }
      );
    }

    attempts.delete(rateKey);
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const station = await prisma.station.findUnique({
      where: { id: user.stationId },
      select: {
        id: true,
        name: true,
        provinsi: true,
        kabupaten: true,
        kecamatan: true,
        latitude: true,
        longitude: true,
        peatType: true,
        status: true,
      },
    });

    const token = signMobileToken({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      stationId: user.stationId,
      deviceId,
    });

    return NextResponse.json({
      token,
      expiresInSeconds: MOBILE_TOKEN_TTL_SECONDS,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        stationId: user.stationId,
      },
      station,
    });
  } catch (error) {
    console.error("Mobile login failed:", error);
    return NextResponse.json(
      { error: "Internal server error." },
      { status: 500 }
    );
  }
}
