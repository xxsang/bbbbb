import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

// Exercise production store methods and transaction boundaries with real SQLite.
// No D1 routing/network behavior is simulated or claimed by this adapter.
export function sqliteD1(beforeLastMigration = false) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const names = readdirSync(new URL("../../migrations/", import.meta.url)).filter((name) => name.endsWith(".sql")).sort();
  for (const name of beforeLastMigration ? names.slice(0, -1) : names) {
    sqlite.exec(readFileSync(new URL(`../../migrations/${name}`, import.meta.url), "utf8"));
  }
  class Statement {
    private values: (string | number | null)[] = [];
    constructor(private readonly sql: string) {}
    bind(...values: (string | number | null)[]) { this.values = values; return this; }
    execute() {
      const results = sqlite.prepare(this.sql).all(...this.values);
      return { success: true, results, meta: { changes: Number(sqlite.prepare("SELECT changes() AS count").get()?.count ?? 0) } };
    }
    async run() { return this.execute(); }
    async all() { return this.execute(); }
    async first() { return sqlite.prepare(this.sql).get(...this.values) ?? null; }
  }
  const database = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  return { sqlite, database, close: () => sqlite.close() };
}
