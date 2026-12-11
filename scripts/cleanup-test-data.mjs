// Remove clearly marked test data from a bytrix database.
//
//   DATABASE_URL=... node scripts/cleanup-test-data.mjs            # dry run: lists what would go
//   DATABASE_URL=... node scripts/cleanup-test-data.mjs --apply    # deletes in one transaction
//
// Test records are selected by name only:
//   properties  name starts with "ТЕСТ" or contains "WH-DEMO"
//   users       full name starts with "ТЕСТ", or is "Без назначенного доступа"
//   tickets     title contains "ТЕСТ" (upper case)
// Everything that hangs off a selected property, unit or ticket goes with it.
// Users never cascade: anything else that still points at a removed user, and
// any finance or 1C record touched by the cleanup, stops the run (nothing is
// written). The audit log is kept as history. Runs through the app's own
// transaction: write lock, reference checks, audit entry, live-client refresh.
import { openDatabase } from "../apps/api/src/persistence/database.js";
import { tables } from "../apps/api/src/persistence/schema.js";

const apply = process.argv.includes("--apply");
const TEST_PROPERTY = (p) => /^\s*ТЕСТ/.test(p.name ?? "") || /WH-DEMO/i.test(p.name ?? "");
const TEST_USER = (u) => /^\s*ТЕСТ/.test(u.full_name ?? "") || (u.full_name ?? "").trim() === "Без назначенного доступа";
const TEST_TICKET = (t) => /ТЕСТ/.test(t.title ?? "");

// Finance and 1C exchange: never removed by this script.
const PROTECTED = new Set([
  "accounting_sources", "external_links", "personal_accounts", "account_statements",
  "exchange_inbox", "exchange_outbox", "billing_invoices", "billing_payments",
  "integration_reports", "integration_circuits", "import_batches", "import_approvals",
  "operating_expenses",
]);
// Rows that only exist for a user and go with that user.
const PERSONAL = new Set([
  "user_assignments", "notification_preferences", "notification_deliveries", "notification_reads",
  "otp_bindings", "bot_link_codes", "password_resets", "auth_challenges",
]);
const KEEP = new Set(["audit_log"]);

const label = (table, row) =>
  row.name ?? row.full_name ?? row.title ?? row.number ?? row.contract_number ?? row.contractNumber ?? row.id ??
  (tables[table]?.key ?? []).map((k) => row[k]).join(" / ");

class DryRun extends Error {}
// Row identity as stored: some tables are keyed by other columns (ticket_workflows by ticketId).
const keyOf = (table, row) => (tables[table]?.key ?? ["id"]).map((k) => row[k]).join("\u0000");

const db = await openDatabase({ databaseUrl: process.env.DATABASE_URL });
let report;
try {
  await db.requestScope({ source: "cleanup-test-data" }, async () => {
    const data = db.data;
    const removed = new Map(); // table -> Map(id -> row)
    const mark = (table, row) => {
      if (!removed.has(table)) removed.set(table, new Map());
      const key = keyOf(table, row);
      if (removed.get(table).has(key)) return false;
      removed.get(table).set(key, row);
      return true;
    };
    for (const p of data.properties) if (TEST_PROPERTY(p)) mark("properties", p);
    for (const t of data.tickets) if (TEST_TICKET(t)) mark("tickets", t);
    const users = data.users.filter(TEST_USER);
    for (const u of users) mark("users", u);
    const userIds = new Set(users.map((u) => u.id));

    const scalarRefs = (row) =>
      Object.entries(row).filter(([key, value]) => key !== "id" && typeof value === "string");
    const blockers = [];
    // Cascade from entities (not users) to a fixed point.
    for (let changed = true; changed; ) {
      changed = false;
      const ids = new Set();
      for (const [table, rows] of removed) if (table !== "users") for (const row of rows.values()) if (row.id) ids.add(row.id);
      for (const [table, rows] of Object.entries(data)) {
        if (!Array.isArray(rows) || KEEP.has(table) || table === "users") continue;
        for (const row of rows) {
          if (!row || removed.get(table)?.has(keyOf(table, row))) continue;
          const hit = scalarRefs(row).find(([, v]) => ids.has(v));
          if (!hit) continue;
          if (PROTECTED.has(table)) {
            if (!blockers.some((b) => b.row === row))
              blockers.push({ table, row, reason: `финансы/1С ссылаются на удаляемое (${hit[0]})` });
            continue;
          }
          changed = mark(table, row) || changed;
        }
      }
    }
    // Personal rows of removed users.
    for (const table of PERSONAL)
      for (const row of data[table] ?? [])
        if (row && scalarRefs(row).some(([, v]) => userIds.has(v))) mark(table, row);
    // Anything else still pointing at a removed user or entity is a blocker.
    const gone = new Set([...removed.values()].flatMap((m) => [...m.values()].map((r) => r.id).filter(Boolean)));
    for (const [table, rows] of Object.entries(data)) {
      if (!Array.isArray(rows) || KEEP.has(table)) continue;
      for (const row of rows) {
        if (!row || removed.get(table)?.has(keyOf(table, row))) continue;
        const refs = Object.entries(row).flatMap(([k, v]) =>
          typeof v === "string" ? [[k, v]] : Array.isArray(v) ? v.filter((x) => typeof x === "string").map((x) => [k, x]) : []);
        const hit = refs.find(([k, v]) => k !== "id" && gone.has(v));
        if (hit && !blockers.some((b) => b.row === row))
          blockers.push({ table, row, reason: `остаётся и ссылается на удаляемое (${hit[0]})` });
      }
    }

    report = { removed, blockers };
    for (const [table, rows] of removed) {
      console.log(`${table}: ${rows.size}`);
      for (const row of [...rows.values()].slice(0, 30)) console.log(`   - ${label(table, row)}`);
      if (rows.size > 30) console.log(`   … и ещё ${rows.size - 30}`);
    }
    if (blockers.length) {
      console.log(`\nОСТАНОВЛЕНО: ${blockers.length} записей мешают удалению, ничего не изменено:`);
      for (const b of blockers.slice(0, 50)) console.log(`   ! ${b.table} «${label(b.table, b.row)}»: ${b.reason}`);
      throw new DryRun();
    }
    if (!apply) {
      console.log("\nПробный запуск: ничего не изменено. Для удаления добавьте --apply.");
      throw new DryRun();
    }
    for (const [table, rows] of removed) {
      const keep = data[table].filter((row) => !rows.has(keyOf(table, row)));
      data[table].splice(0, data[table].length, ...keep);
    }
  });
  if (apply && !report.blockers.length) console.log("\nУдалено.");
} catch (error) {
  if (!(error instanceof DryRun)) {
    console.error("Ошибка, ничего не изменено:", error.message);
    process.exitCode = 1;
  } else if (report?.blockers.length) process.exitCode = 2;
} finally {
  await db.close?.();
}
