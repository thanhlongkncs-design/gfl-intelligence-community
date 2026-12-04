import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";
import { seedTestData } from "../backend/dbCommand.ts";

export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test"))
    throw new Error(
      "TEST_DATABASE_URL must end in _test (disposable browser database)",
    );
  process.env.GFL_DATA_MODE = "TEST";
  process.env.NODE_ENV = "test";
  const pool = openDatabase(url);
  try {
    await migrate(pool);
    await seedTestData(pool);
    await pool.query(
      "INSERT INTO gfl_users(id,email,password_hash,active) VALUES($1,$2,$3,true) ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash,active=true",
      [
        randomUUID(),
        "browser@gfl.test",
        await bcrypt.hash("B1-browser-test-password", 12),
      ],
    );
  } finally {
    await pool.end();
  }
}
