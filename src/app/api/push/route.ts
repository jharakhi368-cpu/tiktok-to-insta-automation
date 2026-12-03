import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { ensureVapidKeys, savePushSubscription, removePushSubscription } from "@/lib/push";

export const dynamic = "force-dynamic";

/** GET: expose the VAPID public key so the browser can subscribe. */
export async function GET() {
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
    const { publicKey } = await ensureVapidKeys();
    return NextResponse.json({ publicKey });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not get push config" },
      { status: 500 },
    );
  }
}

/** POST: store a push subscription. */
export async function POST(req: Request) {
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
    const body = (await req.json().catch(() => ({}))) as {
      endpoint?: string;
      keys?: { p256dh?: string; auth?: string };
    };
    if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
      return NextResponse.json({ error: "Incomplete subscription." }, { status: 400 });
    }
    await savePushSubscription(user.id, {
      endpoint: body.endpoint,
      keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not subscribe" },
      { status: 500 },
    );
  }
}

/** DELETE: remove a push subscription. */
export async function DELETE(req: Request) {
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
    const body = (await req.json().catch(() => ({}))) as { endpoint?: string };
    if (body.endpoint) await removePushSubscription(body.endpoint);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: true });
  }
}
