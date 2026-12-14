import { AppError } from "../../src/shared/app-error";
import type { RecordingStorage } from "../../src/gateways/recording-storage/recording-storage";

/** In-memory RecordingStorage (plain bytes, no encryption). `failNext` makes the next call of that operation throw UPSTREAM_ERROR (502). */
export class FakeRecordingStorage implements RecordingStorage {
  readonly objects = new Map<string, { callUuid: string; plain: Uint8Array }>();
  readonly calls: string[] = [];
  failNext: string | null = null;

  private maybeFail(op: string) {
    this.calls.push(op);
    if (this.failNext === op) {
      this.failNext = null;
      throw new AppError("UPSTREAM_ERROR", `Recording storage ${op} failed`);
    }
  }

  async put({ callUuid, startedAt, plain }: { callUuid: string; startedAt: Date; plain: Uint8Array }) {
    this.maybeFail("put");
    // Same layout as the S3 gateway: recordings/<yyyy>/<mm>/<callUuid>-<epoch ms>.ogg.enc (UTC).
    const yyyy = String(startedAt.getUTCFullYear()).padStart(4, "0");
    const mm = String(startedAt.getUTCMonth() + 1).padStart(2, "0");
    const storagePath = `recordings/${yyyy}/${mm}/${callUuid}-${startedAt.getTime()}.ogg.enc`;
    this.objects.set(storagePath, { callUuid, plain });
    return { storagePath };
  }

  async get({ callUuid, storagePath }: { callUuid: string; storagePath: string }) {
    this.maybeFail("get");
    const object = this.objects.get(storagePath);
    if (!object) throw new AppError("UPSTREAM_ERROR", "Recording storage read failed");
    if (object.callUuid !== callUuid) throw new AppError("INTERNAL_ERROR", "Recording could not be decrypted");
    return object.plain;
  }

  async delete(storagePath: string) {
    this.maybeFail("delete");
    this.objects.delete(storagePath);
  }

  async ping() {
    this.maybeFail("ping");
  }
}
