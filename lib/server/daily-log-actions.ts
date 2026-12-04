"use server";

import { AppointmentStatus, StoreOptionKind, VisitType } from "@prisma/client";
import { revalidatePath } from "next/cache";

import { getActingUser, getCurrentSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { normalizeName } from "@/lib/strings";
import {
  buildAppointmentChangeRows,
  buildAppointmentDeletionRow
} from "@/lib/server/appointment-change-log";
import {
  resolveLocationForStore,
  resolveOptionForStore,
  resolveStaffForStore
} from "@/lib/server/option-resolvers";
import { COMBINED_SOURCE_SLUGS } from "@/lib/store-views";
import { CLEAR_FIELD_VALUE } from "@/lib/appointment-form-utils";

function asString(value: FormDataEntryValue | null) {
  if (typeof value !== "string") return "";
  return value.trim();
}

/**
 * Resolves which stores the current session may write to.
 *
 * Returns null for ADMIN, meaning every store — admins may also be sitting on the
 * virtual combined store, which has no real DB row to look up.
 *
 * Galleria and Curve are one location trading under two names with separate books.
 * Staff work the combined view and check guests into whichever side they belong to,
 * so an account on either may write to both. Without this, Galleria front desk got
 * "Not authorized to edit this appointment" the moment they touched a Curve row —
 * and because there is no Curve account at all, nobody could have edited those rows.
 */
async function requireSessionStore() {
  const session = await getCurrentSession();
  if (!session.isAuthenticated) {
    throw new Error("Authentication required.");
  }
  if (session.role === "ADMIN") {
    return { session, allowedStoreIds: null as string[] | null };
  }

  const slugs: string[] = (COMBINED_SOURCE_SLUGS as readonly string[]).includes(session.storeSlug)
    ? [...COMBINED_SOURCE_SLUGS]
    : [session.storeSlug];

  const stores = await prisma.store.findMany({
    where: { slug: { in: slugs } },
    select: { id: true }
  });
  if (!stores.length) {
    throw new Error("Store not found.");
  }
  return { session, allowedStoreIds: stores.map((store) => store.id) as string[] | null };
}

function buildClientDateTime(baseDate: string, timeValue: string, offsetMinutesInput: string) {
  if (!timeValue) return null;

  const [year, month, day] = baseDate.split("-").map((value) => Number.parseInt(value, 10));
  const [hours, minutes] = timeValue.split(":").map((value) => Number.parseInt(value, 10));
  const offsetMinutes = Number.parseInt(offsetMinutesInput || "0", 10);

  return new Date(Date.UTC(year, month - 1, day, hours, minutes) + offsetMinutes * 60_000);
}

async function resolveAppointmentRelations({
  storeId,
  appointmentTypeOptionId,
  assignedStaffMemberId,
  locationId,
  leadSourceOptionId,
  pricePointOptionId,
  sizeOptionId
}: {
  storeId: string;
  appointmentTypeOptionId: string;
  assignedStaffMemberId: string;
  locationId: string;
  leadSourceOptionId: string;
  pricePointOptionId: string;
  sizeOptionId: string;
}) {
  const [
    store,
    appointmentTypeOption,
    assignedStaffMember,
    location,
    leadSourceOption,
    pricePointOption,
    sizeOption
  ] = await Promise.all([
    prisma.store.findUnique({
      where: { id: storeId }
    }),
    // Appointment type may be submitted as either kind, and is not filtered by
    // isActive so historical types keep resolving.
    resolveOptionForStore(
      appointmentTypeOptionId,
      storeId,
      [StoreOptionKind.APPOINTMENT_TYPE, StoreOptionKind.WALK_IN_TYPE],
      false
    ),
    resolveStaffForStore(assignedStaffMemberId, storeId),
    resolveLocationForStore(locationId, storeId),
    resolveOptionForStore(leadSourceOptionId, storeId, [StoreOptionKind.LEAD_SOURCE]),
    resolveOptionForStore(pricePointOptionId, storeId, [StoreOptionKind.PRICE_POINT]),
    resolveOptionForStore(sizeOptionId, storeId, [StoreOptionKind.SIZE])
  ]);

  if (!store || !appointmentTypeOption) {
    throw new Error("Store or appointment type could not be found.");
  }

  return {
    store,
    appointmentTypeOption,
    assignedStaffMember,
    location,
    leadSourceOption,
    pricePointOption,
    sizeOption
  };
}

export async function createDailyLogEntry(formData: FormData) {
  // Auth: verify the session and that the submitted storeId belongs to the session's store.
  const { allowedStoreIds } = await requireSessionStore();

  const storeId = asString(formData.get("storeId"));
  const guestName = asString(formData.get("guestName"));
  const visitTypeInput = asString(formData.get("visitType"));
  const appointmentTypeOptionId = asString(formData.get("appointmentTypeOptionId"));
  const assignedStaffMemberId = asString(formData.get("assignedStaffMemberId"));
  const locationId = asString(formData.get("locationId"));
  const leadSourceOptionId = asString(formData.get("leadSourceOptionId"));
  const pricePointOptionId = asString(formData.get("pricePointOptionId"));
  const sizeOptionId = asString(formData.get("sizeOptionId"));
  const comments = asString(formData.get("comments"));
  const appointmentDateInput = asString(formData.get("appointmentDate"));
  const timeInInput = asString(formData.get("timeIn"));
  const timeInOffsetMinutes = asString(formData.get("timeInOffsetMinutes"));
  const timeOutInput = asString(formData.get("timeOut"));
  const timeOutOffsetMinutes = asString(formData.get("timeOutOffsetMinutes"));
  const wearDateInput = asString(formData.get("wearDate"));
  const statusInput = asString(formData.get("status"));

  if (!storeId || !guestName || !appointmentTypeOptionId || !appointmentDateInput || !timeInInput) {
    throw new Error("Store, guest name, appointment type, date, and time in are required.");
  }

  // Verify the submitted store matches the session store (prevents cross-store writes).
  // allowedStoreIds === null means ADMIN, i.e. every store.
  if (allowedStoreIds !== null && !allowedStoreIds.includes(storeId)) {
    throw new Error("Not authorized to add entries for this store.");
  }

  const {
    appointmentTypeOption,
    assignedStaffMember,
    location,
    leadSourceOption,
    pricePointOption,
    sizeOption
  } = await resolveAppointmentRelations({
    storeId,
    appointmentTypeOptionId,
    assignedStaffMemberId,
    locationId,
    leadSourceOptionId,
    pricePointOptionId,
    sizeOptionId
  });

  const normalizedGuestName = normalizeName(guestName);
  // Use explicit UTC midnight so the stored date is never off-by-one regardless of server TZ.
  const appointmentDate = new Date(`${appointmentDateInput}T00:00:00.000Z`);
  const timeIn = buildClientDateTime(appointmentDateInput, timeInInput, timeInOffsetMinutes);
  const timeOut = buildClientDateTime(appointmentDateInput, timeOutInput, timeOutOffsetMinutes);
  const wearDate = wearDateInput ? new Date(`${wearDateInput}T00:00:00.000Z`) : null;

  if (!timeIn) {
    throw new Error("Time in is required.");
  }

  // Find or create the customer record for this store.
  // findFirst + create is intentionally sequential (not parallel) to reduce
  // the window for duplicate creation under concurrent check-ins.
  const existingCustomer = await prisma.customer.findFirst({
    where: { storeId, normalizedFullName: normalizedGuestName },
    orderBy: { updatedAt: "desc" }
  });
  const customer =
    existingCustomer ||
    (await prisma.customer.create({
      data: { storeId, fullName: guestName, normalizedFullName: normalizedGuestName }
    }));

  const visitType =
    visitTypeInput === VisitType.WALK_IN || appointmentTypeOption.kind === StoreOptionKind.WALK_IN_TYPE
      ? VisitType.WALK_IN
      : VisitType.APPOINTMENT;

  const resolvedStatus =
    statusInput === AppointmentStatus.COMPLETE
      ? AppointmentStatus.COMPLETE
      : statusInput === AppointmentStatus.WAITING
        ? AppointmentStatus.WAITING
        : AppointmentStatus.ACTIVE;

  await prisma.appointment.create({
    data: {
      storeId,
      customerId: customer.id,
      assignedStaffMemberId: assignedStaffMember?.id || null,
      locationId: location?.id || null,
      appointmentDate,
      timeIn,
      timeOut,
      wearDate,
      visitType,
      appointmentTypeOptionId: appointmentTypeOption.id,
      appointmentTypeLabel: appointmentTypeOption.label,
      leadSourceOptionId: leadSourceOption?.id || null,
      leadSourceLabel: leadSourceOption?.label || null,
      pricePointOptionId: pricePointOption?.id || null,
      pricePointLabel: pricePointOption?.label || null,
      sizeOptionId: sizeOption?.id || null,
      sizeLabel: sizeOption?.label || null,
      status: resolvedStatus,
      comments: comments || null,
      checkedOutAt: resolvedStatus === AppointmentStatus.COMPLETE ? timeOut || timeIn : null
    }
  });

  revalidatePath("/dashboard");
  revalidatePath("/daily-log");
}

export async function updateDailyLogEntry(formData: FormData) {
  // Auth: require authenticated session with store ownership verified after appointment lookup.
  const { allowedStoreIds } = await requireSessionStore();

  const appointmentId = asString(formData.get("appointmentId"));
  const guestName = asString(formData.get("guestName"));
  const appointmentTypeOptionId = asString(formData.get("appointmentTypeOptionId"));
  const assignedStaffMemberId = asString(formData.get("assignedStaffMemberId"));
  const locationId = asString(formData.get("locationId"));
  const leadSourceOptionId = asString(formData.get("leadSourceOptionId"));
  const pricePointOptionId = asString(formData.get("pricePointOptionId"));
  const sizeOptionId = asString(formData.get("sizeOptionId"));
  const comments = asString(formData.get("comments"));
  const appointmentDateInput = asString(formData.get("appointmentDate"));
  const timeInInput = asString(formData.get("timeIn"));
  const timeInOffsetMinutes = asString(formData.get("timeInOffsetMinutes"));
  const timeOutInput = asString(formData.get("timeOut"));
  const timeOutOffsetMinutes = asString(formData.get("timeOutOffsetMinutes"));
  const wearDateInput = asString(formData.get("wearDate"));
  const visitTypeInput = asString(formData.get("visitType"));
  const statusInput = asString(formData.get("status"));
  const purchasedInput = asString(formData.get("purchased"));
  const otherPurchaseInput = asString(formData.get("otherPurchase"));

  if (!appointmentId || !guestName || !appointmentTypeOptionId || !appointmentDateInput || !timeInInput) {
    throw new Error("Appointment, guest name, appointment type, date, and time in are required.");
  }

  const existingAppointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    // Store and stylist names come along for the change log, which snapshots
    // names rather than ids so it stays readable after staff leave.
    include: {
      store: { select: { name: true } },
      assignedStaffMember: { select: { fullName: true } }
    }
  });

  if (!existingAppointment) {
    throw new Error("Appointment could not be found.");
  }

  if (existingAppointment.deletedAt) {
    throw new Error("Removed appointments cannot be edited.");
  }

  // Verify the appointment belongs to the session's store.
  // allowedStoreIds === null means ADMIN, i.e. every store.
  if (allowedStoreIds !== null && !allowedStoreIds.includes(existingAppointment.storeId)) {
    throw new Error("Not authorized to edit this appointment.");
  }

  const {
    appointmentTypeOption,
    assignedStaffMember,
    location,
    leadSourceOption,
    pricePointOption,
    sizeOption
  } = await resolveAppointmentRelations({
    storeId: existingAppointment.storeId,
    appointmentTypeOptionId,
    assignedStaffMemberId,
    locationId,
    leadSourceOptionId,
    pricePointOptionId,
    sizeOptionId
  });

  const normalizedGuestName = normalizeName(guestName);
  const appointmentDate = new Date(`${appointmentDateInput}T00:00:00.000Z`);
  const timeIn = buildClientDateTime(appointmentDateInput, timeInInput, timeInOffsetMinutes);
  const timeOut = buildClientDateTime(appointmentDateInput, timeOutInput, timeOutOffsetMinutes);
  const wearDate = wearDateInput ? new Date(`${wearDateInput}T00:00:00.000Z`) : null;

  if (!timeIn) {
    throw new Error("Time in is required.");
  }

  const existingCustomer = await prisma.customer.findFirst({
    where: { storeId: existingAppointment.storeId, normalizedFullName: normalizedGuestName },
    orderBy: { updatedAt: "desc" }
  });
  const customer =
    existingCustomer ||
    (await prisma.customer.create({
      data: {
        storeId: existingAppointment.storeId,
        fullName: guestName,
        normalizedFullName: normalizedGuestName
      }
    }));

  const visitType =
    visitTypeInput === VisitType.WALK_IN || appointmentTypeOption.kind === StoreOptionKind.WALK_IN_TYPE
      ? VisitType.WALK_IN
      : VisitType.APPOINTMENT;

  const resolvedStatus =
    statusInput === AppointmentStatus.COMPLETE
      ? AppointmentStatus.COMPLETE
      : statusInput === AppointmentStatus.WAITING
        ? AppointmentStatus.WAITING
        : AppointmentStatus.ACTIVE;

  /**
   * Decides what to write for an optional dropdown field.
   *
   *  - the sentinel  -> the user picked the "none" option, so clear it
   *  - empty string  -> the form never sent this field; keep what is stored, so a
   *                     dropdown that fails to render can't silently erase data
   *  - a real value  -> use it, falling back to the stored value if it would not
   *                     resolve (a cross-store id, for instance)
   */
  const resolveField = <T>(submittedId: string, resolved: T | null, existing: T | null) => {
    if (submittedId === CLEAR_FIELD_VALUE) return null;
    if (!submittedId) return existing;
    return resolved ?? existing;
  };

  // Resolved once rather than inline, because the change log needs to compare the
  // stylist that is actually about to be written against the one already stored.
  const nextAssignedStaffMemberId = resolveField(
    assignedStaffMemberId,
    assignedStaffMember?.id ?? null,
    existingAppointment.assignedStaffMemberId
  );
  const nextStylistName =
    nextAssignedStaffMemberId === null
      ? null
      : nextAssignedStaffMemberId === existingAppointment.assignedStaffMemberId
        ? existingAppointment.assignedStaffMember?.fullName ?? null
        : assignedStaffMember?.fullName ?? null;

  // Resolved once so the log compares the same values that get written.
  const nextPurchased = purchasedInput === "Yes" ? true : purchasedInput === "No" ? false : null;
  const nextOtherPurchase =
    otherPurchaseInput === "Yes" ? true : otherPurchaseInput === "No" ? false : null;

  const changeRows = buildAppointmentChangeRows({
    context: {
      appointmentId,
      storeId: existingAppointment.storeId,
      storeName: existingAppointment.store.name,
      appointmentDate,
      guestName
    },
    before: {
      appointmentTypeLabel: existingAppointment.appointmentTypeLabel,
      visitType: existingAppointment.visitType,
      stylistName: existingAppointment.assignedStaffMember?.fullName ?? null,
      purchased: existingAppointment.purchased,
      otherPurchase: existingAppointment.otherPurchase
    },
    after: {
      appointmentTypeLabel: appointmentTypeOption.label,
      visitType,
      stylistName: nextStylistName,
      purchased: nextPurchased,
      otherPurchase: nextOtherPurchase
    },
    actor: await getActingUser()
  });

  // The edit and its audit rows commit together. Writing the log separately would
  // leave a window where a tracked change lands with no record of it.
  await prisma.$transaction(async (tx) => {
    await tx.appointment.update({
      where: { id: appointmentId },
      data: {
        customerId: customer.id,
        assignedStaffMemberId: nextAssignedStaffMemberId,
        locationId: resolveField(locationId, location?.id ?? null, existingAppointment.locationId),
        appointmentDate,
        timeIn,
        timeOut,
        wearDate,
        visitType,
        appointmentTypeOptionId: appointmentTypeOption.id,
        appointmentTypeLabel: appointmentTypeOption.label,
        leadSourceOptionId: resolveField(
          leadSourceOptionId,
          leadSourceOption?.id ?? null,
          existingAppointment.leadSourceOptionId
        ),
        leadSourceLabel: resolveField(
          leadSourceOptionId,
          leadSourceOption?.label ?? null,
          existingAppointment.leadSourceLabel
        ),
        pricePointOptionId: resolveField(
          pricePointOptionId,
          pricePointOption?.id ?? null,
          existingAppointment.pricePointOptionId
        ),
        pricePointLabel: resolveField(
          pricePointOptionId,
          pricePointOption?.label ?? null,
          existingAppointment.pricePointLabel
        ),
        sizeOptionId: resolveField(sizeOptionId, sizeOption?.id ?? null, existingAppointment.sizeOptionId),
        sizeLabel: resolveField(sizeOptionId, sizeOption?.label ?? null, existingAppointment.sizeLabel),
        status: resolvedStatus,
        purchased: nextPurchased,
        otherPurchase: nextOtherPurchase,
        comments: comments || null,
        checkedOutAt: resolvedStatus === AppointmentStatus.COMPLETE ? timeOut || timeIn : null
      }
    });

    if (changeRows.length) {
      await tx.appointmentChangeLog.createMany({ data: changeRows });
    }
  });

  revalidatePath("/dashboard");
  revalidatePath("/daily-log");
}

export async function deleteDailyLogEntry(formData: FormData) {
  // Auth: require authenticated session and verify store ownership.
  const { allowedStoreIds } = await requireSessionStore();

  const appointmentId = asString(formData.get("appointmentId"));

  if (!appointmentId) {
    throw new Error("Appointment is required.");
  }

  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      storeId: true,
      deletedAt: true,
      appointmentDate: true,
      appointmentTypeLabel: true,
      visitType: true,
      purchased: true,
      otherPurchase: true,
      store: { select: { name: true } },
      customer: { select: { fullName: true } },
      assignedStaffMember: { select: { fullName: true } }
    }
  });

  if (!appointment) {
    throw new Error("Appointment could not be found.");
  }

  // allowedStoreIds === null means ADMIN, i.e. every store.
  if (allowedStoreIds !== null && !allowedStoreIds.includes(appointment.storeId)) {
    throw new Error("Not authorized to remove this appointment.");
  }

  if (appointment.deletedAt) {
    // Already removed — treat as a no-op rather than an error.
    return;
  }

  const deletionRow = buildAppointmentDeletionRow({
    context: {
      appointmentId,
      storeId: appointment.storeId,
      storeName: appointment.store.name,
      appointmentDate: appointment.appointmentDate,
      guestName: appointment.customer.fullName
    },
    before: {
      appointmentTypeLabel: appointment.appointmentTypeLabel,
      visitType: appointment.visitType,
      stylistName: appointment.assignedStaffMember?.fullName ?? null,
      purchased: appointment.purchased,
      otherPurchase: appointment.otherPurchase
    },
    actor: await getActingUser()
  });

  // Same transaction as the removal: a delete that isn't recorded is the one case
  // this log exists to catch, so it must not be possible for one to land alone.
  await prisma.$transaction([
    prisma.appointment.update({
      where: { id: appointmentId },
      data: { deletedAt: new Date() }
    }),
    prisma.appointmentChangeLog.create({ data: deletionRow })
  ]);

  revalidatePath("/dashboard");
  revalidatePath("/daily-log");
}
