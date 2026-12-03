import { generateVAPIDKeys, sendNotification } from "web-push";
import { db } from "@/db";
import { pushSubscriptions, settings } from "@/db/schema";
import { eq } from "drizzle-orm";
import { KEYS, setSetting, getSetting } from "./settings";

/**
 * Web Push notifications for publish results.
 *
 * Works on the Render Free plan - no Shell access, no paid upgrade.
 * VAPID keys are generated on first use and stored in the settings table.
 * The public key is exposed to the browser; the private key never leaves
 * the server.
 */

type PushSubscriptionRecord = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/** Ensure VAPID keys exist. Generated on first use, stored in settings. */
export async function ensureVapidKeys(): Promise<{
  publicKey: string;
  privateKey: string;
}> {
  let publicKey = await getSetting(KEYS.vapidPublicKey);
  let privateKey = await getSetting(KEYS.vapidPrivateKey);

  if (publicKey && privateKey) return { publicKey, privateKey };

  const pair = generateVAPIDKeys();
  publicKey = pair.publicKey;
  privateKey = pair.privateKey;
  await setSetting(KEYS.vapidPublicKey, publicKey);
  await setSetting(KEYS.vapidPrivateKey, privateKey);
  return { publicKey, privateKey };
}

export async function getVapidPublicKey(): Promise<string | null> {
  return getSetting(KEYS.vapidPublicKey);
}

/** Store a new push subscription for the given user. */
export async function savePushSubscription(
  userId: string,
  sub: PushSubscriptionRecord,
): Promise<void> {
  await ensureVapidKeys();

  // upsert: one subscription per endpoint (a browser re-subscribes on reload)
  const existing = await db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, sub.endpoint))
    .limit(1);

  if (existing.length) {
    await db
      .update(pushSubscriptions)
      .set({ p256dh: sub.keys.p256dh, auth: sub.keys.auth })
      .where(eq(pushSubscriptions.endpoint, sub.endpoint));
  } else {
    await db.insert(pushSubscriptions).values({
      userId,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
    });
  }
}

/** Remove a push subscription (browser unsubscribed or the push failed). */
export async function removePushSubscription(endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

/**
 * Send a Web Push notification to every subscription for the given user.
 *
 * Returns the number of subscriptions that were successfully delivered to.
 * Dead subscriptions (410 Gone) are removed from the database.
 */
export async function sendPushToUser(
  userId: string,
  title: string,
  body: string,
): Promise<number> {
  const subs = await db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId));
  if (!subs.length) return 0;

  const { privateKey, publicKey } = await ensureVapidKeys();
  const subject = process.env.PUBLIC_BASE_URL ?? "mailto:reelay@app.com";

  let sent = 0;
  const dead: string[] = [];

  for (const sub of subs) {
    try {
      await sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        JSON.stringify({ title, body }),
        {
          vapidDetails: { subject, publicKey, privateKey },
          TTL: 60 * 60 * 24, // 24 hours
        },
      );
      sent += 1;
    } catch (e) {
      const err = e as { statusCode?: number };
      if (err.statusCode === 404 || err.statusCode === 410) {
        dead.push(sub.endpoint);
      }
    }
  }

  for (const endpoint of dead) {
    await removePushSubscription(endpoint);
  }

  return sent;
}
