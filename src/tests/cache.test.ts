import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { UzefulApp } from "..";
import { createCacheNamespace, createVersionedCacheNamespace, uzeCacheState } from "../cache";
import { InMemoryKeyStore } from "../cache/InMemoryKeyStore";
import { KVKeyStore } from "../cache/KVKeyStore";
import { UpstashKeyStore } from "../cache/UpstashKeyStore";

afterEach(() => {
  mock.restore();
});

describe("cache", () => {
  test("stores, reads, bulk reads, and clears values through configured key store", async () => {
    const store = new InMemoryKeyStore();
    const namespace = createCacheNamespace<{ name: string }>({ id: "users", type: "edge" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: {
        stores: { edge: async () => store },
        getKeyPrefix: () => "tenant-a",
        getVersion: () => "v1",
      },
    });

    await uze.execute(
      { request: new Request("https://example.com/"), env: {}, waitUntil: () => {}, rawContext: {} },
      async () => {
        const cache = uzeCacheState(namespace);

        expect(await cache.getItem("1")).toBeUndefined();
        await cache.setItem("1", { name: "Ada" });
        await cache.setItems([
          { key: "2", value: { name: "Grace" } },
          { key: "3", value: { name: "Linus" } },
        ]);

        expect(await cache.getItem("1")).toEqual({ name: "Ada" });
        expect(await cache.getItems(["1", "2", "missing", "3"])).toEqual([
          { name: "Ada" },
          { name: "Grace" },
          undefined,
          { name: "Linus" },
        ]);

        await cache.clearItem("1");
        await cache.clearItems(["2"]);

        expect(await cache.getItems(["1", "2", "3"])).toEqual([undefined, undefined, { name: "Linus" }]);
      },
    );
  });

  test("forgets a request's copy of an item without deleting it from the store", async () => {
    const store = new InMemoryKeyStore();
    const deletes = spyOn(store, "delete");
    const deleteMany = spyOn(store, "deleteMany");
    const namespace = createCacheNamespace<string>({ id: "assets", type: "edge" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: { stores: { edge: async () => store }, getKeyPrefix: () => "app" },
    });

    await uze.execute(
      { request: new Request("https://example.com/"), env: {}, waitUntil: () => {}, rawContext: {} },
      async () => {
        const cache = uzeCacheState(namespace);
        await cache.setItem("1", "old");
        expect(await cache.getItem("1")).toBe("old");
        // Another writer replaces the stored value; this request still holds its own copy.
        const key = "edge:app:assets:1";
        const stored = (await store.get<{ data: string }>(key))!;
        await store.set(key, { ...stored, data: "new" });
        expect(await cache.getItem("1")).toBe("old");

        cache.forgetItems(["1"]);

        expect(await cache.getItem("1")).toBe("new");
        expect(deletes).not.toHaveBeenCalled();
        expect(deleteMany).not.toHaveBeenCalled();
      },
    );
  });

  test("uses cache versions in versioned namespaces", async () => {
    const store = new InMemoryKeyStore();
    const namespace = createVersionedCacheNamespace<string>({ id: "settings", type: "edge" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: {
        stores: { edge: async () => store },
        getKeyPrefix: () => "app",
        getVersion: () => "v2",
      },
    });

    await uze.execute(
      { request: new Request("https://example.com/"), env: {}, waitUntil: () => {}, rawContext: {} },
      async () => {
        const cache = uzeCacheState(namespace);
        await cache.set("enabled");
      },
    );

    expect(await store.get("edge:app:settings:v2")).toMatchObject({ data: "enabled" });
  });

  test("supports background cache writes without changing awaited setter semantics", async () => {
    const values = new Map<string, unknown>();
    const pendingWrites = new Map<string, () => void>();
    let resolveBulkWrite!: () => void;
    const bulkWriteStarted = new Promise<void>((resolve) => {
      resolveBulkWrite = resolve;
    });
    let releaseBulkWrite!: () => void;
    const bulkWriteReleased = new Promise<void>((resolve) => {
      releaseBulkWrite = resolve;
    });
    const bulkWrites: string[][] = [];
    const waitUntilPromises: Promise<unknown>[] = [];
    const store = {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        await new Promise<void>((resolve) => pendingWrites.set(key, resolve));
        values.set(key, value);
      },
      delete: async (key: string) => {
        values.delete(key);
      },
      getMany: async (keys: string[]) => keys.map((key) => values.get(key) ?? null),
      setMany: async (entries: { key: string; value: unknown }[]) => {
        bulkWrites.push(entries.map((entry) => entry.key));
        resolveBulkWrite();
        await bulkWriteReleased;
        for (const entry of entries) {
          values.set(entry.key, entry.value);
        }
      },
      deleteMany: async () => {},
    };
    const namespace = createCacheNamespace<string>({ id: "state", type: "replicated" });
    const otherNamespace = createCacheNamespace<string>({ id: "other", type: "replicated" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: {
        stores: { replicated: async () => store },
        getKeyPrefix: () => "app",
        getVersion: () => "v1",
      },
    });

    await uze.execute(
      {
        request: new Request("https://example.com/"),
        env: {},
        waitUntil: (promise) => waitUntilPromises.push(promise),
        rawContext: {},
      },
      async () => {
        const cache = uzeCacheState(namespace);
        cache.setItemInBackground("background", "value");
        cache.setItemsInBackground([
          { key: "bulk-1", value: "one" },
          { key: "bulk-2", value: "two" },
        ]);
        const otherCache = uzeCacheState(otherNamespace);
        otherCache.setItemInBackground("background", "other value");

        expect(await cache.getItem("background")).toBe("value");
        expect(await cache.getItem("bulk-1")).toBe("one");
        expect(await otherCache.getItem("background")).toBe("other value");
        expect(waitUntilPromises).toHaveLength(1);
        expect(values.has("replicated:app:state:background")).toBe(false);

        await bulkWriteStarted;
        expect(bulkWrites).toEqual([
          [
            "replicated:app:state:background",
            "replicated:app:state:bulk-1",
            "replicated:app:state:bulk-2",
            "replicated:app:other:background",
          ],
        ]);
        releaseBulkWrite();
        await waitUntilPromises[0];
        expect(values.has("replicated:app:state:background")).toBe(true);

        let awaitedWriteCompleted = false;
        const awaitedWrite = cache.setItem("awaited", "value").then(() => {
          awaitedWriteCompleted = true;
        });
        await Promise.resolve();
        expect(awaitedWriteCompleted).toBe(false);

        pendingWrites.get("replicated:app:state:awaited")?.();
        await awaitedWrite;
        expect(awaitedWriteCompleted).toBe(true);
      },
    );
  });

  test("clears an item even when a background write before it failed", async () => {
    const values = new Map<string, unknown>([["replicated:app:state:parent", "stale"]]);
    const waitUntilPromises: Promise<unknown>[] = [];
    const store = {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: async (key: string) => {
        values.delete(key);
      },
      getMany: async (keys: string[]) => keys.map((key) => values.get(key) ?? null),
      setMany: async () => {
        throw new Error("KV PUT failed: 429 Too Many Requests");
      },
      deleteMany: async (keys: string[]) => {
        for (const key of keys) values.delete(key);
      },
    };
    const namespace = createCacheNamespace<string>({ id: "state", type: "replicated" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: {
        stores: { replicated: async () => store },
        getKeyPrefix: () => "app",
        getVersion: () => "v1",
      },
    });

    await uze.execute(
      {
        request: new Request("https://example.com/"),
        env: {},
        waitUntil: (promise) => waitUntilPromises.push(promise),
        rawContext: {},
      },
      async () => {
        const cache = uzeCacheState(namespace);
        cache.setItemInBackground("sibling", "value");
        await cache.clearItem("parent");
        expect(values.has("replicated:app:state:parent")).toBe(false);
        cache.setItemInBackground("sibling", "value");
        await cache.clearItems(["parent", "other"]);
        // The failed write still reports itself where it was sent.
        await expect(waitUntilPromises[0]).rejects.toThrow("429");
      },
    );
  });

  test("uses the configured store for each namespace type", async () => {
    const edgeStore = new InMemoryKeyStore();
    const replicatedStore = new InMemoryKeyStore();
    const edgeNamespace = createCacheNamespace<string>({ id: "state", type: "edge" });
    const replicatedNamespace = createCacheNamespace<string>({ id: "state", type: "replicated" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: {
        stores: {
          edge: async () => edgeStore,
          replicated: async () => replicatedStore,
        },
        getKeyPrefix: () => "app",
        getVersion: () => "v1",
      },
    });

    await uze.execute(
      { request: new Request("https://example.com/"), env: {}, waitUntil: () => {}, rawContext: {} },
      async () => {
        await uzeCacheState(edgeNamespace).set("edge value");
        await uzeCacheState(replicatedNamespace).set("replicated value");
      },
    );

    expect(await edgeStore.get("edge:app:state")).toMatchObject({ data: "edge value" });
    expect(await replicatedStore.get("replicated:app:state")).toMatchObject({
      data: "replicated value",
    });
  });

  test("rejects namespaces whose store type is not configured", async () => {
    const namespace = createCacheNamespace<string>({ id: "settings", type: "replicated" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: {
        stores: { edge: async () => new InMemoryKeyStore() },
        getKeyPrefix: () => "app",
        getVersion: () => "v1",
      },
    });

    await expect(
      uze.execute(
        { request: new Request("https://example.com/"), env: {}, waitUntil: () => {}, rawContext: {} },
        async () => uzeCacheState(namespace).get(),
      ),
    ).rejects.toThrow("Cache store 'replicated' is not configured");
  });

  test("InMemoryKeyStore expires items", async () => {
    const store = new InMemoryKeyStore();

    await store.set("expired", "value", Date.now() - 1);
    await store.set("fresh", "value", Date.now() + 60_000);

    expect(await store.get("expired")).toBeNull();
    expect(await store.get("fresh")).toBe("value");
  });

  test("KVKeyStore round-trips JSON and keeps short expirations within KV's minimum TTL", async () => {
    spyOn(Date, "now").mockReturnValue(1_000_000);
    // Holds what KV would store and enforces its documented minimum expiration of 60 seconds.
    const entries = new Map<string, { value: string; expiresInSeconds?: number }>();
    const kv = {
      get: async (key: string, type: "json") => {
        expect(type).toBe("json");
        const entry = entries.get(key);
        return entry ? JSON.parse(entry.value) : null;
      },
      put: async (key: string, value: string, options?: { expiration?: number; expirationTtl?: number }) => {
        const expiresInSeconds =
          options?.expirationTtl ??
          (options?.expiration === undefined ? undefined : options.expiration - Date.now() / 1000);
        if (expiresInSeconds !== undefined && expiresInSeconds < 60) {
          throw new Error("KV PUT failed: 400 Invalid expiration");
        }
        entries.set(key, { value, expiresInSeconds });
      },
      delete: async (key: string) => {
        entries.delete(key);
      },
    };
    const store = new KVKeyStore(kv as unknown as ConstructorParameters<typeof KVKeyStore>[0]);

    await store.set("soon", { value: 1 }, Date.now() + 30_000);
    await store.set("later", { value: 2 }, Date.now() + 120_000);
    await store.set("forever", { value: 3 });
    await store.setMany([{ key: "bulk", value: { value: 4 }, expiresAt: Date.now() + 15_000 }]);

    expect(await store.getMany(["soon", "later", "forever", "bulk", "missing"])).toEqual([
      { value: 1 },
      { value: 2 },
      { value: 3 },
      { value: 4 },
      null,
    ]);
    expect(Object.fromEntries([...entries].map(([key, entry]) => [key, entry.expiresInSeconds]))).toEqual({
      soon: 60,
      later: 120,
      forever: undefined,
      bulk: 60,
    });
    await store.delete("soon");
    expect(await store.get("soon")).toBeNull();
  });

  test("KVKeyStore stores an update as soon as the key's previous write is stored", async () => {
    // A cached value is mostly invalidated by writing its update, which other isolates must read at
    // once; KV's per-key limit is handled when KV rejects a write, not by holding writes back.
    const kv = recordingKV();
    const store = new KVKeyStore(kv.binding);

    await store.set("project", { orgId: "org-1" });
    const started = performance.now();
    await store.set("project", { orgId: "org-2" });
    expect(performance.now() - started).toBeLessThan(100);
    expect(await kv.binding.get("project", "json")).toEqual({ orgId: "org-2" });
  });

  test("KVKeyStore sends a burst's first and last writes to a key, and settles every caller", async () => {
    const kv = recordingKV();
    const store = new KVKeyStore(kv.binding);

    // The first write is in flight while the rest arrive; only the newest of those is sent after it.
    const burst = [1, 2, 3, 4].map((value) => store.set("project", { value }));
    const other = store.set("other", { value: "independent" });
    await Promise.all([...burst, other]);

    expect(kv.writes.map(({ key, value }) => [key, value])).toEqual([
      ["project", '{"value":1}'],
      ["other", '{"value":"independent"}'],
      ["project", '{"value":4}'],
    ]);
    expect(await store.get("project")).toEqual({ value: 4 });
  });

  test("KVKeyStore lets a deletion replace a write it has not sent, so invalidation stands", async () => {
    const kv = recordingKV();
    const store = new KVKeyStore(kv.binding);

    const pending = store.set("asset", { status: "pending" });
    const stale = store.set("asset", { status: "stale" });
    const invalidation = store.delete("asset");
    await Promise.all([pending, stale, invalidation]);

    expect(kv.writes.map(({ type, value }) => [type, value])).toEqual([
      ["put", '{"status":"pending"}'],
      ["delete", undefined],
    ]);
    expect(await store.get("asset")).toBeNull();
  });

  test("KVKeyStore coalesces writes across stores that share a scope", async () => {
    const kv = recordingKV();
    const scope = {};
    const first = new KVKeyStore(kv.binding, { scope });
    const second = new KVKeyStore(kv.binding, { scope });
    const unscoped = new KVKeyStore(kv.binding);

    // The scoped stores queue behind one in-flight write; the unscoped store sends its own.
    await Promise.all([
      first.set("org", { plan: "free" }),
      second.set("org", { plan: "team" }),
      first.set("org", { plan: "pro" }),
      unscoped.set("org", { plan: "enterprise" }),
    ]);
    expect(kv.writes.map(({ value }) => value)).toEqual(['{"plan":"free"}', '{"plan":"enterprise"}', '{"plan":"pro"}']);
  });

  test("KVKeyStore backs off a rate-limited write and sends the newest write when it retries", async () => {
    const kv = recordingKV({ rateLimited: 1 });
    const store = new KVKeyStore(kv.binding, { rateLimitBackoffMs: 20 });

    const rejected = store.set("busy", { value: 1 });
    await Bun.sleep(5);
    // Arrives while the first write waits out the limit, so the retry stores it instead.
    const newer = store.set("busy", { value: 2 });
    await Promise.all([rejected, newer]);
    expect(kv.rejected).toBe(1);
    expect(kv.writes.map(({ value }) => value)).toEqual(['{"value":2}']);

    const exhausted = recordingKV({ rateLimited: Number.POSITIVE_INFINITY });
    const failing = new KVKeyStore(exhausted.binding, { rateLimitBackoffMs: 1 });
    await expect(failing.set("busy", { value: 3 })).rejects.toThrow("KV PUT failed: 429 Too Many Requests");
    // The first attempt and four retries.
    expect(exhausted.rejected).toBe(5);
  });

  test("UpstashKeyStore maps expirations to redis TTLs and pipelines bulk writes", async () => {
    const nowSpy = spyOn(Date, "now").mockReturnValue(1_000);
    const pipeline = {
      set: mock(() => pipeline),
      exec: mock(async () => undefined),
    };
    const redis = {
      get: mock(async () => "value"),
      set: mock(async () => undefined),
      del: mock(async () => 1),
      mget: mock(async () => ["a", "b"]),
      pipeline: mock(() => pipeline),
    };
    const store = new UpstashKeyStore(redis as any);

    expect(await store.get("key")).toBe("value");
    await store.set("key", "value", 6_000);
    await store.setMany([{ key: "bulk", value: "value", expiresAt: 11_000 }]);
    expect(await store.getMany(["a", "b"])).toEqual(["a", "b"]);
    await store.deleteMany(["a", "b"]);

    expect(redis.set).toHaveBeenCalledWith("key", "value", { ex: 5 });
    expect(pipeline.set).toHaveBeenCalledWith("bulk", "value", { ex: 10 });
    expect(pipeline.exec).toHaveBeenCalled();
    expect(redis.mget).toHaveBeenCalledWith("a", "b");
    expect(redis.del).toHaveBeenCalledWith("a", "b");

    nowSpy.mockRestore();
  });
});

test.each(["single", "bulk"] as const)(
  "%s cache invalidation cannot be undone by an in-flight background write",
  async (mode) => {
    const store = new InMemoryKeyStore();
    const write = store.setMany.bind(store);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    spyOn(store, "setMany").mockImplementation(async (entries) => {
      started.resolve();
      await release.promise;
      await write(entries);
    });
    const namespace = createCacheNamespace<string>({ id: "invalidation", type: "edge" });
    const uze = new UzefulApp<Record<string, unknown>, Request>({
      cache: { stores: { edge: async () => store } },
    });
    const context = { request: new Request("https://example.com"), env: {}, waitUntil: () => {}, rawContext: {} };
    await uze.execute(context, async () => {
      const cache = uzeCacheState(namespace);
      cache.setItemInBackground("key", "stale");
      await started.promise;
      const cleared = mode === "single" ? cache.clearItem("key") : cache.clearItems(["key"]);
      release.resolve();
      await cleared;
    });
    await uze.execute(context, async () => {
      expect(await uzeCacheState(namespace).getItem("key")).toBeUndefined();
    });
  },
);

/** A KV binding that records each write it accepts and rate-limits the first `rateLimited` puts. */
function recordingKV({ rateLimited = 0 } = {}) {
  const values = new Map<string, string>();
  const writes: { type: "put" | "delete"; key: string; value?: string; at: number }[] = [];
  const kv = {
    writes,
    rejected: 0,
    binding: {
      get: async (key: string) => {
        const value = values.get(key);
        return value === undefined ? null : JSON.parse(value);
      },
      put: async (key: string, value: string) => {
        if (kv.rejected < rateLimited) {
          kv.rejected++;
          throw new Error("KV PUT failed: 429 Too Many Requests");
        }
        values.set(key, value);
        writes.push({ type: "put", key, value, at: performance.now() });
      },
      delete: async (key: string) => {
        values.delete(key);
        writes.push({ type: "delete", key, at: performance.now() });
      },
    } as unknown as ConstructorParameters<typeof KVKeyStore>[0],
  };
  return kv;
}
