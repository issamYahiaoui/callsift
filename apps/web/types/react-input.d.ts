// `webkitdirectory` (the folder picker) is supported by every evergreen browser but is
// not in React's DOM typings; declare it so the attribute type-checks as written.
import "react";

declare module "react" {
  interface InputHTMLAttributes<T> extends HTMLAttributes<T> {
    webkitdirectory?: string;
  }
}
