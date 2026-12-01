"use client";

import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

// h44, 12px radius, 1px #E5E6EB. Focus turns the border ink and adds an ink
// hairline — there is no coloured focus ring anywhere in the system.
export function Input({ className, type, ...props }: ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-11 w-full min-w-0 rounded-lg border border-input bg-transparent px-3.5 py-1 text-base transition-colors duration-200 ease-[cubic-bezier(.4,0,.2,1)] outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-ink-meta disabled:pointer-events-none disabled:opacity-50 md:text-sm",
        "focus-visible:border-ink focus-visible:ring-1 focus-visible:ring-ink",
        className,
      )}
      {...props}
    />
  );
}
