import {
  boolean,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const VIDEO_STATUSES = [
  "intake",
  "ready",
  "scheduled",
  "publishing",
  "published",
  "failed",
] as const;

export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export const videos = pgTable("videos", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  thumb: text("thumb").notNull(),
  /** where the asset landed: telegram | manual | seed */
  origin: text("origin").notNull().default("telegram"),
  sourceRef: text("source_ref"),
  /** public URL of the video file (telegram file_url / hosted asset) */
  assetUrl: text("asset_url"),
  durationSec: integer("duration_sec").notNull().default(18),
  status: text("status").notNull().default("intake"),
  caption: text("caption").notNull().default(""),
  /** filmstrip frame index, 0..5 */
  coverFrame: integer("cover_frame").notNull().default(2),
  /** operator-uploaded custom cover, overrides the scrubbed frame */
  coverImage: text("cover_image"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  igMediaId: text("ig_media_id"),
  /** auto = the scheduler publishes it when due, manual = operator hits publish */
  publishMode: text("publish_mode").notNull().default("auto"),
  firstComment: boolean("first_comment").notNull().default(true),
  shareToStory: boolean("share_to_story").notNull().default(false),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  /**
   * owning account. Nullable on purpose: rows that predate the account (or
   * arrive without one, e.g. from the bot) stay unowned and are simply
   * invisible to every dashboard query — they are never reassigned or deleted.
   * Web inserts always set this explicitly to the signed-in user.
   */
  userId: uuid("user_id"),
});

/** key/value store — telegram bot token, handle, chat id, etc. */
export const settings = pgTable(
  "settings",
  {
    userId: uuid("user_id").notNull(),
    // no default — every write resolves a real account id
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.userId, t.key] }) }),
);

/** A login. Passwords are scrypt hashes, never plaintext. */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  /** optional: sign-in is email + one-time code, so no password is required */
  passwordHash: text("password_hash"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** A signed-in session; the cookie carries only this random token. */
export const sessions = pgTable("sessions", {
  token: text("token").primaryKey(),
  userId: uuid("user_id").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** A one-time sign-in code. Single active code per email, short-lived. */
export const otps = pgTable("otps", {
  email: text("email").primaryKey(),
  code: text("code").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type Otp = typeof otps.$inferSelect;

/**
 * A Web Push subscription for one browser on one device.
 * The endpoint is unique per subscription; keys are the encryption keys
 * needed to encrypt the payload for that specific browser.
 */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type PushSubscription = typeof pushSubscriptions.$inferSelect;

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;


/**
 * Delivery log for publish-result notifications.
 *
 * The unique (videoId, kind, fingerprint) key is what prevents duplicates:
 * concurrent scheduler ticks, a browser tick racing the server interval, or a
 * publish that is also reconciled later all resolve to the same key, and only
 * the first insert wins. Notification is sent only on a fresh insert.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** owning account - each user sees only their own notifications */
    userId: uuid("user_id").notNull(),
    videoId: uuid("video_id"),
    /** "published" | "failed" - only real publish outcomes are recorded */
    kind: text("kind").notNull(),
    /** stable identity of THIS outcome (media id, or a hash of the error) */
    fingerprint: text("fingerprint").notNull(),
    /** the reel title */
    title: text("title").notNull(),
    /** the detail line (live URL, failure reason, etc.) */
    detail: text("detail"),
    /** short display body used for the Telegram notification */
    body: text("body").notNull(),
    /** "sent" | "skipped" (no channel configured) */
    delivery: text("delivery").notNull().default("sent"),
    /** the operator has seen this notification */
    read: boolean("read").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    dedupe: uniqueIndex("notifications_dedupe_idx").on(t.videoId, t.kind, t.fingerprint),
  }),
);

export type Video = typeof videos.$inferSelect;
export type NewVideo = typeof videos.$inferInsert;
