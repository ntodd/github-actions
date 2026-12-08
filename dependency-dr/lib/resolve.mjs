// What the Mix and npm resolvers share.

import { spawnSync } from "node:child_process";

// Variables mix and npm never get. Mix evaluates the mix.exs of every
// package it fetches, so a new release runs code here before anyone has
// read it.
const WITHHELD = [/^GITHUB_TOKEN$/, /^GH_TOKEN$/, /^ACTIONS_/, /^INPUT_/, /^ANTHROPIC_/, /^CLAUDE_/];

export function run(cmd, args, { cwd, timeoutMs = 10 * 60_000 }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !WITHHELD.some((re) => re.test(k))));
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd} ${args.join(" ")}: ${r.error.message}`);
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export const lastLine = (text) => String(text).trim().split("\n").at(-1)?.trim().slice(0, 300) ?? "";

// What went wrong, from mix's or elixir's output: the exception's own
// line, "** (RuntimeError) ...", when there is one. The last line of an
// Elixir failure is a stack frame.
export const errorLine = (text) => String(text).split("\n").map((l) => l.trim()).find((l) => l.startsWith("** ("))?.slice(0, 300) ?? lastLine(text);

// The ignore input: names, and names with the start of the versions to
// skip, like "tailwindcss@4" for every 4.x. Returns ignore(name, version),
// with ignore.all(name) for a name ignored outright.
export function parseIgnore(input) {
  const entries = String(input ?? "").split(/[\s,]+/).filter(Boolean).map((e) => {
    const at = e.lastIndexOf("@");
    return at > 0 ? { name: e.slice(0, at), prefix: e.slice(at + 1) } : { name: e, prefix: "" };
  });
  const ignore = (name, version) => entries.some((e) => e.name === name && (!e.prefix || version === e.prefix || String(version).startsWith(`${e.prefix}.`)));
  ignore.all = (name) => entries.some((e) => e.name === name && !e.prefix);
  return ignore;
}

// No cutoff means any release will do.
export const FOREVER = new Date(8.64e15);
