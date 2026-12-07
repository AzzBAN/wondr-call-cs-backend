import { dirname, resolve } from "node:path";

/** One statement ready for `connection.execute` (no trailing `;` for plain SQL; PL/SQL keeps its final `;`). */
export type SqlStatement = { kind: "sql" | "plsql"; sql: string; line: number; file: string };
export type IncludeItem = { kind: "include"; path: string; line: number; file: string };
export type ScriptItem = SqlStatement | IncludeItem;

export class SqlScriptError extends Error {
  constructor(message: string, readonly file: string, readonly line: number) {
    super(`${file}:${line}: ${message}`);
    this.name = "SqlScriptError";
  }
}

// SQL*Plus client commands: only meaningful to sqlplus, so we skip the whole line.
const CLIENT_COMMAND =
  /^(SET|PROMPT|COLUMN|COL|REM|REMARK|WHENEVER|SPOOL|EXIT|QUIT|DEFINE|UNDEFINE|ACCEPT|SHOW|TTITLE|BTITLE|BREAK|CLEAR|TIMING|VARIABLE|PRINT|HOST|PAUSE|STORE|DESC|DESCRIBE)(\s|;|$)/i;
const PLSQL_START =
  /^(DECLARE|BEGIN)\b|^CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?(FUNCTION|PROCEDURE|PACKAGE|TRIGGER|TYPE|LIBRARY)\b/i;
const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/**
 * Splits an SQL*Plus-style script into statements: `;` ends plain SQL, a line holding only `/` ends PL/SQL
 * (and also runs plain SQL that has no `;`). Comments are dropped (hints stay), `;` inside strings is kept,
 * SQL*Plus client commands are skipped, `@@file` becomes an include item. Line numbers point at the first
 * token of each statement; newlines inside a statement are preserved so Oracle error offsets map back.
 */
export function parseScript(text: string, file: string): ScriptItem[] {
  const src = text.replace(/\r\n?/g, "\n");
  const items: ScriptItem[] = [];
  let buf = "";
  let bufLine = 0;
  let line = 1;
  let i = 0;

  const flush = () => {
    const sql = buf.trim();
    if (sql !== "") {
      items.push({ kind: PLSQL_START.test(sql) ? "plsql" : "sql", sql, line: bufLine, file });
    }
    buf = "";
  };
  const append = (chunk: string) => {
    if (buf.trim() === "" && chunk.trim() !== "") bufLine = line;
    buf += chunk;
  };
  const skipTo = (end: number) => {
    // Move i to `end`, counting the newlines passed.
    for (; i < end; i++) if (src[i] === "\n") line++;
  };
  const isPlsql = () => PLSQL_START.test(buf.trim());

  while (i < src.length) {
    const ch = src[i]!;
    const atLineStart = i === 0 || src[i - 1] === "\n";

    if (atLineStart) {
      const eol = src.indexOf("\n", i) === -1 ? src.length : src.indexOf("\n", i);
      const lineText = src.slice(i, eol).trim();
      if (lineText === "/") {
        flush();
        skipTo(eol);
        continue;
      }
      if (buf.trim() === "") {
        if (lineText.startsWith("@")) {
          items.push({ kind: "include", path: lineText.replace(/^@@?/, "").replace(/;$/, "").trim(), line, file });
          skipTo(eol);
          continue;
        }
        if (CLIENT_COMMAND.test(lineText)) {
          skipTo(eol);
          continue;
        }
      }
    }

    if (ch === "-" && src[i + 1] === "-") {
      const eol = src.indexOf("\n", i) === -1 ? src.length : src.indexOf("\n", i);
      skipTo(eol);
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      if (close === -1) throw new SqlScriptError("comment /* is never closed", file, line);
      if (src[i + 2] === "+") {
        append(src.slice(i, close + 2));
        skipTo(close + 2);
      } else {
        const newlines = (src.slice(i, close + 2).match(/\n/g) ?? []).length;
        skipTo(close + 2);
        if (buf.trim() !== "") buf += "\n".repeat(newlines);
      }
      continue;
    }
    if (ch === "'") {
      const startLine = line;
      let end: number;
      const prev = buf.slice(-3);
      const qQuote = /(^|[^A-Za-z0-9_$#])n?q$/i.test(prev) && src[i + 1] !== undefined && src[i + 1] !== " ";
      if (qQuote) {
        const open = src[i + 1]!;
        const close = (CLOSERS[open] ?? open) + "'";
        const idx = src.indexOf(close, i + 2);
        if (idx === -1) throw new SqlScriptError("string literal is never closed", file, startLine);
        end = idx + 2;
      } else {
        let j = i + 1;
        for (;;) {
          const q = src.indexOf("'", j);
          if (q === -1) throw new SqlScriptError("string literal is never closed", file, startLine);
          if (src[q + 1] === "'") j = q + 2;
          else {
            end = q + 1;
            break;
          }
        }
      }
      append(src.slice(i, end));
      skipTo(end);
      continue;
    }
    if (ch === '"') {
      const q = src.indexOf('"', i + 1);
      if (q === -1) throw new SqlScriptError("quoted identifier is never closed", file, line);
      append(src.slice(i, q + 1));
      skipTo(q + 1);
      continue;
    }
    if (ch === ";" && !isPlsql()) {
      flush();
      i++;
      continue;
    }

    append(ch);
    if (ch === "\n") line++;
    i++;
  }
  flush();
  return items;
}

/** Reads a script and all its `@@includes` (relative to the including file) into one ordered list. */
export async function expandScript(file: string, readText: (path: string) => Promise<string>): Promise<SqlStatement[]> {
  return expand(resolve(file), readText, []);
}

async function expand(file: string, readText: (path: string) => Promise<string>, chain: string[]): Promise<SqlStatement[]> {
  if (chain.includes(file)) throw new SqlScriptError(`@@include cycle: ${[...chain, file].join(" -> ")}`, file, 1);
  const out: SqlStatement[] = [];
  for (const item of parseScript(await readText(file), file)) {
    if (item.kind !== "include") {
      out.push(item);
      continue;
    }
    const withExt = /\.[A-Za-z0-9]+$/.test(item.path) ? item.path : `${item.path}.sql`;
    const target = resolve(dirname(file), withExt);
    try {
      out.push(...(await expand(target, readText, [...chain, file])));
    } catch (err) {
      if (err instanceof SqlScriptError) throw err;
      throw new SqlScriptError(`cannot include ${item.path}: ${(err as Error).message}`, file, item.line);
    }
  }
  return out;
}
