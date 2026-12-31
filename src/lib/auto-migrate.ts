import { db } from "@/db";
import { sql } from "drizzle-orm";

/**
 * Additive auto-migration that runs on every server startup.
 *
 * Only executes CREATE TABLE IF NOT EXISTS and ADD COLUMN IF NOT EXISTS -
 * it can never drop, truncate or rewrite existing data. This means a
 * deployment to Render automatically creates the `notifications` and
 * `push_subscriptions` tables on Neon without needing Shell access.
 */
export async function applySchema(): Promise<void> {
  const statements = [
    // auth
    `CREATE TABLE IF NOT EXISTS "users" (
       "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
       "email" text NOT NULL,
       "password_hash" text,
       "created_at" timestamp with time zone DEFAULT now() NOT NULL,
       CONSTRAINT "users_email_unique" UNIQUE("email")
     )`,
    `CREATE TABLE IF NOT EXISTS "sessions" (
       "token" text PRIMARY KEY NOT NULL,
       "user_id" uuid NOT NULL,
       "expires_at" timestamp with time zone NOT NULL,
       "created_at" timestamp with time zone DEFAULT now() NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS "otps" (
       "email" text PRIMARY KEY NOT NULL,
       "code" text NOT NULL,
       "expires_at" timestamp with time zone NOT NULL,
       "attempts" integer NOT NULL DEFAULT 0,
       "created_at" timestamp with time zone NOT NULL DEFAULT now()
     )`,
    // notifications (in-app bell)
    `CREATE TABLE IF NOT EXISTS "notifications" (
       "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
       "user_id" uuid NOT NULL,
       "video_id" uuid,
       "kind" text NOT NULL,
       "fingerprint" text NOT NULL,
       "title" text NOT NULL,
       "detail" text,
       "body" text NOT NULL,
       "delivery" text NOT NULL DEFAULT 'sent',
       "read" boolean NOT NULL DEFAULT false,
       "created_at" timestamp with time zone NOT NULL DEFAULT now()
     )`,
    // push subscriptions (web push)
    `CREATE TABLE IF NOT EXISTS "push_subscriptions" (
       "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
       "user_id" uuid NOT NULL,
       "endpoint" text NOT NULL,
       "p256dh" text NOT NULL,
       "auth" text NOT NULL,
       "created_at" timestamp with time zone NOT NULL DEFAULT now()
     )`,
    // per-user columns on videos
    `ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "user_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL`,
    `ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "notify_state" text`,
    `ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "notified_at" timestamp with time zone`,
    // per-user columns on settings
    `ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "user_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL`,
  ];

  // Neon free tier suspends the compute instance when idle. The first
  // connection can fail while it spins back up, so retry with backoff.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    try {
      for (const statement of statements) {
        await db.execute(sql.raw(statement));
      }
      return; // all succeeded
    } catch {
      // Neon is waking up - retry
    }
  }
  // all attempts failed - log clearly so the operator knows
  console.error("[auto-migrate] all 3 attempts failed - Neon may be suspended");
}
