"use client";

import { cn } from "../../lib/utils";

export const Skeleton = ({ className, ...props }) => (
  <div
    data-slot="skeleton"
    className={cn("animate-pulse rounded-lg bg-fill-2", className)}
    {...props}
  />
);
