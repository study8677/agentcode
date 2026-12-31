import { defineConfig } from "prisma/config";

const url = process.env.DATABASE_URL?.trim();

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations"
  },
  // Generation is offline. Database commands must have an explicit target.
  datasource: url ? { url } : undefined
});
