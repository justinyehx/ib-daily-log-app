import { prisma } from "@/lib/prisma";
import { runTimed } from "@/lib/server-performance";

/**
 * Aggregates behind the read-only reporting feed.
 *
 * Every definition here is copied from how the app's own leaderboard and
 * analytics compute the same figure. That matters more than it looks: if this
 * feed counted "brides seen" even slightly differently, anything built on top of
 * it would quietly disagree with the screens managers actually look at, and the
 * two would be reconciled by hand forever.
 *
 * Deliberately carries NO guest information — no names, phones, emails or
 * comments. These are per-stylist counts only, which is all a stats or pick-up
 * program needs, and it keeps a long-lived token from being a customer-data leak.
 */

/** Only these count as a bride seen, matching the leaderboard. */
const SEEN_TYPE = "New Bride";
const COMEBACK_TYPE = "Comeback Bride";
/** A sale can land on the first visit or on either kind of comeback. */
const SOLD_TYPES = ["New Bride", "Comeback Bride", "Comeback Bride - Same Day"];

/**
 * Note on BAA: bridal-show appointments carry their own types ("BAA New Bride"
 * and similar), which never equal the labels above, so they are excluded from
 * seen, sold and close rate without needing a rule. They still appear in
 * appointmentsHeld, which is a raw workload count.
 */

export type StylistStatsRow = {
  stylist: string;
  store: string;
  /** Present only when interval=month. */
  month?: string;
  appointmentsHeld: number;
  bridesSeen: number;
  comebacksSeen: number;
  gownsSold: number;
  otherSales: number;
  /** gownsSold / bridesSeen, or null when she saw no new brides. */
  closeRate: number | null;
};

export type StylistStatsResult = {
  rows: StylistStatsRow[];
  totals: Omit<StylistStatsRow, "stylist" | "store" | "month">;
};

function emptyTotals() {
  return {
    appointmentsHeld: 0,
    bridesSeen: 0,
    comebacksSeen: 0,
    gownsSold: 0,
    otherSales: 0,
    closeRate: null as number | null
  };
}

function monthKey(date: Date) {
  // appointmentDate is a bare calendar date stored at UTC midnight, so it is read
  // in UTC; using a local zone here would shift month boundaries by a day.
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function getStylistStats({
  from,
  to,
  storeSlugs,
  interval
}: {
  from: string;
  to: string;
  storeSlugs: string[];
  interval: "total" | "month";
}): Promise<StylistStatsResult> {
  return runTimed("getStylistStats", async () => {
    const appointments = await prisma.appointment.findMany({
      where: {
        deletedAt: null,
        appointmentDate: {
          gte: new Date(`${from}T00:00:00.000Z`),
          lte: new Date(`${to}T23:59:59.999Z`)
        },
        assignedStaffMember: { role: "STYLIST" },
        ...(storeSlugs.length ? { store: { slug: { in: storeSlugs } } } : {})
      },
      select: {
        appointmentDate: true,
        appointmentTypeLabel: true,
        purchased: true,
        otherPurchase: true,
        assignedStaffMember: { select: { fullName: true } },
        store: { select: { name: true } }
      }
    });

    const grouped = new Map<string, StylistStatsRow>();
    const totals = emptyTotals();

    for (const appointment of appointments) {
      const stylist = appointment.assignedStaffMember?.fullName;
      if (!stylist) continue;

      const store = appointment.store.name;
      const month = interval === "month" ? monthKey(appointment.appointmentDate) : undefined;
      const key = `${stylist}||${store}||${month ?? ""}`;

      let row = grouped.get(key);
      if (!row) {
        row = { stylist, store, ...(month ? { month } : {}), ...emptyTotals() };
        grouped.set(key, row);
      }

      const isSold =
        appointment.purchased === true && SOLD_TYPES.includes(appointment.appointmentTypeLabel);

      row.appointmentsHeld += 1;
      totals.appointmentsHeld += 1;

      if (appointment.appointmentTypeLabel === SEEN_TYPE) {
        row.bridesSeen += 1;
        totals.bridesSeen += 1;
      }
      if (appointment.appointmentTypeLabel === COMEBACK_TYPE) {
        row.comebacksSeen += 1;
        totals.comebacksSeen += 1;
      }
      if (isSold) {
        row.gownsSold += 1;
        totals.gownsSold += 1;
      }
      if (appointment.otherPurchase === true) {
        row.otherSales += 1;
        totals.otherSales += 1;
      }
    }

    const rows = Array.from(grouped.values()).map((row) => ({
      ...row,
      closeRate: row.bridesSeen ? Number((row.gownsSold / row.bridesSeen).toFixed(4)) : null
    }));

    rows.sort(
      (a, b) =>
        (a.month ?? "").localeCompare(b.month ?? "") ||
        a.store.localeCompare(b.store) ||
        b.bridesSeen - a.bridesSeen ||
        a.stylist.localeCompare(b.stylist)
    );

    return {
      rows,
      totals: {
        ...totals,
        closeRate: totals.bridesSeen
          ? Number((totals.gownsSold / totals.bridesSeen).toFixed(4))
          : null
      }
    };
  });
}
