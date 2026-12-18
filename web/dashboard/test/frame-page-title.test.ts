import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BASE_DOCUMENT_TITLE,
  composeDocumentTitle,
  currentDocumentTitle,
  resetDocumentTitle,
  routeTitleForPath,
  setDocumentRoute,
  setDocumentUnread,
} from "../src/frame/page-title";

afterEach(() => {
  resetDocumentTitle();
  vi.unstubAllGlobals();
});

describe("route page titles", () => {
  it("uses the registry title for module routes and keeps the root title", () => {
    expect(routeTitleForPath("/")).toBe(BASE_DOCUMENT_TITLE);
    expect(routeTitleForPath("")).toBe(BASE_DOCUMENT_TITLE);
    expect(routeTitleForPath("/agents")).toBe("Agents - Bolete");
    expect(routeTitleForPath("/audit/")).toBe("Audit - Bolete");
    expect(routeTitleForPath("/onboarding")).toBe("Connect - Bolete");
    expect(routeTitleForPath("/terms")).toBe("Terms - Bolete");
    expect(routeTitleForPath("/privacy")).toBe("Privacy - Bolete");
    expect(routeTitleForPath("/not-a-route")).toBe(BASE_DOCUMENT_TITLE);
  });

  it("composes the unread count without doubling an old prefix", () => {
    expect(composeDocumentTitle("Agents - Bolete", 0)).toBe("Agents - Bolete");
    expect(composeDocumentTitle("Agents - Bolete", 3)).toBe("(3) Agents - Bolete");
    expect(composeDocumentTitle("(9) Agents - Bolete", 2)).toBe("(2) Agents - Bolete");
    expect(composeDocumentTitle("", -2)).toBe(BASE_DOCUMENT_TITLE);
  });

  it("keeps the route base and unread count in one title store", () => {
    const fakeDocument = { title: "" };
    vi.stubGlobal("document", fakeDocument);

    setDocumentRoute("/audit");
    expect(fakeDocument.title).toBe("Audit - Bolete");
    expect(currentDocumentTitle()).toBe("Audit - Bolete");

    setDocumentUnread(4);
    expect(fakeDocument.title).toBe("(4) Audit - Bolete");

    setDocumentRoute("/agents");
    expect(fakeDocument.title).toBe("(4) Agents - Bolete");

    setDocumentUnread(0);
    expect(fakeDocument.title).toBe("Agents - Bolete");

    resetDocumentTitle();
    expect(fakeDocument.title).toBe(BASE_DOCUMENT_TITLE);
  });
});
