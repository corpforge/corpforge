import type { ImgHTMLAttributes } from "react";
import { cn } from "../lib/utils";

/** Rounded app-tile render of the CorpForge mark (crystal flame on brand night). */
export const CORPFORGE_ICON_SRC = "/brand/corpforge-icon.webp";

interface CorpforgeBrandProps {
  decorative?: boolean;
  title?: string;
  className?: string;
}

type CorpforgeMarkProps = CorpforgeBrandProps &
  Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt" | "title" | "className">;

/**
 * The CorpForge mark alone. The artwork carries its own night backdrop, so it
 * reads the same on light and dark surfaces. Size it with a size class
 * (`size-7`); it is always square.
 */
export function CorpforgeMark({ decorative = false, title = "CorpForge", className, ...rest }: CorpforgeMarkProps) {
  return (
    <img
      {...rest}
      src={CORPFORGE_ICON_SRC}
      alt={decorative ? "" : title}
      aria-hidden={decorative ? true : undefined}
      draggable={false}
      className={cn("aspect-square shrink-0 select-none object-contain", className)}
    />
  );
}

/**
 * Decorative mark for icon slots (`icon: CorpforgeIcon`) that already sit next
 * to a "CorpForge" label, so assistive tech does not announce the name twice.
 */
export function CorpforgeIcon({ className }: { className?: string }) {
  return <CorpforgeMark decorative className={className} />;
}

/**
 * The full CorpForge lockup — mark plus wordmark. "Corp" follows the theme
 * foreground and "Forge" carries the logo's magenta → violet → cyan glow.
 */
export function CorpforgeLockup({ decorative = false, title = "CorpForge", className }: CorpforgeBrandProps) {
  return (
    <span
      className={cn("inline-flex items-center gap-2.5", className)}
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
    >
      <CorpforgeMark decorative className="size-8" />
      <span aria-hidden="true" className="text-lg font-semibold tracking-tight text-foreground">
        Corp<span className="brand-gradient-text">Forge</span>
      </span>
    </span>
  );
}
