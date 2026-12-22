-- Performance indexes for employee search, outsite pending queue, leave date-overlap, and shift assignment lookups
CREATE INDEX IF NOT EXISTS "idx_users_designation_trgm" ON "users" USING gin ("designation" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_dept_name_trgm" ON "users" USING gin ("department_name" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_attendance_outsite_pending" ON "attendance_records" USING btree ("org_id", "date" DESC) WHERE status = 'remote' AND approval_status = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_leave_org_status_dates" ON "leave_requests" USING btree ("org_id", "status", "end_date", "start_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_shift_assignments_user_eff" ON "shift_assignments" USING btree ("user_id", "effective_from" DESC);
