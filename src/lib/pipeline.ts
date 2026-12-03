import { and, asc, eq, inArray, isNull, like, lt, lte, sql } from "drizzle-orm";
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
  notifyChat,
} from "./telegram";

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

/**
 * Notify the operator about an ACTUAL publishing outcome.
 *
 * Only ever called once a publish attempt has really finished (success or
 * failure) — never for scheduling, queueing or cleanup events.
 *
 * Dedupe is done in the database, not in memory, so it survives restarts and
 * survives the two independent tick sources (the console's /api/tick and the
 * server-side interval) running at the same time:
 *
 *   1. atomically claim the outcome for this row
 *   2. send
 *   3. if the send failed, release the claim so a later attempt can retry
 *
 * A row that is re-published clears its claim first (see beginAttempt), so a
 * genuine retry is announced again instead of being swallowed.
 */
export async function notifyPublishResult(
  id: string,
  kind: "success" | "failure",
  text: string,
): Promise<boolean> {
  try {
    const claimed = await db
      .update(videos)
      .set({ notifyState: kind, notifiedAt: new Date() })
      .where(and(eq(videos.id, id), isNull(videos.notifyState)))
      .returning({ id: videos.id });
    if (!claimed.length) return false; // already announced for this attempt

    const sent = await notifyChat(text);
    if (!sent) {
      // release so the next tick can retry rather than losing the message
      await db
        .update(videos)
        .set({ notifyState: null, notifiedAt: null })
        .where(and(eq(videos.id, id), eq(videos.notifyState, kind)));
    }
    return sent;
  } catch {
    return false; // a notification must never break publishing
  }
}

/** A new publish attempt starts: allow this outcome to be announced again. */
async function beginAttempt(id: string): Promise<void> {
  try {
    await db
      .update(videos)
      .set({ notifyState: null, notifiedAt: null })
      .where(eq(videos.id, id));
  } catch {
    /* non-critical */
  }
}

/** Publish one record and write the outcome back — never throws, never sticks. */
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

    // a new attempt: allow this outcome to be announced again
    await beginAttempt(v.id);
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
void notifyPublishResult(
          updated.id,
          "success",
          [
            result.simulated ? "📤 Test post" : "✅ Reel published",
            `"${updated.title}"`,
            result.simulated
              ? "Instagram is not linked, so nothing was sent to Instagram."
              : "Live on Instagram.",
            updated.igMediaId ? `id ${updated.igMediaId}` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        );
        return updated;
      }
      return v;
    }

    const [failed] = await db
      .update(videos)
      .set({
        status: "failed",
        error: result.error,
      })
      .where(eq(videos.id, v.id))
      .returning();
    const outcome = failed ?? { ...v, status: "failed", error: result.error };
    void notifyPublishResult(
      outcome.id,
      "failure",
      `❌ Reel failed to publish\n"${outcome.title}"\nReason: ${
        result.error ?? "unknown error"
      }`,
    );
    return outcome;
  } catch (e) {
    // a crash must never leave a clip stuck on "posting"
    const message = e instanceof Error ? e.message : "publish failed";
    try {
      const [failed] = await db
        .update(videos)
        .set({ status: "failed", error: message })
        .where(eq(videos.id, v.id))
        .returning();
      const outcome = failed ?? { ...v, status: "failed", error: message };
      void notifyPublishResult(
        outcome.id,
        "failure",
        `❌ Reel failed to publish\n"${outcome.title}"\nReason: ${message}`,
      );
      return outcome;
    } catch {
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
          .where(inArray(videos.status, ["published", "failed", "publishing", "reconciling"]))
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
  // Cleanup only, and deliberately silent: notifications are reserved for
  // actual publishing outcomes, not housekeeping or scheduling events.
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
    // Atomically move each in-flight row to a private state so two
    // concurrent ticks can never both resolve - and both announce - the same post.
    const inFlight = await db
      .update(videos)
      .set({ status: "reconciling" })
      .where(
        and(
          eq(videos.status, "publishing"),
          like(videos.igMediaId, "ZER-%"),
          isNull(videos.notifyState),
        )
      )
      .returning();
      for (const row of inFlight) {
        const res = await checkZernioPost(row.igMediaId!, row.userId);

        // Inconclusive (still transcoding, or a transient provider/network
        // error): hand the row back so a later tick retries it. Without this a
        // claimed row would sit in "reconciling" and never resolve.
        if (!res) {
          await db
            .update(videos)
            .set({ status: "publishing" })
            .where(eq(videos.id, row.id));
          continue;
        }

        if (res.ok) {
          await db
            .update(videos)
            .set({ status: "published", publishedAt: new Date(), error: null })
            .where(eq(videos.id, row.id));
          published += 1;
          void notifyPublishResult(
            row.id,
            "success",
            [
              "✅ Reel published",
              `"${row.title}"`,
              "Live on Instagram.",
              row.igMediaId ? `id ${row.igMediaId}` : null,
            ]
              .filter(Boolean)
              .join("\n"),
          );
        } else {
          const reason = res.error ?? "unknown error";
          await db
            .update(videos)
            .set({ status: "failed", error: reason })
            .where(eq(videos.id, row.id));
          void notifyPublishResult(
            row.id,
            "failure",
            `❌ Reel failed to publish\n"${row.title}"\nReason: ${reason}`,
          );
        }
      }

  return { due: due.length, published, pruned };
}
