CREATE TABLE IF NOT EXISTS "activity_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid REFERENCES "organizations"("id") ON DELETE cascade,
	"actor_id" uuid REFERENCES "users"("id") ON DELETE set null,
	"actor_email" text,
	"actor_role" text,
	"source" text DEFAULT 'api_call' NOT NULL,
	"sensitivity" text DEFAULT 'standard' NOT NULL,
	"module" text,
	"action" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"button_label" text,
	"page_path" text,
	"http_method" text,
	"status_code" integer,
	"duration_ms" integer,
	"ip_address" text,
	"user_agent" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_org_time" ON "activity_logs" USING btree ("org_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_org_sensitivity_time" ON "activity_logs" USING btree ("org_id","sensitivity","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_actor_time" ON "activity_logs" USING btree ("actor_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_source_time" ON "activity_logs" USING btree ("source","created_at");
