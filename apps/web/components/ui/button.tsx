"use client";

import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "../../lib/utils";

// Pill buttons in ink, as the shared stylesheet's `.btn`: 44px high, hairline
// outline variant, no shadows and no hue. `destructive` is the ink fill too; its
// label says what it does.
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-full text-[15px] font-medium whitespace-nowrap transition-colors duration-200 ease-[cubic-bezier(.4,0,.2,1)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        destructive: "bg-primary text-primary-foreground hover:bg-primary-hover",
        outline:
          "border border-line-strong bg-transparent text-ink hover:border-ink hover:bg-fill-2",
        secondary: "bg-secondary text-secondary-foreground hover:bg-fill",
        ghost: "text-ink hover:bg-accent hover:text-accent-foreground",
        link: "text-ink underline-offset-4 hover:underline",
      },
      size: {
        default: "h-11 px-[22px] has-[>svg]:px-5",
        sm: "h-11 gap-1.5 px-4 has-[>svg]:px-3.5",
        lg: "h-12 px-7 has-[>svg]:px-6",
        icon: "size-11",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}
