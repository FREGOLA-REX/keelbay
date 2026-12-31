import type { SourceMatch } from "./source.js";
import { openArtifactTab, openWorkFileTab } from "../workbench-reader.js";

export type WorkFile = {
  workId?: string;
  name: string;
  byteSize: number;
  mime: string;
  caption: string;
  match?: SourceMatch;
  manifest?: string[];
  anchor: HTMLElement;
  load(active: () => boolean): Promise<{ blob: Blob; name: string }>;
};

function closeObstructingDialogs() {
  for (const id of ["palette", "resultCatalog"]) {
    const dlg = document.getElementById(id) as HTMLDialogElement | null;
    if (dlg?.open) dlg.close();
  }
}

/** Open a verified work original directly into the right-pane Multi-Tab Local Reader (`#fileDialog` retired in `RELEASE`). */
export async function openWorkFile(source: WorkFile) {
  closeObstructingDialogs();
  await openWorkFileTab(source);
}

/** Open any room/message artifact directly into the right-pane Multi-Tab Local Reader (`#fileDialog` retired in `RELEASE`). */
export async function openViewer(id: string, match?: SourceMatch) {
  closeObstructingDialogs();
  await openArtifactTab(id, match);
}
