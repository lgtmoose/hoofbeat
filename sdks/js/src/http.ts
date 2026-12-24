// What the web frameworks share: which errors are reported, and what is said about the request.
import { currentContext, report, reported, warn } from "./core.ts";

/** The part of Node's response that is used here. */
interface Answer {
  statusCode: number;
  headersSent: boolean;
  destroyed: boolean;
  writableEnded: boolean;
  once(event: string, listener: () => void): unknown;
}

const waiting = new WeakSet<object>();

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
    if (typeof error === "object" && error !== null) {
      if (waiting.has(error)) return; // A framework can pass on one error more than once.
      waiting.add(error);
    }
    const [context, given] = [currentContext(), statusOf(error)];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const status = answer.headersSent ? answer.statusCode : given;
      if ((status >= 400 && status < 500) || (error instanceof Error && reported.has(error)))
        return;
      const attributes = {
        "http.request.method": method,
        "http.route": route,
        "http.response.status_code": status,
      };
      void report(error, attributes, context);
    };
    // Once the answer has started its status is known. An answer that is over tells nothing more.
    if (answer.headersSent || answer.destroyed || answer.writableEnded) return finish();
    answer.once("finish", finish);
    answer.once("close", finish);
  } catch (problem) {
    warn(problem);
  }
}
