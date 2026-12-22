import { describe, expect, it } from "vitest";
import { isHardPrivateIp, isPrivateIp } from "../functions/lib/relay-contract.cjs";

/**
 * Hardening pin for the vendored relay contract's IPv6-to-IPv4 unwrapping.
 * The WHATWG URL parser spells an IPv4-translated literal (RFC 2765,
 * ::ffff:0:0/96) as `::ffff:0:a9fe:a9fe`; without this branch the hop
 * guard judged it public and let the fetch reach cloud metadata.
 */
describe("relay contract: IPv4-translated IPv6 literals", () => {
  it("refuses the IPv4-translated metadata, loopback and LAN forms", () => {
    expect(isPrivateIp("::ffff:0:a9fe:a9fe")).toBe(true); // 169.254.169.254
    expect(isHardPrivateIp("::ffff:0:a9fe:a9fe")).toBe(true);
    expect(isPrivateIp("::ffff:0:7f00:1")).toBe(true); // 127.0.0.1
    expect(isPrivateIp("::ffff:0:a00:1")).toBe(true); // 10.0.0.1
  });

  it("keeps a public translated literal public (control)", () => {
    expect(isPrivateIp("::ffff:0:808:808")).toBe(false); // 8.8.8.8
    expect(isHardPrivateIp("::ffff:0:808:808")).toBe(false);
  });

  it("keeps the mapped, compatible and NAT64 forms working (controls)", () => {
    expect(isPrivateIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateIp("::a9fe:a9fe")).toBe(true);
    expect(isPrivateIp("64:ff9b::a9fe:a9fe")).toBe(true);
    expect(isPrivateIp("64:ff9b::808:808")).toBe(false);
    expect(isHardPrivateIp("::ffff:7f00:1")).toBe(false);
  });
});
