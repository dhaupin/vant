import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  LaneRow,
  isValidBase64,
  laneAvailabilityText,
  needsSharePayload,
} from "../src/modules/carriers";

describe("Carriers lane rows", () => {
  it("shows declared-absent lanes as not built yet with their blocker, not as an error", () => {
    const blocker = "no GDScript runner is bound to a vant lane";
    const html = renderToString(
      <LaneRow
        lane={{
          id: "gdscript",
          kind: "builtin",
          carries: "code-gdscript",
          available: false,
          family: "payload",
          blocker,
          note: "a GDScript payload rides the stone frame",
        }}
      />,
    );
    expect(html).toContain("Declared, not built yet");
    expect(html).toContain(blocker);
    expect(html).not.toContain("text-err");
    expect(html).not.toContain("Not available right now");
  });

  it("shows the note for available lanes and falls back to the note when no blocker is sent", () => {
    expect(
      laneAvailabilityText({ available: true, note: "The traveler object verbatim" }),
    ).toBe("The traveler object verbatim");
    expect(laneAvailabilityText({ available: false, note: "raster lane" })).toBe(
      "Declared, not built yet — raster lane",
    );
    expect(laneAvailabilityText({ available: false })).toBe("Declared, not built yet.");
  });

  it("shows built payload lanes as available with their note, not as not built", () => {
    const html = renderToString(
      <LaneRow
        lane={{
          id: "gdscript",
          kind: "builtin",
          carries: "code-gdscript",
          available: true,
          family: "payload",
          note: "Carries GDScript source in the stone frame; does not run it.",
        }}
      />,
    );
    expect(html).toContain("Carries GDScript source in the stone frame");
    expect(html).not.toContain("Declared, not built yet");
  });
});

describe("Share payload helpers", () => {
  it("asks for the right payload per lane and nothing for other lanes", () => {
    expect(needsSharePayload("gdscript")).toBe("code");
    expect(needsSharePayload("binary")).toBe("base64");
    expect(needsSharePayload("png")).toBeNull();
    expect(needsSharePayload("qr")).toBeNull();
    expect(needsSharePayload("my-plate")).toBeNull();
  });

  it("accepts standard base64 with whitespace and rejects bad bodies", () => {
    expect(isValidBase64("AAECAw==")).toBe(true);
    expect(isValidBase64("AAEC\nAw==")).toBe(true);
    expect(isValidBase64("AAECAw")).toBe(true);
    expect(isValidBase64("")).toBe(false);
    expect(isValidBase64("not base64!")).toBe(false);
    expect(isValidBase64("A")).toBe(false);
    expect(isValidBase64("AA=A")).toBe(false);
  });
});
