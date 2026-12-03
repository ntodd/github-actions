import { test } from "node:test";
import assert from "node:assert/strict";
import { commentableLines, numberLines } from "../lib/diff.mjs";

const lines = (map, path) => [...(map.get(path) ?? [])].sort((a, b) => a - b);

test("context and added lines are commentable on the new side, removed lines aren't", () => {
  const diff = `diff --git a/lib/a.ex b/lib/a.ex
index 1111111..2222222 100644
--- a/lib/a.ex
+++ b/lib/a.ex
@@ -10,4 +10,5 @@ defmodule A do
   def one, do: 1
-  def two, do: 2
+  def two, do: :two
+  def three, do: 3
   def four, do: 4
   def five, do: 5
`;
  assert.deepEqual(lines(commentableLines(diff), "lib/a.ex"), [10, 11, 12, 13, 14]);
});

test("every hunk of every file counts, and a new file's lines start at 1", () => {
  const diff = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
-x
+y
 z
@@ -40 +40 @@
-old
+new
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first
+second
`;
  const map = commentableLines(diff);
  assert.deepEqual(lines(map, "a.txt"), [1, 2, 40]);
  assert.deepEqual(lines(map, "new.txt"), [1, 2]);
});

test("a deleted file has nothing to comment on", () => {
  const diff = `diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
`;
  assert.equal(commentableLines(diff).size, 0);
});

test("a renamed file is keyed by its new path", () => {
  const diff = `diff --git a/old/name.ex b/new/name.ex
similarity index 90%
rename from old/name.ex
rename to new/name.ex
--- a/old/name.ex
+++ b/new/name.ex
@@ -1,1 +1,1 @@
-a
+b
`;
  const map = commentableLines(diff);
  assert.deepEqual(lines(map, "new/name.ex"), [1]);
  assert.equal(map.has("old/name.ex"), false);
});

test("removed lines that look like file headers stay inside their hunk", () => {
  const diff = `diff --git a/doc.md b/doc.md
--- a/doc.md
+++ b/doc.md
@@ -1,2 +1,2 @@
---- a divider
+++ b/not-a-file
 tail
\\ No newline at end of file
`;
  const map = commentableLines(diff);
  assert.deepEqual([...map.keys()], ["doc.md"]);
  assert.deepEqual(lines(map, "doc.md"), [1, 2]);
});

test("quoted paths are unquoted", () => {
  const diff = `diff --git "a/with space.txt" "b/with space.txt"
--- "a/with space.txt"
+++ "b/with space.txt"
@@ -1 +1 @@
-a
+b
`;
  assert.deepEqual(lines(commentableLines(diff), "with space.txt"), [1]);
});

test("binary files and an empty diff give nothing", () => {
  const diff = `diff --git a/logo.png b/logo.png
index 1111111..2222222 100644
Binary files a/logo.png and b/logo.png differ
`;
  assert.equal(commentableLines(diff).size, 0);
  assert.equal(commentableLines("").size, 0);
});

test("numberLines puts each new-side line's number in the head file in front of it", () => {
  const diff = `diff --git a/lib/a.ex b/lib/a.ex
index 1111111..2222222 100644
--- a/lib/a.ex
+++ b/lib/a.ex
@@ -10,3 +10,4 @@ defmodule A do
   def one, do: 1
-  def two, do: 2
+  def two, do: :two
+  def three, do: 3
   def four, do: 4
\\ No newline at end of file
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first
+second
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
`;
  const [note, ...rest] = numberLines(diff).split("\n");
  assert.match(note, /^# .*line number/);
  assert.equal(
    rest.join("\n"),
    `diff --git a/lib/a.ex b/lib/a.ex
index 1111111..2222222 100644
--- a/lib/a.ex
+++ b/lib/a.ex
@@ -10,3 +10,4 @@ defmodule A do
   10    def one, do: 1
      -  def two, do: 2
   11 +  def two, do: :two
   12 +  def three, do: 3
   13    def four, do: 4
\\ No newline at end of file
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
    1 +first
    2 +second
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
      -gone
`,
  );
});

test("numberLines leaves an empty diff empty", () => {
  assert.equal(numberLines(""), "");
});
