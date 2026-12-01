import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

/** The message of a caught value: an Error's message, or the value stringified. */
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
