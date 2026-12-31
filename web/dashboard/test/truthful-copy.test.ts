import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const copy = (rel: string) =>
  fs
    .readFileSync(path.join(ROOT, rel), "utf8")
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, " ");

describe("truthful UI copy pins", () => {
  it("the signed-out lander says the view is the pod's own cached copy and pod-only events", () => {
    const text = copy("src/frame/Lander.tsx");
    expect(text).toContain("Your agent OS, as this pod reports it.");
    expect(text).toContain("Memory and note panels show the pod's cached copy");
    expect(text).toContain("stays invisible until the pod restarts or writes that key or note itself");
    expect(text).toContain("only events the pod emits itself");
    expect(text).toContain("Work another process does appears in the records");
    expect(text).toContain("CLI commands and other processes do not appear here");
    expect(text).not.toContain("watched live");
    expect(text).not.toContain("as it happens");
    expect(text).not.toContain(">Live sessions<");
  });

  it("workbench calls its event list pod session events, not a live session stream", () => {
    const text = copy("src/modules/workbench/index.tsx");
    expect(text).toContain("Pod session events");
    expect(text).toContain("Pod session events for this task");
    expect(text).toContain("No pod session events yet.");
    expect(text).toContain("Pod event stream:");
    expect(text).toContain("the pod itself emits");
    expect(text).toContain("CLI commands and other processes do not appear here");
    expect(text).not.toMatch(/live session/i);
    expect(text).not.toMatch(/live stream/i);
    expect(text).not.toMatch(/live events/i);
  });

  it("brains and memory panels state the read-freshness law", () => {
    // The panels used to say another process's write "stays invisible until the
    // pod restarts". That was the read-cache defect (two 0.8.6 processes on one
    // brain never agreed on a read), fixed by validating the cache against the
    // file's change signature, so the copy now promises the opposite.
    const index = copy("src/modules/brains/index.tsx");
    const notes = copy("src/modules/brains/note-actions.tsx");
    const memory = copy("src/modules/brains/memory-actions.tsx");
    expect(index).toContain("as the pod reads them now");
    expect(index).toContain("appears on the next read");
    expect(notes).toContain("as the pod reads them now");
    expect(notes).toContain("appears on the next read; this panel does");
    expect(memory).toContain("visible on the next read");
    expect(index).not.toContain("Read and search the notes on this pod");
    expect(notes).not.toContain("Read, list, and load notes from this pod's brain. Saving notes");
    expect(index).not.toContain("this pod last read them");
    expect(notes).not.toContain("this pod last read");
    expect(memory).not.toContain("stays invisible until the pod restarts");
    expect(index).not.toContain("does not appear until the pod restarts");
  });

  it("remaining dashboard copy scopes events and reads to what the pod returns", () => {
    const checks: Array<[string, string[], string[]]> = [
      [
        "src/modules/nature/index.tsx",
        ["Events the pod itself emits", "Connecting to the pod event stream"],
        ["Live events from leisure", "Connecting to the live stream"],
      ],
      ["src/modules/forum/index.tsx", ["as the pod reports them at this read"], ["Live forum counters"]],
      [
        "src/modules/streams/index.tsx",
        ["stream_stats summary from the pod at this read", "events this pod emits"],
        ["Live stream_stats summary", "for live events"],
      ],
      [
        "src/modules/live-board/index.tsx",
        ["Watch events the pod itself emits in one place"],
        ["Watch live events from this pod"],
      ],
      [
        "src/modules/market/index.tsx",
        ["Market events the pod has sent to this board"],
        ["Live market events"],
      ],
      [
        "src/modules/nodes/index.tsx",
        ["Pinned peers and status come from the pod's own answer"],
        ["live status"],
      ],
      [
        "src/modules/security/index.tsx",
        ["Reads the pod's sandbox counters", "counters and uptime as the pod reports them"],
        ["Live reads", "live counters"],
      ],
      ["src/modules/qos/index.tsx", ["reads the pod's state when it loads"], ["reads the live state"]],
      ["src/frame/ToolPage.tsx", ["tool list from the pod door"], ["live tool list"]],
      [
        "src/frame/registry.ts",
        ["Events the pod itself emits, grouped by type.", "session events the pod emits"],
        ["Live events from your pod", "live session"],
      ],
      ["src/frame/CommandPalette.tsx", ["pod session events"], ["live session stream"]],
      ["src/modules/agents/index.tsx", ["session events the pod itself emits"], ["live session events"]],
      ["src/modules/work/index.tsx", ["session events the pod itself emits"], ["live session events"]],
      ["src/modules/chat/index.tsx", ["events the pod itself emits"], ["live session events"]],
    ];
    for (const [file, required, forbidden] of checks) {
      const text = copy(file);
      for (const phrase of required) expect(text, `${file} should state: ${phrase}`).toContain(phrase);
      for (const phrase of forbidden) expect(text, `${file} must not claim: ${phrase}`).not.toContain(phrase);
    }
  });

  it("the relay page states when it reads the capabilities route", () => {
    const relay = copy("../relay/src/main.ts");
    expect(relay).toContain(
      "This deploy IS a relay. The page reads its capabilities route when it loads:",
    );
    expect(relay).not.toContain("verified live");
  });
});
