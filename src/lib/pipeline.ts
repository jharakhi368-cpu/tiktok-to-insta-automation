import { and, asc, eq, inArray, like, lt, lte, sql } from "drizzle-orm";
import { checkZernioPost } from "./zernio";
import { db } from "@/db";
import { videos, type Video } from "@/db/schema";
import { igReady, primeIg, publishToInstagram } from "./instagram";
import { absoluteUrl } from "./settings";
import { hasCover, hasMedia, ingestTikTokLink } from "./tiktok";
import {
  botConfigured,
  botHandle,
  botLastError,
  botPolling,
  ensureBotRunning,
} from "./telegram";
import { notifyPublishResult } from "./notify";
import { sendPushToUser } from "./push";

export { COVER_X } from "./ui";

/**
 * Kept so existing call sites still work — deliberately inserts nothing.
 * The app starts with an empty inbox; only real clips you add appear.
 */
export async function ensureSeed(): Promise<void> {
  return;
}

export async function listVideos(userId?: string | null): Promise<Video[]> {
  await ensureSeed();
  await ensureBotRunning();
  await primeIg(userId);
  // operator order: clips needing work first, armed clips by air time, posts last
  const rank = sql`case ${videos.status}
    when 'intake' then 0 when 'ready' then 1
    when 'scheduled' then 2 when 'publishing' then 2 else 3 end`;
  const query = db
    .select()
    .from(videos)
    .orderBy(rank, asc(videos.scheduledAt), asc(videos.createdAt));
  return userId ? await query.where(eq(videos.userId, userId)) : await query;
}

const STARTED_AT = Date.now();

export function envState(userId?: string | null) {
  void ensureBotRunning();
  void primeIg(userId);
  return {
    bot: botConfigured(),
    polling: botPolling(),
    botError: botLastError(),
    botHandle: botHandle(),
    instagram: igReady(userId),
    scheduler: Boolean((globalThis as { __reelayScheduler?: unknown }).__reelayScheduler),
    schedulerError: (globalThis as { __schedErr?: string | null }).__schedErr ?? null,
    uptimeMs: Date.now() - STARTED_AT,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export type EnvState = ReturnType<typeof envState>;

/** Publish one record and write the outcome back — never throws, never sticks. */

/** Fire both channels for a publish outcome: in-app bell, Telegram, Web Push. */
async function announcePublishResult(
  userId: string | null,
  title: string,
  kind: "published" | "failed",
  detail: string,
  mediaId?: string | null,
): Promise<void> {
  try {
    const { notifyPublishResult } = await import("./notify");
    await notifyPublishResult({
      videoId: "",
      userId,
      title,
      kind,
      mediaId: mediaId ?? null,
      error: kind === "failed" ? detail : null,
      detail: kind === "published" ? detail : null,
    });
  } catch {
    /* never break publishing over a notification */
  }
  try {
    await sendPushToUser(
      userId ?? "",
      `${kind === "published" ? "\u2705" : "\u274c"} REELAY \u2014 ${kind === "published" ? "Reel published" : "Reel failed"}`,
      kind === "published" ? `"${title}" is live on Instagram.` : `Failed: ${detail}`,
    );
  } catch {
    /* push is best-effort */
  }
}

export async function publishVideo(v: Video): Promise<Video> {
  // A clip with no owning account must never be published: credentials are
  // per account, and there is no safe default. Refuse loudly instead of
  // borrowing whoever linked a key first.
  const UNOWNED = "00000000-0000-0000-0000-000000000000";
  if (!v.userId || v.userId === UNOWNED) {
    const message =
      "This clip has no owner, so it cannot be published — add it while signed in.";
    try {
      const [blocked] = await db
        .update(videos)
        .set({ status: "failed", error: message })
        .where(eq(videos.id, v.id))
        .returning();
      return blocked ?? { ...v, status: "failed", error: message };
    } catch {
      return { ...v, status: "failed", error: message };
    }
  }

  try {
    // a redeploy wipes local files — re-fetch the video and cover if they're gone
    let current = v;
    let healed = false;
    if (v.sourceRef && /^https?:\/\/\S*tiktok\.com/i.test(v.sourceRef)) {
      // hasMedia/hasCover are async — `!hasMedia(x)` would negate a Promise
      // (always truthy) and silently never heal
      const missingVideo = Boolean(v.assetUrl) && !(await hasMedia(v.id));
      const missingCover = Boolean(v.coverImage) && !(await hasCover(v.id));
      if (missingVideo || missingCover) {
        // two goes: TikTok resolvers rate-limit back-to-back requests
        for (let attempt = 0; attempt < 2 && !healed; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 4000));
          try {
            const again = await ingestTikTokLink(v.id, v.sourceRef);
            const patch: Partial<typeof videos.$inferInsert> = {};
            if (missingVideo && again.assetUrl) patch.assetUrl = again.assetUrl;
            if (missingCover && again.thumb) patch.coverImage = again.thumb;
            if (Object.keys(patch).length) {
              const [fixed] = await db
                .update(videos)
                .set(patch)
                .where(eq(videos.id, v.id))
                .returning();
              if (fixed) current = fixed;
              healed = true;
            }
          } catch {
            /* try once more, then the publish step reports the real reason */
          }
        }
        // couldn't re-fetch — the clear failure below is written by loadBytes
      }
    }

    await db
      .update(videos)
      .set({ status: "publishing", error: null })
      .where(eq(videos.id, v.id));

    const result = await publishToInstagram({
      // a locally stored download must be an absolute URL for IG / Zernio
      videoUrl: await absoluteUrl(current.assetUrl),
      assetPath: current.assetUrl,
      coverPath: current.coverImage,
      userId: current.userId,
      caption: current.caption,
      shareToStory: current.shareToStory,
      firstComment: current.firstComment,
    });

    // Zernio accepted it but hasn't confirmed — don't claim it's posted
    if (result.ok && result.pending) {
      const [stuck] = await db
        .update(videos)
        .set({
          status: "publishing",
          igMediaId: result.mediaId,
          error: "Accepted by Zernio — waiting for confirmation",
        })
        .where(eq(videos.id, v.id))
        .returning();
      return stuck ?? v;
    }

    if (result.ok) {
      const [updated] = await db
        .update(videos)
        .set({
          status: "published",
          publishedAt: new Date(),
          igMediaId: result.mediaId,
          error: result.simulated ? "Test post — no Instagram key linked yet" : null,
          scheduledAt: v.scheduledAt ?? new Date(),
        })
        .where(eq(videos.id, v.id))
        .returning();

      if (updated) {
        // Keyed on the media id, so the reconciler announcing this same post
        // later cannot send a duplicate notification.
        void announcePublishResult(updated.userId, updated.title, "published", result.simulated ? "Test post" : "Live on Instagram", updated.igMediaId);
        return updated;
      }
      return v;
    }

    const [failedRow] = await db
      .update(videos)
      .set({
        status: "failed",
        error: result.error,
      })
      .where(eq(videos.id, v.id))
      .returning();
    const failedVideo = failedRow ?? { ...v, status: "failed", error: result.error };
    // Deduped on a hash of the reason, so an identical repeat (or the
    // reconciler seeing the same failure) does not notify twice.
    void announcePublishResult(
      failedVideo.userId,
      failedVideo.title,
      "failed",
      result.error,
    );
    return failedVideo;
  } catch (e) {
    // a crash must never leave a clip stuck on "posting"
    const message = e instanceof Error ? e.message : "publish failed";
    try {
      const [failedRow] = await db
        .update(videos)
        .set({ status: "failed", error: message })
        .where(eq(videos.id, v.id))
        .returning();
      const failedVideo = failedRow ?? { ...v, status: "failed", error: message };
      void announcePublishResult(failedVideo.userId, failedVideo.title, "failed", message);
      return failedVideo;
    } catch {
      // could not even record the failure; still notify the outcome
      void announcePublishResult(v.userId, v.title, "failed", message);
      return { ...v, status: "failed", error: message };
    }
  }
}

/**
 * Clear history (or everything) — used by the Posted page's
 * "Clear history" button and by the bot's matching button.
 */
export async function clearHistory(scope: "history" | "all" = "history"): Promise<number> {
  const removed =
    scope === "all"
      ? await db.delete(videos).returning({ id: videos.id })
      : await db
          .delete(videos)
          .where(inArray(videos.status, ["published", "failed", "publishing"]))
          .returning({ id: videos.id });
  return removed.length;
}

/** Scheduler tick: publish everything that is due and armed. */
/**
 * Rows created before any account existed — owned by nothing.
 */
const UNOWNED = "00000000-0000-0000-0000-000000000000";

/**
 * How long an unowned clip stays visible in the inbox. Your own clips are
 * never touched — only rows with no owning account are swept.
 */
export const RETENTION_MINUTES = 10;

/**
 * Drop unowned clips older than the retention window. These are the throwaway
 * entries that pile up from tests and stray links; anything belonging to an
 * account is left alone.
 *
 * Returns how many rows were removed.
 */
export async function pruneUnowned(): Promise<number> {
  const cutoff = new Date(Date.now() - RETENTION_MINUTES * 60_000);
  const removed = await db
    .delete(videos)
    .where(
      and(
        // unowned: no account to preserve
        eq(videos.userId, UNOWNED),
        // never touch something the operator scheduled or is publishing
        inArray(videos.status, ["intake", "ready", "failed"]),
        lt(videos.createdAt, cutoff),
      ),
    )
    .returning({ id: videos.id });
  return removed.length;
}

export async function runTick(): Promise<{
  due: number;
  published: number;
  pruned: number;
}> {
  await ensureSeed();
  await ensureBotRunning();
  await primeIg();

  // keep the inbox uncluttered — sweep unowned clips on every tick
  // Cleanup is deliberately NOT notified: notifications report publish results
  // only, so a routine sweep never shows up as an alert.
  const pruned = await pruneUnowned();

  const now = new Date();
  // atomic claim — the browser tick and the server interval must never both
  // pick up the same clip, or it would post twice
  const due = await db
    .update(videos)
    .set({ status: "publishing", error: null })
    .where(
      and(
        eq(videos.status, "scheduled"),
        eq(videos.publishMode, "auto"),
        lte(videos.scheduledAt, now),
      ),
    )
    .returning();

  let published = 0;
  for (const v of due) {
    const out = await publishVideo(v);
    if (out.status === "published") published += 1;
  }

  // finish anything Zernio is still working on, and surface real failures
  const inFlight = await db
    .select()
    .from(videos)
    .where(and(eq(videos.status, "publishing"), like(videos.igMediaId, "ZER-%")));

  for (const row of inFlight) {
      let res = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 3000));
        res = await checkZernioPost(row.igMediaId!, row.userId);
        if (res) break;
      }    if (!res) continue;

    // Guard the flip on the status we read. Without it two concurrent ticks
    // (the server interval and a browser /api/tick) can both resolve the same
    // row and notify it twice.
    const [flipped] = await db
      .update(videos)
      .set(
        res.ok
          ? { status: "published", publishedAt: new Date(), error: null }
          : { status: "failed", error: res.error },
      )
      .where(and(eq(videos.id, row.id), eq(videos.status, "publishing")))
      .returning({ id: videos.id });
    if (!flipped) continue; // another tick already resolved this one

    if (res.ok) published += 1;

    // Same dedupe keys publishVideo uses, so a post already announced directly
    // is never announced again here.
        if (res.ok) {
          void announcePublishResult(row.userId, row.title, "published", res.liveUrl ?? "Live on Instagram.", row.igMediaId);
        } else {
          void announcePublishResult(row.userId, row.title, "failed", res.error ?? "Unknown error");
        }
  }

  return { due: due.length, published, pruned };
}
