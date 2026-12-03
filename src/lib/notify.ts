import { createHash } from "crypto";
import { db } from "@/db";
import { notifications } from "@/db/schema";
import { notifyChat } from "./telegram";
import { KEYS, getSetting } from "./settings";

/**
 * Publish-result notifications, deduplicated in the database.
 *
 * Only real publish OUTCOMES are notified — never scheduling, queueing or
 * cleanup. Dedup works by racing for a unique row: the first writer sends,
 * every later attempt with the same outcome key is a no-op. That covers two
 * scheduler ticks running concurrently, a browser tick racing the server
 * interval, and a publish that is also picked up later by the reconciler.
 */
type Kind = "published" | "failed";

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Stable identity of one outcome.
 *
 * A retry that fails with the SAME message reuses the key and stays silent;
 * a retry that gets a different result produces a new key and notifies again.
 * Success is keyed on the media id, so the same post can never be announced
 * twice from different code paths.
 */
function fingerprintFor(kind: Kind, outcome: {
  mediaId?: string | null;
  error?: string | null;
  simulated?: boolean;
}): string {
  // A simulated post has no real Instagram id — its id is a fresh timestamp
  // per attempt, so keying on it would notify on every retry. Use a stable key:
  // one notice per clip.
  if (kind === "published" && outcome.simulated) return "s:simulated";
  if (kind === "published") return `m:${outcome.mediaId ?? "unknown"}`;
  return `e:${hash((outcome.error ?? "unknown").trim().toLowerCase())}`;
}

/**
 * Send a publish-result notification at most once per outcome.
 *
 * Returns true only when this call owned the dedupe row and attempted a send.
 */
export async function notifyPublishResult(args: {
  videoId: string;
    userId: string | null;
  title: string;
  kind: Kind;
  mediaId?: string | null;
  error?: string | null;
  /** appended to the success body, e.g. a live Instagram URL */
  detail?: string | null;
  /** true when no Instagram key is linked and nothing really reached IG */
  simulated?: boolean;
}): Promise<boolean> {
  const { videoId, userId, title, kind, mediaId, error, detail, simulated } = args;
  const fingerprint = fingerprintFor(kind, { mediaId, error, simulated });

  let handle: string | null = null;
  try {
    handle = await getSetting(KEYS.igUsername, userId);
  } catch {
    /* the notification still works without a handle */
  }
  const to = handle ? "@" + handle.replace(/^@/, "") : "your account";
  const body =
    kind === "published"
      ? `✅ Reel published\n🎬 ${title}\n👤 Published to: ${to}${
          detail ? `\n${detail}` : ""
        }`
      : `❌ Reel failed to publish\n🎬 ${title}\n👤 ${to}\n⚠️ Reason: ${error || "Unknown error"}`;

  // Claim the row first. A conflict means this exact outcome was already
  // announced, so we skip without sending anything.
  let claimed: { id: string }[];
  try {
    claimed = await db
      .insert(notifications)
      .values({ userId: userId ?? "", videoId: videoId ?? null, kind, fingerprint, title, detail: detail ?? null, body, delivery: "sent" })
      .onConflictDoNothing({
        target: [notifications.videoId, notifications.kind, notifications.fingerprint],
      })
      .returning({ id: notifications.id });
  } catch {
    // A missing table (schema not pushed yet) must never break publishing.
    // Fall back to a best-effort send rather than losing the notification.
    await notifyChat(body);
    return true;
  }

  if (claimed.length === 0) return false; // already notified for this outcome
  await notifyChat(body);
  return true;
}
