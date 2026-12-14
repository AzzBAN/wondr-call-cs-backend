import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { makeRecordingCipher, parseRecordingKeys } from "../../../src/gateways/recording-storage/recording-cipher";
import { makeS3Client, makeS3RecordingDeleter, makeS3RecordingStorage } from "../../../src/gateways/recording-storage/s3-recording-storage";
import { logger, setupLogger } from "../../../src/shared/logger";

setupLogger("silent");

const BUCKET = "call-recordings";
const objects = new Map<string, Uint8Array>();
const seen: string[] = [];
let failWith: number | null = null;
/** The server never answers (a hung bucket). */
let hang = false;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  // Minimal path-style S3: PUT/GET/HEAD/DELETE on /<bucket>/<key>. Signatures are not checked.
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname}`);
      if (hang) return new Promise<Response>(() => {});
      if (failWith !== null) return new Response("<Error><Code>InternalError</Code></Error>", { status: failWith });
      const prefix = `/${BUCKET}/`;
      if (url.pathname !== `/${BUCKET}` && !url.pathname.startsWith(prefix)) return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
      if (req.method === "GET" && url.searchParams.has("list-type")) {
        if (url.pathname.replace(/\/$/, "") !== `/${BUCKET}`) return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
        return new Response(
          '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>x</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>',
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      switch (req.method) {
        case "PUT":
          objects.set(key, new Uint8Array(await req.arrayBuffer()));
          return new Response(null, { status: 200, headers: { ETag: '"x"' } });
        case "GET": {
          const body = objects.get(key);
          return body ? new Response(body as BodyInit) : new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
        }
        case "HEAD":
          return new Response(null, { status: objects.has(key) ? 200 : 404 });
        case "DELETE":
          objects.delete(key);
          return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    },
  });
});
afterAll(() => void server.stop(true));
beforeEach(() => {
  objects.clear();
  seen.length = 0;
  failWith = null;
  hang = false;
});

const keys = parseRecordingKeys(`k1:${Buffer.alloc(32, 7).toString("base64")}`, "k1");
const s3 = () =>
  makeS3Client({
    endpoint: `http://localhost:${server.port}`,
    bucket: BUCKET,
    region: "us-east-1",
    accessKeyId: "test-access-key-123",
    secretAccessKey: "test-secret-key-1234567890",
  });
const storage = (timeoutMs?: number) => makeS3RecordingStorage({ s3: s3(), cipher: makeRecordingCipher(keys), timeoutMs });

const plain = new TextEncoder().encode("OggS opus audio");
const startedAt = new Date("2026-12-07T08:15:00Z");

describe("S3 recording storage", () => {
  test("put stores ciphertext at a deterministic path; get decrypts it", async () => {
    const s = storage();
    const { storagePath } = await s.put({ callUuid: "CALL-1", startedAt, plain });
    expect(storagePath).toBe(`recordings/2026/12/CALL-1-${startedAt.getTime()}.ogg.enc`);

    const stored = objects.get(storagePath)!;
    expect(Buffer.from(stored.subarray(0, 5)).toString()).toBe("WREC1");
    expect(Buffer.from(stored).includes(Buffer.from(plain))).toBe(false); // never plaintext in the bucket

    expect(Buffer.from(await s.get({ callUuid: "CALL-1", storagePath }))).toEqual(Buffer.from(plain));
    expect(seen).toContain(`PUT /${BUCKET}/${storagePath}`); // path-style addressing
  });

  test("put overwrites on retry", async () => {
    const s = storage();
    const first = await s.put({ callUuid: "CALL-1", startedAt, plain });
    const again = await s.put({ callUuid: "CALL-1", startedAt, plain });
    expect(again).toEqual(first);
    expect(objects.size).toBe(1);
  });

  test("get with another call's uuid fails to decrypt (500)", async () => {
    const s = storage();
    const { storagePath } = await s.put({ callUuid: "CALL-1", startedAt, plain });
    await expect(s.get({ callUuid: "CALL-2", storagePath })).rejects.toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
  });

  test("get of a missing object is an upstream failure", async () => {
    await expect(storage().get({ callUuid: "C", storagePath: "recordings/nope" })).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
  });

  test("delete is idempotent", async () => {
    const s = storage();
    const { storagePath } = await s.put({ callUuid: "CALL-1", startedAt, plain });
    await s.delete(storagePath);
    expect(objects.size).toBe(0);
    await s.delete(storagePath);
    await s.delete("recordings/never-existed");
  });

  test("ping passes with a reachable bucket and fails on a missing bucket or a server error", async () => {
    await storage().ping();
    expect(seen.some((l) => l.startsWith(`GET /${BUCKET}`))).toBe(true);

    const config = { region: "us-east-1", accessKeyId: "test-access-key-123", secretAccessKey: "test-secret-key-1234567890" };
    const wrongBucket = makeS3RecordingStorage({
      s3: makeS3Client({ ...config, endpoint: `http://localhost:${server.port}`, bucket: "other" }),
      cipher: makeRecordingCipher(keys),
    });
    await expect(wrongBucket.ping()).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });

    failWith = 500;
    await expect(storage().ping()).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
  });

  test("S3 errors become UPSTREAM_ERROR with a cause, and logs never hold keys or bodies", async () => {
    const warn = spyOn(logger, "warn");
    const s = storage();
    failWith = 500;
    const err = await s.put({ callUuid: "CALL-SECRET", startedAt, plain }).then(() => null, (e: unknown) => e as Error & { code: string; cause?: unknown });
    expect(err).toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
    expect(err!.cause).toBeDefined();
    await expect(s.get({ callUuid: "CALL-SECRET", storagePath: "recordings/x" })).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    await expect(s.delete("recordings/x")).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });

    const logged = warn.mock.calls.flat().join(" ");
    expect(warn).toHaveBeenCalled();
    expect(logged).not.toContain("CALL-SECRET");
    expect(logged).not.toContain("recordings/");
    expect(logged).not.toContain("test-secret-key");
    expect(err!.message).not.toContain("CALL-SECRET");
    // The whole error, cause chain included, is what the error handler logs for 5xx.
    const dumped = Bun.inspect(err);
    expect(dumped).not.toContain("recordings/");
    expect(dumped).not.toContain("CALL-SECRET");
    const del = await s.delete("recordings/2026/12/CALL-SECRET-1.ogg.enc").then(() => null, (e: unknown) => e);
    expect(Bun.inspect(del)).not.toContain("recordings/");
    expect(Bun.inspect(del)).not.toContain("CALL-SECRET");
    warn.mockRestore();
  });
});

describe("storage deadline (S3_TIMEOUT_MS)", () => {
  test("a bucket that never answers: every operation fails with UPSTREAM_ERROR after the deadline", async () => {
    const s = storage(60);
    hang = true;
    const started = Date.now();
    for (const op of [
      () => s.put({ callUuid: "CALL-1", startedAt, plain }),
      () => s.get({ callUuid: "CALL-1", storagePath: "recordings/2026/12/CALL-1-1.ogg.enc" }),
      () => s.delete("recordings/2026/12/CALL-1-1.ogg.enc"),
      () => s.ping(),
    ]) {
      await expect(op()).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
    }
    // Four operations, each bounded by 60 ms (generous margin for a slow CI box).
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("the purge-only deleter deletes, ignores a missing object, and is bounded by the deadline too", async () => {
    const { storagePath } = await storage().put({ callUuid: "CALL-2", startedAt, plain });
    const deleter = makeS3RecordingDeleter({ s3: s3(), timeoutMs: 60 });
    await deleter.delete(storagePath);
    expect(objects.size).toBe(0);
    await deleter.delete(storagePath);
    hang = true;
    await expect(deleter.delete(storagePath)).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
  });
});
