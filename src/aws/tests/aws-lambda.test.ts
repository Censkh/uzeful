import { describe, expect, test } from "bun:test";
import { SendableError, uzeAfterWaitUntils } from "../..";
import { type LambdaContext, type LambdaHttpEvent, type LambdaRawContext, LambdaUzefulApp, uzeLambdaSqs } from "..";

const context: LambdaContext = {
  awsRequestId: "request-1",
  functionName: "api",
  getRemainingTimeInMillis: () => 30_000,
};

const httpEvent = (overrides: Partial<LambdaHttpEvent> = {}): LambdaHttpEvent => ({
  version: "2.0",
  rawPath: "/v1/letters",
  rawQueryString: "limit=2&after=x%2Fy",
  headers: { host: "api.example.com", "content-type": "application/json", "x-trace": "abc" },
  cookies: ["session=s1", "theme=dark"],
  body: JSON.stringify({ body: "Hello" }),
  isBase64Encoded: false,
  requestContext: { domainName: "api.example.com", http: { method: "POST" } },
  ...overrides,
});

const app = () => new LambdaUzefulApp<{ name: string }>({ getEnv: () => ({ name: "lovenote" }) });

describe("LambdaUzefulApp.fetch()", () => {
  test("gives the handler the request API Gateway received", async () => {
    const uze = app();
    let seen: Record<string, unknown> = {};
    const handle = uze.fetch(async () => {
      const { request, env, rawContext } = uze.hooks.uzeContext();
      seen = {
        method: request.method,
        url: request.url,
        trace: request.headers.get("x-trace"),
        cookie: request.headers.get("cookie"),
        body: await request.json(),
        env: env.name,
        requestId: (rawContext as LambdaRawContext).context.awsRequestId,
      };
      return new Response(null, { status: 204 });
    });

    await handle(httpEvent(), context);

    expect(seen).toEqual({
      method: "POST",
      url: "https://api.example.com/v1/letters?limit=2&after=x%2Fy",
      trace: "abc",
      cookie: "session=s1; theme=dark",
      body: { body: "Hello" },
      env: "lovenote",
      requestId: "request-1",
    });
  });

  test("decodes a base64 body", async () => {
    const uze = app();
    let bytes: number[] = [];
    const handle = uze.fetch(async () => {
      bytes = [...new Uint8Array(await uze.hooks.uzeContext().request.arrayBuffer())];
      return new Response(null, { status: 204 });
    });

    await handle(httpEvent({ body: Buffer.from([0, 255, 7]).toString("base64"), isBase64Encoded: true }), context);

    expect(bytes).toEqual([0, 255, 7]);
  });

  test("returns text as text, set-cookie as cookies, and binary as base64", async () => {
    const uze = app();
    const text = await uze.fetch(async () => {
      const response = Response.json({ ok: true }, { status: 201, headers: { "x-id": "7" } });
      response.headers.append("set-cookie", "a=1; Path=/");
      response.headers.append("set-cookie", "b=2; HttpOnly");
      return response;
    })(httpEvent(), context);

    expect(text.statusCode).toBe(201);
    expect(text.isBase64Encoded).toBe(false);
    expect(JSON.parse(text.body)).toEqual({ ok: true });
    expect(text.headers["x-id"]).toBe("7");
    expect(text.headers["set-cookie"]).toBeUndefined();
    expect(text.cookies).toEqual(["a=1; Path=/", "b=2; HttpOnly"]);

    const binary = await uze.fetch(
      async () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }),
    )(httpEvent({ requestContext: { http: { method: "GET" } }, body: undefined }), context);

    expect(binary.isBase64Encoded).toBe(true);
    expect([...Buffer.from(binary.body, "base64")]).toEqual([137, 80, 78, 71]);
  });

  test("a thrown error becomes its status and code", async () => {
    const uze = app();
    const result = await uze.fetch(async () => {
      throw new SendableError({ status: 404, code: "letter/not-found", message: "Not here", public: true });
    })(httpEvent(), context);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).code).toBe("letter/not-found");
  });

  test("finishes background work and after-response callbacks before Lambda can freeze", async () => {
    const uze = app();
    const finished: string[] = [];
    const handle = uze.fetch(async () => {
      uze.hooks.uzeContext().waitUntil(
        (async () => {
          await Bun.sleep(30);
          finished.push("push notification");
        })(),
      );
      uzeAfterWaitUntils(async () => {
        finished.push("after callbacks");
      });
      return new Response("sent");
    });

    const result = await handle(httpEvent(), context);

    expect(result.body).toBe("sent");
    expect(finished).toEqual(["push notification", "after callbacks"]);
  });
});

describe("LambdaUzefulApp.run()", () => {
  test("runs a scheduled job with its environment and waits for its background work", async () => {
    const uze = app();
    const seen: string[] = [];
    const scheduled = uze.run(async () => {
      seen.push(uze.hooks.uzeContext().env.name);
      uze.hooks.uzeContext().waitUntil(
        (async () => {
          await Bun.sleep(20);
          seen.push("swept");
        })(),
      );
    });

    await scheduled({ source: "aws.events", "detail-type": "Scheduled Event" }, context);

    expect(seen).toEqual(["lovenote", "swept"]);
  });
});

describe("LambdaUzefulApp.sqs()", () => {
  test("hands the handler the batch and reports the records to retry", async () => {
    const uze = app();
    const handle = uze.sqs(async () => {
      const { Records } = uzeLambdaSqs();
      return {
        batchItemFailures: Records.filter((r) => JSON.parse(r.body).fail).map((r) => ({
          itemIdentifier: r.messageId,
        })),
      };
    });

    const result = await handle(
      {
        Records: [
          { messageId: "m1", body: JSON.stringify({ fail: false }) },
          { messageId: "m2", body: JSON.stringify({ fail: true }) },
        ],
      },
      context,
    );

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: "m2" }] });
  });

  test("a handler that returns nothing retries nothing", async () => {
    const uze = app();
    const result = await uze.sqs(async () => {})({ Records: [{ messageId: "m1", body: "{}" }] }, context);
    expect(result).toEqual({ batchItemFailures: [] });
  });
});
