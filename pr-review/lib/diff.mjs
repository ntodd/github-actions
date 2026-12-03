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

export function commentableLines(diff) {
  const map = new Map();
  let path = null;
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;

  for (const text of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = text[0];
      if (c === "\\") continue;
      if (c === "-") {
        oldLeft--;
        continue;
      }
      if (c === "+" || c === " " || text === "") {
        if (path) map.get(path).add(line);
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
      if (path && !map.has(path)) map.set(path, new Set());
    } else {
      const m = HUNK.exec(text);
      if (m) {
        oldLeft = m[1] === undefined ? 1 : Number(m[1]);
        line = Number(m[2]);
        newLeft = m[3] === undefined ? 1 : Number(m[3]);
      }
    }
  }

  for (const [p, set] of map) if (set.size === 0) map.delete(p);
  return map;
}
