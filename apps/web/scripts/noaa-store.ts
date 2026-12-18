/** Penyimpanan objek untuk pekerjaan NOAA ERR: folder lokal (uji) atau R2 lewat AWS CLI. */
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export interface Store {
  /** null hanya bila objek memang tidak ada; galat lain harus dilempar. */
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  del(key: string): Promise<void>;
}

export function dirStore(root: string): Store {
  return {
    async get(key) {
      try {
        return new Uint8Array(await readFile(join(root, key)));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    async put(key, bytes) {
      const path = join(root, key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, bytes);
      await rename(`${path}.tmp`, path);
    },
    async del(key) {
      await rm(join(root, key), { force: true });
    },
  };
}

export function r2Store(bucket: string, endpoint: string, work: string): Store {
  const run = promisify(execFile);
  const aws = (...args: string[]) => run("aws", [...args, "--endpoint-url", endpoint]);
  const local = join(work, "objek");
  return {
    async get(key) {
      try {
        await aws("s3api", "get-object", "--bucket", bucket, "--key", key, local);
      } catch (e) {
        if (String((e as { stderr?: string }).stderr).includes("NoSuchKey")) return null;
        throw e;
      }
      return new Uint8Array(await readFile(local));
    },
    async put(key, bytes, contentType) {
      await writeFile(local, bytes);
      await aws("s3api", "put-object", "--bucket", bucket, "--key", key, "--body", local, "--content-type", contentType);
    },
    async del(key) {
      await aws("s3api", "delete-object", "--bucket", bucket, "--key", key);
    },
  };
}
