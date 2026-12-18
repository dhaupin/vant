import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeBoard,
  eventsSnapshot,
  reconnectBoard,
  setDesiredProperty,
} from "../src/frame/events";

/** One fake EventSource lets us verify property-scoped rings and reconnect. */

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; type: string }) => void) | null = null;
  private listeners = new Map<string, Array<() => void>>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(name: string, fn: () => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }

  emit(name: string) {
    for (const fn of this.listeners.get(name) ?? []) fn();
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

afterEach(() => {
  closeBoard();
  FakeEventSource.instances = [];
  vi.unstubAllGlobals();
});

describe("live event fanout", () => {
  it("clears old events on a property switch and reconnects the active stream", () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);

    setDesiredProperty("alpha");
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(eventsSnapshot().property).toBe("alpha");

    const first = FakeEventSource.instances[0];
    first.onmessage?.({
      data: JSON.stringify({ tapType: "agent:spawned", name: "one" }),
      type: "message",
    });
    expect(eventsSnapshot().ring).toHaveLength(1);

    setDesiredProperty("beta");
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(eventsSnapshot().property).toBe("beta");
    expect(eventsSnapshot().ring).toEqual([]);
    expect(first.closed).toBe(true);

    reconnectBoard();
    expect(FakeEventSource.instances).toHaveLength(3);
    expect(eventsSnapshot().property).toBe("beta");

    closeBoard();
    expect(FakeEventSource.instances[2].closed).toBe(true);
    expect(eventsSnapshot().status).toBe("idle");
    expect(eventsSnapshot().ring).toEqual([]);
  });

  it("does not reconnect when no property is desired", () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    reconnectBoard();
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});
