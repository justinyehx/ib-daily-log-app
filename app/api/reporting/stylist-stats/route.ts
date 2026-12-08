import { createHash, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";

import { appEnv } from "@/lib/env";
import { getStylistStats } from "@/lib/reporting-api-data";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * Read-only stylist statistics feed.
 *
 * Built for a program to consume rather than a person to read: stable JSON, no
 * login flow, no HTML to parse. It is strictly read-only — this file contains no
 * write of any kind, and GET is the only method exported, so any other verb gets
 * a 405 from the framework.
 *
 * It carries no guest names, phone numbers, emails or comments, only per-stylist
 * counts. That is a deliberate limit: a token that lives in a config file
 * somewhere should not be able to pull the customer list.
 */

/** Guard against a date typo pulling years of rows into memory. */
const MAX_RANGE_DAYS = 800;

const KNOWN_STORE_SLUGS = ["galleria", "curve", "san-antonio", "atlanta"];

function isValidDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/**
 * Constant-time token comparison.
 *
 * Both sides are hashed first so the comparison buffers are always the same
 * length — timingSafeEqual throws on a length mismatch, and the exception itself
 * would leak how long the real token is.
 */
function tokenMatches(provided: string, expected: string) {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function readToken(request: NextRequest) {
  const header = request.headers.get("authorization") || "";
  if (header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim();
  }
  // Also accepted in the query string, because many simple fetchers cannot set
  // headers. It is the weaker option — URLs turn up in proxy and server logs —
  // so the header is the documented default.
  return request.nextUrl.searchParams.get("token") || "";
}

/** Defaults to the last 90 days, which is a useful window without being a dump. */
function defaultRange() {
  const end = new Date();
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 89);
  return {
    from: start.toISOString().slice(0, 10),
    to: end.toISOString().slice(0, 10)
  };
}

export async function GET(request: NextRequest) {
  if (!appEnv.reportingApiToken) {
    return NextResponse.json(
      { error: "The reporting feed is not configured. Set REPORTING_API_TOKEN." },
      { status: 503 }
    );
  }

  const provided = readToken(request);
  if (!provided || !tokenMatches(provided, appEnv.reportingApiToken)) {
    return NextResponse.json({ error: "Invalid or missing token." }, { status: 401 });
  }

  const params = request.nextUrl.searchParams;
  const fallback = defaultRange();
  const from = params.get("from") || fallback.from;
  const to = params.get("to") || fallback.to;
  const intervalInput = (params.get("interval") || "total").toLowerCase();
  const storeInput = params.get("store") || "";

  if (!isValidDate(from) || !isValidDate(to)) {
    return NextResponse.json(
      { error: "Provide from and to as YYYY-MM-DD." },
      { status: 400 }
    );
  }
  if (from > to) {
    return NextResponse.json({ error: "from must be on or before to." }, { status: 400 });
  }
  const spanDays = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (spanDays > MAX_RANGE_DAYS) {
    return NextResponse.json(
      { error: `Range is limited to ${MAX_RANGE_DAYS} days.` },
      { status: 400 }
    );
  }
  if (intervalInput !== "total" && intervalInput !== "month") {
    return NextResponse.json(
      { error: "interval must be total or month." },
      { status: 400 }
    );
  }

  // An unknown store is rejected rather than silently ignored — quietly returning
  // every store for a typo'd filter is how a number ends up wrong downstream.
  const requestedSlugs = storeInput
    .split(",")
    .map((slug) => slug.trim().toLowerCase())
    .filter(Boolean);
  const unknown = requestedSlugs.filter((slug) => !KNOWN_STORE_SLUGS.includes(slug));
  if (unknown.length) {
    return NextResponse.json(
      { error: `Unknown store: ${unknown.join(", ")}. Valid: ${KNOWN_STORE_SLUGS.join(", ")}.` },
      { status: 400 }
    );
  }

  try {
    const [stats, stores] = await Promise.all([
      getStylistStats({ from, to, storeSlugs: requestedSlugs, interval: intervalInput }),
      prisma.store.findMany({ select: { slug: true, name: true }, orderBy: { name: "asc" } })
    ]);

    return NextResponse.json(
      {
        generatedAt: new Date().toISOString(),
        range: { from, to, basis: "appointmentDate" },
        interval: intervalInput,
        stores: requestedSlugs.length ? requestedSlugs : KNOWN_STORE_SLUGS,
        availableStores: stores,
        // Shipped with every response on purpose. These counts are easy to
        // misread — "brides seen" is not "appointments" — and a consumer that
        // reads the definitions alongside the numbers cannot drift from the
        // meaning the leaderboard uses.
        definitions: {
          appointmentsHeld:
            "Every non-deleted appointment assigned to this stylist, of any type. A raw workload count.",
          bridesSeen:
            "Appointments of type 'New Bride' only. Excludes comebacks, presentations, alterations, pickups and bridal-show (BAA) types. This is the denominator of close rate.",
          comebacksSeen: "Appointments of type 'Comeback Bride'. Reported separately, never added to bridesSeen.",
          gownsSold:
            "Appointments marked purchased, of type 'New Bride', 'Comeback Bride' or 'Comeback Bride - Same Day'. A sale can land on a comeback, which is why this can exceed bridesSeen for a stylist.",
          otherSales: "Appointments marked as an other sale (accessories and similar). Separate from gownsSold.",
          closeRate:
            "gownsSold / bridesSeen, as a decimal 0-1, or null when she saw no new brides. Matches the app's stylist leaderboard exactly.",
          hoursWorked:
            "Not available. The app holds no clock-in, shift or schedule data, so hours are not reported and must not be inferred from appointment times.",
          revenue:
            "Not available. Appointments record a price-point band, never an amount, so no sales figure in currency can be derived.",
          dateBasis:
            "Rows are filtered on the appointment's own date, not on when it was entered or edited."
        },
        totals: stats.totals,
        stylists: stats.rows
      },
      {
        // A token in a URL must never be cached by anything in between.
        headers: { "Cache-Control": "no-store, private" }
      }
    );
  } catch (error) {
    console.error("[reporting-api] stylist-stats failed", error);
    return NextResponse.json({ error: "Could not build the report." }, { status: 500 });
  }
}
