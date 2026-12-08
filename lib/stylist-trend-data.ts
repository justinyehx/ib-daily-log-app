import { prisma } from "@/lib/prisma";
import { runTimed } from "@/lib/server-performance";
import { getDateRange, getStartOfWeek, type ReportingFilters } from "@/lib/reporting";
import { COMBINED_SOURCE_SLUGS, COMBINED_STORE_SLUG } from "@/lib/store-views";

/**
 * Stylist performance broken into columns, for the Admin View.
 *
 * The column granularity follows the reporting window above the table:
 *   week / two weeks -> a column per day
 *   month            -> a column per week
 *   year             -> a column per month
 *   day              -> a single column
 *   custom           -> chosen from the span (see bucketKindForFilters)
 *
 * Colouring is deliberately NOT a brides-seen cut-off. A fixed "10 brides or
 * it stays grey" rule was written for month columns, where stylists average
 * about 12 new brides; at day level they average 1.7, so every single cell went
 * grey and the colour stopped carrying information.
 *
 * Instead each cell is compared against that stylist's own rate across her
 * OTHER buckets, and coloured by how unlikely the gap is to be luck — the
 * one-sided binomial tail. That scales itself to the bucket length: a day at
 * 2-for-2 is barely tinted because two brides prove little, while 9-of-12 in a
 * month is coloured strongly. Thin cells are no longer hidden; they simply
 * can't reach a strong colour, which is the honest result rather than a
 * threshold pretending to be one.
 */

/** Her other buckets must hold at least this many brides to compare against. */
export const MIN_BASE_BRIDES = 8;
/** Window total below which a stylist is hidden by the "enough volume" toggle. */
export const MIN_WINDOW_BRIDES = 20;

const SEEN_TYPE = "New Bride";
const SOLD_TYPES = ["New Bride", "Comeback Bride", "Comeback Bride - Same Day"];

export type BucketKind = "day" | "week" | "month";

export type TrendCell = {
  key: string;
  seen: number;
  sold: number;
  closeRate: number | null;
  /** Percentage points above/below her rate across her other buckets. */
  deltaVsOwn: number | null;
  /**
   * One-sided probability of a gap this large arising by chance, given her rate
   * elsewhere. Lower = more real. Null when there isn't enough to compare.
   */
  chance: number | null;
};

export type StylistTrendRow = {
  stylist: string;
  storeNames: string[];
  totalSeen: number;
  totalSold: number;
  overallCloseRate: number | null;
  activeBuckets: number;
  cells: TrendCell[];
};

export type StylistTrendData = {
  buckets: Array<{ key: string; label: string }>;
  bucketKind: BucketKind;
  rows: StylistTrendRow[];
  minWindowBrides: number;
  windowLabel: string;
};

const DAY_MS = 86_400_000;

/** Expands the virtual combined store into the real stores behind it. */
function resolveStoreSlugs(storeSlug: string) {
  return storeSlug === COMBINED_STORE_SLUG ? [...COMBINED_SOURCE_SLUGS] : [storeSlug];
}

/** Monday-start, borrowed from reporting so week columns line up with the rest of the app. */
const startOfWeek = getStartOfWeek;

function bucketKindForFilters(filters: ReportingFilters, spanDays: number): BucketKind {
  switch (filters.view) {
    case "day":
    case "week":
    case "twoWeek":
      return "day";
    case "month":
      return "week";
    case "year":
      return "month";
    default:
      // Custom range: pick whatever keeps the column count readable.
      if (spanDays <= 16) return "day";
      if (spanDays <= 120) return "week";
      return "month";
  }
}

function bucketKeyFor(date: Date, kind: BucketKind) {
  if (kind === "month") {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }
  const anchor = kind === "week" ? startOfWeek(date) : new Date(date);
  anchor.setHours(0, 0, 0, 0);
  return `${anchor.getFullYear()}-${String(anchor.getMonth() + 1).padStart(2, "0")}-${String(
    anchor.getDate()
  ).padStart(2, "0")}`;
}

function bucketLabel(key: string, kind: BucketKind) {
  if (kind === "month") {
    const [year, month] = key.split("-").map(Number);
    return new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit" }).format(
      new Date(year, month - 1, 1)
    );
  }
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  if (kind === "week") {
    return `wk ${new Intl.DateTimeFormat("en-US", { month: "numeric", day: "numeric" }).format(date)}`;
  }
  return new Intl.DateTimeFormat("en-US", { weekday: "short", day: "numeric" }).format(date);
}

/** Every bucket in the window, including empty ones, so columns are continuous. */
function buildBuckets(start: Date, end: Date, kind: BucketKind) {
  const keys: string[] = [];
  const cursor =
    kind === "month"
      ? new Date(start.getFullYear(), start.getMonth(), 1)
      : kind === "week"
        ? startOfWeek(start)
        : new Date(start.getFullYear(), start.getMonth(), start.getDate());

  while (cursor <= end) {
    keys.push(bucketKeyFor(cursor, kind));
    if (kind === "month") cursor.setMonth(cursor.getMonth() + 1);
    else cursor.setDate(cursor.getDate() + (kind === "week" ? 7 : 1));
  }
  return keys;
}

const logFactorialCache = [0, 0];
function logFactorial(n: number) {
  for (let i = logFactorialCache.length; i <= n; i += 1) {
    logFactorialCache[i] = logFactorialCache[i - 1] + Math.log(i);
  }
  return logFactorialCache[n];
}

function binomialPmf(k: number, n: number, p: number) {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  return Math.exp(
    logFactorial(n) - logFactorial(k) - logFactorial(n - k) + k * Math.log(p) + (n - k) * Math.log(1 - p)
  );
}

/**
 * Probability of selling at least (or at most) this many, if her usual rate held.
 * Exact rather than a normal approximation, because the small cells this is
 * meant to handle are exactly where the approximation overstates significance.
 */
function binomialTail(sold: number, seen: number, rate: number, upper: boolean) {
  let total = 0;
  if (upper) for (let k = sold; k <= seen; k += 1) total += binomialPmf(k, seen, rate);
  else for (let k = 0; k <= sold; k += 1) total += binomialPmf(k, seen, rate);
  return Math.min(1, Math.max(0, total));
}

export async function getStylistTrendData(
  filters: ReportingFilters,
  storeSlug = ""
): Promise<StylistTrendData> {
  return runTimed("getStylistTrendData", async () => {
    const { start, end } = getDateRange(filters);
    const spanDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY_MS));
    const kind = bucketKindForFilters(filters, spanDays);

    const appointments = await prisma.appointment.findMany({
      where: {
        deletedAt: null,
        appointmentDate: { gte: start, lte: end },
        appointmentTypeLabel: { in: Array.from(new Set([SEEN_TYPE, ...SOLD_TYPES])) },
        assignedStaffMember: { role: "STYLIST" },
        // The combined store has no row of its own, so matching its slug directly
        // would quietly return nothing — an empty table rather than an error.
        ...(storeSlug ? { store: { slug: { in: resolveStoreSlugs(storeSlug) } } } : {})
      },
      select: {
        appointmentDate: true,
        appointmentTypeLabel: true,
        purchased: true,
        assignedStaffMember: { select: { fullName: true } },
        store: { select: { name: true } }
      }
    });

    const bucketKeys = buildBuckets(start, end, kind);
    const bucketSet = new Set(bucketKeys);

    type Tally = { seen: number; sold: number };
    const byStylist = new Map<string, { stores: Set<string>; buckets: Map<string, Tally> }>();

    for (const appointment of appointments) {
      const name = appointment.assignedStaffMember?.fullName;
      if (!name) continue;

      // appointmentDate is stored at UTC midnight; read it as a plain calendar
      // date so a bucket boundary never shifts by a day.
      const raw = appointment.appointmentDate;
      const local = new Date(raw.getUTCFullYear(), raw.getUTCMonth(), raw.getUTCDate());
      const key = bucketKeyFor(local, kind);
      if (!bucketSet.has(key)) continue;

      let entry = byStylist.get(name);
      if (!entry) {
        entry = { stores: new Set<string>(), buckets: new Map<string, Tally>() };
        byStylist.set(name, entry);
      }
      entry.stores.add(appointment.store.name);

      let tally = entry.buckets.get(key);
      if (!tally) {
        tally = { seen: 0, sold: 0 };
        entry.buckets.set(key, tally);
      }

      if (appointment.appointmentTypeLabel === SEEN_TYPE) tally.seen += 1;
      if (appointment.purchased && SOLD_TYPES.includes(appointment.appointmentTypeLabel)) {
        tally.sold += 1;
      }
    }

    const rows: StylistTrendRow[] = Array.from(byStylist.entries())
      .map(([stylist, entry]) => {
        const totals = bucketKeys.reduce(
          (acc, key) => {
            const tally = entry.buckets.get(key);
            if (tally) {
              acc.seen += tally.seen;
              acc.sold += tally.sold;
              if (tally.seen > 0) acc.active += 1;
            }
            return acc;
          },
          { seen: 0, sold: 0, active: 0 }
        );

        const overallCloseRate = totals.seen ? totals.sold / totals.seen : null;

        const cells: TrendCell[] = bucketKeys.map((key) => {
          const tally = entry.buckets.get(key) ?? { seen: 0, sold: 0 };
          const closeRate = tally.seen ? tally.sold / tally.seen : null;

          // Compare against her OTHER buckets, not the window total. With only
          // five week columns a single week is a fifth of the total, so leaving
          // it in would dilute the very gap we're trying to measure.
          const baseSeen = totals.seen - tally.seen;
          const baseSold = totals.sold - tally.sold;
          const baseRate = baseSeen >= MIN_BASE_BRIDES ? baseSold / baseSeen : null;

          let deltaVsOwn: number | null = null;
          let chance: number | null = null;
          if (closeRate !== null && baseRate !== null) {
            deltaVsOwn = (closeRate - baseRate) * 100;
            chance = binomialTail(tally.sold, tally.seen, baseRate, closeRate >= baseRate);
          }

          return { key, seen: tally.seen, sold: tally.sold, closeRate, deltaVsOwn, chance };
        });

        return {
          stylist,
          storeNames: Array.from(entry.stores).sort(),
          totalSeen: totals.seen,
          totalSold: totals.sold,
          overallCloseRate,
          activeBuckets: totals.active,
          cells
        };
      })
      .filter((row) => row.totalSeen > 0)
      .sort((a, b) => b.totalSeen - a.totalSeen);

    return {
      buckets: bucketKeys.map((key) => ({ key, label: bucketLabel(key, kind) })),
      bucketKind: kind,
      rows,
      minWindowBrides: MIN_WINDOW_BRIDES,
      windowLabel: kind
    };
  });
}
