import { LOCKUP, PRODUCT_NAME } from "@kinhin-relay/brand";
import { cn } from "@/lib/utils";

/** The logo's ring, in the theme's brand blue (packages/brand/assets/mark.svg). */
export function BrandRing({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden className={cn("shrink-0 stroke-brand", className)}>
      <circle cx="32" cy="32" r="24" fill="none" strokeWidth="5" />
    </svg>
  );
}

/**
 * The product's lockup: the ring, then its name with the last words in a badge. It scales with the font size, so set
 * a text size on it to make it smaller or larger.
 */
export function Brand({ className }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label={PRODUCT_NAME}
      className={cn(
        "inline-flex items-center gap-[0.6em] text-[19px] leading-none font-bold tracking-[-0.03em]",
        className,
      )}
    >
      <BrandRing className="-my-[0.2em] size-[1.3em]" />
      {LOCKUP.word}
      {LOCKUP.badge && (
        <span className="ml-[0.1em] rounded-full border border-brand-edge bg-brand-soft px-[0.8em] py-[0.4em] font-mono text-[max(9.5px,0.58em)] leading-none font-medium tracking-[0.08em] text-brand-text">
          {LOCKUP.badge}
        </span>
      )}
    </span>
  );
}
