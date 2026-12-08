"use client";

import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

// The shared `.input`: 44px, 12px radius, a 3:1 hairline; focus turns it ink.
export function Input({ className, type, ...props }: ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-11 w-full min-w-0 rounded-lg border border-input bg-page px-3.5 py-1 text-base transition-colors duration-200 ease-[cubic-bezier(.4,0,.2,1)] outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-ink-meta disabled:pointer-events-none disabled:opacity-50 md:text-sm",
        "focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent",
        className,
      )}
      {...props}
    />
  );
}
