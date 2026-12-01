import { expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";

const fs = createRequire(import.meta.url)(
  "node:fs"
) as typeof import("node:fs");

const dir = join(process.cwd(), ".test-cache-lock-race");
const url = "https://example.com/lock-race";

let inside = 0;
let maxInside = 0;
let scenario: "enoent" | "stale" | "token-write-fails" = "enoent";
let forcedEnoent = true;
let staleSeen = 0;
let staleRemovals = 0;
let releaseStale: () => void = () => undefined;
let staleBarrier: Promise<void> = Promise.resolve();

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

const waitUntil = async (
  done: () => boolean,
  deadline: number
): Promise<void> => {
  if (done() || Date.now() >= deadline) {
    return;
  }
  await pause();
  await waitUntil(done, deadline);
};

const readFile = (path: string) =>
  new Promise<Buffer>((resolve, reject) => {
    fs.readFile(path, (error, data) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(data);
    });
  });

const mocked = {
  mkdir: (path: string) =>
    new Promise<void>((resolve, reject) => {
      fs.mkdir(path, { recursive: true }, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    }),
  open: (path: string, flags?: string) =>
    new Promise<{ close: () => Promise<void> }>((resolve, reject) => {
      fs.open(path, flags ?? "r", (error, fd) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({
          close: () =>
            new Promise<void>((done, fail) => {
              fs.close(fd, (closeError) => {
                if (closeError) {
                  fail(closeError);
                  return;
                }
                done();
              });
            }),
        });
      });
    }),
  readFile: async (path: string, encoding?: string) => {
    const tracked = path.startsWith(dir) && !path.endsWith(".lock");
    if (tracked) {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
    }
    try {
      if (tracked) {
        await waitUntil(() => inside >= 2, Date.now() + 200);
      }
      const data = await readFile(path);
      return encoding === "utf8" ? data.toString() : data;
    } finally {
      if (tracked) {
        inside -= 1;
      }
    }
  },
  rename: (from: string, to: string) =>
    new Promise<void>((resolve, reject) => {
      fs.rename(from, to, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    }),
  rm: async (path: string) => {
    const remove = () =>
      new Promise<void>((resolve, reject) => {
        fs.rm(path, { force: true }, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    if (scenario === "stale" && path.endsWith(".lock")) {
      staleRemovals += 1;
      if (staleRemovals === 2) {
        await waitUntil(() => inside >= 1, Date.now() + 300);
        if (inside >= 1) {
          await remove();
          return;
        }
      }
    }
    await remove();
  },
  stat: async (path: string) => {
    const realStat = () =>
      new Promise<import("node:fs").Stats>((resolve, reject) => {
        fs.stat(path, (error, info) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(info);
        });
      });
    if (scenario === "enoent" && path.endsWith(".lock") && forcedEnoent) {
      forcedEnoent = false;
      await new Promise<void>((resolve, reject) => {
        fs.rm(path, { force: true }, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      await waitUntil(() => inside >= 1, Date.now() + 500);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    if (scenario === "stale" && path.endsWith(".lock")) {
      const text = await readFile(path).then(
        (data) => data.toString(),
        () => ""
      );
      if (text === "stale") {
        staleSeen += 1;
        if (staleSeen >= 2) {
          releaseStale();
        }
        await staleBarrier;
        const info = await realStat();
        return { ...info, mtimeMs: Date.now() - 31_000 };
      }
    }
    return await realStat();
  },
  writeFile: (path: string, data: string) =>
    new Promise<void>((resolve, reject) => {
      if (scenario === "token-write-fails" && path.endsWith(".lock")) {
        scenario = "enoent";
        reject(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
        return;
      }
      fs.writeFile(path, data, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    }),
};

mock.module("node:fs/promises", () => mocked);
mock.module("fs/promises", () => mocked);

const removeDir = () =>
  new Promise<void>((resolve, reject) => {
    fs.rm(dir, { force: true, recursive: true }, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });

const entry = {
  finalUrl: url,
  markdown: "# raced",
  metadata: {},
  strategy: "static" as const,
};
const options = { cacheDir: dir, enabled: true };

const runPair = async (lockContents: string) => {
  const { buildCachePath, writeToCache } = await import("./cache");
  inside = 0;
  maxInside = 0;
  await removeDir();
  await mocked.mkdir(dir);
  const lockPath = `${buildCachePath(url, dir)}.lock`;
  await mocked.writeFile(lockPath, lockContents);

  try {
    await Promise.all([
      writeToCache(url, entry, options, undefined, Date.now()),
      writeToCache(url, entry, options, undefined, Date.now() + 1),
    ]);
  } finally {
    await removeDir();
  }
};

test("a vanished lock is retried without unlinking its replacement", async () => {
  scenario = "enoent";
  forcedEnoent = true;
  await runPair("");
  expect(maxInside).toBe(1);
});

test("two callers reclaim one stale lock without overlapping", async () => {
  scenario = "stale";
  staleSeen = 0;
  staleRemovals = 0;
  staleBarrier = new Promise((resolve) => {
    releaseStale = resolve;
  });
  await runPair("stale");
  expect(maxInside).toBe(1);
});

test("a failed token write removes the lock it created", async () => {
  const { buildCachePath, writeToCache } = await import("./cache");
  await removeDir();
  await mocked.mkdir(dir);
  const lockPath = `${buildCachePath(url, dir)}.lock`;
  scenario = "token-write-fails";
  try {
    await expect(writeToCache(url, entry, options)).rejects.toThrow("ENOSPC");
    expect(fs.existsSync(lockPath)).toBe(false);

    const started = Date.now();
    await writeToCache(url, entry, options);
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    await removeDir();
  }
});
