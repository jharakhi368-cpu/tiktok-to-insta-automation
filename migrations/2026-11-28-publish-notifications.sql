-- Publish notifications: dedupe state
-- Adds the columns notifyPublishResult() claims on, so an outcome is announced
-- exactly once per publish attempt even when the console's /api/tick and the
-- server-side interval run at the same time.
--
-- Additive only: no table is dropped, truncated or rewritten, and no existing
-- value is changed. Safe to run more than once.

ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "notify_state" text;
ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "notified_at" timestamp with time zone;

-- Rows left mid-flight by an earlier deploy resolve on the next scheduler tick.
-- "reconciling" is a status value, and "status" is plain text, so no constraint
-- change is needed to introduce it.
