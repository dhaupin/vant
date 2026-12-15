import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LaneRow, laneAvailabilityText } from "../src/modules/carriers";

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
});
