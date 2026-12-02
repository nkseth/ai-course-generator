DO $$ BEGIN CREATE TYPE "jobstatus" AS ENUM('PENDING', 'PARSING_PDF', 'PLANNING', 'GENERATING', 'VALIDATING', 'PUBLISHING', 'COMPLETED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS "jobs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"status" "jobstatus" NOT NULL,
	"progress" text,
	"webhook_url" varchar(2048),
	"result" json,
	"error" text,
	"token_data" json,
	"access_token" text,
	"refresh_token" text,
	"destination_course_id" varchar(64),
	"idempotency_key" varchar(64),
	"job_type" varchar(20) DEFAULT 'course' NOT NULL,
	"credits_refunded_at" timestamp,
	"created_at" timestamp DEFAULT (now() AT TIME ZONE 'utc') NOT NULL,
	"updated_at" timestamp DEFAULT (now() AT TIME ZONE 'utc') NOT NULL
);
CREATE INDEX IF NOT EXISTS "ix_jobs_idempotency_key" ON "jobs" USING btree ("idempotency_key");
-- Python-era tables have no timestamp defaults; CREATE TABLE IF NOT EXISTS won't add them.
ALTER TABLE "jobs" ALTER "created_at" SET DEFAULT (now() AT TIME ZONE 'utc'), ALTER "updated_at" SET DEFAULT (now() AT TIME ZONE 'utc');
