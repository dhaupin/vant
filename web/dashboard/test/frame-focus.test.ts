import { describe, expect, it, vi } from "vitest";
import { focusableElements, trapTabKey } from "../src/frame/focus";

/** Focus helpers keep Tab inside overlays without needing a DOM in SSR tests. */

function fakeRoot() {
  const first = {
    tabIndex: 0,
    hasAttribute: () => false,
    getAttribute: () => null,
    focus: vi.fn(),
  };
  const last = {
    tabIndex: 0,
    hasAttribute: () => false,
    getAttribute: () => null,
    focus: vi.fn(),
  };
  const root = {
    tabIndex: -1,
    focus: vi.fn(),
    contains: () => false,
    querySelectorAll: () => [first, last],
  };
  return { root, first, last };
}

describe("frame focus helpers", () => {
  it("returns no focusable items for a missing root", () => {
    expect(focusableElements(null)).toEqual([]);
  });

  it("skips disabled or hidden controls", () => {
    const visible = {
      tabIndex: 0,
      hasAttribute: () => false,
      getAttribute: () => null,
    };
    const disabled = {
      tabIndex: 0,
      hasAttribute: (name: string) => name === "disabled",
      getAttribute: () => null,
    };
    const hidden = {
      tabIndex: 0,
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-hidden" ? "true" : null),
    };
    const root = {
      querySelectorAll: () => [visible, disabled, hidden],
    } as unknown as HTMLElement;
    expect(focusableElements(root)).toEqual([visible]);
  });

  it("moves forward to the first control and backward to the last when focus is outside", () => {
    const { root, first, last } = fakeRoot();
    const forward = { key: "Tab", shiftKey: false, preventDefault: vi.fn() };
    trapTabKey(forward, root as unknown as HTMLElement);
    expect(forward.preventDefault).toHaveBeenCalledTimes(1);
    expect(first.focus).toHaveBeenCalledTimes(1);

    const backward = { key: "Tab", shiftKey: true, preventDefault: vi.fn() };
    trapTabKey(backward, root as unknown as HTMLElement);
    expect(backward.preventDefault).toHaveBeenCalledTimes(1);
    expect(last.focus).toHaveBeenCalledTimes(1);
  });

  it("ignores non-Tab keys", () => {
    const { root, first, last } = fakeRoot();
    const event = { key: "Enter", shiftKey: false, preventDefault: vi.fn() };
    trapTabKey(event, root as unknown as HTMLElement);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(first.focus).not.toHaveBeenCalled();
    expect(last.focus).not.toHaveBeenCalled();
  });
});
