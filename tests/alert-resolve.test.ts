import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveAlert } from "@/lib/alert-resolve";
import { signMobileToken } from "@/lib/mobile-auth";
import { POST as mobileResolve } from "@/app/api/mobile/v1/alerts/resolve/route";

type WebSessionUser = {
  id: string;
  role: "SUPER_ADMIN" | "ADMIN_LOCATION";
  stationId: string | null;
};

let webSessionUser: WebSessionUser | null = null;

mock.module("@/lib/auth", () => ({
  auth: async () => (webSessionUser ? { user: webSessionUser } : null),
}));

const { PATCH: patchAlert } = await import("@/app/api/alerts/route");

const runId = crypto.randomUUID().slice(0, 8);
const prefix = `__test_resolve_${runId}`;

let stationAId: string;
let stationBId: string;
let userA: { id: string; email: string; name: string };
let userB: { id: string; email: string; name: string };

function createAlert(stationId: string) {
  return prisma.alert.create({
    data: {
      stationId,
      alertType: "SOIL_MOISTURE",
      priority: "MEDIUM",
      status: "OPEN",
      message: `${prefix} alert`,
      sourceType: "READING",
    },
  });
}

function tokenFor(
  user: { id: string; email: string; name: string },
  stationId: string,
  deviceId = "device-test-1"
) {
  return signMobileToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: "ADMIN_LOCATION",
    stationId,
    deviceId,
  });
}

function resolveRequest(token: string | null, body: unknown) {
  return new Request("http://localhost/api/mobile/v1/alerts/resolve", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "user-agent": "bun-test",
      "x-forwarded-for": "127.0.0.1",
    },
    body: JSON.stringify(body),
  });
}

function patchRequest(session: WebSessionUser | null, body: unknown) {
  webSessionUser = session;
  return new NextRequest("http://localhost/api/alerts", {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "user-agent": "bun-test",
      "x-forwarded-for": "127.0.0.1",
    },
    body: JSON.stringify(body),
  });
}

async function adminLogsFor(alertId: string) {
  return prisma.adminLog.findMany({
    where: { entityType: "ALERT", entityId: alertId },
  });
}

beforeAll(async () => {
  const stationA = await prisma.station.create({
    data: {
      name: `${prefix} Station A`,
      provinsi: "Jawa Tengah",
      kabupaten: "Test",
      kecamatan: "Test",
      latitude: -6.9,
      longitude: 110.4,
    },
  });
  const stationB = await prisma.station.create({
    data: {
      name: `${prefix} Station B`,
      provinsi: "Jawa Tengah",
      kabupaten: "Test",
      kecamatan: "Test",
      latitude: -6.8,
      longitude: 110.5,
    },
  });
  stationAId = stationA.id;
  stationBId = stationB.id;

  const createdA = await prisma.user.create({
    data: {
      name: `${prefix} Admin A`,
      email: `${prefix}-a@test.local`,
      password: "test-hash",
      role: "ADMIN_LOCATION",
      status: "AKTIF",
      stationId: stationAId,
    },
  });
  const createdB = await prisma.user.create({
    data: {
      name: `${prefix} Admin B`,
      email: `${prefix}-b@test.local`,
      password: "test-hash",
      role: "ADMIN_LOCATION",
      status: "AKTIF",
      stationId: stationBId,
    },
  });
  userA = { id: createdA.id, email: createdA.email, name: createdA.name };
  userB = { id: createdB.id, email: createdB.email, name: createdB.name };
});

afterAll(async () => {
  const stationIds = [stationAId, stationBId];
  const userIds = [userA.id, userB.id];
  await prisma.adminLog.deleteMany({
    where: { OR: [{ stationId: { in: stationIds } }, { userId: { in: userIds } }] },
  });
  await prisma.alert.deleteMany({ where: { stationId: { in: stationIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.station.deleteMany({ where: { id: { in: stationIds } } });
  await prisma.$disconnect();
});

test(
  "mobile resolve stores trimmed note and one MOBILE audit",
  async () => {
    const alert = await createAlert(stationAId);
    const clientItemId = crypto.randomUUID();
    const occurredAt = "2026-12-31T10:00:00.000Z";

    const res = await mobileResolve(
      resolveRequest(tokenFor(userA, stationAId), {
        alertId: alert.id,
        clientItemId,
        resolutionNote: "  Sensor sudah dikalibrasi  ",
        occurredAt,
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.alert.id).toBe(alert.id);
    expect(body.alert.status).toBe("RESOLVED");
    expect(body.alert.resolutionNote).toBe("Sensor sudah dikalibrasi");
    expect(body.alert.resolvedById).toBe(userA.id);
    expect(body.alert.clientItemId).toBe(clientItemId);
    expect(body.alert.resolvedBy.name).toBe(userA.name);
    expect(body.alert.resolvedAt).toBeTruthy();

    const logs = await adminLogsFor(alert.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].action).toBe("ALERT_RESOLVED");
    expect(logs[0].source).toBe("MOBILE");
    expect(logs[0].deviceId).toBe("device-test-1");
    expect(logs[0].userId).toBe(userA.id);
    expect(logs[0].stationId).toBe(stationAId);
    expect((logs[0].newValues as Record<string, unknown>).occurredAt).toBe(
      occurredAt
    );
  },
  30000
);

test(
  "retry with the same clientItemId returns the original result without duplicate audit",
  async () => {
    const alert = await createAlert(stationAId);
    const clientItemId = crypto.randomUUID();

    const first = await mobileResolve(
      resolveRequest(tokenFor(userA, stationAId), {
        alertId: alert.id,
        clientItemId,
        resolutionNote: "Catatan asli",
      })
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json();

    const second = await mobileResolve(
      resolveRequest(tokenFor(userA, stationAId), {
        alertId: alert.id,
        clientItemId,
        resolutionNote: "Catatan berbeda saat retry",
      })
    );
    expect(second.status).toBe(200);
    const secondBody = await second.json();

    expect(secondBody.alert.resolutionNote).toBe("Catatan asli");
    expect(secondBody.alert.resolvedAt).toBe(firstBody.alert.resolvedAt);
    expect(secondBody.alert.resolvedById).toBe(userA.id);
    expect(secondBody.alert.clientItemId).toBe(clientItemId);
    expect(await adminLogsFor(alert.id)).toHaveLength(1);
  },
  30000
);

test(
  "different clientItemId on a resolved alert returns 409 with current server state",
  async () => {
    const alert = await createAlert(stationAId);
    const originalId = crypto.randomUUID();

    await mobileResolve(
      resolveRequest(tokenFor(userA, stationAId), {
        alertId: alert.id,
        clientItemId: originalId,
        resolutionNote: "Diselesaikan mobile",
      })
    );

    const res = await mobileResolve(
      resolveRequest(tokenFor(userA, stationAId), {
        alertId: alert.id,
        clientItemId: crypto.randomUUID(),
        resolutionNote: "Coba lagi",
      })
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.alert.id).toBe(alert.id);
    expect(body.alert.status).toBe("RESOLVED");
    expect(body.alert.resolutionNote).toBe("Diselesaikan mobile");
    expect(body.alert.resolvedById).toBe(userA.id);
    expect(body.alert.clientItemId).toBe(originalId);

    const stored = await prisma.alert.findUniqueOrThrow({
      where: { id: alert.id },
    });
    expect(stored.resolutionNote).toBe("Diselesaikan mobile");
    expect(stored.clientItemId).toBe(originalId);
    expect(await adminLogsFor(alert.id)).toHaveLength(1);
  },
  30000
);

test(
  "web resolve records WEB audit and mobile conflict afterwards is 409",
  async () => {
    const alert = await createAlert(stationAId);

    const res = await patchAlert(
      patchRequest(
        { id: userA.id, role: "ADMIN_LOCATION", stationId: stationAId },
        { alertId: alert.id, resolutionNote: "  Diselesaikan lewat web  " }
      )
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("RESOLVED");
    expect(body.resolutionNote).toBe("Diselesaikan lewat web");

    const logs = await adminLogsFor(alert.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].source).toBe("WEB");
    expect(logs[0].deviceId).toBeNull();

    const again = await patchAlert(
      patchRequest(
        { id: userA.id, role: "ADMIN_LOCATION", stationId: stationAId },
        { alertId: alert.id, resolutionNote: "Resolve kedua" }
      )
    );
    expect(again.status).toBe(409);
    const againBody = await again.json();
    expect(againBody.alert.resolutionNote).toBe("Diselesaikan lewat web");

    const mobile = await mobileResolve(
      resolveRequest(tokenFor(userA, stationAId), {
        alertId: alert.id,
        clientItemId: crypto.randomUUID(),
        resolutionNote: "Resolve dari mobile",
      })
    );
    expect(mobile.status).toBe(409);
    expect(await adminLogsFor(alert.id)).toHaveLength(1);
  },
  30000
);

test(
  "rejects whitespace-only notes, bad payloads, missing auth, and cross-station resolves",
  async () => {
    const alert = await createAlert(stationAId);
    const alertB = await createAlert(stationBId);
    const tokenA = tokenFor(userA, stationAId);

    const whitespace = await mobileResolve(
      resolveRequest(tokenA, {
        alertId: alert.id,
        clientItemId: crypto.randomUUID(),
        resolutionNote: "   \n ",
      })
    );
    expect(whitespace.status).toBe(400);

    const badUuid = await mobileResolve(
      resolveRequest(tokenA, {
        alertId: alert.id,
        clientItemId: "not-a-uuid",
        resolutionNote: "Valid note",
      })
    );
    expect(badUuid.status).toBe(400);

    const badTiming = await mobileResolve(
      resolveRequest(tokenA, {
        alertId: alert.id,
        clientItemId: crypto.randomUUID(),
        resolutionNote: "Valid note",
        occurredAt: "not-a-date",
      })
    );
    expect(badTiming.status).toBe(400);

    const noAuth = await mobileResolve(
      resolveRequest(null, {
        alertId: alert.id,
        clientItemId: crypto.randomUUID(),
        resolutionNote: "Valid note",
      })
    );
    expect(noAuth.status).toBe(401);

    const crossStation = await mobileResolve(
      resolveRequest(tokenA, {
        alertId: alertB.id,
        clientItemId: crypto.randomUUID(),
        resolutionNote: "Cross station",
      })
    );
    expect(crossStation.status).toBe(403);

    const webWhitespace = await patchAlert(
      patchRequest(
        { id: userA.id, role: "ADMIN_LOCATION", stationId: stationAId },
        { alertId: alert.id, resolutionNote: "   " }
      )
    );
    expect(webWhitespace.status).toBe(400);

    const webCrossStation = await patchAlert(
      patchRequest(
        { id: userA.id, role: "ADMIN_LOCATION", stationId: stationAId },
        { alertId: alertB.id, resolutionNote: "Cross station" }
      )
    );
    expect(webCrossStation.status).toBe(403);

    const webUnauthorized = await patchAlert(
      patchRequest(null, {
        alertId: alert.id,
        resolutionNote: "No session",
      })
    );
    expect(webUnauthorized.status).toBe(401);

    const outcome = await resolveAlert({
      alertId: alert.id,
      resolutionNote: "   ",
      userId: userA.id,
      source: "WEB",
      scope: { stationId: stationAId, allowAllStations: false },
    });
    expect(outcome.kind).toBe("invalid_note");

    expect(
      (await prisma.alert.findUniqueOrThrow({ where: { id: alert.id } })).status
    ).toBe("OPEN");
    expect(
      (await prisma.alert.findUniqueOrThrow({ where: { id: alertB.id } })).status
    ).toBe("OPEN");
    expect(await adminLogsFor(alert.id)).toHaveLength(0);
    expect(await adminLogsFor(alertB.id)).toHaveLength(0);
  },
  30000
);

test(
  "concurrent retries with the same clientItemId produce one resolution and one audit",
  async () => {
    const alert = await createAlert(stationAId);
    const clientItemId = crypto.randomUUID();
    const body = {
      alertId: alert.id,
      clientItemId,
      resolutionNote: "Resolve bersamaan",
    };
    const tokenA = tokenFor(userA, stationAId);

    const [first, second] = await Promise.all([
      mobileResolve(resolveRequest(tokenA, body)),
      mobileResolve(resolveRequest(tokenA, body)),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await adminLogsFor(alert.id)).toHaveLength(1);

    const stored = await prisma.alert.findUniqueOrThrow({
      where: { id: alert.id },
    });
    expect(stored.status).toBe("RESOLVED");
    expect(stored.clientItemId).toBe(clientItemId);
    expect(stored.resolutionNote).toBe("Resolve bersamaan");
  },
  30000
);
