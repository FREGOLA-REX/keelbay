import { api } from "./api.js";
import type { Result } from "./context-model.js";

type Terms = { query: string; substring: boolean };
type Scope = { source: string; project: string };

export function searchTerms(form: HTMLFormElement): Terms {
  const query = String(new FormData(form).get("query") ?? "").trim();
  const partial = form.querySelector<HTMLInputElement>("[name=substring]");
  if (partial && !query) partial.checked = false;
  return { query, substring: !!partial?.checked };
}

// A draft, a submitted query and the query behind the visible cursor
// may differ. Only the newest explicit submission supersedes a read.
export class HistorySearch {
  private active?: { next?: Terms };

  submit(terms: Terms) {
    if (!this.active) return false;
    this.active.next = terms;
    return true;
  }

  async page(
    body: HTMLElement,
    scope: Scope,
    current: () => boolean,
    terms: Terms,
    cursor?: string,
  ) {
    const form = body.querySelector<HTMLFormElement>("#contextForm")!;
    const controls = form.querySelectorAll<HTMLElement>(":scope > :not([data-query-controls])");
    const request: { next?: Terms } = {};
    this.active = request;
    for (const element of controls) element.inert = true;
    body.inert = false;
    body.dataset.searching = "";
    try {
      while (current() && form.isConnected) {
        const next = await this.fetch(scope, terms, cursor).catch(error => {
          if (current() && !request.next) throw error;
        });
        if (!current() || !form.isConnected) return;
        if (!request.next) return next && { page: next, terms, append: !!cursor };
        terms = request.next;
        request.next = undefined;
        cursor = undefined;
      }
    } finally {
      delete body.dataset.searching;
      for (const element of controls) element.inert = false;
      this.active = undefined;
    }
  }

  private fetch(scope: Scope, terms: Terms, cursor?: string) {
    return api.tool<Result>("search", {
      source: scope.source || undefined,
      projectId: scope.project || undefined,
      ...terms,
      forHandoff: true,
      limit: 12,
      cursor,
    });
  }
}
