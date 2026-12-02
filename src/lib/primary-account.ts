import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";

/**
 * True when this account is the earliest-created one.
 *
 * Environment credentials (`ZERNIO_API_KEY`, `IG_ACCESS_TOKEN`, …) belong to
 * whoever configured the host. Honoring them only for the primary account keeps
 * a single-tenant install working while preventing a second account from
 * silently publishing to the host owner's Instagram.
 */
export async function isPrimaryAccount(userId: string): Promise<boolean> {
  try {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .orderBy(asc(users.createdAt))
      .limit(1);
    return rows[0]?.id === userId;
  } catch {
    return false;
  }
}
