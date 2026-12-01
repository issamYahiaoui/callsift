"use client";

import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "../../lib/utils";

// Ink & Wash: the 60px pill is the signature button shape and every fill,
// border and ring is ink — there are no brand-coloured buttons. Primary ink
// deepens to pure black on hover; outline is the page ground + a 1px ink
// border filling #F7F8FA; ghost just fills #F7F8FA. Focus is an ink ring,
// never a coloured one. `destructive` is the one semantic fill, kept because
// the action is irreversible.
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-full text-sm font-medium whitespace-nowrap transition-colors duration-300 ease-[cubic-bezier(.4,0,.2,1)] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        destructive: "bg-destructive text-white hover:brightness-90",
        outline: "border border-ink bg-background text-ink hover:bg-accent",
        secondary: "bg-secondary text-secondary-foreground hover:bg-fill",
        ghost: "text-ink hover:bg-accent hover:text-accent-foreground",
        link: "text-ink underline-offset-4 hover:underline",
      },
      size: {
        default: "h-10 px-5 has-[>svg]:px-4",
        sm: "h-9 gap-1.5 px-4 has-[>svg]:px-3.5",
        lg: "h-12 px-7 has-[>svg]:px-6",
        icon: "size-10",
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
