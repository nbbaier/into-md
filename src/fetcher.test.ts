import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type CacheEntry, readFromCache, writeToCache } from "./cache";
import { fetchPage } from "./fetcher";

const testCacheDir = join(process.cwd(), ".test-cache-fetcher");
const url = "https://example.com/article";
const cache = { cacheDir: testCacheDir };

const liveHtml = `<html><head><title>Live</title></head><body><article><h1>Live</h1>${"<p>Freshly fetched paragraph with enough text to extract.</p>".repeat(10)}</article></body></html>`;

const renderedHtml = `<html><head><title>Rendered</title></head><body><article><h1>Rendered</h1>${"<p>Paragraph rendered by the stubbed browser with enough text.</p>".repeat(10)}</article></body></html>`;

/** Stands in for `playwright`, which fetcher.ts loads lazily, so no Chromium launches */
const stubPlaywright = () => {
  const visited: string[] = [];
  const page = {
    content: () => Promise.resolve(renderedHtml),
    goto: (target: string) => {
      visited.push(target);
      return Promise.resolve(null);
    },
    url: () => url,
    waitForLoadState: () => Promise.resolve(),
  };
  const browser = {
    close: () => Promise.resolve(),
    newContext: () =>
      Promise.resolve({
        addCookies: () => Promise.resolve(),
        newPage: () => Promise.resolve(page),
      }),
  };
  mock.module("playwright", () => ({
    chromium: { launch: () => Promise.resolve(browser) },
  }));
  return visited;
};

const seedCache = (strategy: CacheEntry["strategy"]): Promise<void> =>
  writeToCache(
    url,
    { finalUrl: url, markdown: "# Cached", metadata: {}, strategy },
    cache
  );

describe("cache reuse under forced modes", () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(liveHtml, { headers: { "content-type": "text/html" } })
    );
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    await rm(testCacheDir, { force: true, recursive: true });
  });

  it("--no-js re-fetches when the cached result came from a browser", async () => {
    await seedCache("headless");

    const result = await fetchPage(url, { cache, mode: "static" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.fromCache).toBe(false);
    expect(result.strategyUsed).toBe("static");
    expect(result.markdown).toContain("Freshly fetched");
  });

  it.each(["static", "markdown"] as const)(
    "--no-js reuses a cached %s result",
    async (strategy) => {
      await seedCache(strategy);

      const result = await fetchPage(url, { cache, mode: "static" });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result.fromCache).toBe(true);
      expect(result.strategyUsed).toBe(strategy);
    }
  );

  it("--js re-fetches with the browser when the cached result was static", async () => {
    const visited = stubPlaywright();
    await seedCache("static");

    const result = await fetchPage(url, { cache, mode: "headless" });

    expect(visited).toEqual([url]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.fromCache).toBe(false);
    expect(result.strategyUsed).toBe("headless");
    expect(result.markdown).toContain("rendered by the stubbed browser");
  });

  it("--js reuses a cached browser result", async () => {
    await seedCache("headless");

    const result = await fetchPage(url, { cache, mode: "headless" });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.fromCache).toBe(true);
    expect(result.strategyUsed).toBe("headless");
  });

  it("auto mode reuses any cached strategy", async () => {
    await seedCache("headless");

    const result = await fetchPage(url, { cache, mode: "auto" });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.fromCache).toBe(true);
    expect(result.strategyUsed).toBe("headless");
  });
});

const MISSING_COOKIES_FILE = /Unable to read cookies file/;

const pageHtml = (token: string) =>
  `<html><head><title>${token}</title></head><body><article><h1>${token}</h1>${`<p>${token} paragraph with enough text to extract.</p>`.repeat(10)}</article></body></html>`;

describe("request identity and completion", () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(pageHtml("Live"), {
          headers: { "content-type": "text/html" },
        })) as unknown as typeof fetch
    );
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    await rm(testCacheDir, { force: true, recursive: true });
  });

  it("refetches when the user agent changes and reuses the same agent", async () => {
    await fetchPage(url, { cache, mode: "static", userAgent: "AgentA" });
    await fetchPage(url, { cache, mode: "static", userAgent: "AgentB" });
    await fetchPage(url, { cache, mode: "static", userAgent: "AgentA" });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not serve an anonymous page to a later cookied request", async () => {
    const cookiesPath = join(testCacheDir, "cookies.txt");
    await mkdir(testCacheDir, { recursive: true });
    await writeFile(
      cookiesPath,
      ".example.com\tTRUE\t/\tFALSE\t0\tsid\tsecret\n"
    );

    await fetchPage(url, { cache, mode: "static" });
    await fetchPage(url, { cache, cookiesPath, mode: "static" });
    await fetchPage(url, { cache, cookiesPath, mode: "static" });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not serve a cookied page to a later anonymous request", async () => {
    const cookiesPath = join(testCacheDir, "cookies.txt");
    await mkdir(testCacheDir, { recursive: true });
    await writeFile(
      cookiesPath,
      ".example.com\tTRUE\t/\tFALSE\t0\tsid\tsecret\n"
    );

    await fetchPage(url, { cache, cookiesPath, mode: "static" });
    await fetchPage(url, { cache, mode: "static" });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a page fetched with a different cookie path", async () => {
    await mkdir(testCacheDir, { recursive: true });
    const rootCookies = join(testCacheDir, "root.txt");
    const adminCookies = join(testCacheDir, "admin.txt");
    await writeFile(
      rootCookies,
      ".example.com\tTRUE\t/\tFALSE\t0\tsid\tsecret\n"
    );
    await writeFile(
      adminCookies,
      ".example.com\tTRUE\t/admin\tFALSE\t0\tsid\tsecret\n"
    );

    await fetchPage(url, { cache, cookiesPath: rootCookies, mode: "static" });
    await fetchPage(url, { cache, cookiesPath: adminCookies, mode: "static" });
    await fetchPage(url, { cache, cookiesPath: rootCookies, mode: "static" });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a page fetched with the same cookies in another order", async () => {
    await mkdir(testCacheDir, { recursive: true });
    const accountA = ".example.com\tTRUE\t/\tFALSE\t0\tsid\taccountA\n";
    const accountB = ".example.com\tTRUE\t/\tFALSE\t0\tsid\taccountB\n";
    const aFirst = join(testCacheDir, "a-first.txt");
    const bFirst = join(testCacheDir, "b-first.txt");
    await writeFile(aFirst, accountA + accountB);
    await writeFile(bFirst, accountB + accountA);

    await fetchPage(url, { cache, cookiesPath: aFirst, mode: "static" });
    await fetchPage(url, { cache, cookiesPath: bFirst, mode: "static" });
    await fetchPage(url, { cache, cookiesPath: aFirst, mode: "static" });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps the newer page when an earlier fetch finishes last", async () => {
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let opened = false;
    const firstEntered = new Promise<void>((resolve) => {
      fetchSpy.mockImplementation((async () => {
        if (!opened) {
          opened = true;
          resolve();
          await gate;
          return new Response(pageHtml("Older"), {
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(pageHtml("Newer"), {
          headers: { "content-type": "text/html" },
        });
      }) as unknown as typeof fetch);
    });

    const first = fetchPage(url, { cache, mode: "static" });
    await firstEntered;
    await fetchPage(url, { cache, mode: "static" });
    releaseFirst();
    await first;

    const stored = await readFromCache(url, cache);
    expect(stored?.markdown).toContain("Newer");
  });

  it("returns the fetched page when the cache cannot be written", async () => {
    const blocker = join(testCacheDir, "not-a-directory");
    await mkdir(testCacheDir, { recursive: true });
    await writeFile(blocker, "blocked");

    const result = await fetchPage(url, {
      cache: { cacheDir: blocker },
      mode: "static",
    });

    expect(result.fromCache).toBe(false);
    expect(result.markdown).toContain("Live");
  });

  it("does not leave a timer armed when the cookies file is missing", async () => {
    const pending = new Set<unknown>();
    const originalSet = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    globalThis.setTimeout = ((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      const handle = originalSet(handler, timeout, ...args);
      pending.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      pending.delete(handle);
      return originalClear(handle);
    }) as typeof clearTimeout;

    try {
      await expect(
        fetchPage(url, {
          cache,
          cookiesPath: join(testCacheDir, "missing-cookies.txt"),
          mode: "static",
        })
      ).rejects.toThrow(MISSING_COOKIES_FILE);
      expect(pending.size).toBe(0);
    } finally {
      for (const handle of pending) {
        originalClear(handle as ReturnType<typeof setTimeout>);
      }
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    }
  });
});
