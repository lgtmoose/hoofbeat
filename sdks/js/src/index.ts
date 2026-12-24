// For Node: keeps what is known about a request or job apart from the others that run at the time.
import { AsyncLocalStorage } from "node:async_hooks";
import { platform } from "./core.ts";
import type { Context } from "./core.ts";

platform.storage = new AsyncLocalStorage<Context>();

export { addStep, beat, capture, flush, init, ping, setTag, setUser, withContext } from "./core.ts";
export type { Attributes, BeatOptions, JobOptions, Numbers, Options, PingOptions } from "./core.ts";
