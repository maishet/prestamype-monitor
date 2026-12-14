import type { SessionStore } from "../application/ports.js";
import type { EncryptedSession } from "../domain/types.js";
import { encryptSession } from "./session-crypto.js";

/**
 * Stores each session the site renews during a run, encrypted.
 *
 * Only over the session this run was loaded from: one captured by hand in the
 * meantime is newer than anything the run still holds, and stays.
 */
export function sessionRenewer(
  store: Required<Pick<SessionStore, "replaceEncryptedSession">>,
  key: Uint8Array,
  loaded: EncryptedSession,
): (storageState: object) => Promise<void> {
  let previousIv: string | null = loaded.iv;
  return async (storageState) => {
    if (previousIv === null) return;
    const next = encryptSession(storageState, key);
    if (await store.replaceEncryptedSession(next, previousIv)) {
      previousIv = next.iv;
      return;
    }
    previousIv = null;
    console.warn("A newer session was captured meanwhile; keeping that one");
  };
}
