import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveKeys } from "./tokens.js";

describe("AUTH_SECRET", () => {
  it("accepts the same secret in base64 and base64url form, with the same keys", () => {
    // Find bytes whose base64 uses + or /, so the base64url form really differs.
    let bytes = randomBytes(32);
    while (!/[+/]/.test(bytes.toString("base64"))) bytes = randomBytes(32);
    const standard = deriveKeys(bytes.toString("base64"));
    const url = deriveKeys(bytes.toString("base64url"));
    expect(Buffer.from(url.sign).equals(Buffer.from(standard.sign))).toBe(true);
  });

  it("still refuses a passphrase and a repeated byte", () => {
    expect(() => deriveKeys("correct horse battery staple, but long enough to be 32 bytes")).toThrow(/AUTH_SECRET/);
    expect(() => deriveKeys(Buffer.alloc(32, 7).toString("base64"))).toThrow(/AUTH_SECRET/);
  });
});
