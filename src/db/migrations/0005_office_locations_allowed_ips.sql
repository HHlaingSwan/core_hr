ALTER TABLE "office_locations" ADD COLUMN IF NOT EXISTS "allowed_ips" text[] DEFAULT '{}'::text[] NOT NULL;
