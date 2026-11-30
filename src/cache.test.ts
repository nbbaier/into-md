import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildCachePath, readFromCache, writeToCache } from "./cache";

const testCacheDir = join(process.cwd(), ".test-cache-into-md");

describe("cache key with extraction options", () => {
  it("produces same key for no options and empty options", () => {
    const url = "https://example.com/page";
    const a = buildCachePath(url, testCacheDir);
    const b = buildCachePath(url, testCacheDir, {});
    expect(a).toBe(b);
  });

  it("produces different keys for different raw option", () => {
    const url = "https://example.com/page";
    const noOpts = buildCachePath(url, testCacheDir);
    const withRaw = buildCachePath(url, testCacheDir, { raw: true });
    expect(noOpts).not.toBe(withRaw);
  });

  it("produces different keys for different stripLinks option", () => {
    const url = "https://example.com/page";
    const noOpts = buildCachePath(url, testCacheDir);
    const withStrip = buildCachePath(url, testCacheDir, { stripLinks: true });
    expect(noOpts).not.toBe(withStrip);
  });

  it("produces different keys for different excludeSelectors", () => {
    const url = "https://example.com/page";
    const noOpts = buildCachePath(url, testCacheDir);
    const withExclude = buildCachePath(url, testCacheDir, {
      excludeSelectors: ["nav", "footer"],
    });
    expect(noOpts).not.toBe(withExclude);
  });

  it("produces same key regardless of excludeSelectors order", () => {
    const url = "https://example.com/page";
    const a = buildCachePath(url, testCacheDir, {
      excludeSelectors: ["nav", "footer"],
    });
    const b = buildCachePath(url, testCacheDir, {
      excludeSelectors: ["footer", "nav"],
    });
    expect(a).toBe(b);
  });

  it("produces different keys for different encoding", () => {
    const url = "https://example.com/page";
    const noOpts = buildCachePath(url, testCacheDir);
    const withEncoding = buildCachePath(url, testCacheDir, {
      encoding: "shift-jis",
    });
    expect(noOpts).not.toBe(withEncoding);
  });

  it("cache read/write with extraction options round-trips", async () => {
    await mkdir(testCacheDir, { recursive: true });
    try {
      const url = "https://example.com/options-test";
      const extraction = { raw: true, stripLinks: true };

      await writeToCache(
        url,
        {
          finalUrl: url,
          markdown: "# Raw stripped",
          metadata: { title: "Test" },
          strategy: "static",
        },
        { cacheDir: testCacheDir },
        extraction
      );

      // Same options → hit
      const hit = await readFromCache(
        url,
        { cacheDir: testCacheDir },
        extraction
      );
      expect(hit).not.toBeNull();
      expect(hit?.markdown).toBe("# Raw stripped");

      // No options → miss
      const miss = await readFromCache(url, { cacheDir: testCacheDir });
      expect(miss).toBeNull();
    } finally {
      await rm(testCacheDir, { force: true, recursive: true });
    }
  });
});

describe("cache backward compatibility", () => {
  beforeEach(async () => {
    await mkdir(testCacheDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testCacheDir, { force: true, recursive: true });
  });

  it("rejects old cache entries without cacheVersion as cache miss", async () => {
    const url = "https://example.com/old-entry";
    const oldEntry = {
      content: "<html><body>Old content</body></html>",
      fetchedAt: Date.now(),
      strategy: "static",
      url,
    };

    const hash = (await import("node:crypto"))
      .createHash("sha256")
      .update(url)
      .digest("hex");
    const cachePath = join(testCacheDir, `${hash}.json`);
    await writeFile(cachePath, JSON.stringify(oldEntry, null, 2), "utf8");

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached).toBeNull();
  });

  it("rejects version 3 entries from before cookie scope was part of the key", async () => {
    const url = "https://example.com/v3-private";
    await writeToCache(
      url,
      {
        finalUrl: url,
        markdown: "# Private",
        metadata: {},
        strategy: "static",
      },
      { cacheDir: testCacheDir }
    );
    const path = buildCachePath(url, testCacheDir);
    const payload = JSON.parse(await readFile(path, "utf8")) as {
      cacheVersion: number;
    };
    payload.cacheVersion = 3;
    await writeFile(path, JSON.stringify(payload));

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached).toBeNull();
  });

  it("rejects v2 cache entries that lack a strategy", async () => {
    const url = "https://example.com/v2-entry";
    const v2Entry = {
      cacheVersion: 2,
      fetchedAt: Date.now(),
      finalUrl: url,
      markdown: "# Cached",
      metadata: {},
      url,
    };
    await writeFile(
      buildCachePath(url, testCacheDir),
      JSON.stringify(v2Entry, null, 2),
      "utf8"
    );

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached).toBeNull();
  });

  it("reads current format cache entries", async () => {
    const url = "https://example.com/new-entry";
    await writeToCache(
      url,
      {
        finalUrl: "https://example.com/new-entry",
        markdown: "# Hello World\n\nSome markdown content",
        metadata: { title: "Hello World" },
        strategy: "static",
      },
      { cacheDir: testCacheDir }
    );

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached).not.toBeNull();
    expect(cached?.markdown).toBe("# Hello World\n\nSome markdown content");
    expect(cached?.metadata.title).toBe("Hello World");
    expect(cached?.finalUrl).toBe("https://example.com/new-entry");
  });

  it("stores metadata in cache entries", async () => {
    const url = "https://example.com/with-meta";
    const finalUrl = "https://example.com/with-meta";
    await writeToCache(
      url,
      {
        finalUrl,
        markdown: "# Test",
        metadata: {
          author: "Author",
          description: "A description",
          title: "Test Title",
        },
        strategy: "static",
      },
      { cacheDir: testCacheDir }
    );

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached).not.toBeNull();
    expect(cached?.metadata.title).toBe("Test Title");
    expect(cached?.metadata.description).toBe("A description");
    expect(cached?.metadata.author).toBe("Author");
  });

  it("handles redirected URLs in new format", async () => {
    const url = "https://example.com/redirect";
    const finalUrl = "https://example.com/target";
    await writeToCache(
      url,
      {
        finalUrl,
        markdown: "# Redirected content",
        metadata: {},
        strategy: "static",
      },
      { cacheDir: testCacheDir }
    );

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached).not.toBeNull();
    expect(cached?.finalUrl).toBe(finalUrl);
  });

  it("stores the strategy that produced the markdown", async () => {
    const url = "https://example.com/spa";
    await writeToCache(
      url,
      {
        finalUrl: url,
        markdown: "# Rendered",
        metadata: {},
        strategy: "headless",
      },
      { cacheDir: testCacheDir }
    );

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached?.strategy).toBe("headless");
  });

  it("expires an entry from the stored fetch time, not a newer file modification time", async () => {
    const url = "https://example.com/stale-clock";
    await writeToCache(
      url,
      {
        finalUrl: url,
        markdown: "# Old",
        metadata: {},
        strategy: "static",
      },
      { cacheDir: testCacheDir }
    );
    const path = buildCachePath(url, testCacheDir);
    const payload = JSON.parse(await readFile(path, "utf8")) as {
      fetchedAt: number;
    };
    payload.fetchedAt = Date.now() - 2 * 60 * 60 * 1000;
    await writeFile(path, JSON.stringify(payload));

    const cached = await readFromCache(url, {
      cacheDir: testCacheDir,
      ttlMs: 60 * 60 * 1000,
    });
    expect(cached).toBeNull();
  });

  it("stores the server's markdown token count", async () => {
    const url = "https://example.com/negotiated";
    await writeToCache(
      url,
      {
        finalUrl: url,
        markdown: "# Served as markdown",
        markdownTokens: 1234,
        metadata: {},
        strategy: "markdown",
      },
      { cacheDir: testCacheDir }
    );

    const cached = await readFromCache(url, { cacheDir: testCacheDir });
    expect(cached?.markdownTokens).toBe(1234);
  });

  it("retries a vanished lock without unlinking its replacement", async () => {
    const { code, stderr, stdout } = await new Promise<{
      code: number | null;
      stderr: string;
      stdout: string;
    }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["test", "./src/cache.lock-race.fixture.ts"],
        { cwd: process.cwd() }
      );
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        out.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err.push(chunk);
      });
      child.on("error", reject);
      child.on("close", (status: number | null) => {
        resolve({
          code: status,
          stderr: Buffer.concat(err).toString(),
          stdout: Buffer.concat(out).toString(),
        });
      });
    });
    if (code !== 0) {
      throw new Error(stderr || stdout || `lock race fixture exited ${code}`);
    }
  }, 15_000);
});
