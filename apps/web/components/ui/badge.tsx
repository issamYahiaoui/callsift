"use client";

import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils";

// Status pills: a pill of the semantic colour at ~10% over the page, with the
// darkened rung of the same hue as the label. Neutral/in-flight states stay
// ink chrome — colour is admitted only where it carries meaning, and the word
// always rides alongside it.
const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1.5 rounded-full border border-transparent px-2.5 py-0.5 text-xs font-medium whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground",
        secondary: "bg-secondary text-secondary-foreground",
        outline: "border-line text-ink",
        good: "bg-good/10 text-good-foreground",
        warn: "bg-warn/10 text-warn-foreground",
        serious: "bg-serious/10 text-serious-foreground",
        crit: "bg-crit/10 text-crit-foreground",
        info: "bg-fill text-ink-secondary",
        muted: "bg-fill text-ink-meta",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;

export function Badge({
  className,
  variant = "default",
  ...props
}: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return (
    <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}
