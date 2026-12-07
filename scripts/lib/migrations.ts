import { createHash } from "node:crypto";

export type MigrationStatus = "APPLIED" | "BASELINE" | "FAILED";
export type MigrationFile = { version: number; name: string; checksum: string };
export type HistoryRow = { version: number; name: string; checksum: string; status: MigrationStatus };
export type Action = "APPLY" | "BASELINE" | "RETRY" | "SKIP";
export type Step = { version: number; name: string; action: Action };
export type Plan = { steps: Step[]; errors: string[] };

/** Tables of `db/01-ddl.sql`. A database that has all of them was built by `00-run-all.sql`. */
export const BASE_TABLES: readonly string[] = [
  "CB_CARD",
  "CB_ACCOUNT",
  "CB_REFRESH_TOKEN",
  "CB_CUSTOMER",
  "CALL_EVENT",
  "CALL_SESSION",
  "AGENT",
  "CUSTOMER",
  "STAFF_USER",
];

const FILE_NAME = /^V([1-9][0-9]*)__([a-z0-9_]+)\.sql$/;

export function parseMigrationFileName(fileName: string): { version: number; name: string } | null {
  const match = FILE_NAME.exec(fileName);
  return match ? { version: Number(match[1]), name: match[2]! } : null;
}

/** SHA-256 of the file text; CRLF and LF checkouts of the same file must agree. */
export function checksumOf(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n?/g, "\n"), "utf8").digest("hex");
}

/**
 * Decides what `db:migrate` does, without touching the database.
 * Applied files are immutable (checksum), versions are contiguous from 1, and run in order.
 * A FAILED version is retried (its file may have been fixed). V1 is baselined, not run, when the
 * history has no V1 yet and every base table already exists.
 */
export function planMigrations(input: {
  files: MigrationFile[];
  history: HistoryRow[];
  existingTables: ReadonlySet<string>;
}): Plan {
  const errors: string[] = [];
  const files = [...input.files].sort((a, b) => a.version - b.version);
  const history = new Map(input.history.map((row) => [row.version, row]));

  for (let k = 1; k < files.length; k++) {
    if (files[k]!.version === files[k - 1]!.version) errors.push(`duplicate migration version V${files[k]!.version}`);
  }
  const versions = [...new Set(files.map((f) => f.version))];
  versions.forEach((version, index) => {
    if (version !== index + 1 && !errors.some((e) => e.startsWith("gap"))) {
      errors.push(`gap in migration versions: V${index + 1} is missing (found V${version} after V${index})`);
    }
  });
  for (const row of input.history) {
    if (!versions.includes(row.version)) errors.push(`V${row.version} (${row.name}) is in the history but has no file`);
  }

  const baseExists = BASE_TABLES.every((table) => input.existingTables.has(table));
  const steps: Step[] = [];
  let highestDone = 0;
  for (const file of files) {
    const row = history.get(file.version);
    let action: Action;
    if (row === undefined) {
      action = file.version === 1 && baseExists ? "BASELINE" : "APPLY";
    } else if (row.status === "FAILED") {
      action = "RETRY";
    } else {
      action = "SKIP";
      if (row.checksum !== file.checksum) {
        errors.push(`V${file.version} (${file.name}) was changed after it was applied; migrations are immutable, add a new version`);
      }
      highestDone = Math.max(highestDone, file.version);
    }
    steps.push({ version: file.version, name: file.name, action });
  }
  for (const step of steps) {
    if (step.action !== "SKIP" && step.version < highestDone) {
      errors.push(`V${step.version} (${step.name}) is not applied but V${highestDone} is: out of order, the history is inconsistent`);
    }
  }
  return { steps, errors };
}

export type StatusLine = { version: number; name: string; state: string };

/** One line per known version for `db:status`: history state, or PENDING, plus problems like CHANGED. */
export function describeStatus(input: { files: MigrationFile[]; history: HistoryRow[] }): StatusLine[] {
  const history = new Map(input.history.map((row) => [row.version, row]));
  const lines = new Map<number, StatusLine>();
  for (const file of input.files) {
    const row = history.get(file.version);
    let state = "PENDING";
    if (row) state = row.status !== "FAILED" && row.checksum !== file.checksum ? `${row.status} (CHANGED FILE)` : row.status;
    lines.set(file.version, { version: file.version, name: file.name, state });
  }
  for (const row of input.history) {
    if (!lines.has(row.version)) lines.set(row.version, { version: row.version, name: row.name, state: `${row.status} (NO FILE)` });
  }
  return [...lines.values()].sort((a, b) => a.version - b.version);
}
