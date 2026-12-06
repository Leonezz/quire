export function hostMatches(url: string | undefined, needle: string): boolean {
  if (!url) return false;
  return url.toLowerCase().includes(needle);
}

/**
 * Outlook.com / Exchange webmail prefixes forwarded HTML class and id attributes with `x_`
 * (sometimes stacked `x_x_`). Strip the prefixes in place so standard newsletter adapters match cleanly.
 */
export function stripOutlookClassPrefixes(body: Element): boolean {
  let stripped = false;
  for (const el of Array.from(body.querySelectorAll("[class*='x_'], [id^='x_']"))) {
    const cls = el.getAttribute("class");
    if (cls && /(?:^|\s)x_/u.test(cls)) {
      const next = cls
        .split(/\s+/u)
        .map((token) => token.replace(/^(?:x_)+/u, ""))
        .join(" ")
        .trim();
      el.setAttribute("class", next);
      stripped = true;
    }
    const id = el.getAttribute("id");
    if (id && /^x_/u.test(id)) {
      el.setAttribute("id", id.replace(/^(?:x_)+/u, ""));
      stripped = true;
    }
  }
  return stripped;
}
