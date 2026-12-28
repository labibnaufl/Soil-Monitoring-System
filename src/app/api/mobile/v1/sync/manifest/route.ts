import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getMobileUser } from "@/lib/mobile-auth";

export const runtime = "nodejs";

/**
 * Sync manifest (Planning.md §4.2): serverTime is the sync reference
 * clock; counts let the client size the initial sync before pulling.
 */
export async function GET(request: Request) {
  const user = await getMobileUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const stationId = user.stationId;

  const [devices, readings, alerts, openAlerts, config] = await Promise.all([
    prisma.device.count({ where: { stationId } }),
    prisma.readings.count({ where: { device: { stationId } } }),
    prisma.alert.count({ where: { stationId } }),
    prisma.alert.count({
      where: {
        stationId,
        status: { in: ["OPEN", "PENDING", "IN_PROGRESS"] },
      },
    }),
    prisma.systemConfig.findFirst({ select: { updatedAt: true } }),
  ]);

  return NextResponse.json({
    serverTime: new Date().toISOString(),
    bundleVersion: config ? config.updatedAt.toISOString() : "1",
    counts: {
      station: 1,
      devices,
      readings,
      alerts,
      openAlerts,
    },
  });
}
