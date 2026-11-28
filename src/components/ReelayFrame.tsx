"use client";

/**
 * REELAY processing placeholder.
 *
 * Shown where a clip has no poster frame yet — during download, upload
 * handling or while a thumbnail is still unavailable. Purely decorative:
 * it never implies progress or completion, it simply marks the frame as
 * being worked on.
 */
export default function ReelayFrame({
  label = "Processing",
  compact = false,
}: {
  /** stage description from real backend state, if one exists */
  label?: string | null;
  /** smaller variant for list thumbnails */
  compact?: boolean;
}) {
  return (
    <div
      className={`reelay-frame flex w-full flex-col items-center justify-center gap-2 ${
        compact ? "py-3" : "py-8"
      }`}
    >
      {!compact && (
        <div
          aria-hidden="true"
          className="mb-1 h-px w-16 bg-gradient-to-r from-transparent via-champagne/40 to-transparent"
        />
      )}

      <span className={compact ? "reelay-mark text-[8px]" : "reelay-mark"}>
        REELAY
      </span>

      <div className={compact ? "relay-rail w-16" : "relay-rail w-28"} />

      {label ? (
        <span
          className={
            compact
              ? "px-1 text-center text-[10px] leading-tight text-muted"
              : "px-2 text-center text-[11.5px] leading-relaxed text-muted"
          }
        >
          {label}
        </span>
      ) : null}
    </div>
  );
}
