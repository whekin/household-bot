import { createDbClient } from '@household/db'
import { sql } from 'drizzle-orm'

/**
 * Empty copies of tables in their own Postgres schema, for rules that hold across the
 * whole table and would trip over whatever else the test database contains.
 */
export async function createIsolatedSchema(databaseUrl: string, tables: readonly string[]) {
  const source = process.env.DB_SCHEMA || 'public'
  const name = `test_${crypto.randomUUID().replaceAll('-', '')}`
  const admin = createDbClient(databaseUrl, { dedicated: true, max: 1 })
  await admin.db.execute(sql`create schema ${sql.identifier(name)}`)
  for (const table of tables) {
    await admin.db.execute(
      sql`create table ${sql.identifier(name)}.${sql.identifier(table)} (like ${sql.identifier(source)}.${sql.identifier(table)} including all)`
    )
  }

  return {
    /** Builds a repository or client whose tables resolve to the copies. */
    connect<T>(create: () => T): T {
      const previous = process.env.DB_SCHEMA
      process.env.DB_SCHEMA = name
      try {
        return create()
      } finally {
        if (previous === undefined) delete process.env.DB_SCHEMA
        else process.env.DB_SCHEMA = previous
      }
    },
    async drop() {
      await admin.db.execute(sql`drop schema ${sql.identifier(name)} cascade`)
      await admin.close()
    }
  }
}
