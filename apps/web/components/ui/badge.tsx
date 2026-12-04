"use client";

import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils";

// Status pills in black, white and grey. A state differs by shape (filled, dashed,
// inverted) and always carries its word and icon; never by hue.
const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1.5 rounded-full border border-transparent px-2.5 py-0.5 text-[12px] leading-[22px] font-medium whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground",
        secondary: "bg-secondary text-secondary-foreground",
        outline: "border-line-strong text-ink",
        good: "border-ink text-ink",
        warn: "border-dashed border-ink text-ink",
        serious: "border-ink bg-fill-2 text-ink",
        crit: "border-ink bg-ink text-on-ink",
        info: "bg-fill-2 text-ink-secondary",
        muted: "bg-fill-2 text-ink-secondary",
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
