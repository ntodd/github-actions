// Which lines of a unified diff GitHub takes an inline review comment on:
// the new side's context and added lines, by the file's new path. A
// comment anywhere else fails the whole review with a 422.

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// git quotes a path with spaces or unusual bytes, C style.
function unquote(path) {
  if (!path.startsWith('"')) return path;
  return path
    .slice(1, -1)
    .replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\(.)/g, (_, c) => ({ n: "\n", t: "\t" })[c] ?? c);
}

const newPath = (header) => {
  const path = unquote(header.slice(4).trim());
  return path === "/dev/null" ? null : path.replace(/^b\//, "");
};

// Calls each(text, path, line) for every line of the diff. line is the
// line's number in the new file for a context or added line, and null for
// everything else: headers, removed lines, "\ No newline".
function walk(diff, each) {
  let path = null;
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;

  for (const text of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = text[0];
      if (c === "\\") {
        each(text, path, null);
        continue;
      }
      if (c === "-") {
        oldLeft--;
        each(text, path, null);
        continue;
      }
      if (c === "+" || c === " " || text === "") {
        each(text, path, line);
        line++;
        newLeft--;
        if (c !== "+") oldLeft--;
        continue;
      }
      // A truncated hunk: fall through and read the line as a header.
      oldLeft = newLeft = 0;
    }

    if (text.startsWith("diff --git ")) {
      path = null;
    } else if (text.startsWith("+++ ")) {
      path = newPath(text);
    } else {
      const m = HUNK.exec(text);
      if (m) {
        oldLeft = m[1] === undefined ? 1 : Number(m[1]);
        line = Number(m[2]);
        newLeft = m[3] === undefined ? 1 : Number(m[3]);
      }
    }
    each(text, path, null, true);
  }
}

export function commentableLines(diff) {
  const map = new Map();
  walk(diff, (_, path, line) => {
    if (!path || line === null) return;
    if (!map.has(path)) map.set(path, new Set());
    map.get(path).add(line);
  });
  return map;
}

// The diff as Claude reads it. Read numbers the lines of the diff file
// itself, and those numbers are easy to mistake for the code's, so each
// line in a hunk starts with its line number in the head commit's file.
export function numberLines(diff) {
  if (!diff) return "";
  const out = [NOTE];
  walk(diff, (text, _, line, header) => {
    out.push(header ? text : `${line === null ? "" : line}`.padStart(5) + " " + text);
  });
  return out.join("\n");
}

const NOTE =
  "# Each line in a hunk starts with its line number in the head commit's version of the file. Removed lines have none. Use these numbers for findings, not this file's own line numbers.";
