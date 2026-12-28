// Holds a write transaction open until the parent kills this process. Used by the feasibility
// check. The address and token arrive in the environment, never on the command line.
import { SqliteDatabase } from '../server/db/sqlite.js';
import { TursoDatabase } from '../server/db/turso.js';

const { FEAS_FILE, FEAS_URL, FEAS_TOKEN } = process.env;
const db = FEAS_FILE ? new SqliteDatabase(FEAS_FILE) : await TursoDatabase.open({ url: FEAS_URL, authToken: FEAS_TOKEN });
await db.transaction(async (tx) => {
  await tx.run("INSERT INTO feas_kill (note) VALUES ('from the killed process')");
  process.stdout.write('holding\n');
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
