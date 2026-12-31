import { isImeComposing } from "./dom-utils.js";
import { language, tr } from "./locale.js";
import { $ } from "./state.js";

export type ConfirmOptions = {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  trigger?: HTMLElement | null;
};

export type PromptOptions = {
  title: string;
  label?: string;
  message?: string;
  initialValue?: string;
  placeholder?: string;
  multiline?: boolean;
  required?: boolean;
  maxLength?: number;
  confirmLabel?: string;
  cancelLabel?: string;
  trigger?: HTMLElement | null;
};

let pendingQueue: Promise<void> = Promise.resolve();

function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const next = pendingQueue.then(job, job);
  pendingQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function restoreFocus(el: HTMLElement | null) {
  if (!el) return;
  requestAnimationFrame(() => {
    const offline = document.getElementById("offline");
    const shell = document.getElementById("appShell");
    if ((offline && !offline.hidden) || shell?.inert) return;
    if (el.isConnected && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
    }
  });
}

/**
 * Non-blocking confirmation modal backed by `<dialog id="confirmDialog">`.
 * Never blocks the JS event loop (so 30 Hz SSE/turn-progress streams keep running with 0 freeze)
 * and always returns keyboard focus to the triggering element on close/cancel/Escape (`DTS-P-UX-13`).
 */
export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
  return enqueue(
    () =>
      new Promise<boolean>((resolve) => {
        const dialog = $<HTMLDialogElement>("confirmDialog");
        const form = $<HTMLFormElement>("confirmForm");
        const titleEl = $("confirmTitle");
        const msgEl = $("confirmMessage");
        const fieldWrap = $("confirmFieldWrap");
        const labelEl = $<HTMLLabelElement>("confirmFieldLabel");
        const inputEl = $<HTMLInputElement>("confirmInput");
        const textareaEl = $<HTMLTextAreaElement>("confirmTextarea");
        const cancelBtn = $<HTMLButtonElement>("confirmCancel");
        const okBtn = $<HTMLButtonElement>("confirmSubmit");
        const closeBtn = $<HTMLButtonElement>("confirmClose");

        const returnFocus =
          opts.trigger ??
          (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        const zh = language() === "zh-CN";

        titleEl.textContent = opts.title ?? (zh ? "请确认" : "Confirm action");
        msgEl.textContent = opts.message;
        msgEl.hidden = !opts.message;
        fieldWrap.hidden = true;
        labelEl.textContent = "";
        inputEl.hidden = true;
        inputEl.disabled = true;
        inputEl.required = false;
        inputEl.value = "";
        textareaEl.hidden = true;
        textareaEl.disabled = true;
        textareaEl.required = false;
        textareaEl.value = "";

        cancelBtn.textContent = opts.cancelLabel ?? (zh ? "取消" : "Cancel");
        okBtn.textContent = opts.confirmLabel ?? (zh ? "确认" : "Confirm");
        okBtn.className = opts.danger ? "button danger" : "button primary";

        let settled = false;
        const finish = (value: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (dialog.open) dialog.close();
          restoreFocus(returnFocus);
          resolve(value);
        };

        const onSubmit = (ev: SubmitEvent) => {
          ev.preventDefault();
          finish(true);
        };
        const onCancelClick = () => finish(false);
        const onDialogCancel = (ev: Event) => {
          ev.preventDefault();
          finish(false);
        };
        const onDialogClose = () => finish(false);
        const onKeydown = (ev: KeyboardEvent) => {
          if (isImeComposing(ev)) {
            if (ev.key === "Enter" || ev.key === "Escape") ev.preventDefault();
          }
        };

        const cleanup = () => {
          form.removeEventListener("submit", onSubmit);
          cancelBtn.removeEventListener("click", onCancelClick);
          closeBtn.removeEventListener("click", onCancelClick);
          dialog.removeEventListener("cancel", onDialogCancel);
          dialog.removeEventListener("close", onDialogClose);
          dialog.removeEventListener("keydown", onKeydown);
        };

        form.addEventListener("submit", onSubmit);
        cancelBtn.addEventListener("click", onCancelClick);
        closeBtn.addEventListener("click", onCancelClick);
        dialog.addEventListener("cancel", onDialogCancel);
        dialog.addEventListener("close", onDialogClose);
        dialog.addEventListener("keydown", onKeydown);

        if (!dialog.open) dialog.showModal();
        okBtn.focus({ preventScroll: true });
      }),
  );
}

/**
 * Non-blocking single-line or multiline input prompt backed by `<dialog id="confirmDialog">`.
 * Replaces native `window.prompt()` with full CJK IME guard, multiline editing support
 * (e.g. excerpt correction), and guaranteed focus return (`DTS-P-UX-13`).
 */
export function promptInput(opts: PromptOptions): Promise<string | null> {
  return enqueue(
    () =>
      new Promise<string | null>((resolve) => {
        const dialog = $<HTMLDialogElement>("confirmDialog");
        const form = $<HTMLFormElement>("confirmForm");
        const titleEl = $("confirmTitle");
        const msgEl = $("confirmMessage");
        const fieldWrap = $("confirmFieldWrap");
        const labelEl = $<HTMLLabelElement>("confirmFieldLabel");
        const inputEl = $<HTMLInputElement>("confirmInput");
        const textareaEl = $<HTMLTextAreaElement>("confirmTextarea");
        const cancelBtn = $<HTMLButtonElement>("confirmCancel");
        const okBtn = $<HTMLButtonElement>("confirmSubmit");
        const closeBtn = $<HTMLButtonElement>("confirmClose");

        const returnFocus =
          opts.trigger ??
          (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        const zh = language() === "zh-CN";
        const multiline = Boolean(opts.multiline);
        const activeField = multiline ? textareaEl : inputEl;
        const inactiveField = multiline ? inputEl : textareaEl;

        titleEl.textContent = opts.title;
        msgEl.textContent = opts.message ?? "";
        msgEl.hidden = !opts.message;

        fieldWrap.hidden = false;
        labelEl.textContent = opts.label ?? opts.title;
        labelEl.htmlFor = activeField.id;

        inactiveField.hidden = true;
        inactiveField.disabled = true;
        inactiveField.required = false;
        inactiveField.value = "";

        activeField.hidden = false;
        activeField.disabled = false;
        activeField.required = opts.required ?? true;
        activeField.value = opts.initialValue ?? "";
        activeField.placeholder = opts.placeholder ?? "";
        activeField.setCustomValidity("");
        if (opts.maxLength) activeField.maxLength = opts.maxLength;
        else activeField.removeAttribute("maxlength");

        cancelBtn.textContent = opts.cancelLabel ?? (zh ? "取消" : "Cancel");
        okBtn.textContent = opts.confirmLabel ?? tr("Confirm");
        okBtn.className = "button primary";

        let settled = false;
        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (dialog.open) dialog.close();
          restoreFocus(returnFocus);
          resolve(value);
        };

        const onInput = () => {
          if (activeField.required && activeField.value && !activeField.value.trim()) {
            activeField.setCustomValidity(zh ? "请输入非空内容。" : "Enter more than just spaces.");
          } else {
            activeField.setCustomValidity("");
          }
        };
        const onSubmit = (ev: SubmitEvent) => {
          ev.preventDefault();
          onInput();
          if (!form.reportValidity()) return;
          const val = multiline ? activeField.value : activeField.value.trim();
          if (activeField.required && !val.trim()) return;
          finish(val);
        };
        const onCancelClick = () => finish(null);
        const onDialogCancel = (ev: Event) => {
          ev.preventDefault();
          finish(null);
        };
        const onDialogClose = () => finish(null);
        const onKeydown = (ev: KeyboardEvent) => {
          if (isImeComposing(ev)) {
            if (ev.key === "Enter" || ev.key === "Escape") ev.preventDefault();
            return;
          }
          if (multiline && (ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
            ev.preventDefault();
            form.requestSubmit();
          }
        };

        const cleanup = () => {
          activeField.removeEventListener("input", onInput);
          form.removeEventListener("submit", onSubmit);
          cancelBtn.removeEventListener("click", onCancelClick);
          closeBtn.removeEventListener("click", onCancelClick);
          dialog.removeEventListener("cancel", onDialogCancel);
          dialog.removeEventListener("close", onDialogClose);
          dialog.removeEventListener("keydown", onKeydown);
        };

        activeField.addEventListener("input", onInput);
        form.addEventListener("submit", onSubmit);
        cancelBtn.addEventListener("click", onCancelClick);
        closeBtn.addEventListener("click", onCancelClick);
        dialog.addEventListener("cancel", onDialogCancel);
        dialog.addEventListener("close", onDialogClose);
        dialog.addEventListener("keydown", onKeydown);

        if (!dialog.open) dialog.showModal();
        activeField.focus({ preventScroll: true });
        if (!multiline && activeField.value) activeField.select();
      }),
  );
}
