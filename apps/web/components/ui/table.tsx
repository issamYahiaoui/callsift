"use client";

import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

// The shared data table (`table.data`): cells start and end 16px in, a sticky meta-grey
// header, hairline rows. Put it in a `Block` so it scrolls inside its frame, not the page;
// `relative` keeps screen-reader-only text inside that frame too.
export const Table = ({ className, ...props }: ComponentProps<"table">) => (
  <div data-slot="table-container" className="scroll relative">
    <table data-slot="table" className={cn("data", className)} {...props} />
  </div>
);
export const TableHeader = (props: ComponentProps<"thead">) => (
  <thead data-slot="table-header" {...props} />
);
export const TableBody = (props: ComponentProps<"tbody">) => (
  <tbody data-slot="table-body" {...props} />
);
export const TableRow = (props: ComponentProps<"tr">) => <tr data-slot="table-row" {...props} />;
export const TableHead = ({ className, ...props }: ComponentProps<"th">) => (
  <th
    data-slot="table-head"
    scope="col"
    className={cn("whitespace-nowrap", className)}
    {...props}
  />
);
export const TableCell = ({ className, ...props }: ComponentProps<"td">) => (
  <td
    data-slot="table-cell"
    className={cn("whitespace-nowrap align-middle", className)}
    {...props}
  />
);
