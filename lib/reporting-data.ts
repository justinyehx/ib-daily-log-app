import { AppointmentStatus, StaffRole, StoreOptionKind } from "@prisma/client";

import { reportingAppointmentSelect } from "@/lib/appointment-selects";
import { prisma } from "@/lib/prisma";
import {
  applyAppointmentFilters,
  countByLabel,
  formatDate,
  formatDuration,
  formatMinutes,
  formatPercent,
  formatTime,
  getCloseRateValue,
  getDateRange,
  getFilterSummary,
  getPricePointSortValue,
  getSizeSortValue,
  hasMeaningfulStylistMetrics,
  isBridesSeenType,
  resolveReportingFilters,
  stylistMetricsFromAppointments,
  type ReportingAppointment,
  uniqueGuestCounts
} from "@/lib/reporting";
import { runTimed } from "@/lib/server-performance";
import {
  COMBINED_SOURCE_SLUGS,
  COMBINED_STORE_NAME,
  COMBINED_STORE_SLUG,
  getStoreViewShell
} from "@/lib/store-views";

function hasMeaningfulReportingSearchParams(searchParams?: Record<string, string | string[] | undefined>) {
  if (!searchParams) return false;

  return ["view", "day", "week", "twoWeek", "month", "year", "dateFrom", "dateTo", "pricePoint", "visitType", "appointmentType"].some((key) => {
    const value = searchParams[key];
    if (Array.isArray(value)) return value.length > 0;
    return typeof value === "string" && value.length > 0;
  });
}

function startOfDay(date: Date) {
  const value = new Date(date);
  value.setHours(0, 0, 0, 0);
  return value;
}

function endOfDay(date: Date) {
  const value = new Date(date);
  value.setHours(23, 59, 59, 999);
  return value;
}

function getStoreSnapshotCounts(appointments: Array<{ status: AppointmentStatus; purchased: boolean | null }>) {
  return {
    activeNow: appointments.filter((entry) => entry.status === AppointmentStatus.ACTIVE).length,
    waiting: appointments.filter((entry) => entry.status === AppointmentStatus.WAITING).length,
    soldToday: appointments.filter((entry) => entry.purchased === true).length
  };
}

function normalizeSortDirection(value?: string) {
  return value === "asc" ? "asc" : "desc";
}

function getSortValue(row: Record<string, string | number>, key: string) {
  return row[key] ?? 0;
}

function compareSortValues(a: string | number, b: string | number, direction: "asc" | "desc") {
  if (typeof a === "string" || typeof b === "string") {
    const result = String(a).localeCompare(String(b));
    return direction === "asc" ? result : -result;
  }

  const result = Number(a) - Number(b);
  return direction === "asc" ? result : -result;
}

function getAvailableStylistNames(
  staffMembers: Array<{ fullName: string; role: StaffRole }>,
  appointments: ReportingAppointment[],
  includeAllRoles = false
) {
  const names = new Set(
    staffMembers
      .filter((member) => includeAllRoles || member.role === StaffRole.STYLIST)
      .map((member) => member.fullName)
  );

  // Also surface anyone who appears on an appointment within the date range
  // (catches staff added after the reporting window or legacy records)
  appointments.forEach((appointment) => {
    const member = appointment.assignedStaffMember;
    if (!member?.fullName) return;
    if (includeAllRoles || member.role === StaffRole.STYLIST) {
      names.add(member.fullName);
    }
  });

  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

async function getReportingStaffMembers(storeIds: string[], includeAllRoles = false) {
  return prisma.staffMember.findMany({
    where: {
      storeId: {
        in: storeIds
      },
      ...(includeAllRoles ? {} : { role: StaffRole.STYLIST })
    },
    select: {
      fullName: true,
      role: true
    },
    orderBy: [{ fullName: "asc" }]
  });
}

export async function getStoreShellData(storeSlug: string) {
  const shell = await getStoreViewShell(storeSlug);
  if (!shell) {
    return null;
  }

  const today = new Date();
  const todaysAppointments = await prisma.appointment.findMany({
    where: {
      storeId: {
        in: shell.storeIds
      },
      deletedAt: null,
      appointmentDate: {
        gte: startOfDay(today),
        lte: endOfDay(today)
      }
    },
    select: {
      status: true,
      purchased: true
    }
  });

  return {
    ...shell,
    snapshot: getStoreSnapshotCounts(todaysAppointments)
  };
}

export async function getAnalyticsData(
  storeSlug: string,
  searchParams?: Record<string, string | string[] | undefined>,
  timezone = "UTC"
) {
  return runTimed(`getAnalyticsData:${storeSlug}`, async () => {
    const shell = await getStoreShellData(storeSlug);
    if (!shell) return null;

    let effectiveSearchParams = searchParams;
    if (!hasMeaningfulReportingSearchParams(searchParams)) {
      const latestAppointment = await prisma.appointment.findFirst({
        where: {
          storeId: {
            in: shell.storeIds
          },
          deletedAt: null
        },
        orderBy: [{ appointmentDate: "desc" }],
        select: { appointmentDate: true }
      });

      if (latestAppointment) {
        effectiveSearchParams = {
          ...(searchParams || {}),
          view: "year",
          year: String(latestAppointment.appointmentDate.getFullYear())
        };
      }
    }

    const filters = resolveReportingFilters(effectiveSearchParams);
    const dateRange = getDateRange(filters);
    const sortKey = typeof searchParams?.sortKey === "string" ? searchParams.sortKey : "closeRate";
    const sortDirection = normalizeSortDirection(
      typeof searchParams?.sortDirection === "string" ? searchParams.sortDirection : "desc"
    );
    const staffView = typeof effectiveSearchParams?.staffView === "string" ? effectiveSearchParams.staffView : "";
    const includeAllRoles = staffView === "all";

    const [appointments, reportingStaffMembers] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          storeId: {
            in: shell.storeIds
          },
          deletedAt: null,
          appointmentDate: {
            gte: dateRange.start,
            lte: dateRange.end
          }
        },
        select: reportingAppointmentSelect,
        orderBy: [{ appointmentDate: "desc" }, { timeIn: "desc" }]
      }),
      getReportingStaffMembers(shell.storeIds, includeAllRoles)
    ]);

    const filteredAppointments = applyAppointmentFilters(appointments as ReportingAppointment[], filters);
    const stylistNames = getAvailableStylistNames(
      reportingStaffMembers,
      filteredAppointments as ReportingAppointment[],
      includeAllRoles
    );

  const leaderboard = stylistNames
    .map((name) => stylistMetricsFromAppointments(name, filteredAppointments as ReportingAppointment[], filters))
    .map((entry) => ({
      ...entry,
      guestsSeen: entry.appointmentsCount
    }))
    .filter(hasMeaningfulStylistMetrics)
    .sort((a, b) => {
      const primary = compareSortValues(
        getSortValue(a as unknown as Record<string, string | number>, sortKey),
        getSortValue(b as unknown as Record<string, string | number>, sortKey),
        sortDirection
      );
      if (primary !== 0) return primary;
      return a.name.localeCompare(b.name);
    });

  const bridesSeen = filteredAppointments.filter((appointment) =>
    isBridesSeenType(appointment.appointmentTypeLabel)
  ).length;
  const bridesSold = leaderboard.reduce((sum, row) => sum + row.bridesSold, 0);
  const closeRateSeen = leaderboard.reduce((sum, row) => sum + row.closeRateSeenCount, 0);
  const topCloser = leaderboard.reduce<(typeof leaderboard)[number] | null>(
    (best, row) => {
      if (!row.bridesSeen) return best;
      if (!best) return row;
      if (row.closeRate !== best.closeRate) {
        return row.closeRate > best.closeRate ? row : best;
      }
      if (row.bridesSold !== best.bridesSold) {
        return row.bridesSold > best.bridesSold ? row : best;
      }
      return row.name.localeCompare(best.name) < 0 ? row : best;
    },
    null
  );
  const topSeller = leaderboard.reduce<(typeof leaderboard)[number] | null>(
    (best, row) => {
      if (!best) return row;
      if (row.bridesSold !== best.bridesSold) {
        return row.bridesSold > best.bridesSold ? row : best;
      }
      if (row.bridesSeen !== best.bridesSeen) {
        return row.bridesSeen > best.bridesSeen ? row : best;
      }
      return row.name.localeCompare(best.name) < 0 ? row : best;
    },
    null
  );
  const topAddOn = leaderboard.reduce<(typeof leaderboard)[number] | null>(
    (best, row) => {
      if (!row.appointmentsCount) return best;
      if (!best) return row;
      if (row.addOnRate !== best.addOnRate) {
        return row.addOnRate > best.addOnRate ? row : best;
      }
      if (row.appointmentsCount !== best.appointmentsCount) {
        return row.appointmentsCount > best.appointmentsCount ? row : best;
      }
      return row.name.localeCompare(best.name) < 0 ? row : best;
    },
    null
  );
  const unassignedAppointmentsCount = filteredAppointments.filter(
    (appointment) => !appointment.assignedStaffMember
  ).length;
  const storeCloseRate = getCloseRateValue(closeRateSeen, bridesSold);
  const insights = [
    topCloser
      ? `${topCloser.name} has the strongest close rate at ${formatPercent(topCloser.closeRate)} in this reporting window.`
      : "No stylist activity is available for the current filters.",
    topSeller
      ? `${topSeller.name} leads bridal sales with ${topSeller.bridesSold} brides sold.`
      : `${bridesSold} bridal sales are contributing to close rate in this reporting window.`,
    topAddOn
      ? `${topAddOn.name} is leading add-on performance at ${formatPercent(topAddOn.addOnRate)}.`
      : `${bridesSeen} bridal appointments count toward Brides Seen under the current rules.`,
    unassignedAppointmentsCount
      ? `${unassignedAppointmentsCount} appointment${unassignedAppointmentsCount === 1 ? "" : "s"} in this window are still unassigned, so they are excluded from stylist leaderboard results.`
      : leaderboard.length
        ? `Store close rate is ${formatPercent(storeCloseRate)} for this reporting window.`
        : `${filteredAppointments.length} total guests are included in this reporting window.`
  ];

  const bridalAppointments = filteredAppointments.filter((appointment) =>
    isBridesSeenType(appointment.appointmentTypeLabel)
  );
  const reasonTallies = countByLabel(filteredAppointments, (appointment) => appointment.reasonDidNotBuyLabel);
  const bridalPriceBreakdown = buildBreakdownRows(
    filteredAppointments,
    filters,
    countByLabel(bridalAppointments, (appointment) => appointment.pricePointLabel)
      .sort(
        (a, b) =>
          getPricePointSortValue(a.label) - getPricePointSortValue(b.label) ||
          a.label.localeCompare(b.label)
      )
      .map((entry) => ({
        label: entry.label,
        matcher: (appointment: ReportingAppointment) => appointment.pricePointLabel === entry.label
      }))
  );
  const bridalSizeBreakdown = buildBreakdownRows(
    filteredAppointments,
    filters,
    countByLabel(bridalAppointments, (appointment) => appointment.sizeLabel)
      .sort((a, b) => getSizeSortValue(a.label) - getSizeSortValue(b.label) || a.label.localeCompare(b.label))
      .map((entry) => ({
        label: entry.label,
        matcher: (appointment: ReportingAppointment) => appointment.sizeLabel === entry.label
      }))
  );

    return {
      ...shell,
      filters,
      filterSummary: getFilterSummary(filters),
      filteredAppointmentsCount: filteredAppointments.length,
      unassignedAppointmentsCount,
      availableStylistCount: stylistNames.length,
      // Most labels ("New Bride", "Accessories", …) exist twice — once as a
      // scheduled type and once as a walk-in type. The filter matches on the
      // label, so a single entry already covers both; without this the dropdown
      // showed every one of them twice.
      appointmentTypeOptions: Array.from(
        new Set(
          shell.store.options
            .filter(
              (option) =>
                option.kind === StoreOptionKind.APPOINTMENT_TYPE || option.kind === StoreOptionKind.WALK_IN_TYPE
            )
            .map((option) => option.label)
        )
      ),
      pricePointOptions: shell.store.options
        .filter((option) => option.kind === StoreOptionKind.PRICE_POINT)
        .map((option) => option.label),
      staffView,
      leaderboardSort: {
        key: sortKey,
        direction: sortDirection
      },
      summaryCards: [
        { label: "Reporting Window", value: getFilterSummary(filters), compact: true },
        { label: "Guests Seen", value: String(filteredAppointments.length) },
        { label: "Brides Seen", value: String(bridesSeen) },
        { label: "Brides Sold", value: String(bridesSold) },
        { label: "Store Close Rate", value: formatPercent(storeCloseRate) }
      ],
      leaderboard,
      insights,
      leadSourceMix: uniqueGuestCounts(filteredAppointments, (appointment) => appointment.leadSourceLabel),
      bridalPriceMix: uniqueGuestCounts(bridalAppointments, (appointment) => appointment.pricePointLabel).sort(
        (a, b) =>
          getPricePointSortValue(a.label) - getPricePointSortValue(b.label) ||
          b.value - a.value ||
          a.label.localeCompare(b.label)
      ),
      bridalSizeMix: uniqueGuestCounts(bridalAppointments, (appointment) => appointment.sizeLabel).sort(
        (a, b) =>
          getSizeSortValue(a.label) - getSizeSortValue(b.label) ||
          b.value - a.value ||
          a.label.localeCompare(b.label)
      ),
      bridalPriceBreakdown,
      bridalSizeBreakdown,
      reasonTallies
    };
  });
}

function buildBreakdownRows(
  appointments: ReportingAppointment[],
  filters: ReturnType<typeof resolveReportingFilters>,
  categories: Array<{
    label: string;
    matcher: (appointment: ReportingAppointment) => boolean;
  }>
) {
  const isNewOrWalkIn = (appointment: ReportingAppointment) =>
    appointment.appointmentTypeLabel === "New Bride" ||
    (appointment.visitType === "WALK_IN" && isBridesSeenType(appointment.appointmentTypeLabel));

  const isScheduledComeback = (appointment: ReportingAppointment) =>
    (appointment.appointmentTypeLabel === "Comeback Bride" ||
      appointment.appointmentTypeLabel === "Comeback Bride - Same Day") &&
    appointment.visitType === "APPOINTMENT";

  return categories
    .map((category) => {
      const matching = appointments.filter(category.matcher);

      const newBridesSeen = filters.appointmentType === "Comeback Bride"
        ? 0
        : matching.filter(isNewOrWalkIn).length;

      const comebackBridesSeen = matching.filter(
        filters.appointmentType === "Comeback Bride"
          ? (appointment) => appointment.appointmentTypeLabel === "Comeback Bride"
          : isScheduledComeback
      ).length;

      const bridesSeen = newBridesSeen + comebackBridesSeen;

      const bridesSold = matching.filter((appointment) => {
        if (filters.appointmentType === "Comeback Bride") {
          return (
            (appointment.appointmentTypeLabel === "Comeback Bride" ||
              appointment.appointmentTypeLabel === "Comeback Bride - Same Day") &&
            appointment.purchased === true
          );
        }

        return (
          (appointment.appointmentTypeLabel === "New Bride" ||
            appointment.appointmentTypeLabel === "Comeback Bride" ||
            appointment.appointmentTypeLabel === "Comeback Bride - Same Day") &&
          appointment.purchased === true
        );
      }).length;

      return {
        label: category.label,
        newBridesSeen,
        comebackBridesSeen,
        bridesSeen,
        bridesSold,
        closeRate: getCloseRateValue(bridesSeen, bridesSold)
      };
    })
    .filter((row) => row.bridesSeen || row.bridesSold);
}

export async function getStylistsData(
  storeSlug: string,
  searchParams?: Record<string, string | string[] | undefined>,
  timezone = "UTC"
) {
  return runTimed(`getStylistsData:${storeSlug}`, async () => {
    const analytics = await getAnalyticsData(storeSlug, searchParams);
    if (!analytics) return null;

  const populatedLeaderboard = analytics.leaderboard.filter((entry) => entry.appointmentsCount > 0);

  const selectedStylist =
    typeof searchParams?.stylist === "string"
      ? searchParams.stylist
      : "";

  const selectedMetrics = analytics.leaderboard.find((entry) => entry.name === selectedStylist) || null;
  const stylistAppointments = selectedMetrics?.appointments || [];
  const appointmentRows = stylistAppointments.map((appointment) => ({
    id: appointment.id,
    storeLabel:
      analytics.storeIds.length > 1
        ? analytics.sourceStores.find((entry) => entry.id === appointment.storeId)?.name || analytics.store.name
        : "",
    date: formatDate(appointment.appointmentDate),
    guestName: appointment.customer.fullName,
    appointmentType: appointment.appointmentTypeLabel,
    visitType: appointment.visitType === "WALK_IN" ? "Walk-in" : "Appointment",
    location: appointment.location?.name || "Unassigned",
    timeIn: formatTime(appointment.timeIn, timezone),
    timeOut: formatTime(appointment.timeOut, timezone),
    duration: formatDuration(appointment.timeIn, appointment.timeOut),
    purchased: appointment.purchased === null ? "Pending" : appointment.purchased ? "Yes" : "No",
    otherSale: appointment.otherPurchase === null ? "Pending" : appointment.otherPurchase ? "Yes" : "No",
    comment: appointment.comments || "—"
  }));

  const visitTypeBreakdown = buildBreakdownRows(stylistAppointments, analytics.filters, [
    {
      label: "New Bride",
      matcher: (appointment) => appointment.appointmentTypeLabel === "New Bride" && appointment.visitType === "APPOINTMENT"
    },
    {
      label: "Comeback Bride",
      matcher: (appointment) =>
        (appointment.appointmentTypeLabel === "Comeback Bride" ||
          appointment.appointmentTypeLabel === "Comeback Bride - Same Day") &&
        appointment.visitType === "APPOINTMENT"
    },
    {
      label: "Walk-in Bride",
      matcher: (appointment) =>
        appointment.visitType === "WALK_IN" &&
        (appointment.appointmentTypeLabel === "New Bride" ||
          appointment.appointmentTypeLabel === "Comeback Bride" ||
          appointment.appointmentTypeLabel === "Comeback Bride - Same Day")
    }
  ]);

  const priceBreakdown = buildBreakdownRows(
    stylistAppointments,
    analytics.filters,
    countByLabel(
      stylistAppointments.filter((appointment) => isBridesSeenType(appointment.appointmentTypeLabel)),
      (appointment) => appointment.pricePointLabel
    )
      .sort(
        (a, b) =>
          getPricePointSortValue(a.label) - getPricePointSortValue(b.label) || a.label.localeCompare(b.label)
      )
      .map((entry) => ({
        label: entry.label,
        matcher: (appointment: ReportingAppointment) => appointment.pricePointLabel === entry.label
      }))
  );

  const sizeBreakdown = buildBreakdownRows(
    stylistAppointments,
    analytics.filters,
    countByLabel(
      stylistAppointments.filter((appointment) => isBridesSeenType(appointment.appointmentTypeLabel)),
      (appointment) => appointment.sizeLabel
    )
      .sort((a, b) => getSizeSortValue(a.label) - getSizeSortValue(b.label) || a.label.localeCompare(b.label))
      .map((entry) => ({
        label: entry.label,
        matcher: (appointment: ReportingAppointment) => appointment.sizeLabel === entry.label
      }))
  );

    return {
      ...analytics,
      selectedStylist,
      selectedMetrics,
      hasStylistData: analytics.leaderboard.length > 0,
      detailSummaryCards: selectedMetrics
        ? [
            { label: "Reporting Window", value: analytics.filterSummary, compact: true },
            { label: "Total Appointments", value: String(selectedMetrics.appointmentsCount) },
            { label: "Bridal Close Rate", value: formatPercent(selectedMetrics.closeRate) },
            { label: "Average Duration", value: formatMinutes(selectedMetrics.averageDuration) }
          ]
        : [],
      visitTypeBreakdown,
      priceBreakdown,
      sizeBreakdown,
      detailReasonTallies: countByLabel(stylistAppointments, (appointment) => appointment.reasonDidNotBuyLabel),
      appointmentRows
    };
  });
}

export async function getSettingsData(storeSlug: string) {
  const shell = await getStoreShellData(storeSlug);
  if (!shell) return null;
  const accountStores = shell.sourceStores.map((store) => ({
    id: store.id,
    slug: store.slug,
    name: store.name
  }));
  const accountStoreIds = shell.isVirtualStore ? shell.storeIds : shell.sourceStores.map((store) => store.id);
  const users = await prisma.user.findMany({
    where: {
      OR: [
        {
          storeId: {
            in: accountStoreIds
          }
        },
        { role: "ADMIN" }
      ]
    },
    include: {
      store: {
        select: {
          name: true
        }
      },
      staffMember: {
        select: {
          fullName: true
        }
      }
    },
    orderBy: [{ isActive: "desc" }, { role: "asc" }, { fullName: "asc" }]
  });

  type OptionGroupItem = { id: string; label: string; roleLabel?: string };

  function staffRoleLabel(role: string): string {
    switch (role) {
      case "STYLIST": return "Stylist";
      case "SEAMSTRESS": return "Seamstress";
      case "FRONT_DESK": return "Front Desk";
      case "MANAGER": return "Manager";
      default: return role;
    }
  }

  const optionGroups: Array<{
    title: string;
    formKind: string;
    inputPlaceholder: string;
    items: OptionGroupItem[];
  }> = [
    {
      title: "Staff Members",
      formKind: "staff",
      inputPlaceholder: "Add staff name",
      items: shell.store.staffMembers.map((entry) => ({
        id: entry.id,
        label: entry.fullName,
        roleLabel: staffRoleLabel(entry.role)
      }))
    },
    {
      title: "Locations",
      formKind: "location",
      inputPlaceholder: "Add location",
      items: shell.store.locations.map((entry) => ({ id: entry.id, label: entry.name }))
    },
    {
      title: "Appointment Types",
      formKind: "option-appointment-type",
      inputPlaceholder: "Add appointment type",
      items: shell.store.options
        .filter((entry) => entry.kind === StoreOptionKind.APPOINTMENT_TYPE)
        .map((entry) => ({ id: entry.id, label: entry.label }))
    },
    {
      title: "Walk-In Types",
      formKind: "option-walk-in-type",
      inputPlaceholder: "Add walk-in type",
      items: shell.store.options
        .filter((entry) => entry.kind === StoreOptionKind.WALK_IN_TYPE)
        .map((entry) => ({ id: entry.id, label: entry.label }))
    },
    {
      title: "Heard From",
      formKind: "option-lead-source",
      inputPlaceholder: "Add heard-from option",
      items: shell.store.options
        .filter((entry) => entry.kind === StoreOptionKind.LEAD_SOURCE)
        .map((entry) => ({ id: entry.id, label: entry.label }))
    },
    {
      title: "Price Points",
      formKind: "option-price-point",
      inputPlaceholder: "Add price point",
      items: shell.store.options
        .filter((entry) => entry.kind === StoreOptionKind.PRICE_POINT)
        .map((entry) => ({ id: entry.id, label: entry.label }))
    },
    {
      title: "Sizes",
      formKind: "option-size",
      inputPlaceholder: "Add size",
      items: shell.store.options
        .filter((entry) => entry.kind === StoreOptionKind.SIZE)
        .map((entry) => ({ id: entry.id, label: entry.label }))
    },
    {
      title: "Reasons Did Not Buy",
      formKind: "option-reason-did-not-buy",
      inputPlaceholder: "Add reason did not buy",
      items: shell.store.options
        .filter((entry) => entry.kind === StoreOptionKind.REASON_DID_NOT_BUY)
        .map((entry) => ({ id: entry.id, label: entry.label }))
    }
  ];

  return {
    ...shell,
    isVirtualStore: shell.isVirtualStore,
    accountStores,
    users: users.map((user) => ({
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      storeName: user.store?.name || "All stores",
      stylistName: user.staffMember?.fullName || "",
      isActive: user.isActive
    })),
    optionGroups
  };
}

export async function getAdminViewData(searchParams?: Record<string, string | string[] | undefined>, timezone = "UTC") {
  return runTimed("getAdminViewData", async () => {
    const filters = resolveReportingFilters(searchParams);
    const dateRange = getDateRange(filters);
    const sortKey = typeof searchParams?.sortKey === "string" ? searchParams.sortKey : "closeRate";
    const sortDirection = normalizeSortDirection(
      typeof searchParams?.sortDirection === "string" ? searchParams.sortDirection : "desc"
    );
    const storeSortKey = typeof searchParams?.storeSortKey === "string" ? searchParams.storeSortKey : "storeLabel";
    const storeSortDirection = normalizeSortDirection(
      typeof searchParams?.storeSortDirection === "string" ? searchParams?.storeSortDirection : "asc"
    );
    const staffView = typeof searchParams?.staffView === "string" ? searchParams.staffView : "";
    const includeAllRoles = staffView === "all";
    const stores = await prisma.store.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
      include: {
        staffMembers: {
          where: includeAllRoles ? {} : { role: StaffRole.STYLIST },
          orderBy: { fullName: "asc" }
        },
        options: {
          where: { isActive: true },
          orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { label: "asc" }]
        }
      }
    });
    // The combined store is a view, not a row in the database, so it resolves to
    // its two real stores before anything is queried.
    const combinedSelected = filters.store === COMBINED_STORE_SLUG;
    const combinedSourceSlugs = COMBINED_SOURCE_SLUGS as readonly string[];
    const filteredStores = combinedSelected
      ? stores.filter((store) => combinedSourceSlugs.includes(store.slug))
      : filters.store
        ? stores.filter((store) => store.slug === filters.store)
        : stores;
    const filteredStoreIds = filteredStores.map((store) => store.id);

    const appointments = await prisma.appointment.findMany({
      where: {
        storeId: {
          in: filteredStoreIds
        },
        deletedAt: null,
        appointmentDate: {
          gte: dateRange.start,
          lte: dateRange.end
        }
      },
      select: reportingAppointmentSelect,
      orderBy: [{ appointmentDate: "desc" }, { timeIn: "desc" }]
    });

    const appointmentsByStore = appointments.reduce((acc, appointment) => {
      const bucket = acc.get(appointment.storeId);
      if (bucket) {
        bucket.push(appointment as ReportingAppointment);
      } else {
        acc.set(appointment.storeId, [appointment as ReportingAppointment]);
      }
      return acc;
    }, new Map<string, ReportingAppointment[]>());

    /**
     * Stores as the business actually reads them.
     *
     * Galleria and Curve trade as one location with two sets of books, so they
     * are reported here as a single store rather than as two. Keeping them apart
     * duplicated anyone who works both sides — a stylist on both rotas appeared
     * twice in a leaderboard whose whole job is to rank people once.
     *
     * Merging at this level, instead of appending a roll-up row beside the two
     * originals, is also what makes the totals safe: every appointment belongs to
     * exactly one group, so nothing can be counted twice by construction rather
     * than by remembering to exclude a row.
     */
    type StoreGroup = {
      key: string;
      label: string;
      stores: typeof filteredStores;
    };

    const combinedMembers = filteredStores.filter((store) => combinedSourceSlugs.includes(store.slug));
    const standaloneStores = filteredStores.filter((store) => !combinedSourceSlugs.includes(store.slug));

    const storeGroups: StoreGroup[] = [
      ...standaloneStores.map((store) => ({ key: store.slug, label: store.name, stores: [store] })),
      // Drilling into Galleria on its own still shows Galleria, under its own
      // name — the pairing only applies when both sides are in view.
      ...(combinedMembers.length
        ? [
            {
              key: combinedMembers.length > 1 ? COMBINED_STORE_SLUG : combinedMembers[0].slug,
              label: combinedMembers.length > 1 ? COMBINED_STORE_NAME : combinedMembers[0].name,
              stores: combinedMembers
            }
          ]
        : [])
    ];

    const perStoreMetrics = storeGroups.map((group) => {
      // Appointments are pooled first and filtered second, so every rate below is
      // recomputed from the combined pool. Averaging the two stores' percentages
      // instead would let a quiet day count as much as a busy one.
      const appointments = group.stores.flatMap((store) => appointmentsByStore.get(store.id) || []);
      const groupStaff = Array.from(
        new Map(
          group.stores.flatMap((store) => store.staffMembers).map((member) => [member.fullName, member])
        ).values()
      );

      const filteredAppointments = applyAppointmentFilters(appointments as ReportingAppointment[], filters);
      const stylistRows = getAvailableStylistNames(
        groupStaff.map((member) => ({ fullName: member.fullName, role: member.role })),
        filteredAppointments as ReportingAppointment[],
        includeAllRoles
      )
        .map((name) => stylistMetricsFromAppointments(name, filteredAppointments as ReportingAppointment[], filters))
        .map((row) => ({ ...row, storeLabel: group.label, guestsSeen: row.appointmentsCount }))
        .filter(hasMeaningfulStylistMetrics);

      const bridesSeen = filteredAppointments.filter((appointment) =>
        isBridesSeenType(appointment.appointmentTypeLabel)
      ).length;
      const bridesSold = stylistRows.reduce((sum, row) => sum + row.bridesSold, 0);
      const closeRateSeen = stylistRows.reduce((sum, row) => sum + row.closeRateSeenCount, 0);
      const cbEligible = filteredAppointments.filter(
        (appointment) => appointment.appointmentTypeLabel === "New Bride" && appointment.purchased === false
      );
      const cbScheduled = cbEligible.filter(
        (appointment) => appointment.cbAppointmentScheduled || Boolean(appointment.cbAppointmentAt)
      );
      const addOnCount = filteredAppointments.filter((appointment) => appointment.otherPurchase === true).length;
      const durationPool = filteredAppointments.filter(
        (appointment) =>
          (appointment.appointmentTypeLabel === "New Bride" || appointment.appointmentTypeLabel === "Comeback Bride") &&
          Boolean(appointment.timeOut)
      );

      const durationMinutes = durationPool.reduce((sum, appointment) => {
        if (!appointment.timeOut) return sum;
        return sum + Math.max(Math.round((appointment.timeOut.getTime() - appointment.timeIn.getTime()) / 60000), 0);
      }, 0);

      return {
        storeId: group.key,
        storeLabel: group.label,
        appointments: filteredAppointments,
        stylistRows,
        guestsSeen: filteredAppointments.length,
        bridesSeen,
        bridesSold,
        // Exposed so the summary card can add up the same denominator the rows
        // use. bridesSeen is NOT that denominator — it includes comeback brides,
        // which count as seen but have never been part of close rate.
        closeRateSeen,
        closeRate: getCloseRateValue(closeRateSeen, bridesSold),
        cbRate: cbEligible.length ? cbScheduled.length / cbEligible.length : 0,
        addOnRate: filteredAppointments.length ? addOnCount / filteredAppointments.length : 0,
        averageDuration: durationPool.length ? Math.round(durationMinutes / durationPool.length) : 0,
        // Carried through so the summary card can pool them. Averaging the stores'
        // averages would weight a store with 40 appointments the same as one with
        // 400.
        durationMinutes,
        durationCount: durationPool.length
      };
    });

  const storeRows = perStoreMetrics.slice().sort((a, b) => {
    const primary = compareSortValues(
      getSortValue(a as unknown as Record<string, string | number>, storeSortKey),
      getSortValue(b as unknown as Record<string, string | number>, storeSortKey),
      storeSortDirection
    );
    if (primary !== 0) return primary;
    return a.storeLabel.localeCompare(b.storeLabel);
  });

  const leaderboard = perStoreMetrics
    .flatMap((metric) => metric.stylistRows)
    .filter(hasMeaningfulStylistMetrics)
    .sort((a, b) => {
      const primary = compareSortValues(
        getSortValue(a as unknown as Record<string, string | number>, sortKey),
        getSortValue(b as unknown as Record<string, string | number>, sortKey),
        sortDirection
      );
      if (primary !== 0) return primary;
      const secondary = a.storeLabel.localeCompare(b.storeLabel);
      if (secondary !== 0) return secondary;
      return a.name.localeCompare(b.name);
    });

  const combinedGuestsSeen = perStoreMetrics.reduce((sum, metric) => sum + metric.guestsSeen, 0);
  const combinedBridesSeen = perStoreMetrics.reduce((sum, metric) => sum + metric.bridesSeen, 0);
  const combinedBridesSold = perStoreMetrics.reduce((sum, metric) => sum + metric.bridesSold, 0);
  // The close-rate denominator, summed from the stores rather than taken from
  // combinedBridesSeen — see the note on closeRateSeen above.
  const combinedCloseRateSeen = perStoreMetrics.reduce((sum, metric) => sum + metric.closeRateSeen, 0);
  const combinedDurationMinutes = perStoreMetrics.reduce((sum, metric) => sum + metric.durationMinutes, 0);
  const combinedDurationCount = perStoreMetrics.reduce((sum, metric) => sum + metric.durationCount, 0);

    return {
      filters,
      filterSummary: getFilterSummary(filters),
      selectedStoreLabel: combinedSelected
        ? COMBINED_STORE_NAME
        : stores.find((store) => store.slug === filters.store)?.name || "",
      stores: storeRows,
      pricePointOptions: Array.from(
        new Set(
          filteredStores.flatMap((store) =>
            store.options
              .filter((option) => option.kind === StoreOptionKind.PRICE_POINT)
              .map((option) => option.label)
          )
        )
      ).sort((a, b) => a.localeCompare(b)),
      appointmentTypeOptions: Array.from(
        new Set(
          filteredStores.flatMap((store) =>
            store.options
              .filter(
                (option) =>
                  option.kind === StoreOptionKind.APPOINTMENT_TYPE || option.kind === StoreOptionKind.WALK_IN_TYPE
              )
              .map((option) => option.label)
          )
        )
      ).sort((a, b) => a.localeCompare(b)),
      // The combined view leads, because it is how Galleria and Curve are read by
      // default. The individual slugs stay available for drilling into one side.
      storeOptions: [
        ...(stores.filter((store) => combinedSourceSlugs.includes(store.slug)).length > 1
          ? [{ value: COMBINED_STORE_SLUG, label: COMBINED_STORE_NAME }]
          : []),
        ...stores.map((store) => ({ value: store.slug, label: store.name }))
      ],
      summaryCards: [
        { label: "Reporting Window", value: getFilterSummary(filters), compact: true },
        { label: "Guests Seen", value: String(combinedGuestsSeen) },
        { label: "Brides Seen", value: String(combinedBridesSeen) },
        { label: "Brides Sold", value: String(combinedBridesSold) },
        {
          label: "Combined Close Rate",
          value: formatPercent(getCloseRateValue(combinedCloseRateSeen, combinedBridesSold))
        },
        {
          label: "Average Duration",
          value: combinedDurationCount
            ? formatMinutes(Math.round(combinedDurationMinutes / combinedDurationCount))
            : "0m"
        }
      ],
      staffView,
      leaderboard,
      totalStoreRows: perStoreMetrics.length,
      leaderboardSort: {
        key: sortKey,
        direction: sortDirection
      },
      storeSort: {
        key: storeSortKey,
        direction: storeSortDirection
      }
    };
  });
}
