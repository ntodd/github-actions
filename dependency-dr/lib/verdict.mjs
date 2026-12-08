// Pass or flag. An update passes only when everything agrees: Claude said
// pass, none of its findings is malicious or suspicious, and no signal
// from the registry or the tarballs blocks. Anything missing or malformed
// is a flag, so a review that went wrong can't open a pull request.

const HOLDS = ["malicious", "suspicious"];
const SEVERITIES = [...HOLDS, "note"];

export function verdict({ review, signals }) {
  if (signals.some((s) => s.level === "block")) return "flag";
  if (!review || review.verdict !== "pass" || !Array.isArray(review.findings)) return "flag";
  if (review.findings.some((f) => !SEVERITIES.includes(f?.severity) || HOLDS.includes(f.severity))) return "flag";
  return "pass";
}
