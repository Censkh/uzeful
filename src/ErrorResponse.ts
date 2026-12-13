import SendableError from "sendable-error";
import { uzeRequestId } from "./BuiltinHooks";
import { getCurrentUzeContext } from "./Context";

/** Preserve the error's stack fingerprint alongside the ID of this request. */
export const toErrorResponse = (error: unknown): Response => {
  const sendableError = SendableError.of(error as Error);
  const body = sendableError.toResponseBody();
  const response = Response.json(
    { ...body, ...(getCurrentUzeContext() ? { requestId: uzeRequestId() } : {}) },
    { status: sendableError.getStatus() },
  );
  (response as Response & { cause?: unknown }).cause = sendableError;
  return response;
};
