import { PRODUCT_WORDMARK } from "@kinhin-relay/brand";
import { cn } from "@/lib/utils";

/** The runner-head mark and the product wordmark, as on the main site's header. */
export function Brand({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2.5 text-xl font-bold tracking-[-0.01em]",
        className,
      )}
    >
      <img src="/runner-head.svg" alt="" className="size-[26px] shrink-0" />
      {PRODUCT_WORDMARK}
    </span>
  );
}
