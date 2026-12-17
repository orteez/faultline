/** Tiny DOM helpers (no UI framework). */

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, unknown> & {
  class?: string;
  style?: string;
  dataset?: Record<string, string>;
};

/** h("button.primary", { onclick }, "Save") — tag may carry .classes and #id. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K | `${K}.${string}` | `${K}#${string}`,
  props: Props | null = null,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const m = /^([a-z0-9]+)((?:[.#][\w-]+)*)$/i.exec(tag);
  const name = (m ? m[1] : tag) as K;
  const el = document.createElement(name);
  if (m?.[2]) {
    for (const part of m[2].match(/[.#][\w-]+/g) ?? []) {
      if (part[0] === ".") el.classList.add(part.slice(1));
      else el.id = part.slice(1);
    }
  }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className += (el.className ? " " : "") + String(v);
      else if (k === "style") el.setAttribute("style", String(v));
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
      else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: (Child | Child[])[]): void {
  for (const c of children) {
    if (Array.isArray(c)) append(el, c);
    else if (c === null || c === undefined || c === false) continue;
    else el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** Keyboard hint chip. */
export function kbd(k: string): HTMLElement {
  return h("kbd", null, k);
}

let toastHost: HTMLElement | null = null;

/** Transient message bottom-centre. */
export function toast(msg: string, kind: "info" | "ok" | "warn" | "error" = "info", ms = 2600): void {
  if (!toastHost) {
    toastHost = h("div.toasts", { role: "status", "aria-live": "polite" });
    document.body.appendChild(toastHost);
  }
  const t = h("div.toast", { class: kind }, msg);
  toastHost.appendChild(t);
  setTimeout(() => {
    t.classList.add("out");
    setTimeout(() => t.remove(), 300);
  }, ms);
}

/** Modal dialog; resolves with the value passed to close() or null on Esc / backdrop. */
export function modal<T>(
  title: string,
  build: (close: (v: T | null) => void) => (Node | string)[],
  opts: { wide?: boolean } = {},
): Promise<T | null> {
  return new Promise((resolve) => {
    const prev = document.activeElement as HTMLElement | null;
    const back = h("div.modal-back");
    const close = (v: T | null): void => {
      back.remove();
      window.removeEventListener("keydown", onKey, true);
      prev?.focus?.();
      resolve(v);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        close(null);
      }
    };
    const box = h(
      "div.modal",
      { class: opts.wide ? "wide" : undefined, role: "dialog", "aria-modal": "true", "aria-label": title },
      h(
        "header",
        null,
        h("h2", null, title),
        h("button.icon", { title: "Close (Esc)", onclick: () => close(null) }, "×"),
      ),
      h("div.modal-body", null, ...build(close)),
    );
    back.appendChild(box);
    back.addEventListener("pointerdown", (e) => {
      if (e.target === back) close(null);
    });
    window.addEventListener("keydown", onKey, true);
    document.body.appendChild(back);
    (box.querySelector("input,select,button.primary,button") as HTMLElement | null)?.focus();
  });
}

export function confirmDialog(title: string, message: string, ok = "OK", cancel = "Cancel"): Promise<boolean> {
  return modal<boolean>(title, (close) => [
    h("p", null, message),
    h(
      "div.row.end",
      null,
      h("button", { onclick: () => close(false) }, cancel),
      h("button.primary", { onclick: () => close(true) }, ok),
    ),
  ]).then((v) => v === true);
}

/** Labelled form field. */
export function field(label: string, input: HTMLElement, hint?: string): HTMLElement {
  return h("label.field", null, h("span", null, label), input, hint ? h("small", null, hint) : null);
}

export function select<T extends string | number>(
  options: readonly { value: T; label: string }[],
  value: T,
  onchange: (v: T) => void,
): HTMLSelectElement {
  const s = h(
    "select",
    {
      onchange: () => {
        const o = options[s.selectedIndex];
        if (o) onchange(o.value);
      },
    },
    options.map((o) => h("option", { value: String(o.value), selected: o.value === value }, o.label)),
  );
  return s;
}

/** True when a keyboard event targets a text field (shortcuts must not fire). */
export function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
}
