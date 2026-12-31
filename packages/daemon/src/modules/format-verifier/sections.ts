import { z } from "zod";
import { documentText, scanMarkdown } from "@keelbay/core";

/** A format check tracks only
 * approved names, including the distinction between empty and absent. */
export function reportSections(raw: string, required?: Set<string>) {
  const present = new Set<string>(), headings = new Set<string>();
  let headingSeen = false, section = "";
  scanMarkdown(documentText(raw), {
    heading(title) {
      if (title) headingSeen = true;
      const name = title.toLowerCase();
      section = !required || required.has(name) ? name : "";
      if (required && section) headings.add(section);
    },
    prose() {
      if (section) present.add(section);
      section = "";
      return required?.size === present.size;
    },
  });
  return { present, headingSeen, headings };
}

export const sections = z.strictObject({
  sections: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(/^[\p{L}\p{N} _-]+$/u),
    )
    .min(1)
    .max(8),
});
type Sections = z.infer<typeof sections>;
export type SectionFinding = { section: string; reason: "missing_heading" | "empty_section" };
export function reviewReport(draft: string, p?: Sections, details?: SectionFinding[]) {
  if (!p) return [];
  const { present, headings } = reportSections(draft, new Set(p.sections.map(name => name.toLowerCase())));
  const issues: string[] = [];
  for (const section of p.sections) {
    const name = section.toLowerCase();
    if (present.has(name)) continue;
    details?.push({ section, reason: headings.has(name) ? "empty_section" : "missing_heading" });
    // Keep the issue strings and pass/fail criterion stable across versions.
    issues.push("Missing or empty section: " + section);
  }
  return issues;
}
