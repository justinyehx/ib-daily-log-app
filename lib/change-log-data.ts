import { ChangeLogField } from "@prisma/client";

import { getDateRange, type DailyLogFilters } from "@/lib/daily-log-data";
import { prisma } from "@/lib/prisma";
import { runTimed } from "@/lib/server-performance";
import { getStoreViewShell } from "@/lib/store-views";
import { getUtcOffsetMs } from "@/lib/tz-utils";

/**
 * Reads the appointment change log for the daily log page.
 *
 * The window filters on when the EDIT happened, not when the appointment was.
 * That's the whole point: picking "this week" surfaces someone quietly tidying up
 * last month's records, which filtering by appointment date would hide.
 */

/** A hard ceiling so one careless custom range can't try to render a year of edits. */
const MAX_ROWS = 400;

export type ChangeLogRow = {
  id: string;
  changedAt: string;
  changedAtSort: number;
  appointmentDate: string;
  storeName: string;
  guestName: string;
  stylistName: string;
  change: string;
  actorName: string;
  actorRole: string;
  isDeletion: boolean;
};

export type ChangeLogData = {
  rows: ChangeLogRow[];
  total: number;
  truncated: boolean;
  /** Set when the log itself could not be read — distinct from "nothing changed". */
  unavailable?: string;
};

const EMPTY: ChangeLogData = { rows: [], total: 0, truncated: false };

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function toDateString(year: number, month: number, day: number) {
  return `${year}-${pad(month)}-${pad(day)}`;
}

function addDay(dateString: string) {
  const [year, month, day] = dateString.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return toDateString(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

/**
 * The exact UTC instant of local midnight on a given calendar date.
 *
 * Two passes: the first guesses the offset from the naive instant, the second
 * re-reads it at the corrected one. That matters only on the two days a year the
 * clocks change — the shared startOfDateInTz samples the offset at noon, which on
 * spring-forward morning has already shifted, putting midnight an hour early and
 * sweeping the last hour of the previous evening into the wrong day. Fine for a
 * summary count; not fine for a record of who changed what and when.
 */
function zonedMidnightUtc(dateString: string, timezone: string) {
  const [year, month, day] = dateString.split("-").map(Number);
  const naive = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const firstPass = naive + getUtcOffsetMs(timezone, new Date(naive));
  return new Date(naive + getUtcOffsetMs(timezone, new Date(firstPass)));
}

/** The plain calendar dates the selected reporting window covers. */
function windowDates(filters: DailyLogFilters): [string, string] {
  switch (filters.view) {
    case "day":
      return [filters.day, filters.day];
    case "custom": {
      const from = filters.dateFrom || filters.day;
      const to = filters.dateTo || from;
      return from <= to ? [from, to] : [to, from];
    }
    case "month": {
      const [year, month] = filters.month.split("-").map(Number);
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return [toDateString(year, month, 1), toDateString(year, month, lastDay)];
    }
    case "year":
      return [`${filters.year}-01-01`, `${filters.year}-12-31`];
    default: {
      // Week maths is already calendar-safe in getDateRange, so its components
      // can be read directly.
      const { start, end } = getDateRange(filters);
      return [
        toDateString(start.getFullYear(), start.getMonth() + 1, start.getDate()),
        toDateString(end.getFullYear(), end.getMonth() + 1, end.getDate())
      ];
    }
  }
}

/**
 * The window to match `changedAt` against, as real instants in the store's own day.
 *
 * It deliberately does NOT reuse getDateRange's output. That builds its bounds from
 * the server process's own timezone, which lands them hours away from the local
 * calendar day — harmless for appointmentDate, which is a bare date pinned to UTC
 * midnight and still falls inside the skewed span, but wrong for a timestamp.
 * On a US-Central dev machine "today" came out as roughly 06:00 yesterday to
 * 06:00 today UTC, so edits made during the working day fell outside their own
 * window and the log looked empty while recording perfectly well.
 *
 * Here the calendar dates are resolved first, then converted to UTC instants in the
 * viewer's timezone. Taking the end as "midnight the next day, less a millisecond"
 * keeps it correct across the days when the clocks change.
 */
function getChangedAtRange(filters: DailyLogFilters, timezone: string) {
  const [startDate, endDate] = windowDates(filters);
  return {
    start: zonedMidnightUtc(startDate, timezone),
    end: new Date(zonedMidnightUtc(addDay(endDate), timezone).getTime() - 1)
  };
}

function describeChange(field: ChangeLogField, oldValue: string | null, newValue: string | null) {
  const from = oldValue ?? "—";
  const to = newValue ?? "—";

  switch (field) {
    case ChangeLogField.APPOINTMENT_TYPE:
      return `Appointment type: ${from} → ${to}`;
    case ChangeLogField.VISIT_TYPE:
      return `Visit type: ${from} → ${to}`;
    case ChangeLogField.ASSIGNED_STYLIST:
      return `Stylist: ${from} → ${to}`;
    case ChangeLogField.PURCHASED:
      return `Purchased: ${from} → ${to}`;
    case ChangeLogField.OTHER_PURCHASE:
      return `Other sale: ${from} → ${to}`;
    case ChangeLogField.ENTRY_DELETED:
      return `Entry deleted${oldValue ? ` (${oldValue})` : ""}`;
    default:
      return `${field}: ${from} → ${to}`;
  }
}

export async function getAppointmentChangeLog(
  storeSlug: string,
  filters: DailyLogFilters,
  timezone = "UTC"
): Promise<ChangeLogData> {
  return runTimed(`getAppointmentChangeLog:${storeSlug}`, async () => {
    const shell = await getStoreViewShell(storeSlug);
    if (!shell) {
      return EMPTY;
    }

    const { start, end } = getChangedAtRange(filters, timezone);

    const where = {
      storeId: { in: shell.storeIds },
      changedAt: { gte: start, lte: end }
    };

    /**
     * The front desk's daily log must not go down because a monitoring panel
     * can't load. The usual cause is a Prisma client generated before this table
     * existed, which leaves prisma.appointmentChangeLog undefined.
     *
     * Failing soft here hides nothing: the recording side lives in the server
     * actions, so if the table were genuinely missing, the edits themselves would
     * fail loudly rather than going unlogged. Only the display degrades, and it
     * says so rather than showing a reassuring empty table.
     */
    let total: number;
    let entries: Awaited<ReturnType<typeof prisma.appointmentChangeLog.findMany>>;
    try {
      [total, entries] = await Promise.all([
        prisma.appointmentChangeLog.count({ where }),
        prisma.appointmentChangeLog.findMany({
          where,
          orderBy: { changedAt: "desc" },
          take: MAX_ROWS
        })
      ]);
    } catch (error) {
      console.error("[change-log] could not be read", error);
      return {
        ...EMPTY,
        unavailable:
          "The change log could not be loaded. If this is a local dev server, run `npx prisma generate` and restart it."
      };
    }

    const dateTimeFormat = new Intl.DateTimeFormat("en-US", {
      month: "numeric",
      day: "numeric",
      year: "2-digit",
      hour: "numeric",
      minute: "2-digit",
      timeZone: timezone
    });
    // appointmentDate is a bare calendar date stored at UTC midnight, so it is
    // formatted in UTC — reading it in a local zone would shift it a day back.
    const dateFormat = new Intl.DateTimeFormat("en-US", {
      month: "numeric",
      day: "numeric",
      year: "2-digit",
      timeZone: "UTC"
    });

    return {
      rows: entries.map((entry) => ({
        id: entry.id,
        changedAt: dateTimeFormat.format(entry.changedAt),
        changedAtSort: entry.changedAt.getTime(),
        appointmentDate: dateFormat.format(entry.appointmentDate),
        storeName: entry.storeName,
        guestName: entry.guestName,
        stylistName: entry.stylistName || "Unassigned",
        change: describeChange(entry.field, entry.oldValue, entry.newValue),
        actorName: entry.actorName,
        actorRole: entry.actorRole,
        isDeletion: entry.field === ChangeLogField.ENTRY_DELETED
      })),
      total,
      truncated: total > entries.length
    };
  });
}
