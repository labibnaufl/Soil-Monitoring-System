import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getMobileUser } from "@/lib/mobile-auth";

export const runtime = "nodejs";

/**
 * Category pull for offline-first sync (Planning.md §4.2).
 * stationId always comes from the JWT claim, never from the query.
 * Cursors are opaque base64url JSON keysets:
 *  - readings: { c: createdAtISO, id }
 *  - alerts/devices: { u: updatedAtISO, id }
 *  - aggregates: { d: "YYYY-MM-DD", dev: deviceId }
 */

type CursorMap = Record<string, string>;

function encodeCursor(value: CursorMap): string {
  return Buffer.from(JSON.stringify(value), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(raw: string | null): CursorMap | null {
  if (!raw) return null;
  try {
    const json = Buffer.from(
      raw.replace(/-/g, "+").replace(/_/g, "/"),
      "base64"
    ).toString("utf8");
    const parsed = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as CursorMap;
  } catch {
    return null;
  }
}

function parseLimit(raw: string | null, fallback: number, max: number) {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

function keysetWhere<T extends Record<string, unknown>>(
  base: T,
  field: string,
  cursor: CursorMap | null,
  cursorKey: string
): T {
  if (!cursor?.[cursorKey] || !cursor.id) return base;
  const value = new Date(cursor[cursorKey]);
  return {
    ...base,
    AND: [
      {
        OR: [
          { [field]: { gt: value } },
          { [field]: value, id: { gt: cursor.id } },
        ],
      },
    ],
  } as T;
}

interface AggregateRow {
  deviceId: string;
  date: string;
  sampleCount: number;
  waterLevelAvg: number | null;
  waterLevelMin: number | null;
  waterLevelMax: number | null;
  rainMeterAvg: number | null;
  rainMeterMin: number | null;
  rainMeterMax: number | null;
  soilMoistureAvg: number | null;
  soilMoistureMin: number | null;
  soilMoistureMax: number | null;
  soilTemperatureAvg: number | null;
  soilTemperatureMin: number | null;
  soilTemperatureMax: number | null;
  soilConductivityAvg: number | null;
  soilConductivityMin: number | null;
  soilConductivityMax: number | null;
  phValueAvg: number | null;
  phValueMin: number | null;
  phValueMax: number | null;
}

function metric(row: AggregateRow, name: string) {
  return {
    avg: row[`${name}Avg` as keyof AggregateRow] as number | null,
    min: row[`${name}Min` as keyof AggregateRow] as number | null,
    max: row[`${name}Max` as keyof AggregateRow] as number | null,
  };
}

export async function GET(request: Request) {
  const user = await getMobileUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const stationId = user.stationId;
  const serverTime = new Date().toISOString();

  const params = new URL(request.url).searchParams;
  const category = params.get("category") ?? "";
  const cursorParam = params.get("cursor");
  const cursor = decodeCursor(cursorParam);
  if (cursorParam && !cursor) {
    return NextResponse.json({ error: "Invalid cursor." }, { status: 400 });
  }

  try {
    switch (category) {
      case "station": {
        const station = await prisma.station.findUnique({
          where: { id: stationId },
        });
        return NextResponse.json({
          category,
          items: station ? [station] : [],
          nextCursor: null,
          hasMore: false,
          serverTime,
        });
      }

      case "devices": {
        const limit = parseLimit(params.get("limit"), 200, 500);
        const rows = await prisma.device.findMany({
          where: keysetWhere({ stationId }, "updatedAt", cursor, "u"),
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: limit + 1,
        });
        const hasMore = rows.length > limit;
        const items = hasMore ? rows.slice(0, limit) : rows;
        const last = items[items.length - 1];
        return NextResponse.json({
          category,
          items,
          nextCursor: last
            ? encodeCursor({ u: last.updatedAt.toISOString(), id: last.id })
            : null,
          hasMore,
          serverTime,
        });
      }

      case "readings": {
        const limit = parseLimit(params.get("limit"), 2000, 2000);
        const readingsSince = new Date(
          Date.now() - 30 * 24 * 60 * 60 * 1000
        );
        const rows = await prisma.readings.findMany({
          where: keysetWhere(
            {
              device: { stationId },
              dateTime: { gte: readingsSince },
            },
            "createdAt",
            cursor,
            "c"
          ),
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: limit + 1,
          select: {
            id: true,
            deviceId: true,
            unixTime: true,
            dateTime: true,
            createdAt: true,
            waterLevel: true,
            rainMeter: true,
            soilMoisture: true,
            soilTemperature: true,
            soilConductivity: true,
            phValue: true,
            battery: true,
            signalStrength: true,
          },
        });
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const items = page.map((r) => ({
          ...r,
          unixTime: Number(r.unixTime),
        }));
        const last = page[page.length - 1];
        return NextResponse.json({
          category,
          items,
          nextCursor: last
            ? encodeCursor({ c: last.createdAt.toISOString(), id: last.id })
            : null,
          hasMore,
          serverTime,
        });
      }

      case "aggregates": {
        const limit = parseLimit(params.get("limit"), 500, 500);
        const rows = await prisma.$queryRaw<AggregateRow[]>`
          SELECT
            d.id AS "deviceId",
            DATE(r.date_time AT TIME ZONE 'UTC')::text AS "date",
            count(*)::int AS "sampleCount",
            avg(r.water_level) AS "waterLevelAvg",
            min(r.water_level) AS "waterLevelMin",
            max(r.water_level) AS "waterLevelMax",
            avg(r.rain_meter) AS "rainMeterAvg",
            min(r.rain_meter) AS "rainMeterMin",
            max(r.rain_meter) AS "rainMeterMax",
            avg(r.soil_moisture) AS "soilMoistureAvg",
            min(r.soil_moisture) AS "soilMoistureMin",
            max(r.soil_moisture) AS "soilMoistureMax",
            avg(r.soil_temperature) AS "soilTemperatureAvg",
            min(r.soil_temperature) AS "soilTemperatureMin",
            max(r.soil_temperature) AS "soilTemperatureMax",
            avg(r.soil_conductivity) AS "soilConductivityAvg",
            min(r.soil_conductivity) AS "soilConductivityMin",
            max(r.soil_conductivity) AS "soilConductivityMax",
            avg(r.ph_value) AS "phValueAvg",
            min(r.ph_value) AS "phValueMin",
            max(r.ph_value) AS "phValueMax"
          FROM readings r
          JOIN devices d ON d.id = r.device_id
          WHERE d.station_id = ${stationId}
            AND r.date_time < now() - interval '30 days'
          GROUP BY d.id, DATE(r.date_time AT TIME ZONE 'UTC')
          ORDER BY "date" ASC, "deviceId" ASC
        `;
        const afterCursor = cursor?.d
          ? rows.filter(
              (row) =>
                row.date > cursor.d ||
                (row.date === cursor.d && row.deviceId > (cursor.dev ?? ""))
            )
          : rows;
        const hasMore = afterCursor.length > limit;
        const page = hasMore ? afterCursor.slice(0, limit) : afterCursor;
        const items = page.map((row) => ({
          deviceId: row.deviceId,
          date: row.date,
          aggregateVersion: 1,
          sampleCount: row.sampleCount,
          updatedAt: serverTime,
          aggregates: {
            waterLevel: metric(row, "waterLevel"),
            rainMeter: metric(row, "rainMeter"),
            soilMoisture: metric(row, "soilMoisture"),
            soilTemperature: metric(row, "soilTemperature"),
            soilConductivity: metric(row, "soilConductivity"),
            phValue: metric(row, "phValue"),
          },
        }));
        const last = page[page.length - 1];
        return NextResponse.json({
          category,
          items,
          nextCursor: last
            ? encodeCursor({ d: last.date, dev: last.deviceId })
            : null,
          hasMore,
          serverTime,
        });
      }

      case "alerts": {
        const limit = parseLimit(params.get("limit"), 200, 500);
        const rows = await prisma.alert.findMany({
          where: keysetWhere({ stationId }, "updatedAt", cursor, "u"),
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: limit + 1,
          select: {
            id: true,
            stationId: true,
            deviceId: true,
            alertType: true,
            priority: true,
            status: true,
            message: true,
            thresholdValue: true,
            actualValue: true,
            resolutionNote: true,
            resolvedById: true,
            resolvedAt: true,
            createdAt: true,
            updatedAt: true,
            resolvedBy: { select: { name: true } },
          },
        });
        const hasMore = rows.length > limit;
        const items = hasMore ? rows.slice(0, limit) : rows;
        const last = items[items.length - 1];
        return NextResponse.json({
          category,
          items,
          nextCursor: last
            ? encodeCursor({ u: last.updatedAt.toISOString(), id: last.id })
            : null,
          hasMore,
          serverTime,
        });
      }

      case "config": {
        const config = await prisma.systemConfig.findFirst();
        return NextResponse.json({
          category,
          items: config ? [config] : [],
          nextCursor: null,
          hasMore: false,
          serverTime,
        });
      }

      default:
        return NextResponse.json(
          { error: "Unknown pull category." },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error("Mobile sync pull failed:", error);
    return NextResponse.json(
      { error: "Internal server error." },
      { status: 500 }
    );
  }
}
