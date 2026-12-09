import { useId, type SVGProps } from "react";
import { cn } from "../lib/utils";

/**
 * Single-stroke line art of the CorpForge mark: a flame held by two crystal
 * shards. One continuous path so the "thinking" draw animation can sweep it;
 * `pathLength` normalizes the dash math in index.css to 100.
 */
export const CORPFORGE_FLAME_PATH =
  "M11 22 L3.5 15 L5.5 11.5 C4.6 8.2 5.8 5.6 8.5 3.5 C7.9 6.6 8.9 9 10.6 10.6 C9.6 6.6 11 3.6 14.2 1.5 C13.2 5.2 14.4 8 16 10 C16.4 8.2 17.3 6.6 18.8 5.2 C19.1 7.8 19.6 9.6 18.6 11.6 L20.5 15 L13 22";

type AnimatedCorpforgeIconProps = SVGProps<SVGSVGElement> & {
  /** `brand` strokes with the logo gradient; `current` follows text color. */
  tone?: "current" | "brand";
};

export function AnimatedCorpforgeIcon({ className, tone = "current", ...props }: AnimatedCorpforgeIconProps) {
  const gradientId = `corpforge-flame-${useId().replace(/:/g, "")}`;
  return (
    <svg
      viewBox="-1 -1 26 26"
      className={cn("corpforge-thinking-icon", className)}
      aria-hidden="true"
      {...props}
    >
      {tone === "brand" ? (
        <defs>
          <linearGradient id={gradientId} x1="0" y1="1" x2="1" y2="0">
            <stop offset="0%" style={{ stopColor: "var(--brand-cyan)" }} />
            <stop offset="55%" style={{ stopColor: "var(--brand-violet)" }} />
            <stop offset="100%" style={{ stopColor: "var(--brand-magenta)" }} />
          </linearGradient>
        </defs>
      ) : null}
      <path
        className="corpforge-thinking-icon-path"
        d={CORPFORGE_FLAME_PATH}
        pathLength={100}
        fill="none"
        stroke={tone === "brand" ? `url(#${gradientId})` : "currentColor"}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Full-page loading state: a large, centered flame drawn in the brand gradient. */
export function CorpforgeLoading({ className }: { className?: string }) {
  return (
    <div
      role="status"
      className={cn("flex min-h-dvh w-full items-center justify-center", className)}
    >
      <AnimatedCorpforgeIcon tone="brand" className="h-24 w-24 text-muted-foreground" />
      <span className="sr-only">Loading…</span>
    </div>
  );
}
