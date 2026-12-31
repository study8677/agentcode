import { readJsonBody } from "../json-body";
import { TaskRunnerError } from "./errors";

export const TASK_REQUEST_MAX_BYTES = 600 * 1024;

export function readTaskJsonBody(request: Request): Promise<unknown> {
  return readJsonBody(request, TASK_REQUEST_MAX_BYTES, {
    invalid: new TaskRunnerError("INVALID_REQUEST", "Request body must be valid JSON.", 400),
    tooLarge: new TaskRunnerError("PATCH_TOO_LARGE", "Request body is too large.", 413),
    unsupported: new TaskRunnerError("INVALID_REQUEST", "Content-Type must be application/json.", 415)
  });
}
