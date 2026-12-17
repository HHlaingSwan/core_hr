DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;
--> statement-breakpoint

-- Remove redundant / duplicate indexes
DROP INDEX IF EXISTS "idx_user_devices_token";
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_roles_org";
--> statement-breakpoint

-- Deduplicate role_permissions before adding unique index
DELETE FROM "role_permissions" a
USING "role_permissions" b
WHERE a.ctid < b.ctid
  AND a.role_id = b.role_id
  AND a.permission_code = b.permission_code;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_role_permissions_role_code" ON "role_permissions" USING btree ("role_id","permission_code");
--> statement-breakpoint

-- Missing foreign key & lookup indexes
CREATE INDEX IF NOT EXISTS "idx_shifts_org" ON "shifts" USING btree ("org_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_shift_assignments_user" ON "shift_assignments" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_shift_assignments_shift" ON "shift_assignments" USING btree ("shift_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_punches_branch" ON "attendance_punches" USING btree ("branch_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_attendance_branch" ON "attendance_records" USING btree ("branch_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_att_reg_record" ON "attendance_regularizations" USING btree ("attendance_record_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_att_reg_approver" ON "attendance_regularizations" USING btree ("approver_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_att_audit_actor" ON "attendance_audit_logs" USING btree ("actor_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_att_audit_target" ON "attendance_audit_logs" USING btree ("target_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_payruns_approved_by" ON "pay_runs" USING btree ("approved_by");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_payslips_user_paydate" ON "payslips" USING btree ("user_id","pay_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_payslips_pay_run" ON "payslips" USING btree ("pay_run_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_employee_loans_org" ON "employee_loans" USING btree ("org_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_holidays_branch" ON "public_holidays" USING btree ("branch_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_leave_audit_org" ON "leave_audit_logs" USING btree ("org_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_leave_audit_actor" ON "leave_audit_logs" USING btree ("actor_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_announcement_reads_announcement" ON "announcement_reads" USING btree ("announcement_id");
--> statement-breakpoint

-- Partial indexes for active/pending/unread subsets
CREATE INDEX IF NOT EXISTS "idx_att_reg_org_pending" ON "attendance_regularizations" USING btree ("org_id","created_at") WHERE status = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_leave_org_pending" ON "leave_requests" USING btree ("org_id","applied_on") WHERE status IN ('pending_manager', 'pending_hr');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_devices_user_active_partial" ON "user_devices" USING btree ("user_id") WHERE is_active = true;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_notifications_user_unread" ON "notifications" USING btree ("user_id","created_at") WHERE is_read = false;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_refresh_tokens_active" ON "refresh_tokens" USING btree ("user_id","expires_at") WHERE is_revoked = false;
