"use client";

import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

// Transparent rows separated by #F2F3F5 hairlines; the header is a DM Sans
// uppercase micro-label in the meta rung. Row hover fills #F7F8FA like the
// rest of the chrome.
export const Table = ({ className, ...props }: ComponentProps<"table">) => (
  <div data-slot="table-container" className="relative w-full overflow-x-auto">
    <table
      data-slot="table"
      className={cn("w-full caption-bottom text-sm", className)}
      {...props}
    />
  </div>
);
export const TableHeader = ({ className, ...props }: ComponentProps<"thead">) => (
  <thead
    data-slot="table-header"
    className={cn("[&_tr]:border-b [&_tr]:border-line-subtle", className)}
    {...props}
  />
);
export const TableBody = ({ className, ...props }: ComponentProps<"tbody">) => (
  <tbody
    data-slot="table-body"
    className={cn("[&_tr:last-child]:border-0", className)}
    {...props}
  />
);
export const TableRow = ({ className, ...props }: ComponentProps<"tr">) => (
  <tr
    data-slot="table-row"
    className={cn(
      "border-b border-line-subtle transition-colors duration-200 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-fill data-[state=selected]:bg-fill",
      className,
    )}
    {...props}
  />
);
export const TableHead = ({ className, ...props }: ComponentProps<"th">) => (
  <th
    data-slot="table-head"
    className={cn(
      "font-meta h-10 whitespace-nowrap px-3 text-left align-middle text-[11px] font-medium tracking-[0.05em] text-ink-meta uppercase",
      className,
    )}
    {...props}
  />
);
export const TableCell = ({ className, ...props }: ComponentProps<"td">) => (
  <td
    data-slot="table-cell"
    className={cn("whitespace-nowrap p-3 align-middle", className)}
    {...props}
  />
);
