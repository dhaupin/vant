import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Help and confirmation coverage pins. Every dashboard module must carry the
 * shared Help marker somewhere in its pages, every confirmation dialog that
 * uses the shared Modal must explain its effect through `detail`, and help
 * copy must stay non-empty and free of em and en dashes.
 */

const MODULES_DIR = path.resolve(__dirname, "../src/modules");
const FRAME_DIR = path.resolve(__dirname, "../src/frame");

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsxFiles(full));
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function moduleDirs(): string[] {
  return fs
    .readdirSync(MODULES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Literal help copy passed through shared help props and help fields. */
function helpPropCopies(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/\bhelp\s*(?:=|:)\s*(?:"([^"]*)"|`([^`]*)`)/g)) {
    out.push(match[1] ?? match[2] ?? "");
  }
  return out;
}

/** Literal strings inside a Help tag, including ternaries and templates. */
function helpTagCopies(text: string): string[] {
  const out: string[] = [];
  for (const tag of text.matchAll(/<Help\b[\s\S]*?>/g)) {
    for (const match of tag[0].matchAll(/(?:"([^"]*)"|`([^`]*)`)/g)) {
      out.push(match[1] ?? match[2] ?? "");
    }
  }
  return out;
}

/** Literal detail prop copy used by shared panels and Modal dialogs. */
function detailPropCopies(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/\bdetail\s*=\s*(?:"([^"]*)"|`([^`]*)`)/g)) {
    out.push(match[1] ?? match[2] ?? "");
  }
  return out;
}

describe("dashboard help coverage", () => {
  it("gives every module at least one Help marker", () => {
    const missing: string[] = [];
    for (const mod of moduleDirs()) {
      const files = tsxFiles(path.join(MODULES_DIR, mod));
      const text = files.map((file) => fs.readFileSync(file, "utf8")).join("\n");
      if (!/<Help\b/.test(text)) missing.push(mod);
    }
    expect(missing).toEqual([]);
  });

  it("imports Help wherever a module renders a Help marker", () => {
    const broken: string[] = [];
    for (const mod of moduleDirs()) {
      for (const file of tsxFiles(path.join(MODULES_DIR, mod))) {
        const text = fs.readFileSync(file, "utf8");
        if (/<Help\b/.test(text) && !/import\s*\{[^}]*\bHelp\b[^}]*\}\s*from\s*["'](?:\.\.\/)+frame\/Tooltip["']/.test(text)) {
          broken.push(path.relative(MODULES_DIR, file));
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("gives every Help tag a text prop", () => {
    const bad: string[] = [];
    for (const file of [...tsxFiles(MODULES_DIR), ...tsxFiles(FRAME_DIR)]) {
      const text = fs.readFileSync(file, "utf8");
      for (const tag of text.matchAll(/<Help\b[\s\S]*?>/g)) {
        if (!/\btext\s*=/.test(tag[0])) bad.push(path.relative(path.resolve(MODULES_DIR, ".."), file));
      }
    }
    expect(bad).toEqual([]);
  });

  it("explains every shared Modal confirmation with detail copy", () => {
    const missing: string[] = [];
    for (const file of [...tsxFiles(MODULES_DIR), ...tsxFiles(FRAME_DIR)]) {
      if (path.basename(file) === "Lander.tsx") continue; // lander Modal has no detail prop
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/<Modal\b/g)) {
        const block = text.slice(match.index ?? 0, (match.index ?? 0) + 1200);
        const close = block.indexOf("</Modal>");
        const openEnd = block.search(/\bdetail=/);
        if (openEnd === -1 || (close !== -1 && openEnd > close)) {
          missing.push(`${path.relative(path.resolve(MODULES_DIR, ".."), file)}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("renders a Help marker in every module entry file", () => {
    const missing: string[] = [];
    for (const mod of moduleDirs()) {
      const entry = path.join(MODULES_DIR, mod, "index.tsx");
      if (!fs.existsSync(entry) || !/<Help\b/.test(fs.readFileSync(entry, "utf8"))) missing.push(mod);
    }
    expect(missing).toEqual([]);
  });

  it("never renders an empty Help text, help prop, or detail prop", () => {
    const bad: string[] = [];
    for (const file of [...tsxFiles(MODULES_DIR), ...tsxFiles(FRAME_DIR)]) {
      const text = fs.readFileSync(file, "utf8");
      const emptyProps = [...helpPropCopies(text), ...helpTagCopies(text), ...detailPropCopies(text)].some(
        (copy) => copy.trim().length === 0,
      );
      if (emptyProps) bad.push(path.relative(path.resolve(MODULES_DIR, ".."), file));
    }
    expect(bad).toEqual([]);
  });

  it("keeps Help text, help prop, and detail copy free of em and en dashes", () => {
    const bad: string[] = [];
    for (const file of [...tsxFiles(MODULES_DIR), ...tsxFiles(FRAME_DIR)]) {
      const text = fs.readFileSync(file, "utf8");
      const copies = [...helpPropCopies(text), ...helpTagCopies(text), ...detailPropCopies(text)];
      if (copies.some((copy) => /[\u2013\u2014]/.test(copy))) bad.push(path.basename(file));
    }
    expect(bad).toEqual([]);
  });
});
