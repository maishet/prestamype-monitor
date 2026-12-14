import { describe, expect, it, vi } from "vitest";

import {
  decryptSession,
  encryptSession,
} from "../../src/security/session-crypto.js";
import { sessionRenewer } from "../../src/security/session-renewal.js";

const key = new Uint8Array(32).fill(7);
const state = (value: string) => ({
  cookies: [
    {
      name: "refresh_token",
      value,
      domain: ".prestamype.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax" as const,
    },
  ],
  origins: [],
});

describe("sessionRenewer", () => {
  it("replaces the session it was loaded from, then its own replacement", async () => {
    const replace = vi.fn(async (..._args: unknown[]) => {
      void _args;
      return true;
    });
    const loaded = encryptSession(state("first"), key);
    const renew = sessionRenewer(
      { replaceEncryptedSession: replace },
      key,
      loaded,
    );
    await renew(state("second"));
    await renew(state("third"));

    const [second, replacedFirst] = replace.mock.calls[0]! as [
      typeof loaded,
      string,
    ];
    const [third, replacedSecond] = replace.mock.calls[1]! as [
      typeof loaded,
      string,
    ];
    expect(replacedFirst).toBe(loaded.iv);
    expect(replacedSecond).toBe(second.iv);
    expect(decryptSession(second, key).cookies[0]!.value).toBe("second");
    expect(decryptSession(third, key).cookies[0]!.value).toBe("third");
    expect(JSON.stringify(second)).not.toContain("second");
  });

  it("leaves a session captured meanwhile alone, for the rest of the scan", async () => {
    const replace = vi.fn(async () => false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const renew = sessionRenewer(
        { replaceEncryptedSession: replace },
        key,
        encryptSession(state("first"), key),
      );
      await renew(state("second"));
      await renew(state("third"));
      expect(replace).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });
});
