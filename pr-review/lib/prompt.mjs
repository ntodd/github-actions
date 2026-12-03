// Fills prompts/*.md.

const SECTION = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g;

// {{name}} becomes vars.name. {{#name}}...{{/name}} stays when vars.name is
// set and {{^name}}...{{/name}} when it isn't. Sections are worked out on
// the template alone, before any value goes in, and values go in in one
// pass, so nothing in a pull request's text is ever read as either.
export function fill(template, vars) {
  let text = template;
  for (let prev; prev !== text; ) {
    prev = text;
    text = text.replace(SECTION, (m, kind, k, inner) => ((kind === "#") === Boolean(vars[k]) ? inner : ""));
  }
  return text.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m)).replace(/\n{3,}/g, "\n\n");
}
