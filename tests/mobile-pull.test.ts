import { beforeEach, describe, expect, mock, test } from "bun:test";

const prismaMock = {
  station: { findUnique: mock(async (..._args: unknown[]): Promise<unknown> => null) },
  device: { findMany: mock(async (..._args: unknown[]): Promise<unknown[]> => []) },
  readings: { findMany: mock(async (..._args: unknown[]): Promise<unknown[]> => []) },
  alert: { findMany: mock(async (..._args: unknown[]): Promise<unknown[]> => []) },
  systemConfig: { findFirst: mock(async (..._args: unknown[]): Promise<unknown> => null) },
  $queryRaw: mock(async (..._args: unknown[]): Promise<unknown[]> => []),
};

mock.module("@/lib/prisma", () => ({ prisma: prismaMock }));

mock.module("@/lib/mobile-auth", () => ({
  getMobileUser: async () => ({
    id: "user-1",
    sub: "user-1",
    email: "admin@lpa.id",
    name: "Admin",
    role: "ADMIN_LOCATION",
    stationId: "station-1",
    status: "AKTIF",
    deviceId: "device-install-1",
  }),
}));

const { GET } = await import("@/app/api/mobile/v1/sync/pull/route");

function pullUrl(category: string, extra = "") {
  return `http://localhost/api/mobile/v1/sync/pull?category=${category}${extra}`;
}

function decodeCursor(raw: string): Record<string, string> {
  const json = Buffer.from(
    raw.replace(/-/g, "+").replace(/_/g, "/"),
    "base64"
  ).toString("utf8");
  return JSON.parse(json) as Record<string, string>;
}

function aggregateRow(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: "dev-1",
    date: "2026-12-01",
    sampleCount: 10,
    waterLevelAvg: 1,
    waterLevelMin: 0,
    waterLevelMax: 2,
    rainMeterAvg: 1,
    rainMeterMin: 0,
    rainMeterMax: 2,
    soilMoistureAvg: 40,
    soilMoistureMin: 35,
    soilMoistureMax: 45,
    soilTemperatureAvg: 25,
    soilTemperatureMin: 24,
    soilTemperatureMax: 26,
    soilConductivityAvg: 100,
    soilConductivityMin: 90,
    soilConductivityMax: 110,
    phValueAvg: 6.5,
    phValueMin: 6.2,
    phValueMax: 6.8,
    ...overrides,
  };
}

beforeEach(() => {
  prismaMock.station.findUnique.mockReset();
  prismaMock.station.findUnique.mockImplementation(async () => null);
  prismaMock.device.findMany.mockReset();
  prismaMock.device.findMany.mockImplementation(async () => []);
  prismaMock.readings.findMany.mockReset();
  prismaMock.readings.findMany.mockImplementation(async () => []);
  prismaMock.alert.findMany.mockReset();
  prismaMock.alert.findMany.mockImplementation(async () => []);
  prismaMock.systemConfig.findFirst.mockReset();
  prismaMock.systemConfig.findFirst.mockImplementation(async () => null);
  prismaMock.$queryRaw.mockReset();
  prismaMock.$queryRaw.mockImplementation(async () => []);
});

describe("GET /api/mobile/v1/sync/pull nextCursor", () => {
  test("devices returns nextCursor on the last page even when hasMore is false", async () => {
    const updatedAt = new Date("2026-12-28T02:00:00.000Z");
    prismaMock.device.findMany.mockImplementation(async () => [
      { id: "dev-1", deviceId: "LPA-1", deviceName: "Device 1", updatedAt },
    ]);

    const response = await GET(
      new Request(pullUrl("devices", "&limit=200"))
    );
    const data = (await response.json()) as {
      items: unknown[];
      nextCursor: string | null;
      hasMore: boolean;
    };

    expect(response.status).toBe(200);
    expect(data.items).toHaveLength(1);
    expect(data.hasMore).toBe(false);
    expect(data.nextCursor).not.toBeNull();
    expect(decodeCursor(data.nextCursor as string)).toEqual({
      u: updatedAt.toISOString(),
      id: "dev-1",
    });
  });

  test("alerts returns nextCursor on the last page even when hasMore is false", async () => {
    const updatedAt = new Date("2026-12-29T01:00:00.000Z");
    prismaMock.alert.findMany.mockImplementation(async () => [
      { id: "alert-1", updatedAt, resolvedBy: null },
    ]);

    const response = await GET(
      new Request(pullUrl("alerts", "&limit=200"))
    );
    const data = (await response.json()) as {
      nextCursor: string | null;
      hasMore: boolean;
    };

    expect(data.hasMore).toBe(false);
    expect(data.nextCursor).not.toBeNull();
    expect(decodeCursor(data.nextCursor as string)).toEqual({
      u: updatedAt.toISOString(),
      id: "alert-1",
    });
  });

  test("aggregates returns nextCursor on the last page even when hasMore is false", async () => {
    prismaMock.$queryRaw.mockImplementation(async () => [aggregateRow()]);

    const response = await GET(
      new Request(pullUrl("aggregates", "&limit=500"))
    );
    const data = (await response.json()) as {
      nextCursor: string | null;
      hasMore: boolean;
    };

    expect(data.hasMore).toBe(false);
    expect(data.nextCursor).not.toBeNull();
    expect(decodeCursor(data.nextCursor as string)).toEqual({
      d: "2026-12-01",
      dev: "dev-1",
    });
  });

  test("empty pages still return a null nextCursor", async () => {
    const response = await GET(
      new Request(pullUrl("devices", "&limit=200"))
    );
    const data = (await response.json()) as { nextCursor: string | null };

    expect(data.nextCursor).toBeNull();
  });
});

describe("GET /api/mobile/v1/sync/pull readings window", () => {
  test("only requests readings within the last 30 days and returns a last-item cursor", async () => {
    const createdAt = new Date("2026-12-30T03:00:00.000Z");
    prismaMock.readings.findMany.mockImplementation(async () => [
      {
        id: "reading-1",
        deviceId: "dev-1",
        unixTime: BigInt(1798599600),
        dateTime: new Date("2026-12-30T03:00:00.000Z"),
        createdAt,
        waterLevel: 1,
        rainMeter: 2,
        soilMoisture: 40,
        soilTemperature: 25,
        soilConductivity: 100,
        phValue: 6.5,
        battery: 80,
        signalStrength: -70,
      },
    ]);

    const before = Date.now();
    const response = await GET(
      new Request(pullUrl("readings", "&limit=2000"))
    );
    const after = Date.now();
    const data = (await response.json()) as {
      items: Array<{ unixTime: number }>;
      nextCursor: string | null;
      hasMore: boolean;
    };

    expect(response.status).toBe(200);
    expect(data.items).toHaveLength(1);
    expect(data.items[0].unixTime).toBe(1798599600);
    expect(data.hasMore).toBe(false);
    expect(data.nextCursor).not.toBeNull();
    expect(decodeCursor(data.nextCursor as string)).toEqual({
      c: createdAt.toISOString(),
      id: "reading-1",
    });

    const args = prismaMock.readings.findMany.mock.calls[0]?.[0] as {
      where: {
        device: { stationId: string };
        dateTime: { gte: Date };
      };
    };
    expect(args.where.device).toEqual({ stationId: "station-1" });
    expect(args.where.dateTime.gte).toBeInstanceOf(Date);
    const cutoff = args.where.dateTime.gte.getTime();
    const expectedLower = before - 30 * 24 * 60 * 60 * 1000;
    const expectedUpper = after - 30 * 24 * 60 * 60 * 1000;
    expect(cutoff).toBeGreaterThanOrEqual(expectedLower);
    expect(cutoff).toBeLessThanOrEqual(expectedUpper);
  });
});
