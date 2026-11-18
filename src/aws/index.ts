import { Buffer } from "node:buffer";
import { createStateKey, uzeRequestState } from "../State";
import { UzefulApp, type UzefulAppOptions } from "../UzefulApp";

// The shapes Lambda delivers, kept to the fields this adapter reads so that `@types/aws-lambda`
// is not a dependency. HTTP is payload format 2.0: API Gateway HTTP APIs and Function URLs.

export interface LambdaContext {
  awsRequestId: string;
  functionName: string;
  getRemainingTimeInMillis(): number;
  callbackWaitsForEmptyEventLoop?: boolean;
}

export interface LambdaHttpEvent {
  version?: string;
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: {
    domainName?: string;
    requestId?: string;
    http: { method: string; sourceIp?: string };
  };
}

export interface LambdaHttpResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

export interface LambdaSqsRecord {
  messageId: string;
  body: string;
  receiptHandle?: string;
  attributes?: Record<string, string>;
  messageAttributes?: Record<string, unknown>;
  eventSourceARN?: string;
}

export interface LambdaSqsEvent {
  Records: LambdaSqsRecord[];
}

/** Reports the records to retry; the rest of the batch is deleted from the queue. */
export interface LambdaSqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

/** An EventBridge (or EventBridge Scheduler) event, as a cron rule delivers it. */
export interface LambdaScheduledEvent {
  id?: string;
  source?: string;
  time?: string;
  "detail-type"?: string;
  detail?: unknown;
}

export interface LambdaRawContext<TEvent = unknown> {
  event: TEvent;
  context: LambdaContext;
}

export interface LambdaUzefulAppOptions<TEnv> extends UzefulAppOptions<TEnv, Request> {
  /**
   * The environment for one invocation. Create clients (DynamoDB, S3, …) once at module scope
   * and return them here, so warm invocations reuse their connections.
   */
  getEnv: (event: unknown, context: LambdaContext) => TEnv | Promise<TEnv>;
}

const SQS_STATE_KEY = createStateKey<LambdaSqsEvent>("aws-lambda-sqs");

/** The SQS records the current `app.sqs` invocation is handling. */
export const uzeLambdaSqs = () => {
  const [getEvent] = uzeRequestState(SQS_STATE_KEY);
  const event = getEvent();
  if (!event) throw new Error("uzeLambdaSqs() is only available inside an app.sqs handler");
  return event;
};

const TEXT_CONTENT_TYPE =
  /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|graphql)|[^;]*\+(json|xml)\b)/i;

/**
 * Lambda freezes the process as soon as the handler returns, so background work would stall
 * (or resume during some later invocation). Every promise Uzeful schedules, including its
 * after-response callbacks, reaches the host's `waitUntil`; collect them and settle them all
 * before the handler returns. Failures are already logged by Uzeful's tracking.
 */
const createWaitUntilCollector = () => {
  const pending = new Set<Promise<unknown>>();
  return {
    waitUntil: (promise: Promise<unknown>) => {
      pending.add(promise);
      const forget = () => pending.delete(promise);
      promise.then(forget, forget);
    },
    settle: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
};

export const lambdaEventToRequest = (event: LambdaHttpEvent): Request => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value);
  }
  // Payload 2.0 moves cookies out of the headers into their own list.
  if (event.cookies?.length) headers.set("cookie", event.cookies.join("; "));

  const host = headers.get("host") ?? event.requestContext.domainName ?? "localhost";
  const protocol = headers.get("x-forwarded-proto") ?? "https";
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const method = event.requestContext.http.method.toUpperCase();
  const hasBody = event.body !== undefined && event.body !== null && method !== "GET" && method !== "HEAD";

  return new Request(`${protocol}://${host}${event.rawPath}${query}`, {
    method,
    headers,
    body: hasBody ? (event.isBase64Encoded ? Buffer.from(event.body!, "base64") : event.body) : undefined,
  });
};

export const responseToLambdaResult = async (response: Response): Promise<LambdaHttpResult> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() !== "set-cookie") headers[name] = value;
  }
  const cookies = response.headers.getSetCookie();
  const contentType = response.headers.get("content-type") ?? "";
  const bytes = response.body ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
  const asText = bytes.length === 0 || contentType === "" || TEXT_CONTENT_TYPE.test(contentType);

  return {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 ? { cookies } : {}),
    body: asText ? bytes.toString("utf8") : bytes.toString("base64"),
    isBase64Encoded: !asText,
  };
};

export class LambdaUzefulApp<TEnv> extends UzefulApp<TEnv, Request> {
  constructor(private readonly lambdaOptions: LambdaUzefulAppOptions<TEnv>) {
    super(lambdaOptions);
  }

  /** An HTTP handler for API Gateway HTTP APIs and Function URLs (payload format 2.0). */
  fetch(handler: () => Promise<Response>) {
    return async (event: LambdaHttpEvent, context: LambdaContext): Promise<LambdaHttpResult> => {
      const background = createWaitUntilCollector();
      const response = await this.dispatch(
        {
          request: lambdaEventToRequest(event),
          env: await this.lambdaOptions.getEnv(event, context),
          waitUntil: background.waitUntil,
          rawContext: { event, context } satisfies LambdaRawContext<LambdaHttpEvent>,
        },
        handler,
      );
      const result = await responseToLambdaResult(response);
      await background.settle();
      return result;
    };
  }

  /** A handler for scheduled invocations (an EventBridge rule or EventBridge Scheduler). */
  run(handler: () => Promise<void>) {
    return async (event: LambdaScheduledEvent, context: LambdaContext): Promise<void> => {
      const background = createWaitUntilCollector();
      try {
        await this.execute(
          {
            request: undefined as any,
            env: await this.lambdaOptions.getEnv(event, context),
            waitUntil: background.waitUntil,
            rawContext: { event, context } satisfies LambdaRawContext<LambdaScheduledEvent>,
          },
          handler,
        );
      } finally {
        await background.settle();
      }
    };
  }

  /**
   * A handler for an SQS batch. Read the records with `uzeLambdaSqs()`. Return the records to
   * retry (enable `ReportBatchItemFailures` on the event source); throwing retries the batch.
   */
  sqs(handler: () => Promise<LambdaSqsBatchResponse | void>) {
    return async (event: LambdaSqsEvent, context: LambdaContext): Promise<LambdaSqsBatchResponse> => {
      const background = createWaitUntilCollector();
      try {
        const result = await this.execute(
          {
            request: undefined as any,
            env: await this.lambdaOptions.getEnv(event, context),
            waitUntil: background.waitUntil,
            rawContext: { event, context } satisfies LambdaRawContext<LambdaSqsEvent>,
          },
          async () => {
            const [, setEvent] = uzeRequestState(SQS_STATE_KEY);
            setEvent(event);
            return handler();
          },
        );
        return result ?? { batchItemFailures: [] };
      } finally {
        await background.settle();
      }
    };
  }
}
