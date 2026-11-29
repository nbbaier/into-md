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
let forcedEnoent = true;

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
  readFile: async (path: string) => {
    const tracked = path.startsWith(dir) && !path.endsWith(".lock");
    if (tracked) {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
    }
    try {
      if (tracked) {
        await waitUntil(() => inside >= 2, Date.now() + 200);
      }
      return await readFile(path);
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
  rm: (path: string) =>
    new Promise<void>((resolve, reject) => {
      fs.rm(path, { force: true }, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    }),
  stat: async (path: string) => {
    if (path.endsWith(".lock") && forcedEnoent) {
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
    return await new Promise<import("node:fs").Stats>((resolve, reject) => {
      fs.stat(path, (error, info) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(info);
      });
    });
  },
  writeFile: (path: string, data: string) =>
    new Promise<void>((resolve, reject) => {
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

test("a vanished lock is retried without unlinking its replacement", async () => {
  const { buildCachePath, writeToCache } = await import("./cache");
  await new Promise<void>((resolve, reject) => {
    fs.rm(dir, { force: true, recursive: true }, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  await mocked.mkdir(dir);
  const lockPath = `${buildCachePath(url, dir)}.lock`;
  await mocked.writeFile(lockPath, "");

  const entry = {
    finalUrl: url,
    markdown: "# raced",
    metadata: {},
    strategy: "static" as const,
  };
  const options = { cacheDir: dir, enabled: true };
  try {
    await Promise.all([
      writeToCache(url, entry, options, undefined, Date.now()),
      writeToCache(url, entry, options, undefined, Date.now() + 1),
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => {
      fs.rm(dir, { force: true, recursive: true }, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  expect(maxInside).toBe(1);
});
