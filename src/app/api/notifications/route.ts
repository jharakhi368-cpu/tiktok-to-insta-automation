import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { notifications } from "@/db/schema";
import { currentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });

    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, user.id))
      .orderBy(desc(notifications.createdAt))
      .limit(30);

    return NextResponse.json({
      notifications: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        title: r.title,
        detail: r.detail,
        createdAt: r.createdAt.toISOString(),
        read: r.read,
      })),
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not load notifications" },
      { status: 500 },
    );
  }
}

export async function PATCH(req: Request) {
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
    const body = (await req.json().catch(() => ({}))) as { id?: string; all?: boolean };

    if (body.all) {
      await db
        .update(notifications)
        .set({ read: true })
        .where(eq(notifications.userId, user.id));
      return NextResponse.json({ ok: true });
    }
    if (body.id) {
      await db
        .update(notifications)
        .set({ read: true })
        .where(and(eq(notifications.id, body.id), eq(notifications.userId, user.id)));
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not update notifications" },
      { status: 500 },
    );
  }
}

export async function DELETE() {
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
    await db.delete(notifications).where(eq(notifications.userId, user.id));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not clear notifications" },
      { status: 500 },
    );
  }
}
