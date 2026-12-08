// The bits of @actions/core dependency-dr needs, so it has no dependencies.

import { appendFileSync } from "node:fs";

export function env(name, fallback = "") {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

export function number(name, fallback) {
  const raw = env(name, String(fallback));
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of 0 or more, not ${raw}`);
  return n;
}

export const list = (s) => s.split(/[\s,]+/).filter(Boolean);

export function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${name}=${value}\n`);
  else console.log(`${name}=${value}`);
}

export function summary(text) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${text}\n`);
}

export async function main(fn) {
  try {
    await fn();
  } catch (e) {
    console.log(`::error::${e.message}`);
    process.exitCode = 1;
  }
}
