"use client";

import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export const Skeleton = ({ className, ...props }: ComponentProps<"div">) => (
  <div
    data-slot="skeleton"
    className={cn("motion-safe:animate-pulse rounded-lg bg-fill-2", className)}
    {...props}
  />
);
