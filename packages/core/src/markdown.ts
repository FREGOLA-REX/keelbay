// An encoding signature is not document syntax. Keep the original bytes
// for evidence. Discard at most one signature for interpretation.
export function documentText(raw: string) {
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

type Visitor = {
  heading?(name: string): void;
  prose?(): boolean;
  fenced?(info: string, start: number, end: number): boolean;
};

// Shared structural subset for section checks and delimited exhibits.
// Neither interprets headings or another fence inside a fenced example.
// True from a visitor stops the scan when its own bounded need is met.
export function scanMarkdown(draft: string, visit: Visitor) {
  const marker = /(?:^|[\r\n]) {0,3}(#|`{3}|~{3})/g;
  const lineBreak = /[\r\n]/g;
  let start = 0, fence = "", info = "", body = 0;
  const prose = (end: number) =>
    !fence && visit.prose && /\S/.test(draft.slice(start, end)) && visit.prose();
  for (let match; (match = marker.exec(draft)); ) {
    const from = marker.lastIndex - match[1]!.length;
    if (prose(from)) return;
    lineBreak.lastIndex = marker.lastIndex;
    const end = lineBreak.exec(draft)?.index ?? draft.length;
    const line = draft.slice(from, end);
    marker.lastIndex = start = end;
    const delimiter = /^(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (delimiter?.[1]?.startsWith(fence) && !line.slice(delimiter[0].length).trim()) {
        fence = "";
        // Exclude closing indentation, keep all original data line endings.
        if (visit.fenced?.(info, body, match.index + 1)) return;
      }
    } else if (delimiter) {
      fence = delimiter[1]!;
      if (visit.fenced) {
        info = line.slice(fence.length).trim();
        body = end + (draft.startsWith("\r\n", end) ? 2 : 1);
      }
    } else if (visit.heading) {
      const heading = /^#{1,6}(?:[ \t]+([\s\S]*))?$/.exec(line);
      if (heading) visit.heading((heading[1] ?? "").trim());
      else if (visit.prose?.()) return;
    }
  }
  prose(draft.length);
}
