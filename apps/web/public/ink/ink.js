// Behaviour for the blocks in ink.css: theme switch, copy, highlighting, JSON tree, data table.
// No dependencies. Pages read fully without it. In React, call ink.tokens and render the spans yourself.
(() => {
  const WORDS =
    "as async await break case class const continue def default elif else enum except export extends false False fn for from func function if impl import in interface let match mod mut new nil None not null or and package pass pub raise return self static struct switch this throw trait true True try type undefined use var while with yield";
  const STRING = String.raw`"(?:\\.|[^"\\\n])*"`;
  const QUOTE = String.raw`'(?:\\.|[^'\\\n])*'`;
  const HASH = String.raw`(?<note>(?<=^|\s)#[^\n]*)`;
  const SLASH = String.raw`(?<note>\/\/[^\n]*|\/\*[\s\S]*?\*\/)`;
  const REST = String.raw`(?<word>\b(?:${WORDS.split(" ").join("|")})\b)`;
  const GRAMMAR = {
    json: String.raw`(?<key>${STRING}(?=\s*:))|(?<text>${STRING})|(?<word>\b(?:true|false|null)\b)`,
    python: String.raw`(?<text>"""[\s\S]*?"""|${STRING}|${QUOTE})|${HASH}|${REST}`,
    ts: String.raw`(?<text>${STRING}|${QUOTE}|\`(?:\\[\s\S]|[^\`\\])*\`)|${SLASH}|${REST}`,
    go: String.raw`(?<text>${STRING}|\`[^\`]*\`)|${SLASH}|${REST}`,
    rust: String.raw`(?<text>${STRING})|${SLASH}|${REST}`,
    sh: String.raw`(?<text>${STRING}|${QUOTE})|${HASH}`,
    yaml: String.raw`(?<key>^[ \t-]*[\w.-]+(?=:))|(?<text>${STRING}|${QUOTE})|${HASH}`,
    diff: String.raw`(?<add>^\+[^\n]*)|(?<del>^-[^\n]*)`,
  };

  /** Split source text into [kind, text] pairs; kind is "" for plain text. Joined, the texts give the source back. */
  function tokens(source, lang) {
    if (!Object.hasOwn(GRAMMAR, lang)) return [["", source]];
    const out = [];
    let at = 0;
    for (const hit of source.matchAll(new RegExp(GRAMMAR[lang], "gm"))) {
      if (hit.index > at) out.push(["", source.slice(at, hit.index)]);
      out.push([Object.keys(hit.groups).find((kind) => hit.groups[kind] !== undefined), hit[0]]);
      at = hit.index + hit[0].length;
    }
    if (at < source.length) out.push(["", source.slice(at)]);
    return out;
  }

  /** Order two cells: numbers by value ("1,200 ms" is 1200), the rest by name, empty cells last. */
  function compare(a, b, down = false) {
    if (!a || !b) return a ? -1 : b ? 1 : 0;
    const number = (cell) => (/^[-+$€£]?[\d,]*\.?\d+(?:\s?[a-z%/]+)?$/i.test(cell) ? Number.parseFloat(cell.replace(/[^\d.-]/g, "")) : NaN);
    const gap = number(a) - number(b);
    const order = Number.isNaN(gap) ? a.localeCompare(b, undefined, { numeric: true }) : gap;
    return down ? -order : order;
  }

  if (typeof document === "undefined") {
    module.exports = { tokens, compare };
    return;
  }

  const make = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  };
  const root = document.documentElement;

  function theme(button) {
    const sync = () => button.setAttribute("aria-pressed", String(root.dataset.theme === "light"));
    button.textContent = "";
    button.setAttribute("aria-label", "Light theme");
    button.title = "Light theme";
    button.hidden = false;
    sync();
    button.addEventListener("click", () => {
      root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
      try {
        localStorage.theme = root.dataset.theme;
      } catch {
        // Storage is blocked: the choice lasts until the page closes.
      }
      sync();
      root.dispatchEvent(new Event("ink:theme"));
    });
  }

  function copy(block, text) {
    const button = make("button", "copy", "Copy");
    button.type = "button";
    button.setAttribute("aria-live", "polite");
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Blocked";
      }
      setTimeout(() => (button.textContent = "Copy"), 1600);
    });
    block.querySelector(".copy")?.remove();
    block.querySelector("figcaption")?.append(button);
  }

  /** Highlight a <code data-lang> and give its block a copy button. Call it again after changing the text. */
  function code(node) {
    const source = node.textContent;
    node.replaceChildren(...tokens(source, node.dataset.lang).map(([kind, text]) => (kind ? make("span", `t-${kind}`, text) : text)));
    const block = node.closest(".block");
    if (block) copy(block, source);
  }

  function branch(value, name, depth) {
    const label = name === undefined ? [] : [make("span", typeof name === "number" ? "meta" : "t-key", String(name)), ": "];
    if (value === null || typeof value !== "object") {
      return make("div", "", ...label, make("span", typeof value === "string" ? "t-text" : "", JSON.stringify(value)));
    }
    const list = Array.isArray(value);
    const entries = list ? [...value.entries()] : Object.entries(value);
    if (!entries.length) return make("div", "", ...label, list ? "[]" : "{}");
    const size = `${entries.length} ${list ? "item" : "key"}${entries.length === 1 ? "" : "s"}`;
    const fold = make("details", "", make("summary", "", ...label, make("span", "meta", list ? `[ ${size} ]` : `{ ${size} }`)));
    fold.open = depth < 2;
    // shortcut: every entry becomes a node at once; load them on first open if a page shows thousands.
    fold.append(make("ul", "", ...entries.map(([key, item]) => make("li", "", branch(item, key, depth + 1)))));
    return fold;
  }

  /** Show a value as a folding tree. A <pre class="json"> is read from its own text; invalid JSON stays as it is. */
  function json(node, value) {
    if (value === undefined) {
      try {
        value = JSON.parse(node.textContent);
      } catch {
        return;
      }
    }
    const tree = make("div", "tree", branch(value, undefined, 0));
    tree.tabIndex = 0;
    tree.setAttribute("role", "group");
    tree.setAttribute("aria-label", "JSON");
    const block = node.closest(".block");
    node.replaceWith(tree);
    if (block) copy(block, JSON.stringify(value, null, 2));
  }

  /** Sort by any header; data-filter="Filter rows" on the table adds a filter box to its block. */
  function table(node) {
    const body = node.tBodies[0];
    const heads = [...node.tHead.rows[0].cells];
    const cell = (row, i) => row.cells[i].dataset.value ?? row.cells[i].textContent.trim();
    heads.forEach((head, i) => {
      const button = make("button", "sort", ...head.childNodes);
      button.type = "button";
      head.append(button);
      button.addEventListener("click", () => {
        const down = head.getAttribute("aria-sort") === "ascending";
        for (const other of heads) other.removeAttribute("aria-sort");
        head.setAttribute("aria-sort", down ? "descending" : "ascending");
        body.append(...[...body.rows].sort((a, b) => compare(cell(a, i), cell(b, i), down)));
      });
    });
    const caption = node.closest(".block")?.querySelector("figcaption");
    if (!node.dataset.filter || !caption) return;
    const box = make("input", "filter");
    const count = make("span", "sr");
    box.type = "search";
    box.placeholder = node.dataset.filter;
    box.setAttribute("aria-label", node.dataset.filter);
    count.setAttribute("role", "status");
    box.addEventListener("input", () => {
      const wanted = box.value.trim().toLowerCase();
      for (const row of body.rows) row.hidden = !row.textContent.toLowerCase().includes(wanted);
      count.textContent = `${[...body.rows].filter((row) => !row.hidden).length} rows shown`;
    });
    caption.append(box, count);
  }

  window.ink = { tokens, compare, theme, code, json, table };
  document.querySelectorAll("button.theme").forEach(theme);
  document.querySelectorAll("code[data-lang]").forEach(code);
  document.querySelectorAll("pre.json").forEach((node) => json(node));
  document.querySelectorAll("table.data").forEach(table);
})();
