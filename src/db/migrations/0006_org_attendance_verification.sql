ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "gps_check" boolean DEFAULT false NOT NULL;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "wifi_ip_check" boolean DEFAULT false NOT NULL;
