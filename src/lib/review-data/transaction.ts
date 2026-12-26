import { setTimeout as delay } from "node:timers/promises";

import { ReviewDataError } from "./errors";

export function hasPrismaCode(error: unknown, code: string) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// Retry the complete read/modify/write operation with a fresh serializable snapshot.
export async function retryReviewWrite<T>(write: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await write();
    } catch (error) {
      if (!hasPrismaCode(error, "P2034") && !hasPrismaCode(error, "P2002")) throw error;
      if (retry >= 2) {
        throw new ReviewDataError("WRITE_CONFLICT", "Concurrent review update. Please retry.", 409);
      }
      await delay(10 * 2 ** retry);
    }
  }
}
