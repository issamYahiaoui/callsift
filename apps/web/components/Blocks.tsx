"use client";

// The shared blocks (code, JSON tree, data table) with the same markup and classes as the
// stylesheet's own script produces, rendered by React so hydration and re-renders stay
// under React's control. Highlighting and sort order come from `window.ink`.
import { useState, useSyncExternalStore, type ReactNode, type ThHTMLAttributes } from "react";

const noop = () => () => {};
/** False during the static render and hydration, true after: tokens differ between the two. */
const useClient = () =>
  useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );

export function CopyButton({ text }: { text: string }) {
  const [label, setLabel] = useState("Copy");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel("Copied");
    } catch {
      setLabel("Blocked");
    }
    setTimeout(() => setLabel("Copy"), 1600);
  };
  return (
    <button type="button" className="copy" aria-live="polite" onClick={() => void copy()}>
      {label}
    </button>
  );
}

/** A titled block: the caption carries the title and, when there is something to copy, Copy. */
export function Block({
  title,
  copy,
  extra,
  children,
  className,
}: {
  title: ReactNode;
  copy?: string;
  extra?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <figure className={className ? `block ${className}` : "block"}>
      <figcaption>
        <span>{title}</span>
        {(copy !== undefined || extra) && (
          <span className="flex items-center">
            {extra}
            {copy !== undefined && <CopyButton text={copy} />}
          </span>
        )}
      </figcaption>
      {children}
    </figure>
  );
}

/** Highlighted source with a Copy button. `lang` is one the shared script knows, or "" for plain text. */
export function CodeBlock({
  title,
  source,
  lang,
}: {
  title: ReactNode;
  source: string;
  lang: string;
}) {
  const client = useClient();
  const parts: InkToken[] = (client && window.ink?.tokens(source, lang)) || [["", source]];
  return (
    <Block title={title} copy={source}>
      <pre>
        <code data-lang={lang || undefined}>
          {parts.map(([kind, text], i) =>
            kind ? (
              <span key={i} className={`t-${kind}`}>
                {text}
              </span>
            ) : (
              text
            ),
          )}
        </code>
      </pre>
    </Block>
  );
}

function size(count: number, list: boolean) {
  return `${count} ${list ? "item" : "key"}${count === 1 ? "" : "s"}`;
}

function Branch({ value, name, depth }: { value: unknown; name?: string | number; depth: number }) {
  const label =
    name === undefined ? null : (
      <>
        <span className={typeof name === "number" ? "meta" : "t-key"}>{String(name)}</span>
        {": "}
      </>
    );
  if (value === null || typeof value !== "object") {
    return (
      <div>
        {label}
        <span className={typeof value === "string" ? "t-text" : undefined}>
          {JSON.stringify(value) ?? String(value)}
        </span>
      </div>
    );
  }
  const list = Array.isArray(value);
  const entries: [string | number, unknown][] = list
    ? value.map((item, i) => [i, item] as [number, unknown])
    : Object.entries(value);
  if (!entries.length)
    return (
      <div>
        {label}
        {list ? "[]" : "{}"}
      </div>
    );
  return (
    <details open={depth < 2}>
      <summary>
        {label}
        <span className="meta">
          {list ? `[ ${size(entries.length, true)} ]` : `{ ${size(entries.length, false)} }`}
        </span>
      </summary>
      <ul>
        {entries.map(([key, item]) => (
          <li key={key}>
            <Branch value={item} name={key} depth={depth + 1} />
          </li>
        ))}
      </ul>
    </details>
  );
}

/** A value that is already JSON, as a folding tree with Copy. */
export function JsonBlock({ title, value }: { title: ReactNode; value: unknown }) {
  return (
    <Block title={title} copy={JSON.stringify(value, null, 2)}>
      <div className="tree" tabIndex={0} role="group" aria-label="JSON">
        <Branch value={value} depth={0} />
      </div>
    </Block>
  );
}

export type Sort = { column: number; down: boolean } | null;

/** Header-click sorting for a data table, ordered the way the shared script orders cells. */
export function useSort<T>(rows: T[], cell: (row: T, column: number) => string) {
  const [sort, setSort] = useState<Sort>(null);
  const client = useClient();
  const sorted =
    sort && client && window.ink
      ? [...rows].sort((a, b) =>
          window.ink!.compare(cell(a, sort.column), cell(b, sort.column), sort.down),
        )
      : rows;
  const head = (
    column: number,
  ): ThHTMLAttributes<HTMLTableCellElement> & { onSort: () => void } => ({
    "aria-sort": sort?.column === column ? (sort.down ? "descending" : "ascending") : undefined,
    onSort: () => setSort((s) => ({ column, down: s?.column === column && !s.down })),
  });
  return { sorted, head };
}

/** A sortable header cell: the label becomes a button, as the shared script does it. */
export function SortHead({
  children,
  onSort,
  className,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & { onSort: () => void }) {
  return (
    <th scope="col" className={className} {...props}>
      <button type="button" className="sort" onClick={onSort}>
        {children}
      </button>
    </th>
  );
}
