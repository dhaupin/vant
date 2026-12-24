import fs from "node:fs";
import path from "node:path";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Help } from "../src/frame/Tooltip";
import { Progress } from "../src/frame/ui";
import { Lander } from "../src/frame/Lander";
import { AuthGate } from "../src/frame/AuthGate";
import { themeIsDark } from "../src/frame/Frame";
import { focusableElements } from "../src/frame/focus";
import {
  PaletteResults,
  buildPaletteEntries,
  paletteOptionId,
} from "../src/frame/CommandPalette";

/**
 * Round 357 dashboard frame accessibility and polish pins:
 *   1. Theme tokens keep body copy at WCAG AAA (7:1) and controls at AA.
 *   2. Reduced motion stops animations and transitions.
 *   3. Help is a separate `?` button, not a button wrapper around controls.
 *   4. The lander has a skip link and main anchor; overlays skip hidden controls.
 *   5. Progress and command palette expose accessible names and state.
 */

const CSS = fs.readFileSync(path.resolve(__dirname, "../src/styles/index.css"), "utf8");

function themeTokens(selector: ":root" | ".dark"): Record<string, string> {
  const escaped = selector === ":root" ? ":root" : "\\.dark";
  const block = CSS.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\}`))?.[1] ?? "";
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})/g)) {
    tokens[match[1]] = match[2];
  }
  return tokens;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("dashboard theme contrast", () => {
  for (const selector of [":root", ".dark"] as const) {
    const name = selector === ":root" ? "light" : "dark";

    it(`${name} body copy meets WCAG AAA and controls meet AA`, () => {
      const t = themeTokens(selector);
      expect(Object.keys(t)).toEqual(
        expect.arrayContaining(["paper", "surface", "ink", "ink-soft", "accent", "accent-deep", "moss", "err"]),
      );
      for (const background of [t.paper, t.surface]) {
        expect(contrast(t.ink, background)).toBeGreaterThanOrEqual(7);
        expect(contrast(t["ink-soft"], background)).toBeGreaterThanOrEqual(7);
        for (const foreground of [t.accent, t["accent-deep"], t.moss, t.err]) {
          expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(contrast(t.paper, t.accent)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.paper, t["accent-deep"])).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("sets the native color scheme for each theme", () => {
    expect(CSS).toMatch(/html\s*\{[^}]*color-scheme:\s*light;/);
    expect(CSS).toMatch(/html\.dark\s*\{[^}]*color-scheme:\s*dark;/);
  });

  it("follows the system theme through the resolver", () => {
    expect(themeIsDark("light", true)).toBe(false);
    expect(themeIsDark("dark", false)).toBe(true);
    expect(themeIsDark("system", true)).toBe(true);
    expect(themeIsDark("system", false)).toBe(false);
  });

  it("stops animation and transitions when the browser asks for reduced motion", () => {
    const rule = CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(rule).toContain("animation-duration: 0.01ms !important");
    expect(rule).toContain("animation-iteration-count: 1 !important");
    expect(rule).toContain("transition-duration: 0.01ms !important");
    expect(rule).toContain("scroll-behavior: auto !important");
  });
});

describe("dashboard frame accessibility", () => {
  it("renders Help as a separate button next to the control it explains", () => {
    const html = renderToString(
      <Help text="Saves the current form">
        <button type="button">Save</button>
      </Help>,
    );
    const childAt = html.indexOf(">Save</button>");
    const helpAt = html.indexOf('aria-label="Help: Saves the current form"');
    expect(childAt).toBeGreaterThan(-1);
    expect(helpAt).toBeGreaterThan(childAt);
    expect(html).not.toContain('role="button"');
    expect(html.match(/<button/g)).toHaveLength(2);
  });

  it("gives the signed-out lander a skip link and a main anchor", () => {
    const html = renderToString(<Lander />);
    expect(html).toContain('data-testid="skip-link"');
    expect(html).toContain('href="#main"');
    expect(html).toMatch(/<main[^>]*id="main"/);
  });

  it("announces the session probe as a polite status", () => {
    const html = renderToString(
      <AuthGate>
        <p id="board">BOARD</p>
      </AuthGate>,
    );
    expect(html).toContain("Checking for a live session...");
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it("keeps hidden and disabled-fieldset controls out of the focus trap", () => {
    const base = {
      tabIndex: 0,
      hasAttribute: () => false,
      getAttribute: () => null,
    };
    const visible = { ...base, closest: () => null };
    const hiddenAncestor = {
      ...base,
      closest: (selector: string) => (selector.includes('aria-hidden="true"') ? {} : null),
    };
    const disabledFieldset = {
      ...base,
      closest: (selector: string) => (selector.includes("fieldset[disabled]") ? {} : null),
    };
    const root = {
      querySelectorAll: () => [visible, hiddenAncestor, disabledFieldset],
    } as unknown as HTMLElement;
    expect(focusableElements(root)).toEqual([visible]);
  });
});

describe("dashboard progress and command palette semantics", () => {
  it("labels progress bars with a name, range, and value text", () => {
    const html = renderToString(<Progress value={3} max={4} label="Setup progress" />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-label="Setup progress"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('aria-valuenow="75"');
    expect(html).toContain('aria-valuetext="75%"');
  });

  it("marks the active palette option and announces it", () => {
    const entries = buildPaletteEntries().filter(
      (entry) => entry.id === "action:workbench" || entry.id === "action:tools",
    );
    const html = renderToString(<PaletteResults results={entries} activeIndex={1} />);
    expect(html).toContain('role="listbox"');
    expect(html).toContain('id="command-palette-results"');
    expect(html).toContain(`id="${paletteOptionId(1)}"`);
    expect(html).toContain('role="option"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-selected="false"');
    expect(html).toContain('data-testid="command-palette-active"');
    expect(html).toContain("Active result: Open Tools explorer. Needs: Operator seat required");
  });
});
