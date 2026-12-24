/**
 * The part of the panel's script that shows Markdown. It only ever makes elements and puts text in
 * them, so nothing in an answer can become markup. Images are not loaded, and only links to the
 * dashboard's own pages can be clicked: mail subjects reach the model, and an answer must not be
 * a way for a stranger to have the owner open an address or to send data to one.
 *
 * It needs el(tag, className, text) from the script around it. Backslashes are as in the browser
 * (String.raw); a backtick is written \x60.
 */
export const MARKDOWN_SCRIPT = String.raw`
  const PAGES = /^\/(?:(?:activity|stats|mailbox|settings|settings\/mailbox|settings\/ai|connection|blocklist|labels|rules|contacts|encryption|api-keys|passkeys|import)?|aliases\/[^\/?#\\\s\x00-\x1f\x7f]+)$/;
  const DOT_SEGMENT = /^\/aliases\/(?:\.|%2e){1,2}$/i;
  const safePage = (target) => PAGES.test(target) && !DOT_SEGMENT.test(target) && !/%2f|%5c/i.test(target);
  const LIST = /^( *)([-*+]|\d{1,9}[.)])(?: (.*))?$/;
  const FENCE = /^ {0,3}(\x60{3,}|~{3,})/;
  const HEADING = /^ {0,3}(#{1,6}) (.*)$/;
  const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
  const DIVIDER = /^[ |:]*-[ |:-]*$/;
  const WORD = /[\p{L}\p{N}]/u;
  const DEEPEST = 6;
  const MAX_TABLE_COLS = 32;
  const MAX_TABLE_CELLS = 2000;

  /** Bold, italics, code and links in one paragraph. */
  function inline(source, into, depth) {
    let plain = "";
    // Marks that were looked for and not found further on, so each is looked for only once.
    const missing = Object.create(null);
    const flush = () => { if (plain) into.append(plain); plain = ""; };
    const find = (mark, from) => {
      if (missing[mark]) return -1;
      const at = source.indexOf(mark, from);
      if (at < 0) missing[mark] = true;
      return at;
    };
    const nested = (tag, content) => { flush(); const node = el(tag); inline(content, node, depth + 1); into.append(node); };
    for (let i = 0; i < source.length;) {
      const char = source[i];
      if (char === "\\" && /[!-\/:-@\[-\x60{-~]/.test(source[i + 1] || "")) { plain += source[i + 1]; i += 2; continue; }
      if (char === "\n") { flush(); into.append(el("br")); i += 1; continue; }
      if (char === "\x60") {
        let size = 1;
        while (source[i + size] === "\x60") size += 1;
        const mark = "\x60".repeat(size);
        const end = find(mark, i + size);
        if (end > 0) { flush(); into.append(el("code", "", source.slice(i + size, end).trim())); i = end + size; }
        else { plain += mark; i += size; }
        continue;
      }
      if ((char === "*" || char === "_" || char === "~") && depth < DEEPEST) {
        const mark = source[i + 1] === char ? char + char : char;
        const next = source[i + mark.length] || " ";
        // Not in the middle of a word for underscores: some_name_here stays as it is.
        const opens = mark !== "~" && !/\s/.test(next) && !(char === "_" && WORD.test(source[i - 1] || ""));
        let end = opens ? find(mark, i + mark.length + 1) : -1;
        while (end > 0 && (/\s/.test(source[end - 1]) || (char === "_" && WORD.test(source[end + mark.length] || "")) || (mark.length === 1 && (source[end + 1] === char || source[end - 1] === char)))) end = find(mark, end + (source[end + 1] === char ? 2 : 1));
        if (end > 0) { nested(char === "~" ? "del" : mark.length === 2 ? "strong" : "em", source.slice(i + mark.length, end)); i = end + mark.length; }
        else { plain += mark; i += mark.length; }
        continue;
      }
      if (char === "[" || (char === "!" && source[i + 1] === "[")) {
        const start = char === "!" ? i + 2 : i + 1;
        let middle = start;
        while (middle < source.length && source[middle] !== "[" && source[middle] !== "]" && source[middle] !== "\n") middle += 1;
        const end = source[middle] === "]" && source[middle + 1] === "(" ? find(")", middle + 2) : -1;
        if (end > 0) {
          const label = source.slice(start, middle);
          const target = source.slice(middle + 2, end).trim().split(/\s/)[0];
          flush();
          if (char === "[" && safePage(target)) {
            const link = el("a", "", label || target);
            link.href = target;
            into.append(link);
          } else into.append(label && label !== target ? label + " (" + target + ")" : target);
          i = end + 1;
          continue;
        }
        if (char === "!") { plain += "!["; i += 2; continue; }
      }
      plain += char;
      i += 1;
    }
    flush();
    return into;
  }

  const cells = (line) => {
    const out = [""];
    const row = line.trim().replace(/^\|/, "");
    for (let i = 0; i < row.length; i += 1) {
      if (row[i] === "\\" && row[i + 1] === "|") { out[out.length - 1] += "|"; i += 1; }
      else if (row[i] !== "|") out[out.length - 1] += row[i];
      else if (i < row.length - 1) out.push("");
    }
    return out.map((cell) => cell.trim());
  };
  const indent = (line) => line.length - line.trimStart().length;
  const startsBlock = (line) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || LIST.test(line) || /^ {0,3}>/.test(line);

  /** The elements for some lines of Markdown. */
  function blocks(lines, depth) {
    const out = [];
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      let match;
      if (!line.trim()) { i += 1; continue; }
      if ((match = FENCE.exec(line))) {
        const body = [];
        for (i += 1; i < lines.length && !lines[i].trim().startsWith(match[1]); i += 1) body.push(lines[i]);
        i += 1;
        const box = el("pre");
        box.append(el("code", "", body.join("\n")));
        out.push(box);
      } else if ((match = HEADING.exec(line))) {
        const title = match[2].trim();
        let end = title.length;
        while (end > 0 && title[end - 1] === "#") end -= 1;
        out.push(inline(title.slice(0, end).trim(), el(match[1].length < 3 ? "h4" : "h5"), 0));
        i += 1;
      } else if (RULE.test(line)) {
        out.push(el("hr"));
        i += 1;
      } else if (/^ {0,3}>/.test(line) && depth < DEEPEST) {
        const body = [];
        for (; i < lines.length && /^ {0,3}>/.test(lines[i]); i += 1) body.push(lines[i].trimStart().slice(1).replace(/^ /, ""));
        const box = el("blockquote");
        box.append(...blocks(body, depth + 1));
        out.push(box);
      } else if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && DIVIDER.test(lines[i + 1]) && (match = cells(line)).length <= MAX_TABLE_COLS) {
        const head = match;
        const maxRows = Math.floor(MAX_TABLE_CELLS / head.length);
        const row = (tag, values) => {
          const tr = el("tr");
          for (let n = 0; n < head.length; n += 1) tr.append(inline(values[n] || "", el(tag), 0));
          return tr;
        };
        const table = el("table");
        const top = el("thead");
        top.append(row("th", head));
        const body = el("tbody");
        let rows = 0;
        for (i += 2; i < lines.length && lines[i].includes("|") && rows < maxRows; i += 1, rows += 1) body.append(row("td", cells(lines[i])));
        table.append(top, body);
        const box = el("div", "md-table");
        box.append(table);
        out.push(box);
      } else if ((match = LIST.exec(line)) && depth < DEEPEST) {
        const base = match[1].length;
        const ordered = /\d/.test(match[2]);
        const list = el(ordered ? "ol" : "ul");
        if (ordered && parseInt(match[2], 10) !== 1) list.start = parseInt(match[2], 10);
        while (i < lines.length && (match = LIST.exec(lines[i])) && match[1].length === base && /\d/.test(match[2]) === ordered) {
          const body = [match[3] || ""];
          const width = base + match[2].length + 1;
          for (i += 1; i < lines.length; i += 1) {
            const next = lines[i];
            if (next.trim()) {
              // Further in than the mark belongs to the item; so does a line that simply goes on.
              if (indent(next) <= base && (startsBlock(next) || !lines[i - 1].trim())) break;
            } else if (!(lines[i + 1] || "").trim() || indent(lines[i + 1]) <= base) break;
            body.push(next.slice(Math.min(indent(next), width)));
          }
          // An empty line between two items does not end the list.
          if (i + 1 < lines.length && !lines[i].trim() && LIST.test(lines[i + 1]) && indent(lines[i + 1]) === base) i += 1;
          const item = el("li");
          for (const node of blocks(body, depth + 1)) {
            if (node.tagName === "P" && !item.childNodes.length) item.append(...node.childNodes);
            else item.append(node);
          }
          list.append(item);
        }
        out.push(list);
      } else {
        const body = [line.trim()];
        for (i += 1; i < lines.length && lines[i].trim() && !startsBlock(lines[i]); i += 1) body.push(lines[i].trim());
        out.push(inline(body.join("\n"), el("p"), 0));
      }
    }
    return out;
  }
  const markdown = (source) => blocks(source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), 0);
`;
