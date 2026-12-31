import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { closeDb, DatabaseUnavailableError, getDb } from "../../src/lib/db";

afterEach(async () => {
  await closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("database lifecycle", () => {
  it.each([undefined, "  "])("never supplies a fallback migration target for %s", async (url) => {
    vi.stubEnv("DATABASE_URL", url);
    vi.resetModules();
    const { default: config } = await import("../../prisma.config");
    expect(config.datasource?.url).toBeUndefined();
  });

  it("requires an explicit runtime URL", () => {
    vi.stubEnv("DATABASE_URL", " ");
    expect(getDb).toThrow(DatabaseUnavailableError);
  });

  it("shares one client in production and closes both resources exactly once", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/test");
    vi.stubEnv("DB_POOL_MAX", "4");
    vi.stubEnv("DB_POOL_IDLE_TIMEOUT_MS", "-1");
    vi.stubEnv("DB_POOL_CONNECT_TIMEOUT_MS", "1234");
    const end = vi.spyOn(Pool.prototype, "end");
    const first = getDb();
    expect(getDb()).toBe(first);
    const disconnect = vi.spyOn(first, "$disconnect");
    await closeDb();
    await closeDb();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    expect(end.mock.contexts[0]).toMatchObject({
      options: { max: 4, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 1234 }
    });
    expect(getDb()).not.toBe(first);
  });

  it("releases the pool and clears stale state even after disconnect errors", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/test");
    const first = getDb();
    const end = vi.spyOn(Pool.prototype, "end");
    vi.spyOn(first, "$disconnect").mockRejectedValueOnce(new Error("disconnect failure"));
    await expect(closeDb()).rejects.toThrow("disconnect failure");
    expect(end).toHaveBeenCalledOnce();
    expect(getDb()).not.toBe(first);
  });
});
