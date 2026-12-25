import fs from "node:fs";
import path from "node:path";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Help } from "../src/frame/Tooltip";
import { CheckboxLabel, FieldLabel } from "../src/frame/FieldLabel";

/**
 * The Help marker is a sibling button, not a wrapper around the control it
 * explains. Field labels stay free of help text, and the control keeps its
 * label association through the generated id.
 */
describe("Help trigger and field labels", () => {
  it("renders the Help marker as a sibling button, never a nested button", () => {
    const html = renderToString(
      <Help text="Opens the docs">
        <button type="button">Open docs</button>
      </Help>,
    );
    expect(html).not.toContain('role="button"');
    expect(html.match(/<button\b/g) ?? []).toHaveLength(2);
    expect(html).toMatch(/<button[^>]*>Open docs<\/button>\s*<button[^>]*aria-label="Help: Opens the docs"/);
  });

  it("renders a lone Help marker when there is no child control", () => {
    const html = renderToString(<Help text="Section help" />);
    expect(html.match(/<button\b/g) ?? []).toHaveLength(1);
    expect(html).toContain('aria-label="Help: Section help"');
  });

  it("keeps the Help marker outside a field label so the label stays clean", () => {
    const html = renderToString(
      <FieldLabel className="block" label={<span>Guest token</span>} help="Paste a guest token.">
        <input data-testid="guest-token" />
      </FieldLabel>,
    );
    const label = html.match(/<label[^>]*>([\s\S]*?)<\/label>/)?.[1] ?? "";
    expect(label).toContain("Guest token");
    expect(label).not.toContain("Help");
    expect(label).not.toContain("?");
    expect(html.indexOf("</label>")).toBeLessThan(html.indexOf('aria-label="Help:'));
    const forId = html.match(/<label for="([^"]+)"/)?.[1];
    expect(forId).toBeTruthy();
    expect(html).toMatch(new RegExp(`<input[^>]*id="${forId}"`));
  });

  it("keeps the Help marker outside a checkbox label", () => {
    const html = renderToString(
      <CheckboxLabel
        className="flex items-center gap-2"
        label="Start enabled"
        help="Starts the timer enabled."
      >
        <input type="checkbox" />
      </CheckboxLabel>,
    );
    const label = html.match(/<label[^>]*>([\s\S]*?)<\/label>/)?.[1] ?? "";
    expect(label).toContain("Start enabled");
    expect(label).not.toContain("Help");
    expect(label).not.toContain("?");
    expect(html.indexOf("</label>")).toBeLessThan(html.indexOf('aria-label="Help:'));
  });

  it("keeps a checkbox Help marker aligned when the layout pushes the row to the end", () => {
    const html = renderToString(
      <CheckboxLabel
        className="flex items-end gap-2 pb-1 text-xs font-medium text-ink-soft"
        label="Start enabled"
        help="Starts the timer enabled."
      >
        <input type="checkbox" />
      </CheckboxLabel>,
    );
    expect(html).toMatch(
      /^<div class="flex items-end gap-2 pb-1"><span class="inline-flex items-center gap-1">/,
    );
    expect(html).toMatch(/<span class="inline-flex shrink-0 items-center"><button[^>]*aria-label="Help:/);
  });

  it("keeps label typography off the field wrapper so controls keep their own type", () => {
    const html = renderToString(
      <FieldLabel
        className="block text-[10px] font-semibold uppercase tracking-wider text-ink-soft"
        label="Name"
        help="Name help."
      >
        <input className="text-sm" />
      </FieldLabel>,
    );
    const wrapper = html.match(/^<div class="([^"]*)"/)?.[1] ?? "";
    expect(wrapper).toContain("block");
    expect(wrapper).not.toContain("text-[10px]");
    expect(wrapper).not.toContain("font-semibold");
    expect(wrapper).not.toContain("uppercase");
    expect(wrapper).not.toContain("tracking-wider");
    expect(wrapper).not.toContain("text-ink-soft");
    expect(html).toMatch(
      /<span class="[^"]*text-\[10px\][^"]*font-semibold[^"]*uppercase[^"]*tracking-wider[^"]*text-ink-soft/,
    );
  });

  it("keeps no Help marker inside a raw label tag anywhere in src", () => {
    const srcDir = path.resolve(__dirname, "../src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".tsx")) files.push(full);
      }
    };
    walk(srcDir);
    const bad: string[] = [];
    let labelCount = 0;
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)) {
        labelCount += 1;
        if (/<Help\b/.test(match[1])) {
          const line = text.slice(0, match.index ?? 0).split("\n").length;
          bad.push(`${path.relative(srcDir, file)}:${line}`);
        }
      }
    }
    expect(labelCount).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});
