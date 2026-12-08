import { initDatabase } from "./db.ts";
import { PayRailLedger } from "./ledger.ts";
import { logStructured } from "./pii.ts";
import { createPayRailServer } from "./server.ts";

const port = Number(process.env.PORT ?? 8080);
const dbPath = process.env.PAYRAIL_DB_PATH ?? ":memory:";

const db = initDatabase(dbPath);
const ledger = new PayRailLedger(db);
const server = createPayRailServer(ledger);

server.listen(port, "0.0.0.0", () => {
  logStructured("INFO", "payrail_server_started", "boot", { port, dbPath });
});
