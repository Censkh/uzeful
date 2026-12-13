import { describe, expect, test } from "bun:test";
import SendableError from "sendable-error";
import { createStateKey, UzefulApp, uzeContextInternal, uzeMemoryState, uzeRequestId, uzeRequestState } from "../src";
import { toErrorResponse } from "../src/ErrorResponse";
import { run } from "./helpers";

describe("context and state", () => {
  test("exposes request/env context and isolates per-run state", async () => {
    const key = createStateKey("counter", () => 1);

    const first = await run(() => {
      const context = uzeContextInternal();
      const [getCounter, setCounter] = uzeRequestState(key);

      expect(context.request.url).toBe("https://example.com/");
      setCounter((current) => current + 1);
      return { counter: getCounter(), requestId: uzeRequestId() };
    });

    const second = await run(() => {
      const [getCounter] = uzeRequestState(key);
      return { counter: getCounter(), requestId: uzeRequestId() };
    });

    expect(first.counter).toBe(2);
    expect(second.counter).toBe(1);
    expect(first.requestId).not.toBe(second.requestId);
  });

  test("error responses preserve the error fingerprint across separate requests", async () => {
    const error = new SendableError({ message: "Failure" });
    const respond = () =>
      run(async () => {
        const body = (await toErrorResponse(error).json()) as { traceId: string; requestId: string };
        expect(body.traceId).toBe(error.getTraceId());
        expect(body.requestId).toBe(uzeRequestId());
        return body.requestId;
      });
    expect(await respond()).not.toBe(await respond());
  });

  test("memory state persists across runs", async () => {
    const key = createStateKey("shared-counter", () => 0);

    const first = await run(() => {
      const [getValue, setValue] = uzeMemoryState(key);
      return setValue(getValue() + 1);
    });

    const second = await run(() => {
      const [getValue, setValue] = uzeMemoryState(key);
      return setValue(getValue() + 1);
    });

    expect(first).toBe(1);
    expect(second).toBe(2);
  });

  test("waitUntil accepts promises and lazy promise functions", async () => {
    const waited: Promise<any>[] = [];

    await new UzefulApp<Record<string, unknown>, Request>().execute(
      {
        request: new Request("https://example.com/"),
        env: {},
        waitUntil: (promise) => waited.push(promise),
        rawContext: {},
      },
      () => {
        const context = uzeContextInternal();
        context.waitUntil(Promise.resolve("direct"));
        context.waitUntil(() => Promise.resolve("lazy"), "lazy-work");
      },
    );

    await expect(Promise.all(waited)).resolves.toEqual(["direct", "lazy"]);
  });
});
