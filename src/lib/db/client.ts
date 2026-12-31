import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";

import { positiveIntEnv } from "../env";

const globalForPrisma = globalThis as unknown as {
  agentCodeDb?: { client: PrismaClient; pool: Pool };
};

export class DatabaseUnavailableError extends Error {
  readonly code = "DATABASE_UNAVAILABLE";

  constructor(message = "Review data storage is not configured.", options?: ErrorOptions) {
    super(message, options);
    this.name = "DatabaseUnavailableError";
  }
}

export function getDb(): PrismaClient {
  if (globalForPrisma.agentCodeDb) {
    return globalForPrisma.agentCodeDb.client;
  }

  const connectionString = process.env.DATABASE_URL?.trim();

  if (!connectionString) {
    throw new DatabaseUnavailableError("DATABASE_URL is required for database access.");
  }

  let pool: Pool | undefined;
  try {
    pool = new Pool({
      connectionString,
      max: positiveIntEnv("DB_POOL_MAX", 10, 1000),
      idleTimeoutMillis: positiveIntEnv("DB_POOL_IDLE_TIMEOUT_MS", 30_000),
      connectionTimeoutMillis: positiveIntEnv("DB_POOL_CONNECT_TIMEOUT_MS", 5_000)
    });
    const client = new PrismaClient({ adapter: new PrismaPg(pool) });
    globalForPrisma.agentCodeDb = { client, pool };
    return client;
  } catch (error) {
    void pool?.end().catch(() => {});
    throw new DatabaseUnavailableError("Failed to initialize the PostgreSQL data store.", { cause: error });
  }
}

export async function closeDb(): Promise<void> {
  const db = globalForPrisma.agentCodeDb;
  if (!db) return;

  delete globalForPrisma.agentCodeDb;
  try {
    await db.client.$disconnect();
  } finally {
    // PrismaPg leaves externally supplied pools open.
    await db.pool.end();
  }
}
