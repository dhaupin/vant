import { describe, expect, it } from "vitest";
import { openEnvelope, sealEnvelope } from "../src/lib/seal";

const KEY = "k".repeat(32);

describe("the sealed lane's hex field", () => {
  it("round-trips a genuinely sealed envelope (the stricter check over-rejects nothing)", async () => {
    const ct = await sealEnvelope("hello there", KEY);
    await expect(openEnvelope(ct, KEY)).resolves.toBe("hello there");
  });

  it("refuses a cipher field with trailing garbage instead of silently truncating it", async () => {
    // parseInt("1g", 16) answers 1, so a per-byte check accepted this field and
    // the caller got the generic "wrong key or corrupted data" story instead of
    // the hex refusal the validator claims.
    const ct = ["00".repeat(16), "00".repeat(12), "00".repeat(16), "1g"].join(":");
    await expect(openEnvelope(ct, KEY)).rejects.toThrow(/non-hex/);
  });

  it("refuses an odd-length hex field", async () => {
    const ct = ["00".repeat(16), "00".repeat(12), "00".repeat(16), "abc"].join(":");
    await expect(openEnvelope(ct, KEY)).rejects.toThrow(/odd-length/);
  });
});
