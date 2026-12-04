import type { Connection, query, TransactionRunner } from "../database";

/** An open database transaction. Use cases get it from `transaction` and pass it on to repository functions. */
export type Tx = Connection;

/** Runs `fn` in one transaction: commits when it resolves, rolls back when it throws. Tests use `(fn) => fn(fakeTx)`. */
export type Transaction = TransactionRunner;

/** The database driver function every `make…Repository` receives (`query` from database.ts). */
export type Query = typeof query;
