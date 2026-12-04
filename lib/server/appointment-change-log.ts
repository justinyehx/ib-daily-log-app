import { ChangeLogField, Prisma, VisitType } from "@prisma/client";

import type { ActingUser } from "@/lib/auth";

/**
 * Builds the audit rows for an appointment edit.
 *
 * Only the fields that can move someone's pay are tracked:
 *   - appointment type (New Bride vs Comeback vs Presentation, …)
 *   - visit type (walk-in vs scheduled)
 *   - assigned stylist
 *   - purchased, which drives brides sold and the close rate
 *   - other sale, which feeds commission
 *   - deletion of a whole entry
 *
 * Location, wear date, heard-from, price point and size are intentionally not
 * recorded. They don't affect pay, and logging them would bury the ones that do.
 *
 * These helpers only *build* rows — the caller writes them in the same
 * transaction as the appointment update, so an edit and its log entry commit
 * together or not at all. There is no code path that changes a tracked field
 * without its record.
 */

export type TrackedAppointmentState = {
  appointmentTypeLabel: string;
  visitType: VisitType;
  /** Resolved name rather than an id, so the log stays readable forever. */
  stylistName: string | null;
  /** Tri-state: true, false, or null for "not answered yet". */
  purchased: boolean | null;
  otherPurchase: boolean | null;
};

export type ChangeLogContext = {
  appointmentId: string;
  storeId: string;
  storeName: string;
  appointmentDate: Date;
  guestName: string;
};

function visitTypeLabel(visitType: VisitType) {
  return visitType === VisitType.WALK_IN ? "Walk-in" : "Appointment";
}

/** Null is a real state here — "not answered" is different from "No". */
function yesNoLabel(value: boolean | null) {
  if (value === null) return "Not set";
  return value ? "Yes" : "No";
}

function baseRow(
  context: ChangeLogContext,
  actor: ActingUser,
  stylistName: string | null
): Omit<Prisma.AppointmentChangeLogCreateManyInput, "field" | "oldValue" | "newValue"> {
  return {
    appointmentId: context.appointmentId,
    storeId: context.storeId,
    storeName: context.storeName,
    appointmentDate: context.appointmentDate,
    guestName: context.guestName,
    stylistName,
    actorUserId: actor.id,
    actorName: actor.fullName,
    actorRole: actor.role
  };
}

/**
 * One row per tracked field that actually changed. An edit that touches only
 * price, size or heard-from produces nothing, which is the point.
 */
export function buildAppointmentChangeRows({
  context,
  before,
  after,
  actor
}: {
  context: ChangeLogContext;
  before: TrackedAppointmentState;
  after: TrackedAppointmentState;
  actor: ActingUser;
}): Prisma.AppointmentChangeLogCreateManyInput[] {
  const rows: Prisma.AppointmentChangeLogCreateManyInput[] = [];
  // The stylist shown on the row is the one it ended up with, so the log reads
  // as "this is whose numbers moved".
  const base = baseRow(context, actor, after.stylistName ?? before.stylistName);

  if (before.appointmentTypeLabel !== after.appointmentTypeLabel) {
    rows.push({
      ...base,
      field: ChangeLogField.APPOINTMENT_TYPE,
      oldValue: before.appointmentTypeLabel,
      newValue: after.appointmentTypeLabel
    });
  }

  if (before.visitType !== after.visitType) {
    rows.push({
      ...base,
      field: ChangeLogField.VISIT_TYPE,
      oldValue: visitTypeLabel(before.visitType),
      newValue: visitTypeLabel(after.visitType)
    });
  }

  if ((before.stylistName ?? null) !== (after.stylistName ?? null)) {
    rows.push({
      ...base,
      field: ChangeLogField.ASSIGNED_STYLIST,
      oldValue: before.stylistName ?? "Unassigned",
      newValue: after.stylistName ?? "Unassigned"
    });
  }

  // Compared with === on the tri-state rather than on truthiness: going from
  // unanswered to "No" is a real edit, and treating null and false as the same
  // would quietly drop it.
  if (before.purchased !== after.purchased) {
    rows.push({
      ...base,
      field: ChangeLogField.PURCHASED,
      oldValue: yesNoLabel(before.purchased),
      newValue: yesNoLabel(after.purchased)
    });
  }

  if (before.otherPurchase !== after.otherPurchase) {
    rows.push({
      ...base,
      field: ChangeLogField.OTHER_PURCHASE,
      oldValue: yesNoLabel(before.otherPurchase),
      newValue: yesNoLabel(after.otherPurchase)
    });
  }

  return rows;
}

/** A removed entry records what was lost, since the row itself is about to vanish from view. */
export function buildAppointmentDeletionRow({
  context,
  before,
  actor
}: {
  context: ChangeLogContext;
  before: TrackedAppointmentState;
  actor: ActingUser;
}): Prisma.AppointmentChangeLogCreateManyInput {
  return {
    ...baseRow(context, actor, before.stylistName),
    field: ChangeLogField.ENTRY_DELETED,
    oldValue: `${before.appointmentTypeLabel} · ${visitTypeLabel(
      before.visitType
    )} · Purchased: ${yesNoLabel(before.purchased)}`,
    newValue: null
  };
}
