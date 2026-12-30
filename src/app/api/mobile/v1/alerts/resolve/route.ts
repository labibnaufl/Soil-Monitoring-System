import { NextResponse } from "next/server";
import { getMobileUser } from "@/lib/mobile-auth";
import { resolveAlert } from "@/lib/alert-resolve";

export const runtime = "nodejs";

/**
 * Mobile alert resolve (Planning.md 4.3 / 5).
 * Payload: { alertId, clientItemId(uuid), resolutionNote, occurredAt }
 * stationId always comes from the verified JWT; cross-station alerts fail
 * closed with 403 and never leak data.
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  const user = await getMobileUser(request);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const alertId = typeof body?.alertId === "string" ? body.alertId.trim() : "";
  const clientItemId =
    typeof body?.clientItemId === "string" ? body.clientItemId.trim() : "";
  const resolutionNote =
    typeof body?.resolutionNote === "string" ? body.resolutionNote : "";

  if (!alertId) {
    return NextResponse.json({ error: "alertId is required." }, { status: 400 });
  }
  if (!UUID_PATTERN.test(clientItemId)) {
    return NextResponse.json(
      { error: "clientItemId must be a UUID." },
      { status: 400 }
    );
  }
  if (!resolutionNote.trim()) {
    return NextResponse.json(
      { error: "resolutionNote is required." },
      { status: 400 }
    );
  }

  let occurredAt: string | null = null;
  if (body?.occurredAt != null) {
    const parsed =
      typeof body.occurredAt === "string" ? new Date(body.occurredAt) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) {
      return NextResponse.json(
        { error: "occurredAt must be an ISO date string." },
        { status: 400 }
      );
    }
    occurredAt = parsed.toISOString();
  }

  const ipAddress =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  const userAgent = request.headers.get("user-agent");

  try {
    const outcome = await resolveAlert({
      alertId,
      resolutionNote,
      userId: user.id,
      source: "MOBILE",
      scope: { stationId: user.stationId, allowAllStations: false },
      clientItemId,
      deviceId: user.deviceId,
      occurredAt,
      ipAddress,
      userAgent,
    });

    switch (outcome.kind) {
      case "resolved":
        return NextResponse.json({ alert: outcome.alert });
      case "conflict":
        // Server wins: the current server state travels with the 409 so the
        // phone can upsert alerts_local and stop retrying this outbox item.
        return NextResponse.json(
          { error: "Alert already resolved.", alert: outcome.alert },
          { status: 409 }
        );
      case "invalid_note":
        return NextResponse.json(
          { error: "resolutionNote is required." },
          { status: 400 }
        );
      case "not_found":
        return NextResponse.json({ error: "Alert not found." }, { status: 404 });
      case "forbidden":
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
    }
  } catch (error) {
    console.error("Mobile alert resolve failed:", error);
    return NextResponse.json(
      { error: "Internal server error." },
      { status: 500 }
    );
  }
}
