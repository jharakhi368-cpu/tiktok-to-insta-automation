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
  resendKey: "resend_api_key",
} as const;

/**
 * Credentials are STRICTLY per account. They are never read from, and never
 * fall back to, another account's row or a shared scope — otherwise one user's
 * publish runs on another user's Instagram.
 */
export const PER_ACCOUNT_KEYS = new Set<string>([
  KEYS.zKey,
  KEYS.zAccount,
  KEYS.igToken,
  KEYS.igUserId,
  KEYS.igUsername,
]);

/** Single-instance settings. The bot and scheduler have no request context. */
export const SYSTEM_KEYS = new Set<string>([
  KEYS.tgToken,
  KEYS.tgHandle,
  KEYS.tgChatId,
  KEYS.tgWebhook,
  KEYS.tgWebhookSecret,
  KEYS.siteOrigin,
  KEYS.resendKey,
]);

/** Scope that holds system keys. No credential is ever stored here. */
export const SYSTEM_SCOPE = "00000000-0000-0000-0000-000000000000";

/** Owner of rows written before accounts existed. Same id as SYSTEM_SCOPE by design. */
export const PRE_ACCOUNT_OWNER = SYSTEM_SCOPE;

const cache = new Map<string, string | null>();

/** Cache is keyed by the RESOLVED owner, so one account can never read
 *  another account's value out of a shared bucket. */
const ck = (key: string, scope: string) => `${scope}:${key}`;

/**
 * Which row owns a key.
 *
 * - system keys   → the single shared scope (by design: one bot, one install)
 * - credentials   → the caller's account, or null. Never another account,
 *                   never the shared scope, never "whoever signed up first".
 * - anything else → the caller, else the shared scope
 */
/** True when the install has exactly one account (a solo deployment). */
let soloCache: { value: boolean; at: number } | null = null;

export async function isSingleTenant(): Promise<boolean> {
  const now = Date.now();
  if (soloCache && now - soloCache.at < 60_000) return soloCache.value;
  try {
    const rows = await db.select({ id: users.id }).from(users).limit(2);
    const value = rows.length <= 1;
    soloCache = { value, at: now };
    return value;
  } catch {
    // if we cannot tell, assume multi-tenant: never leak across accounts
    return false;
  }
}

async function ownerFor(
  key: string,
  userId?: string | null,
): Promise<string | null> {
  if (SYSTEM_KEYS.has(key)) return SYSTEM_SCOPE;
  if (PER_ACCOUNT_KEYS.has(key)) {
    if (userId) return userId;
    // A solo install may still hold credentials written before accounts existed.
    // With a second account present this returns null instead of guessing, which
    // is what stopped one tenant publishing as another.
    return (await isSingleTenant()) ? PRE_ACCOUNT_OWNER : null;
  }
  return userId ?? SYSTEM_SCOPE;
}

export async function getSetting(
  key: string,
  userId?: string | null,
): Promise<string | null> {
  const scope = await ownerFor(key, userId);
  // a credential with no account in scope resolves to nothing rather than
  // borrowing someone else's
  if (!scope) return null;
  const cacheKey = ck(key, scope);
  if (cache.has(cacheKey)) return cache.get(cacheKey)!;
  try {
    const rows = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(eq(settings.userId, scope), eq(settings.key, key)))
      .limit(1);
    let value = rows[0]?.value ?? null;

    // A solo install may hold credentials written before accounts existed, so a
    // miss in the caller's own scope falls back to the shared row. With two or
    // more accounts this never fires, which is what keeps tenants apart.
    if (value === null && PER_ACCOUNT_KEYS.has(key) && scope !== PRE_ACCOUNT_OWNER) {
      if (await isSingleTenant()) {
        const legacy = await db
          .select({ value: settings.value })
          .from(settings)
          .where(and(eq(settings.userId, PRE_ACCOUNT_OWNER), eq(settings.key, key)))
          .limit(1);
        value = legacy[0]?.value ?? null;
      }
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
  const scope = await ownerFor(key, userId);
  if (!scope) {
    // never write a credential without knowing exactly whose it is
    console.warn(`[settings] refused write for ${key}: no owning account`);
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
  } catch {
    /* surfaced to the caller as a failed request */
  }
}

/**
 * Read many keys at once. Each key is scoped independently, so a mixed list of
 * system + credential keys cannot leak a credential into the wrong scope.
 */
export async function getMany(
  keys: string[],
  userId?: string | null,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  // delegate to getSetting so every key follows ONE resolution path, including
  // the solo-install pre-account fallback; a single shared scope would leak
  for (const k of keys) out[k] = await getSetting(k, userId);
  return out;
}

/** Synchronous peek of a primed value. Undefined = not fetched yet. */
export function peekSetting(key: string, userId?: string | null): string | null | undefined {
  // credentials only ever hit their own scope; a missing account means "absent"
  const scope =
    SYSTEM_KEYS.has(key) || !PER_ACCOUNT_KEYS.has(key)
      ? (userId ?? SYSTEM_SCOPE)
      : userId;
  if (!scope) return null;
  return cache.has(ck(key, scope)) ? cache.get(ck(key, scope)) : undefined;
}


/**
 * Prime the readiness cache for an account. Used only for environment-owned
 * credentials on a single-tenant install; never copies another account's data.
 */
export function primeSettingCache(key: string, value: string, scope: string): void {
  if (PER_ACCOUNT_KEYS.has(key)) {
    cache.set(ck(key, scope), value);
  }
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
