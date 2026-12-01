CREATE TABLE "attendance_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid,
	"actor_id" uuid,
	"target_user_id" uuid,
	"action" text NOT NULL,
	"severity" text DEFAULT 'info' NOT NULL,
	"comment" text,
	"metadata" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "leave_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"leave_type" text NOT NULL,
	"annual_entitlement" numeric(5, 2) NOT NULL,
	"allow_half_day" boolean DEFAULT true NOT NULL,
	"medical_cert_threshold_days" integer DEFAULT 2 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "module_access_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid,
	"module_key" text NOT NULL,
	"mode" text DEFAULT 'gated' NOT NULL,
	"required_permissions" text[] DEFAULT '{}' NOT NULL,
	"match_mode" text DEFAULT 'any' NOT NULL,
	"fallback_roles" text[] DEFAULT '{}' NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"data" jsonb,
	"is_read" boolean DEFAULT false NOT NULL,
	"read_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"token" text NOT NULL,
	"platform" text DEFAULT 'android' NOT NULL,
	"device_name" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_used_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_devices_token_unique" UNIQUE("token")
);
--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "employment_type" SET DEFAULT 'Full-time';--> statement-breakpoint
ALTER TABLE "attendance_punches" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "attendance_records" ADD COLUMN "approval_status" text DEFAULT 'approved' NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance_records" ADD COLUMN "approved_by" uuid;--> statement-breakpoint
ALTER TABLE "attendance_records" ADD COLUMN "approved_at" timestamp;--> statement-breakpoint
ALTER TABLE "attendance_records" ADD COLUMN "approval_comment" text;--> statement-breakpoint
ALTER TABLE "shifts" ADD COLUMN "half_day_threshold_minutes" integer DEFAULT 120 NOT NULL;--> statement-breakpoint
ALTER TABLE "shifts" ADD COLUMN "working_days" text[] DEFAULT '{"mon","tue","wed","thu","fri"}' NOT NULL;--> statement-breakpoint
ALTER TABLE "shifts" ADD COLUMN "is_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "employment_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "probation_end_date" date;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "date_of_birth" date;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "gender" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "marital_status" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "personal_email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "current_address" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "emergency_contact_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "emergency_contact_relationship" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "emergency_contact_phone" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "bank_account_holder_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "allowance_breakdown" jsonb;--> statement-breakpoint
ALTER TABLE "public_holidays" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "attendance_audit_logs" ADD CONSTRAINT "attendance_audit_logs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_audit_logs" ADD CONSTRAINT "attendance_audit_logs_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_audit_logs" ADD CONSTRAINT "attendance_audit_logs_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_policies" ADD CONSTRAINT "leave_policies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "module_access_rules" ADD CONSTRAINT "module_access_rules_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_att_audit_org_time" ON "attendance_audit_logs" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_leave_policy_org_type" ON "leave_policies" USING btree ("org_id","leave_type");--> statement-breakpoint
CREATE INDEX "idx_module_access_org_key" ON "module_access_rules" USING btree ("org_id","module_key");--> statement-breakpoint
CREATE INDEX "idx_notifications_user_read" ON "notifications" USING btree ("user_id","is_read");--> statement-breakpoint
CREATE INDEX "idx_notifications_user_created" ON "notifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_notifications_org_cat" ON "notifications" USING btree ("org_id","category");--> statement-breakpoint
CREATE INDEX "idx_user_devices_user_active" ON "user_devices" USING btree ("user_id","is_active");--> statement-breakpoint
CREATE INDEX "idx_user_devices_org" ON "user_devices" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_user_devices_token" ON "user_devices" USING btree ("token");--> statement-breakpoint
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_holidays" ADD CONSTRAINT "public_holidays_branch_id_office_locations_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."office_locations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_announcement_reads_user_announcement" ON "announcement_reads" USING btree ("user_id","announcement_id");--> statement-breakpoint
CREATE INDEX "idx_announcements_org_status" ON "announcements" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "idx_announcements_published" ON "announcements" USING btree ("published_at");--> statement-breakpoint
CREATE INDEX "idx_claims_org_status" ON "expense_claims" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "idx_claims_user_date" ON "expense_claims" USING btree ("user_id","expense_date");--> statement-breakpoint
CREATE INDEX "idx_claims_org_date" ON "expense_claims" USING btree ("org_id","expense_date");--> statement-breakpoint
CREATE INDEX "idx_ot_org_status" ON "overtime_records" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "idx_ot_user_date" ON "overtime_records" USING btree ("user_id","date");--> statement-breakpoint
CREATE INDEX "idx_users_org_dept" ON "users" USING btree ("org_id","department_id");--> statement-breakpoint
CREATE INDEX "idx_users_org_active" ON "users" USING btree ("org_id","active");--> statement-breakpoint
CREATE INDEX "idx_users_name_trgm" ON "users" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "idx_users_email_trgm" ON "users" USING gin ("email" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "idx_users_code_trgm" ON "users" USING gin ("employee_code" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "idx_disc_records_org_user" ON "disciplinary_records" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_settlements_org_user" ON "final_settlements" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_settlements_status" ON "final_settlements" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_perf_reviews_org_user" ON "performance_reviews" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_perf_reviews_cycle" ON "performance_reviews" USING btree ("cycle");