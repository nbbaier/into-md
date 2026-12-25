import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

export interface CacheOptions {
  cacheDir?: string;
  enabled: boolean;
  ttlMs: number;
}

/** Options that affect markdown output and should be part of the cache key */
export interface ExtractionOptions {
  cookies?: string;
  encoding?: string;
  excludeSelectors?: string[];
  raw?: boolean;
  stripLinks?: boolean;
  userAgent?: string;
}

export interface CacheMetadata {
  author?: string;
  description?: string;
  title?: string;
}

/** What a fetch produced, as stored in and returned from the cache */
export interface CacheEntry {
  finalUrl: string;
  markdown: string;
  /** Token count from the server's x-markdown-tokens header, if it sent one */
  markdownTokens?: number;
  metadata: CacheMetadata;
  strategy: "static" | "headless" | "markdown";
}

const CACHE_VERSION = 4;

interface CachedResponse extends CacheEntry {
  cacheVersion: typeof CACHE_VERSION;
  fetchedAt: number;
  url: string;
}

const defaultCacheDir = join(
  process.env.HOME ?? process.cwd(),
  ".cache",
  "into-md"
);

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 20;

export interface CacheFs {
  mkdir: typeof mkdir;
  open: (
    path: string,
    flags: string
  ) => Promise<{ close: () => Promise<void> }>;
  readFile: (path: string, encoding: "utf8") => Promise<string>;
  rename: typeof rename;
  rm: typeof rm;
  stat: (path: string) => Promise<{ mtimeMs: number }>;
  writeFile: (path: string, data: string, encoding: "utf8") => Promise<void>;
}

export interface CacheStoreConfig {
  fs?: CacheFs;
  lockRetryMs?: number;
}

const defaultCacheFs: CacheFs = {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
};

export const buildCachePath = (
  url: string,
  cacheDir = defaultCacheDir,
  extraction?: ExtractionOptions
): string => {
  const hasher = createHash("sha256").update(url);

  if (extraction) {
    const parts: string[] = [];
    if (extraction.raw) {
      parts.push("raw=true");
    }
    if (extraction.excludeSelectors?.length) {
      const sorted = [...extraction.excludeSelectors].sort();
      parts.push(`exclude=${sorted.join(",")}`);
    }
    if (extraction.stripLinks) {
      parts.push("stripLinks=true");
    }
    if (extraction.encoding) {
      parts.push(`encoding=${extraction.encoding}`);
    }
    if (extraction.userAgent) {
      parts.push(`ua=${extraction.userAgent}`);
    }
    if (extraction.cookies) {
      parts.push(`cookies=${extraction.cookies}`);
    }
    if (parts.length > 0) {
      hasher.update(`\n${parts.join("\n")}`);
    }
  }

  const hash = hasher.digest("hex");
  return join(cacheDir, `${hash}.json`);
};

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;

function newLockToken(): string {
  return `${process.pid}.${randomBytes(8).toString("hex")}`;
}

export function createCacheStore(config?: CacheStoreConfig) {
  const fs = config?.fs ?? defaultCacheFs;
  const lockRetryMs = config?.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;

  async function readStored(
    target: string
  ): Promise<Record<string, unknown> | null> {
    try {
      return JSON.parse(await fs.readFile(target, "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      return null;
    }
  }

  async function releaseLock(lockPath: string, token: string): Promise<void> {
    let current = "";
    try {
      current = await fs.readFile(lockPath, "utf8");
    } catch {
      return;
    }
    if (current === token) {
      await fs.rm(lockPath, { force: true });
    }
  }

  async function isStale(path: string): Promise<boolean> {
    try {
      const info = await fs.stat(path);
      return Date.now() - info.mtimeMs > LOCK_STALE_MS;
    } catch (statError) {
      if (errorCode(statError) !== "ENOENT") {
        throw statError;
      }
      return false;
    }
  }

  async function reclaimStaleLock(lockPath: string): Promise<boolean> {
    const gate = `${lockPath}.reclaim`;
    let handle: { close: () => Promise<void> };
    try {
      handle = await fs.open(gate, "wx");
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
      if (await isStale(gate)) {
        await fs.rm(gate, { force: true });
      }
      return false;
    }
    try {
      if (await isStale(lockPath)) {
        await fs.rm(lockPath, { force: true });
      }
      return true;
    } finally {
      await handle.close();
      await fs.rm(gate, { force: true });
    }
  }

  async function waitForCacheLock<T>(
    lockPath: string,
    started: number,
    body: () => Promise<T>,
    cause: unknown
  ): Promise<T> {
    let info: { mtimeMs: number };
    try {
      info = await fs.stat(lockPath);
    } catch (statError) {
      if (errorCode(statError) === "ENOENT") {
        return acquireCacheLock(lockPath, started, body);
      }
      throw statError;
    }
    if (
      Date.now() - info.mtimeMs > LOCK_STALE_MS &&
      (await reclaimStaleLock(lockPath))
    ) {
      return acquireCacheLock(lockPath, started, body);
    }
    if (Date.now() - started > LOCK_WAIT_MS) {
      throw new Error("Timed out waiting for the cache lock", { cause });
    }
    await new Promise((resolve) => setTimeout(resolve, lockRetryMs));
    return acquireCacheLock(lockPath, started, body);
  }

  async function acquireCacheLock<T>(
    lockPath: string,
    started: number,
    body: () => Promise<T>
  ): Promise<T> {
    const token = newLockToken();
    let handle: { close: () => Promise<void> };
    try {
      handle = await fs.open(lockPath, "wx");
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
      return waitForCacheLock(lockPath, started, body, error);
    }
    try {
      await fs.writeFile(lockPath, token, "utf8");
    } catch (error) {
      // This caller created the file, so it can remove it without a token check.
      try {
        await handle.close();
      } finally {
        await fs.rm(lockPath, { force: true });
      }
      throw error;
    }
    try {
      return await body();
    } finally {
      await handle.close();
      await releaseLock(lockPath, token);
    }
  }

  function withCacheLock<T>(
    target: string,
    body: () => Promise<T>
  ): Promise<T> {
    return acquireCacheLock(`${target}.lock`, Date.now(), body);
  }

  async function read(
    url: string,
    options?: Partial<CacheOptions>,
    extraction?: ExtractionOptions
  ): Promise<CachedResponse | null> {
    const {
      enabled = true,
      ttlMs = DEFAULT_TTL_MS,
      cacheDir = defaultCacheDir,
    } = options ?? {};

    if (!enabled) {
      return null;
    }

    const target = buildCachePath(url, cacheDir, extraction);
    try {
      return await withCacheLock(target, async () => {
        const payload = await readStored(target);
        if (!payload) {
          return null;
        }
        if (payload.cacheVersion !== CACHE_VERSION) {
          return null;
        }
        if (typeof payload.fetchedAt !== "number") {
          return null;
        }
        if (payload.fetchedAt + ttlMs <= Date.now()) {
          return null;
        }
        if (payload.url !== url) {
          return null;
        }
        return payload as unknown as CachedResponse;
      });
    } catch {
      return null;
    }
  }

  async function write(
    url: string,
    entry: CacheEntry,
    options?: Partial<CacheOptions>,
    extraction?: ExtractionOptions,
    fetchedAt = Date.now()
  ): Promise<void> {
    const { enabled = true, cacheDir = defaultCacheDir } = options ?? {};

    if (!enabled) {
      return;
    }

    const target = buildCachePath(url, cacheDir, extraction);
    await fs.mkdir(dirname(target), { recursive: true });
    const payload: CachedResponse = {
      ...entry,
      cacheVersion: CACHE_VERSION,
      fetchedAt,
      url,
    };
    await withCacheLock(target, async () => {
      const existing = await readStored(target);
      if (
        existing?.cacheVersion === CACHE_VERSION &&
        typeof existing.fetchedAt === "number" &&
        existing.fetchedAt >= fetchedAt
      ) {
        return;
      }
      const temp = `${target}.${process.pid}.${fetchedAt}.tmp`;
      try {
        await fs.writeFile(temp, JSON.stringify(payload, null, 2), "utf8");
        await fs.rename(temp, target);
      } catch (error) {
        await fs.rm(temp, { force: true });
        throw error;
      }
    });
  }

  return { readFromCache: read, writeToCache: write };
}

export const { readFromCache, writeToCache } = createCacheStore();
