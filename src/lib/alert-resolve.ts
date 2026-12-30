import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Shared alert resolve service (Planning.md 4.3).
 *
 * Both the web dashboard (server action + PATCH /api/alerts) and the mobile
 * API (POST /api/mobile/v1/alerts/resolve) call this service so the transition
 * guard, note validation, idempotency, conflict handling, and audit log stay
 * identical and transactional.
 */

export type AuditSource = "WEB" | "MOBILE";

export interface AlertResolveScope {
  /** Station the caller is confined to (ignored when allowAllStations is true). */
  stationId: string | null;
  /** Only the web SUPER_ADMIN role may resolve across stations. */
  allowAllStations: boolean;
}

export interface ResolveAlertInput {
  alertId: string;
  resolutionNote: string;
  userId: string;
  source: AuditSource;
  scope: AlertResolveScope;
  /** Stable UUID per mobile resolve action; retries reuse it. */
  clientItemId?: string | null;
  /** Mobile install id from the verified JWT; ignored for WEB. */
  deviceId?: string | null;
  /** Client clock time of the action, already validated as ISO by the caller. */
  occurredAt?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

const ALERT_INCLUDE = {
  station: { select: { name: true } },
  resolvedBy: { select: { name: true } },
} satisfies Prisma.AlertInclude;

export type ResolvedAlert = Prisma.AlertGetPayload<{
  include: typeof ALERT_INCLUDE;
}>;

export type ResolveAlertOutcome =
  | { kind: "resolved"; alert: ResolvedAlert; replayed: boolean }
  | { kind: "conflict"; alert: ResolvedAlert }
  | { kind: "invalid_note" }
  | { kind: "not_found" }
  | { kind: "forbidden" };

export async function resolveAlert(
  input: ResolveAlertInput
): Promise<ResolveAlertOutcome> {
  const note =
    typeof input.resolutionNote === "string" ? input.resolutionNote.trim() : "";
  if (!note) return { kind: "invalid_note" };

  const clientItemId = input.clientItemId?.trim() || null;
  const occurredAt = input.occurredAt ?? null;

  try {
    return await prisma.$transaction(async (tx) => {
      const alert = await tx.alert.findUnique({
        where: { id: input.alertId },
        select: { id: true, stationId: true, status: true, clientItemId: true },
      });
      if (!alert) return { kind: "not_found" } as const;
      if (
        !input.scope.allowAllStations &&
        alert.stationId !== input.scope.stationId
      ) {
        return { kind: "forbidden" } as const;
      }

      if (alert.status === "RESOLVED") {
        if (clientItemId && alert.clientItemId === clientItemId) {
          // Retry of a resolve that already committed (lost response, 5xx
          // retry): return the original result untouched, no second audit.
          const current = await tx.alert.findUniqueOrThrow({
            where: { id: alert.id },
            include: ALERT_INCLUDE,
          });
          return {
            kind: "resolved",
            alert: current,
            replayed: true,
          } as const;
        }
        // Different attempt on an alert resolved elsewhere: server wins.
        const current = await tx.alert.findUniqueOrThrow({
          where: { id: alert.id },
          include: ALERT_INCLUDE,
        });
        return { kind: "conflict", alert: current } as const;
      }

      // A clientItemId already bound to another alert is never replayed onto
      // a different alert; treat it as a conflict with the current state.
      if (clientItemId) {
        const owner = await tx.alert.findUnique({
          where: { clientItemId },
          select: { id: true },
        });
        if (owner && owner.id !== alert.id) {
          const current = await tx.alert.findUniqueOrThrow({
            where: { id: alert.id },
            include: ALERT_INCLUDE,
          });
          return { kind: "conflict", alert: current } as const;
        }
      }

      const resolvedAt = new Date();
      // Conditional update acts as the transition guard under concurrency: a
      // second writer waits on the row lock and then matches zero rows.
      const updated = await tx.alert.updateMany({
        where: { id: alert.id, status: { not: "RESOLVED" } },
        data: {
          status: "RESOLVED",
          resolutionNote: note,
          resolvedById: input.userId,
          resolvedAt,
          clientItemId,
        },
      });

      if (updated.count === 0) {
        const current = await tx.alert.findUniqueOrThrow({
          where: { id: alert.id },
          include: ALERT_INCLUDE,
        });
        if (clientItemId && current.clientItemId === clientItemId) {
          return { kind: "resolved", alert: current, replayed: true } as const;
        }
        return { kind: "conflict", alert: current } as const;
      }

      await tx.adminLog.create({
        data: {
          userId: input.userId,
          stationId: alert.stationId,
          action: "ALERT_RESOLVED",
          entityType: "ALERT",
          entityId: alert.id,
          oldValues: { status: alert.status },
          newValues: {
            status: "RESOLVED",
            resolutionNote: note,
            ...(clientItemId ? { clientItemId } : {}),
            ...(occurredAt ? { occurredAt } : {}),
          },
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          source: input.source,
          deviceId: input.source === "MOBILE" ? (input.deviceId ?? null) : null,
        },
      });

      const resolved = await tx.alert.findUniqueOrThrow({
        where: { id: alert.id },
        include: ALERT_INCLUDE,
      });
      return { kind: "resolved", alert: resolved, replayed: false } as const;
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // clientItemId unique race (same id sent for two alerts at once).
      // Nothing was committed by this attempt; report the target's state.
      const current = await prisma.alert.findUnique({
        where: { id: input.alertId },
        include: ALERT_INCLUDE,
      });
      if (!current) return { kind: "not_found" };
      if (
        !input.scope.allowAllStations &&
        current.stationId !== input.scope.stationId
      ) {
        return { kind: "forbidden" };
      }
      if (
        current.status === "RESOLVED" &&
        clientItemId &&
        current.clientItemId === clientItemId
      ) {
        return { kind: "resolved", alert: current, replayed: true };
      }
      return { kind: "conflict", alert: current };
    }
    throw error;
  }
}
