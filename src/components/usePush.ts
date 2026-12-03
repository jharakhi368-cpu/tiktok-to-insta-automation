"use client";

import { useEffect, useState } from "react";

const SW_PATH = "/sw.js";

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

/**
 * Registers the service worker and asks the user for push permission.
 * Returns "subscribed", "denied" or "unsupported".
 */
export function usePushSubscription() {
  const [status, setStatus] = useState<"loading" | "subscribed" | "denied" | "unsupported">(
    "loading",
  );

  useEffect(() => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setStatus("unsupported");
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        // register the service worker
        const reg = await navigator.serviceWorker.register(SW_PATH);

        // check if already subscribed
        const existing = await reg.pushManager.getSubscription();
        if (existing) {
          setStatus("subscribed");
          return;
        }

        // get the VAPID public key from the server
        const res = await fetch("/api/push", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { publicKey?: string };
        if (!data.publicKey || cancelled) return;

        // subscribe
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(data.publicKey),
        });

        // send the subscription to the server
        const raw = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
        await fetch("/api/push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(raw),
        });

        if (!cancelled) setStatus("subscribed");
      } catch {
        if (!cancelled) setStatus("denied");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return status;
}
