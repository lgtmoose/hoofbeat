// What the web frameworks share: which errors are reported, and what is said about the request.
import { currentContext, failures, isError, report, reported, warn } from "./core.ts";
import type { Attributes, Context } from "./core.ts";

/** The part of Node's response that is used here. */
interface Answer {
  statusCode: number;
  headersSent: boolean;
  destroyed: boolean;
  writableEnded: boolean;
  once(event: string, listener: () => void): unknown;
}

const passed = new WeakMap<object, WeakSet<object>>();

/** A framework can pass on one error of a request more than once. `request` is any object of it. */
export function isAgain(request: object, error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errors = passed.get(request) ?? new WeakSet();
  if (errors.has(error)) return true;
  passed.set(request, errors.add(error));
  return false;
}

/**
 * Reports what a request or job failed with, unless the app did so itself. An app can keep one
 * error object and fail many of them with it, and each of those counts.
 */
export async function reportFailure(
  error: unknown,
  attributes: Attributes,
  context: Context,
): Promise<void> {
  if (reported.has(error as object) && !failures.has(error as object)) return;
  if (isError(error)) failures.add(error);
  await report(error, attributes, context);
}

/** What the frameworks answer when no handler of the app decides. */
function statusOf(error: unknown): number {
  const { status, statusCode } = Object(error) as Record<string, unknown>;
  const given = Number(status ?? statusCode);
  return given >= 400 && given < 600 ? given : 500;
}

/**
 * Reports an error when its request is answered, and only if the client isn't to blame. The app's
 * own error handler runs after this, and may still turn the error into a 404.
 */
export function reportAnswer(
  error: unknown,
  method: string | undefined,
  route: string | undefined,
  answer: Answer,
): void {
  try {
    if (isAgain(answer, error)) return;
    const [context, given] = [currentContext(), statusOf(error)];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const status = answer.headersSent ? answer.statusCode : given;
      if (status >= 400 && status < 500) return;
      const attributes = {
        "http.request.method": method,
        "http.route": route,
        "http.response.status_code": status,
      };
      void reportFailure(error, attributes, context);
    };
    // Once the answer has started its status is known. An answer that is over tells nothing more.
    if (answer.headersSent || answer.destroyed || answer.writableEnded) return finish();
    answer.once("finish", finish);
    answer.once("close", finish);
  } catch (problem) {
    warn(problem);
  }
}
