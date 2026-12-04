import type { ChangeLogData } from "@/lib/change-log-data";

/**
 * Read-only record of the edits that can move someone's pay.
 *
 * A server component with no form, no action and no row controls — there is
 * deliberately nothing here to click. The table it reads from also rejects
 * UPDATE and DELETE at the database level, so this view cannot be made editable
 * by accident later.
 */
/** Roles are stored as ADMIN / MANAGER / USER; shown as Admin, Manager, User. */
function formatRole(role: string) {
  if (!role) return "Unknown";
  return role.charAt(0).toUpperCase() + role.slice(1).toLowerCase();
}

export function ChangeLogPanel({
  data,
  filterSummary,
  showStoreColumn
}: {
  data: ChangeLogData;
  filterSummary: string;
  showStoreColumn: boolean;
}) {
  const columnCount = showStoreColumn ? 7 : 6;

  return (
    <section className="panel compact-panel">
      <div className="panel-header">
        <div>
          <div className="eyebrow">Change Log</div>
          <h3 className="panel-title">Edits to appointment type, stylist and purchase</h3>
          <p className="panel-copy">
            Read-only and permanent. Shows changes made during {filterSummary} — the date is when
            the edit happened, so an edit made this week to an older appointment still appears here.
          </p>
        </div>
        <div className="panel-header-meta">
          <div className="summary-label">Changes</div>
          <div className="summary-value">{data.total}</div>
        </div>
      </div>

      <div className="table-wrap compact-table">
        <table className="data-table change-log-table">
          <thead>
            <tr>
              <th>Edited</th>
              {showStoreColumn ? <th>Store</th> : null}
              <th>Appt date</th>
              <th>Guest</th>
              <th>Assigned stylist</th>
              <th>Change made</th>
              <th>Changed by</th>
            </tr>
          </thead>
          <tbody>
            {data.unavailable ? (
              <tr>
                <td colSpan={columnCount}>
                  <div className="empty-state">{data.unavailable}</div>
                </td>
              </tr>
            ) : data.rows.length ? (
              data.rows.map((row) => (
                <tr className={row.isDeletion ? "change-log-deletion" : undefined} key={row.id}>
                  <td className="change-log-when">{row.changedAt}</td>
                  {showStoreColumn ? <td>{row.storeName}</td> : null}
                  <td>{row.appointmentDate}</td>
                  <td>{row.guestName}</td>
                  <td>{row.stylistName}</td>
                  <td className="change-log-change">{row.change}</td>
                  <td className="change-log-actor">
                    {row.actorName}
                    <span className="change-log-actor-role"> — {formatRole(row.actorRole)}</span>
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={columnCount}>
                  <div className="empty-state">
                    No tracked fields were changed in this window.
                  </div>
                </td>
              </tr>
            )}

            {data.truncated ? (
              <tr>
                <td colSpan={columnCount}>
                  <div className="compact-note">
                    Showing the {data.rows.length} most recent of {data.total} changes. Narrow the
                    reporting window above to see the rest.
                  </div>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <p className="settings-copy">
        Only the changes that affect pay are recorded: appointment type, visit type, assigned
        stylist, purchased, other sale, and deleting an entry. Location, wear date, heard-from,
        price point and size are not tracked, and neither is filling a blank field in for the first
        time — only altering or clearing something already recorded. Nobody — including an admin —
        can edit or remove a line once it is written.
      </p>
    </section>
  );
}
