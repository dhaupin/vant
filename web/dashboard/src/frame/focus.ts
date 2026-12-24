import { useEffect } from "react";

/**
 * Small focus helpers for overlays (mobile nav, palette, account menu,
 * event drawer, sign-in modal). Overlays keep Tab inside their panel and
 * return focus to the control that opened them.
 */

export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function hiddenByAncestor(el: HTMLElement): boolean {
  if (typeof el.closest !== "function") return false;
  return Boolean(el.closest('[aria-hidden="true"], [hidden], [inert], fieldset[disabled]'));
}

export function focusableElements(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.hasAttribute("disabled") &&
      !el.hasAttribute("hidden") &&
      el.getAttribute("aria-hidden") !== "true" &&
      !hiddenByAncestor(el),
  );
}

/** Keep Tab / Shift+Tab inside root. A no-op for every other key. */
export function trapTabKey(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">,
  root: HTMLElement | null,
): void {
  if (event.key !== "Tab" || !root) return;
  const items = focusableElements(root);
  if (items.length === 0) {
    event.preventDefault();
    root.focus?.();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const inside =
    !!active &&
    typeof Node !== "undefined" &&
    active instanceof Node &&
    active !== root &&
    root.contains(active);
  if (!inside) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Trap Tab while active and restore focus to the opener on close.
 * `initialFocus` defaults to the first focusable control; use "container"
 * when the dialog card itself should take focus (it needs tabIndex -1).
 */
export function useFocusTrap<T extends HTMLElement>(
  active: boolean,
  rootRef: { current: T | null },
  initialFocus: "first" | "container" = "first",
): void {
  useEffect(() => {
    if (!active || typeof window === "undefined" || typeof document === "undefined") return;
    const root = rootRef.current;
    const opener =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target =
      initialFocus === "container" ? root : focusableElements(root)[0] ?? root;
    target?.focus?.();
    const onKey = (event: KeyboardEvent) => trapTabKey(event, rootRef.current);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener && opener.isConnected) opener.focus();
    };
    // rootRef is a stable ref object; active and initialFocus are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, initialFocus]);
}
