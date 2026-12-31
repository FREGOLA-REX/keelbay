import { toast } from "./format.js";
import { language } from "./locale.js";
import { $, session, ui } from "./state.js";

type SendAction = { key: string; uploadKey?: string; attachment: File | null; artifacts?: string[] };
type Draft = {
  text: string;
  target: string;
  attachment: File | null;
  sending: boolean;
  reviewed?: import("@keelbay/core").RoomAudience;
  action?: SendAction;
  restoredNoticePending?: boolean;
};
type StoredDraftEntry = {
  text: string;
  target: string;
  audienceRevision?: string;
  savedAt: number;
};

const COMPOSER_DRAFT_STORAGE_KEY = "keelbay.composerDrafts.v1";
const MAX_STORED_DRAFTS = 24;

// Tab-scoped unsent plain-text drafts keyed by stable `(workspaceId, destination, bindingEpoch)`.
// Never stores file handles or credentials, never renders on locked/unpaired screens, and is
// synchronously purged on explicit owner disconnect/revocation (`QA-R2-REAL-006` + `harden-check`).
const drafts = new Map<string, Draft>();
let instance: string | undefined;
let current: Draft | undefined;
let currentStorageKey: string | undefined;
let restoredToastKeys = new Set<string>();
const input = () => $<HTMLTextAreaElement>("messageInput");

function readStoredDrafts(): Record<string, StoredDraftEntry> {
  try {
    const raw = sessionStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredDrafts(map: Record<string, StoredDraftEntry>) {
  try {
    const keys = Object.keys(map);
    if (!keys.length) {
      sessionStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
      return;
    }
    if (keys.length > MAX_STORED_DRAFTS) {
      const oldest = keys.sort((a, b) => (map[a]?.savedAt ?? 0) - (map[b]?.savedAt ?? 0));
      for (const k of oldest.slice(0, keys.length - MAX_STORED_DRAFTS)) delete map[k];
    }
    sessionStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function saveStoredDraft(storageKey: string | undefined, entry: StoredDraftEntry | null) {
  if (!storageKey) return;
  const map = readStoredDrafts();
  if (!entry || !entry.text) {
    if (storageKey in map) {
      delete map[storageKey];
      writeStoredDrafts(map);
    }
    return;
  }
  map[storageKey] = entry;
  writeStoredDrafts(map);
}

function computeStorageKey(direct: boolean): string | undefined {
  const wsId = ui.snapshot?.workspaceId;
  if (!wsId) return undefined;
  return direct
    ? JSON.stringify([wsId, "session", ui.selection.id, session(ui.selection.id)?.bindingEpoch ?? 1])
    : JSON.stringify([wsId, "room", ui.roomId]);
}

export function clearAllComposerDrafts(options?: { purgeStorage?: boolean }) {
  drafts.clear();
  instance = undefined;
  currentStorageKey = undefined;
  restoredToastKeys.clear();
  if (options?.purgeStorage) {
    try {
      sessionStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  if (current) {
    current.text = "";
    current.attachment = null;
    current.sending = false;
    current.reviewed = undefined;
    current.action = undefined;
  }
  const msgEl = document.getElementById("messageInput") as HTMLTextAreaElement | null;
  if (msgEl) msgEl.value = "";
  const fileEl = document.getElementById("fileInput") as HTMLInputElement | null;
  if (fileEl) fileEl.value = "";
  const mention = document.getElementById("mentionMenu");
  if (mention) mention.hidden = true;
}

export function bindDraft() {
  const liveInstance = ui.snapshot?.cursor.instance;
  const instanceChanged = Boolean(instance && liveInstance && instance !== liveInstance);
  if (instance !== liveInstance) {
    drafts.clear();
    instance = liveInstance;
    if (instanceChanged) restoredToastKeys.clear();
  }
  const direct = ui.selection.kind === "session";
  const key = direct
    ? JSON.stringify(["session", ui.selection.id, session(ui.selection.id)?.bindingEpoch])
    : JSON.stringify(["room", ui.roomId]);
  const storageKey = computeStorageKey(direct);
  let draft = drafts.get(key);
  let restoredFromStorage = false;
  if (!draft) {
    draft = { text: "", target: direct ? ui.selection.id : "room", attachment: null, sending: false };
    if (storageKey) {
      const stored = readStoredDrafts()[storageKey];
      if (stored?.text) {
        const liveAudience = !direct ? ui.snapshot?.roomAudiences?.[ui.roomId] : undefined;
        const audienceStillMatches =
          direct ||
          !stored.audienceRevision ||
          !liveAudience?.revision ||
          stored.audienceRevision === liveAudience.revision;
        if (audienceStillMatches) {
          draft.text = stored.text;
          draft.target = stored.target || draft.target;
          if (!direct && liveAudience) draft.reviewed = liveAudience;
          draft.restoredNoticePending = true;
          restoredFromStorage = true;
        } else {
          // Room audience changed or downgraded while disconnected — drop stale stored draft fail-closed!
          saveStoredDraft(storageKey, null);
        }
      }
    }
    drafts.set(key, draft);
  }
  currentStorageKey = storageKey;
  if (draft !== current) {
    current = draft;
    input().value = draft.text;
    $<HTMLInputElement>("fileInput").value = "";
    $("mentionMenu").hidden = true;
  }
  if (
    (restoredFromStorage || draft.restoredNoticePending) &&
    ui.view === "chat" &&
    storageKey &&
    !restoredToastKeys.has(storageKey)
  ) {
    draft.restoredNoticePending = false;
    restoredToastKeys.add(storageKey);
    toast(language() === "zh-CN" ? "未发送草稿已保留" : "Unsent draft restored");
  }
  return current;
}

export function editDraft(attachment?: File | null): Draft {
  if (!current) {
    if (!ui.model || ui.selection.kind === "workspace" || ui.selection.kind === "context") {
      return { text: "", target: "room", attachment: null, sending: false };
    }
    bindDraft();
  }
  const active = current;
  if (!active) {
    return { text: "", target: "room", attachment: null, sending: false };
  }
  const nextAttachment = attachment === undefined ? active.attachment : attachment;
  const inputEl = document.getElementById("messageInput") as HTMLTextAreaElement | null;
  const targetEl = document.getElementById("sendTarget") as HTMLSelectElement | null;
  const text = inputEl?.value ?? active.text;
  const target = targetEl?.value ?? active.target;
  if (text !== active.text || target !== active.target || nextAttachment !== active.attachment) {
    active.text = text;
    active.target = target;
    active.attachment = nextAttachment;
    active.action = undefined;
  }
  if (ui.selection.kind === "room") {
    if (!text.trim() && !nextAttachment) active.reviewed = undefined;
    else active.reviewed ??= ui.snapshot?.roomAudiences?.[ui.roomId];
  }
  const direct = ui.selection.kind === "session";
  const storageKey = computeStorageKey(direct) ?? currentStorageKey;
  if (storageKey) {
    currentStorageKey = storageKey;
    if (text) {
      saveStoredDraft(storageKey, {
        text,
        target,
        ...(!direct && active.reviewed?.revision ? { audienceRevision: active.reviewed.revision } : {}),
        savedAt: Date.now(),
      });
    } else {
      saveStoredDraft(storageKey, null);
    }
  }
  return active;
}

/** A lost send response can be retried against the same message and upload.
 * Editing the draft starts a distinct action, including while waiting for HTTP. */
export function beginSend() {
  if (!ui.model || ui.selection.kind === "workspace" || ui.selection.kind === "context") return;
  const draft = editDraft();
  const storageKey = currentStorageKey;
  if (draft.sending) return;
  const retry = !!draft.action;
  const action: SendAction = (draft.action ??= {
    key: "web_" + crypto.randomUUID(),
    uploadKey: draft.attachment ? crypto.randomUUID() : undefined,
    attachment: draft.attachment,
  });
  draft.sending = true;
  return {
    action,
    retry,
    finish(accepted: boolean) {
      draft.sending = false;
      if (!accepted || draft.action !== action) return;
      draft.action = undefined;
      draft.reviewed = undefined;
      draft.attachment = null;
      draft.text = "";
      saveStoredDraft(storageKey, null);
      if (storageKey) restoredToastKeys.delete(storageKey);
      if (current === draft) {
        input().value = "";
        $<HTMLInputElement>("fileInput").value = "";
      }
    },
  };
}
