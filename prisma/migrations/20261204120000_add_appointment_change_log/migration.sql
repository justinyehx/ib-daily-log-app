-- Append-only audit log for the edits that can move someone's pay.
--
-- Scope is deliberately narrow: appointment type, visit type, assigned stylist,
-- and deletion of an entry. Location, wear date, heard-from, price point and size
-- are not recorded.

CREATE TYPE "ChangeLogField" AS ENUM ('APPOINTMENT_TYPE', 'VISIT_TYPE', 'ASSIGNED_STYLIST', 'ENTRY_DELETED');

CREATE TABLE "AppointmentChangeLog" (
    "id" TEXT NOT NULL,
    "appointmentId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "storeName" TEXT NOT NULL,
    "appointmentDate" DATE NOT NULL,
    "guestName" TEXT NOT NULL,
    "stylistName" TEXT,
    "field" "ChangeLogField" NOT NULL,
    "oldValue" TEXT,
    "newValue" TEXT,
    "actorUserId" TEXT,
    "actorName" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppointmentChangeLog_pkey" PRIMARY KEY ("id")
);

-- No foreign keys on purpose: an audit row that cascades away with the record it
-- describes is missing exactly when someone needs it. Everything is snapshotted.

CREATE INDEX "AppointmentChangeLog_storeId_changedAt_idx" ON "AppointmentChangeLog"("storeId", "changedAt");
CREATE INDEX "AppointmentChangeLog_appointmentId_changedAt_idx" ON "AppointmentChangeLog"("appointmentId", "changedAt");
CREATE INDEX "AppointmentChangeLog_changedAt_idx" ON "AppointmentChangeLog"("changedAt");

-- Immutability, enforced by the database rather than by application code.
-- The app has no edit or delete path for this table, but the point of an audit
-- log is that it holds even if someone gains the app's credentials and runs SQL
-- directly. Anything other than INSERT is rejected here.
CREATE OR REPLACE FUNCTION "appointment_change_log_is_append_only"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION
        'AppointmentChangeLog is append-only: % is not permitted on this table', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "appointment_change_log_no_update"
    BEFORE UPDATE ON "AppointmentChangeLog"
    FOR EACH ROW EXECUTE FUNCTION "appointment_change_log_is_append_only"();

CREATE TRIGGER "appointment_change_log_no_delete"
    BEFORE DELETE ON "AppointmentChangeLog"
    FOR EACH ROW EXECUTE FUNCTION "appointment_change_log_is_append_only"();

-- TRUNCATE bypasses row-level triggers, so it needs its own statement-level one.
CREATE TRIGGER "appointment_change_log_no_truncate"
    BEFORE TRUNCATE ON "AppointmentChangeLog"
    FOR EACH STATEMENT EXECUTE FUNCTION "appointment_change_log_is_append_only"();

-- Matches the other tables: Supabase exposes the public schema over PostgREST with
-- the anon key, so the table is locked down to server-side access only.
ALTER TABLE "AppointmentChangeLog" ENABLE ROW LEVEL SECURITY;
