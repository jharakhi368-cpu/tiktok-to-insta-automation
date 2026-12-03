"use client";

import { useEffect, useState } from "react";
import { Bell } from "lucide-react";
import { usePushSubscription } from "./usePush";

type Notification = {
  id: string;
  kind: "published" | "failed";
  title: string;
  detail: string | null;
  createdAt: string;
  read: boolean;
};

export default function NotificationBell() {
  const [items, setItems] = useState<Notification[]>([]);
  const pushStatus = usePushSubscription();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = () => {
    fetch("/api/notifications", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.notifications) setItems(d.notifications);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  };

  useEffect(() => {
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, []);

  const unread = items.filter((n) => !n.read).length;
  const hasError = items.some((n) => !n.read && n.kind === "failed");

  const markRead = async (id: string) => {
    await fetch("/api/notifications", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => undefined);
    setItems((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
  };

  const markAllRead = async () => {
    await fetch("/api/notifications", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ all: true }),
    }).catch(() => undefined);
    setItems((prev) => prev.map((n) => ({ ...n, read: true })));
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label="Notifications"
        className="relative rounded-lg p-2 text-muted transition-colors hover:text-ink"
      >
        <Bell size={17} />
        {unread > 0 ? (
          <span
            className={`absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[9px] font-bold text-white ${
              hasError ? "bg-fault" : "bg-amber"
            }`}
          >
            {unread > 9 ? "9+" : unread}
          </span>
        ) : null}
      </button>

      {open ? (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="fixed right-2 top-14 z-50 w-[calc(100vw-16px)] max-w-[340px] rounded-2xl border border-line bg-panel shadow-[0_20px_50px_-16px_rgba(0,0,0,0.7)] sm:absolute sm:top-full sm:mt-2 sm:w-[340px]">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <span className="text-[13px] font-semibold">Notifications</span>
              {unread > 0 ? (
                <button
                  type="button"
                  onClick={markAllRead}
                  className="text-[12px] font-semibold text-muted transition-colors hover:text-amber"
                >
                  Mark all read
                </button>
              ) : null}
            </div>

            <div className="max-h-[380px] overflow-y-auto">
              {loading ? (
                <div className="px-4 py-6 text-center text-[13px] text-muted">Loading…</div>
              ) : items.length === 0 ? (
                <div className="px-4 py-8 text-center">
                  <div className="text-[13px] font-semibold text-muted">No notifications</div>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted/70">
                    You&apos;ll see a message here when a reel is published or fails.
                  </p>
                </div>
              ) : (
                items.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => markRead(n.id)}
                    className={`flex w-full gap-3 border-b border-line px-4 py-3 text-left transition-colors last:border-b-0 ${
                      n.read ? "opacity-60" : ""
                    } hover:bg-raise`}
                  >
                    <span
                      className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[12px] ${
                        n.kind === "published"
                          ? "bg-onair/15 text-onair"
                          : "bg-fault/15 text-fault"
                      }`}
                    >
                      {n.kind === "published" ? "\u2713" : "\u2717"}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13.5px] font-semibold leading-tight">
                        {n.title}
                      </span>
                      {n.detail ? (
                        <span className="mt-0.5 block text-[12px] leading-relaxed text-muted">
                          {n.detail}
                        </span>
                      ) : null}
                      {!n.read ? (
                        <span className="mt-1 inline-block h-1.5 w-1.5 rounded-full bg-amber" />
                      ) : null}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
