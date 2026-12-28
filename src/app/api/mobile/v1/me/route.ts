import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getMobileUser } from "@/lib/mobile-auth";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const user = await getMobileUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const station = await prisma.station.findUnique({
    where: { id: user.stationId },
    select: {
      id: true,
      name: true,
      provinsi: true,
      kabupaten: true,
      kecamatan: true,
      desa: true,
      latitude: true,
      longitude: true,
      peatType: true,
      status: true,
      updatedAt: true,
    },
  });
  return NextResponse.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      stationId: user.stationId,
    },
    station,
  });
}
