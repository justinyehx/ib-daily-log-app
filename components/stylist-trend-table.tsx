"use client";

import { useMemo, useState } from "react";

import type { StylistTrendData, TrendCell } from "@/lib/stylist-trend-data";

type SortKey = "totalSeen" | "overallCloseRate" | "stylist";

/**
 * Colour by how unlikely the gap is to be luck, not by raw percentage points.
 *
 * A fixed points-based scale needs a minimum brides-seen cut-off to stop a
 * 1-for-1 day glowing dark green, and any such cut-off greys out every day and
 * almost every week column. Reading the probability instead removes the need
 * for a cut-off: a thin cell can't reach a strong colour on its own, so small
 * samples self-limit and no cell has to be hidden.
 */
function cellColor(cell: TrendCell) {
  if (cell.chance === null || cell.deltaVsOwn === null) return "transparent";
  const above = cell.deltaVsOwn >= 0;
  if (cell.chance < 0.05) return above ? "#7FB46B" : "#C25E4A";
  if (cell.chance < 0.15) return above ? "#A8CC9A" : "#DFA08F";
  if (cell.chance < 0.3) return above ? "#D8E6D2" : "#F0D5CA";
  return "transparent";
}

function formatRate(rate: number | null) {
  return rate === null ? "—" : `${(rate * 100).toFixed(0)}%`;
}

function describeChance(chance: number) {
  if (chance >= 0.3) return "well within her normal swing";
  return `roughly 1-in-${Math.max(2, Math.round(1 / chance))} odds by chance`;
}

export function StylistTrendTable({ data }: { data: StylistTrendData }) {
  const [sortKey, setSortKey] = useState<SortKey>("totalSeen");
  const [onlyReliable, setOnlyReliable] = useState(false);

  const unit = data.windowLabel;
  const unitPlural = `${unit}s`;

  const rows = useMemo(() => {
    const sorted = [...data.rows].sort((a, b) => {
      if (sortKey === "stylist") return a.stylist.localeCompare(b.stylist);
      if (sortKey === "overallCloseRate") {
        return (b.overallCloseRate ?? -1) - (a.overallCloseRate ?? -1);
      }
      return b.totalSeen - a.totalSeen;
    });
    // Hiding thin rows keeps the table to stylists whose window means something.
    return onlyReliable
      ? sorted.filter((row) => row.totalSeen >= data.minWindowBrides)
      : sorted;
  }, [data.rows, data.minWindowBrides, sortKey, onlyReliable]);

  function cellContent(cell: TrendCell) {
    if (cell.seen === 0 && cell.sold === 0) {
      return <span className="trend-empty">·</span>;
    }
    return (
      <>
        <span className="trend-rate">{formatRate(cell.closeRate)}</span>
        <span className="trend-counts">
          {cell.sold}/{cell.seen}
        </span>
      </>
    );
  }

  function cellTitle(cell: TrendCell) {
    if (cell.seen === 0 && cell.sold === 0) return `No brides this ${unit}`;
    const counts = `${cell.sold} sold of ${cell.seen} seen`;
    if (cell.deltaVsOwn === null || cell.chance === null) {
      return `${counts} · not enough of her other ${unitPlural} to compare against`;
    }
    const sign = cell.deltaVsOwn >= 0 ? "+" : "";
    return `${counts} · ${sign}${cell.deltaVsOwn.toFixed(0)} pts vs her other ${unitPlural} · ${describeChance(
      cell.chance
    )}`;
  }

  return (
    <div className="trend-wrap">
      <div className="trend-controls">
        <label className="field trend-sort">
          <span className="field-label">Sort by</span>
          <select
            className="select"
            onChange={(event) => setSortKey(event.target.value as SortKey)}
            value={sortKey}
          >
            <option value="totalSeen">Brides seen (most first)</option>
            <option value="overallCloseRate">Close rate for the window</option>
            <option value="stylist">Name</option>
          </select>
        </label>

        <label className="trend-toggle">
          <input
            checked={onlyReliable}
            onChange={(event) => setOnlyReliable(event.target.checked)}
            type="checkbox"
          />
          <span>Only stylists with enough volume to judge</span>
        </label>
      </div>

      <div className="table-wrap compact-table">
        {/* The column count now varies with the window (5 weeks, 12 months, 31 days),
            so the table is sized from it rather than pinned to one fixed width. */}
        <table
          className="data-table trend-table"
          style={{ minWidth: `${190 + data.buckets.length * 80 + 95}px` }}
        >
          <thead>
            <tr>
              <th className="trend-name-col">Stylist</th>
              {/* Columns follow the reporting window above: a week shows days,
                  a month shows weeks, a year shows months. */}
              {data.buckets.map((bucket) => (
                <th key={bucket.key}>{bucket.label}</th>
              ))}
              <th className="trend-total-col">Window</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.stylist}>
                <td className="trend-name-col">
                  <strong>{row.stylist}</strong>
                  {/* Shown for every stylist, not just those working more than one
                      store — with 55 names across four locations, the store is
                      needed to tell people apart and to read the row in context. */}
                  {row.storeNames.length ? (
                    <div className="compact-note">{row.storeNames.join(" · ")}</div>
                  ) : null}
                </td>

                {row.cells.map((cell) => (
                  <td
                    className="trend-cell"
                    key={cell.key}
                    style={{ background: cellColor(cell) }}
                    title={cellTitle(cell)}
                  >
                    {cellContent(cell)}
                  </td>
                ))}

                <td className="trend-total-col">
                  <span className="trend-rate">{formatRate(row.overallCloseRate)}</span>
                  <span className="trend-counts">
                    {row.totalSold}/{row.totalSeen}
                  </span>
                </td>
              </tr>
            ))}

            {rows.length === 0 ? (
              <tr>
                <td colSpan={data.buckets.length + 2}>
                  <div className="empty-state">No stylist activity in this window.</div>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="trend-legend">
        <span>Below her average</span>
        <i className="trend-swatch" style={{ background: "#C25E4A" }} />
        <i className="trend-swatch" style={{ background: "#DFA08F" }} />
        <i className="trend-swatch" style={{ background: "#F0D5CA" }} />
        <i className="trend-swatch trend-swatch-neutral" />
        <i className="trend-swatch" style={{ background: "#D8E6D2" }} />
        <i className="trend-swatch" style={{ background: "#A8CC9A" }} />
        <i className="trend-swatch" style={{ background: "#7FB46B" }} />
        <span>Above her average</span>
      </div>

      <p className="settings-copy">
        Columns follow the reporting window above: a week gives a column per{" "}
        <strong>day</strong>, a month a column per <strong>week</strong>, a year a column per{" "}
        <strong>month</strong>. Each cell shows that {unit}&apos;s close rate with{" "}
        <strong>sold / seen</strong> beneath it, compared against the same stylist&apos;s other{" "}
        {unitPlural} — so it reads as &quot;a strong {unit} for her&quot; rather than a ranking
        against the team.
      </p>
      <p className="settings-copy">
        <strong>Every rate is shown — nothing is greyed out.</strong> Colour depth reflects how
        unlikely the gap is to be chance given how many brides the cell holds, so a thin{" "}
        {unit} tints only faintly however extreme its percentage, and a busy one colours strongly
        on a smaller gap. Hover any cell for the counts and the odds. The{" "}
        <strong>Window</strong> column on the right is still the figure to use in a conversation
        about performance.
      </p>
    </div>
  );
}
