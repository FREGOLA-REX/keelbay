import { tr } from "./locale.js";
import { api } from "./api.js";

type Page = { ref: string; offset: number; contentBase64: string; contentHash: string; total: number; nextOffset: number | null; name: string };

export type OriginalSource = { workId: string; ref: string } & (
  | { attemptId: string; releaseId?: string; acceptanceId?: string; deliveryId?: string }
  | { stepId: string; reviewedInputDigest: string }
);

export async function readOriginal(
  source: OriginalSource,
  expected?: string,
  current: () => boolean = () => true,
  file?: { name: string; byteSize: number },
) {
  const pages: Uint8Array<ArrayBuffer>[] = [];
  let total = file?.byteSize, version = expected;
  let offset: number | null = 0,
    name = file?.name;
  while (offset !== null) {
    if (!current()) throw Error(tr("Reading cancelled."));
    const r: Page = await api.tool<Page>("work_open", { ...source, offset });
    if (!current()) throw Error(tr("Reading cancelled."));
    name ??= r.name;
    version ??= r.contentHash;
    total ??= r.total;
    if (!version || r.contentHash !== version || r.ref !== source.ref || r.name !== name || r.total !== total)
      throw Error(tr("Version changed."));
    const bytes = Uint8Array.from(atob(r.contentBase64), c => c.charCodeAt(0));
    const end: number = offset + bytes.length;
    if (r.offset !== offset || end > total || (!bytes.length && total !== 0) ||
        r.nextOffset !== (end === total ? null : end)) throw Error(tr("Invalid original page."));
    pages.push(bytes);
    offset = r.nextOffset;
  }
  const blob = new Blob(pages, { type: "application/octet-stream" });
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  if (!current()) throw Error(tr("Reading cancelled."));
  if (digest !== version || name === undefined) throw Error(tr("Download did not match the reviewed version."));
  return { blob, name };
}

export function downloadOriginal({ blob, name }: { blob: Blob; name: string }) {
  const link = document.createElement("a");
  link.download = name;
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
