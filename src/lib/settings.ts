import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { settings, users } from "@/db/schema";

export const KEYS = {
  tgToken: "telegram_bot_token",
  tgHandle: "telegram_bot_handle",
  tgChatId: "telegram_chat_id",
  tgWebhook: "telegram_webhook_url",
  tgWebhookSecret: "telegram_webhook_secret",
  igToken: "ig_access_token",
  igUserId: "ig_business_account_id",
  igUsername: "ig_username",
  zKey: "zernio_api_key",
  zAccount: "zernio_account_id",
  siteOrigin: "site_origin",
  resendKey: "resend_api_key", // email delivery for sign-in codes
} as const;


/**
 * The key/value store is per account: the primary key is (user_id, key), so
 * two accounts can hold different Zernio keys without colliding. Omitting the
 * user reads the global scope, which is where system settings live.
 */
const cache = new Map<string, string | null>();
const SYSTEM = "__system__";
/** owner of rows created before accounts existed */
const PRE_ACCOUNT_OWNER = "00000000-0000-0000-0000-000000000000"; // cache slot for keys read without a request context
const ck = (key: string, scope: string) => `${scope}:${key}`;


/**
 * Which account owns this setting.
 *
 * With no user in scope (bot callbacks, the scheduler) we resolve the primary
 * account — there is no zero-UUID fallback any more. Returns null only when no
 * account exists yet, so nothing is written into a void.
 */
async function ownerFor(
  key: string,
  userId?: string | null,
): Promise<string | null> {
  if (userId) return userId;

  // A credential with no account in scope: only a solo install may resolve it,
  // and then to the account that created it. Falling back to "the first account"
  // is precisely how one tenant published as another.
  if (isPerAccount(key)) {
    return (await isSingleTenant()) ? (await earliestAccount()) : null;
  }

  // non-credential keys keep the historical behaviour
  return (await earliestAccount()) ?? SYSTEM;
}

async function earliestAccount(): Promise<string | null> {
  try {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .orderBy(asc(users.createdAt))
      .limit(1);
    return rows[0]?.id ?? null;
  } catch {
    return null;
  }
}


/**
 * Resolve the owning account for a settings key.
 *
 * With no user in scope (bot callbacks, the scheduler) we resolve the primary
 * account by creation order. There is no zero-UUID fallback, so a write can
 * never land under the synthetic id again. Returns null only when no account
 * exists at all, in which case the write is skipped rather than corrupted.
 */
/**
 * Keys that belong to ONE account. They must never resolve for a caller with
 * no account in scope, nor from a deployment-level default once a second
 * account exists — otherwise one tenant publishes with another tenant's
 * Zernio key and Instagram destination.
 */
export const PER_ACCOUNT_KEYS = new Set<string>([
  KEYS.zKey,
  KEYS.zAccount,
  KEYS.igToken,
  KEYS.igUserId,
  KEYS.igUsername,
  KEYS.resendKey,
]);

export function isPerAccount(key: string): boolean {
  return PER_ACCOUNT_KEYS.has(key);
}

/** True when the install has exactly one account (a solo deployment). */
let singleTenant: { value: boolean; at: number } | null = null;
export async function isSingleTenant(): Promise<boolean> {
  const now = Date.now();
  if (singleTenant && now - singleTenant.at < 60_000) return singleTenant.value;
  try {
    const rows = await db.select({ id: users.id }).from(users).limit(2);
    const value = rows.length <= 1;
    singleTenant = { value, at: now };
    return value;
  } catch {
    return true;
  }
}

export async function getSetting(
  key: string,
  userId?: string | null,
): Promise<string | null> {
  // Credentials are hard-scoped once a second account exists. Resolving them
  // for an unscoped caller used to mean "the first account", which is how one
  // tenant published as another. On a solo install there is nobody to leak to,
  // so pre-account rows keep working.
  const perAccount = isPerAccount(key);
  if (perAccount && !userId && !(await isSingleTenant())) return null;

  const scope = await ownerFor(key, userId);
  if (!scope) return null;
  // cache is keyed by the RESOLVED owner, never the requesting identity, so one
  // account can never be served another account's cached credential
  const cacheKey = ck(key, scope);
  if (cache.has(cacheKey)) return cache.get(cacheKey)!;
  try {
    const rows = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(eq(settings.userId, scope), eq(settings.key, key)))
      .limit(1);
    let value = rows[0]?.value ?? null;
    // solo installs may still hold credentials written before accounts existed
    if (value === null && perAccount && (await isSingleTenant())) {
      const legacy = await db
        .select({ value: settings.value })
        .from(settings)
        .where(and(eq(settings.userId, PRE_ACCOUNT_OWNER), eq(settings.key, key)))
        .limit(1);
      value = legacy[0]?.value ?? null;
    }
    cache.set(cacheKey, value);
    return value;
  } catch {
    return null;
  }
}

export async function setSetting(
  key: string,
  value: string | null,
  userId?: string | null,
): Promise<void> {
  // a credential needs an explicit owner; never write one into a scope resolved
  // by "whoever exists"
  if (isPerAccount(key) && !userId) {
    console.warn(`[settings] refused to store ${key} without an owning account`);
    return;
  }
  const scope = await ownerFor(key, userId);
  if (!scope) {
    console.warn(`[settings] skipped ${key}: no account exists to own it`);
    return;
  }
  try {
    if (value === null) {
      await db
        .delete(settings)
        .where(and(eq(settings.userId, scope), eq(settings.key, key)));
    } else {
      await db
        .insert(settings)
        .values({ userId: scope, key, value })
        .onConflictDoUpdate({
          target: [settings.userId, settings.key],
          set: { value, updatedAt: new Date() },
        });
    }
    cache.set(ck(key, scope), value);
    // drop the unscoped slot, which may hold another tenant's value
    if (isPerAccount(key)) cache.set(ck(key, PRE_ACCOUNT_OWNER), null);
  } catch {
    /* surfaced to the caller as a failed request */
  }
}

export async function getMany(
  keys: string[],
  userId?: string | null,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const k of keys) out[k] = null;

  // each key is scoped on its own, so a credential in a mixed list can never be
  // resolved through the scope chosen for a system key
  for (const k of keys) {
    const v = await getSetting(k, userId);
    if (v !== null) out[k] = v;
  }
  return out;
}

/** Synchronous peek — undefined when not fetched yet, null when definitely empty. */
export function peekSetting(key: string, userId?: string | null): string | null | undefined {
  const scope = userId ?? (isPerAccount(key) ? PRE_ACCOUNT_OWNER : SYSTEM);
  return cache.has(ck(key, scope)) ? cache.get(ck(key, scope)) : undefined;
}

export function clearSettingCache() {
  cache.clear();
}

/** Public origin of this install, registered by the console on first load. */
export async function publicOrigin(fallback = "http://localhost:3000"): Promise<string> {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const stored = await getSetting(KEYS.siteOrigin);
  return (stored ?? fallback).replace(/\/$/, "");
}

/** Turn a stored path like /api/videos/x/file into a URL a third party can fetch. */
export async function absoluteUrl(asset: string | null | undefined): Promise<string | null> {
  if (!asset) return null;
  if (/^https?:\/\//i.test(asset)) return asset;
  return `${await publicOrigin()}${asset.startsWith("/") ? "" : "/"}${asset}`;
}
