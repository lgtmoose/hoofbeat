// The API under /api/v1. One table routes and checks each request, and describes itself as OpenAPI.
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import type { Alerts } from "./alerts.ts";
import { CHANNEL, type ChannelSetup } from "./channel-setup.ts";
import { VERSION } from "./health.ts";
import * as incidents from "./incidents.ts";
import { BadInput } from "./ingest.ts";
import type { Relay } from "./relay.ts";
import * as setup from "./setup.ts";
import { may, type Caller, type Role } from "./people.ts";
import type { Fields, Kind, Shape, Who } from "./setup.ts";
import { sameEnv, type IssueStatus, type Project, type Store } from "./store.ts";
import {
  firstOf,
  labelsIn,
  MAX_VALUES,
  merge,
  numbersOf,
  PART,
  sizeOf,
  splitBy,
} from "./metrics.ts";
import { DEVICES } from "./vitals.ts";
import type { Page } from "./web.ts";

const BASE = "/api/v1";
const MAX_ANSWER = 20_000_000;
const NOBODY = "the API";
/** The command line looks for this name, to resume only what it paused itself. */
const SYNC = "hoofbeat sync";

const BY = {
  type: "string",
  maxLength: 60,
  default: NOBODY,
  description: "Shown to the team. With a person's token, that is always the person's name",
};
const LIMIT = { type: "integer", minimum: 1, maximum: 1000, default: 100 };
const HOURS = {
  type: "integer",
  minimum: 1,
  maximum: 24 * 7,
  default: 24,
  description: "How many to look back. The first one counts whole",
};
const STATUSES = ["open", "fixed", "ignored"];
/** What stands for each part of a path. */
const PARTS: Record<string, { pattern: string; type: string }> = {
  id: { pattern: "\\d{1,15}", type: "integer" },
  key: { pattern: "\\w+", type: "string" },
  trace: { pattern: "[0-9a-f]{32}", type: "string" },
};

interface Call {
  id: number;
  key: string;
  trace: string;
  input: Fields;
  /** Who does this, and when. The name of an account counts more than the one that was sent. */
  who: (by?: unknown) => Who;
  /** Answers with 201. */
  created: () => void;
}
interface Route {
  summary: string;
  /** What it takes: in the query of a GET, and in the body of the others. */
  fields?: Shape;
  needed?: string[];
  run: (call: Call) => unknown;
}

/** The role that a route needs. A new one that changes something is never for a reader. */
const roleFor = (method: string, path: string): Role => {
  if (/^\/(channels|activity)/.test(path)) return "admin";
  if (method === "GET") return "reader";
  return method === "DELETE" || path.startsWith("/projects") ? "admin" : "member";
};

/** Answers a request that has a token. `read` gives its body. */
export function api(
  store: Store,
  alerts: Alerts,
  url: URL,
  clock: () => number,
  channels: ChannelSetup,
  relay: Relay,
) {
  const view = ({ keys, ...project }: Project) => ({
    ...project,
    relayed: relay.counts(project.id, project.sentryDsn),
    filters: store.filters(project.id).map(({ off, ...one }) => ({ ...one, on: !off })),
    environments: store.environments(project.id),
    keys: keys.map((one) => ({ ...one, dsn: setup.dsnOf(store, url, project.id, one.key) })),
  });

  /** A check is a job, so the paths of jobs work for checks too, apart from setting it up. */
  const jobRoutes = (path: string, kind: Kind, words: string): Record<string, Route> => ({
    [`GET /${path}`]: {
      summary: `Lists ${words}`,
      fields: { ...setup.PLACE, env: setup.PLACE.name },
      run: ({ input: { name, env, project } }) => {
        const owner = project === undefined ? undefined : setup.projectOf(store, project).id;
        const found = store.jobs().filter(
          (job) =>
            (kind === "job" || job.site) &&
            (owner === undefined || job.project === owner) &&
            (name === undefined || job.name === name) &&
            (env === undefined ||
              job.env === env ||
              // With a name, it is one job, and that has exactly this environment.
              (name === undefined && typeof env === "string" && sameEnv(job.env) === sameEnv(env))),
        );
        return { [path]: found };
      },
    },
    [`PUT /${path}`]: {
      summary: `Adds a ${kind}, or changes the one with this name, environment and project. What you leave out stays as it is, and null is the default`,
      fields: { ...setup.SHAPES[kind], ...setup.SYNC },
      needed: ["name"],
      run: async ({ input, created, who }) => {
        const saved = await setup.save(store, kind, input, who());
        if (saved.created) created();
        return input["dryRun"] ? { ...saved.job, changed: saved.changed } : saved.job;
      },
    },
    [`GET /${path}/{id}`]: {
      summary: `Reads a ${kind}`,
      run: ({ id }) => setup.jobOf(store, kind, id),
    },
    [`DELETE /${path}/{id}`]: {
      summary: `Deletes a ${kind}. Its past runs stay`,
      run: ({ id, who }) => setup.removeJob(store, kind, id, who()),
    },
    [`POST /${path}/{id}/pause`]: {
      summary: `Pauses a ${kind}`,
      fields: { until: setup.UNTIL, by: BY },
      run: ({ id, who, input: { until, by } }) =>
        setup.pauseJob(store, kind, id, who(by), until ? setup.timeOf(until as string) : undefined),
    },
    [`POST /${path}/{id}/resume`]: {
      summary: `Resumes a ${kind}`,
      run: ({ id, who }) => setup.resumeJob(store, kind, id, who()),
    },
  });

  const routes: Record<string, Route> = {
    ...jobRoutes("jobs", "job", "jobs, also those that are website checks"),
    ...jobRoutes("checks", "check", "website checks"),
    "GET /projects": {
      summary: "Lists projects with their environments and keys",
      run: () => ({ projects: store.projects().map(view) }),
    },
    "POST /projects": {
      summary: "Adds a project with a key",
      fields: setup.PROJECT,
      needed: ["name"],
      run: async ({ input, created }) => {
        const added = view(await setup.saveProject(store, relay, input));
        created();
        return added;
      },
    },
    "PUT /projects/{id}": {
      summary:
        "Renames a project, or changes where copies for Sentry go and which errors are dropped. What you leave out stays as it is",
      fields: setup.PROJECT,
      run: async ({ id, input }) => view(await setup.saveProject(store, relay, input, id)),
    },
    "POST /projects/{id}/filters/test": {
      summary:
        "Says which stored issues such rules would have dropped, by the last 500 errors at most. Changes nothing",
      fields: { drop: setup.DROP },
      needed: ["drop"],
      run: ({ id, input }) => setup.wouldDrop(store, id, input["drop"]),
    },
    "DELETE /projects/{id}": {
      summary: "Deletes a project and everything that it ever sent",
      run: ({ id }) => store.removeProject(setup.projectById(store, id).id),
    },
    "DELETE /projects/{id}/environments": {
      summary: "Deletes an environment of a project and everything that it ever sent",
      fields: { name: { type: "string", maxLength: 200 } },
      needed: ["name"],
      run: ({ id, input }) => setup.removeEnvironment(store, id, input["name"]),
    },
    "POST /projects/{id}/keys": {
      summary: "Adds a key to a project. It is the last one in the answer",
      run: async ({ id, created }) => {
        const changed = view(await setup.addKey(store, id));
        created();
        return changed;
      },
    },
    "DELETE /projects/{id}/keys/{key}": {
      summary: "Deletes a key, which stops working at once",
      run: ({ id, key }) => setup.removeKey(store, id, key),
    },
    "GET /alerts": {
      summary: "Lists alerts, newest first",
      fields: { limit: LIMIT },
      run: ({ input }) => ({ alerts: alerts.list(Number(input["limit"] ?? 100)) }),
    },
    "POST /alerts/{id}/acknowledge": {
      summary:
        "Says that somebody is on it. With hours, the reminder of a job comes back after that long; errors have none",
      fields: { hours: { type: "integer", minimum: 1, maximum: 168 }, by: BY },
      run: ({ id, who, input: { by, hours } }) =>
        store.write(() => {
          const alert = alerts.get(id);
          if (!alert) throw new BadInput(`There is no alert ${id}.`, 404);
          if (alert.closed) throw new BadInput("This alert is over.", 409);
          alerts.acknowledge(id, who(by).by, hours as number | undefined, clock());
          return alerts.get(id);
        }),
    },
    "POST /alerts/test": {
      summary: "Sends a test to every alert channel",
      run: async () => ({ channels: await alerts.test() }),
    },
    "GET /channels": {
      summary:
        "Lists the channels that were added here. `others` are set with environment variables, and hear everything",
      run: () => ({ channels: channels.list(), others: channels.fixed }),
    },
    "PUT /channels": {
      summary:
        "Adds a channel, or changes the one with this name. What you leave out stays as it is, and null is the default",
      fields: CHANNEL,
      needed: ["name"],
      run: async ({ input, created }) => {
        const saved = await channels.save(input);
        if (saved.created) created();
        return saved.channel;
      },
    },
    "DELETE /channels/{id}": {
      summary: "Deletes a channel",
      run: ({ id }) => channels.remove(id),
    },
    "POST /channels/{id}/test": {
      summary: "Sends a test to one channel",
      run: async ({ id }) => ({ channels: await channels.test(id) }),
    },
    "GET /activity": {
      summary: "Lists who signed in and who changed what, newest first",
      fields: { limit: LIMIT, before: { type: "integer", minimum: 1, description: "An id" } },
      run: ({ input: { limit = 100, before } }) => ({
        activity: store.activity(Number(limit), before as number | undefined),
      }),
    },
    "GET /issues": {
      summary: "Lists issues, which are grouped errors, latest first",
      fields: { status: { type: "string", enum: STATUSES, default: "open" }, limit: LIMIT },
      run: ({ input: { status = "open", limit = 100 } }) => ({
        issues: store.issues(status as IssueStatus, {}, Number(limit)),
      }),
    },
    "PUT /issues/{id}": {
      summary: "Marks an issue as fixed, ignored or open",
      fields: {
        status: { type: "string", enum: STATUSES },
        by: BY,
        for: {
          type: "integer",
          minimum: 60,
          maximum: 366 * 86_400,
          description: "Seconds to ignore it. When it happens after that, it is open again",
        },
        times: {
          type: "integer",
          minimum: 1,
          maximum: 1_000_000,
          description: "Ignores it until it happens this many more times",
        },
      },
      needed: ["status"],
      run: ({ id, who, input: { status, by, for: seconds, times } }) =>
        store.write(() => {
          if (status !== "ignored" && (seconds ?? times) !== undefined)
            throw new BadInput("`for` and `times` are only for the status ignored.");
          if (!store.issue(id)) throw new BadInput(`There is no issue ${id}.`, 404);
          store.resolve(id, status as IssueStatus, who(by).by, clock(), {
            ms: Number(seconds ?? 0) * 1000,
            times: times as number | undefined,
          });
          return store.issue(id);
        }),
    },
    "GET /changes": {
      summary: "Lists jobs that broke or recovered, newest first",
      fields: { limit: LIMIT },
      run: ({ input }) => ({ changes: store.changes(Number(input["limit"] ?? 100)) }),
    },
    "GET /incidents": {
      summary: "Lists the incidents that people wrote for the status page, newest first",
      fields: { limit: LIMIT },
      run: ({ input }) => ({ incidents: incidents.list(store, Number(input["limit"] ?? 100)) }),
    },
    "POST /incidents": {
      summary: "Publishes an incident on the status page, with its first update",
      fields: incidents.INCIDENT,
      needed: ["title", "text", "state"],
      run: async ({ input, created }) => {
        const added = await incidents.save(store, input, clock());
        created();
        return added;
      },
    },
    "PUT /incidents/{id}": {
      summary:
        "Adds an update to an incident, or corrects one, the title or what it affects. What you leave out stays as it is",
      fields: incidents.CHANGE,
      run: ({ id, input }) => incidents.save(store, input, clock(), id),
    },
    "DELETE /incidents/{id}": {
      summary: "Deletes an incident",
      run: ({ id }) => incidents.remove(store, id),
    },
    "GET /deploys": {
      summary:
        "Lists deploys, newest first, with their commits since the one before. Null when that isn't known",
      fields: {
        env: setup.PLACE.name,
        project: setup.PLACE.project,
        limit: { ...LIMIT, maximum: 100 },
      },
      run: ({ input: { env, project, limit = 100 } }) => ({
        deploys: store.deploys(Number(limit), {
          env: env as string | undefined,
          project: project === undefined ? undefined : setup.projectOf(store, project).id,
        }),
      }),
    },
    "GET /events": {
      summary: "Lists what was sent, newest first",
      fields: {
        kind: { type: "string", enum: ["error", "log", "ping", "deploy"], default: "error" },
        limit: LIMIT,
      },
      run: async ({ input: { kind = "error", limit = 100 } }) => {
        const sql = `SELECT * EXCLUDE (size, bytes) FROM (
            SELECT *, sum(length(data::VARCHAR)) OVER (ORDER BY seq DESC) AS size
            FROM (SELECT * FROM events WHERE kind = $1 ORDER BY seq DESC LIMIT $2))
          WHERE size IS NULL OR size < ${MAX_ANSWER} ORDER BY seq DESC`;
        const rows = await store.query(sql, [String(kind), Number(limit)]);
        return {
          events: rows.map((row) => ({
            ...row,
            data: JSON.parse((row["data"] as string | null) ?? "null") as unknown,
          })),
        };
      },
    },
    "GET /endpoints": {
      summary:
        "Lists the endpoints with the most requests, with how many failed and the milliseconds that 50% and 95% of them took at most. Beyond the most endpoints of a project, the others are one, of no environment",
      fields: {
        env: setup.PLACE.name,
        project: setup.PLACE.project,
        release: { type: "string", maxLength: 200 },
        hours: HOURS,
        limit: LIMIT,
      },
      run: async ({ input: { env, project, release, hours = 24, limit = 100 } }) => {
        const found = await store.traces.endpoints(clock() - Number(hours) * 3_600_000, {
          env: env as string | undefined,
          project: project === undefined ? undefined : setup.projectOf(store, project).id,
          release: release as string | undefined,
        });
        const view = ({ id: _, total: __, since: ___, ...one }: (typeof found)[0]) => one;
        return { endpoints: found.slice(0, Number(limit)).map(view) };
      },
    },
    "GET /vitals": {
      summary:
        "Lists the pages with the most loads, by the one of the three numbers that was counted most in each hour, on each device and with each release, and how fast they were for their visitors: the value that 75% of the loads didn't go past, and how many loads it is of. LCP and INP are in milliseconds. Null when that isn't known. For the numbers of Sentry's SDK, it is how many reports, as a load can send several. Beyond the most pages of a project, the others are one, of no environment. With `cut`, a page had more releases than are told",
      fields: {
        env: setup.PLACE.name,
        project: setup.PLACE.project,
        page: { type: "string", maxLength: 200, description: "Its pattern, such as /orders/:id" },
        device: { type: "string", enum: [...DEVICES] },
        release: { type: "string", maxLength: 200 },
        by: {
          type: "string",
          enum: ["page", "device", "release"],
          default: "page",
          description:
            "With device or release, a page has a row for each of them, and `limit` still counts pages. For each page, 10 releases are told: the newest, and those with the most loads",
        },
        hours: HOURS,
        // Other lists wait for this one.
        limit: { ...LIMIT, maximum: 100 },
      },
      run: async ({ input: { project, by, hours = 24, limit = 100, ...only } }) => {
        return store.vitals.pages(
          clock() - Number(hours) * 3_600_000,
          {
            ...only,
            project: project === undefined ? undefined : setup.projectOf(store, project).id,
          },
          by as "page" | undefined,
          Number(limit),
        );
      },
    },
    "GET /metrics": {
      summary:
        "Lists the metrics that apps sent, by name, with their numbers of all that time together: the sum of a counter, avg, max and min of a gauge, and p95, p50, avg and count of a histogram. Null when that isn't known. p95 is the boundary that 95% didn't go past, or the highest one there is. With a name, also `points`, their numbers in each 5 minutes, or in each hour of more than 24. `leftOut` are labels with too many values, where `*` is every other one. By a label, the 100 largest values are listed. With `cut`, there are more of them, or more metrics",
      fields: {
        env: setup.PLACE.name,
        project: setup.PLACE.project,
        service: { type: "string", maxLength: 200 },
        name: { type: "string", maxLength: 200 },
        label: {
          type: "string",
          maxLength: 201,
          description: "Only what has this label with this value, such as queue=mail",
        },
        by: {
          type: "string",
          maxLength: 100,
          description:
            "A label. Gives a metric a row for each `value` of it, 100 at most, and `limit` still counts metrics",
        },
        hours: HOURS,
        // Other lists wait for this one.
        limit: { ...LIMIT, maximum: 100 },
      },
      run: async ({ input: { project, by, hours = 24, limit = 100, ...only } }) => {
        const now = clock();
        const size = Number(hours) > 24 ? 12 : 1;
        const last = Math.floor(now / PART);
        const first = firstOf(now, Number(hours));
        const owner = project === undefined ? undefined : setup.projectOf(store, project).id;
        const all = store.metrics.list(first * PART, { ...only, project: owner }, now);
        const metrics = [];
        let isCut = all.length > Number(limit);
        for (const { kind, sets, project, env, service, name, unit, leftOut } of all.slice(
          0,
          Number(limit),
        )) {
          const parts = [];
          for (const [value, some] of by ? splitBy(sets, by as string) : [["", sets] as const]) {
            const course = await store.metrics.course(some, first, last, size);
            parts.push({ value, course, whole: course.size ? merge(course.values()) : undefined });
          }
          parts.sort((a, b) => sizeOf(kind, b.whole) - sizeOf(kind, a.whole));
          isCut ||= parts.length > MAX_VALUES;
          for (const { value, course, whole } of parts.slice(0, MAX_VALUES)) {
            const points = [...course]
              .sort(([a], [b]) => a - b)
              .map(([part, point]) => ({
                time: new Date(part * size * PART).toISOString(),
                ...numbersOf(kind, point),
              }));
            metrics.push({
              project,
              env,
              service: service || null,
              name,
              kind,
              unit,
              leftOut,
              labels: labelsIn(sets),
              ...(by !== undefined && { value: value || null }),
              ...numbersOf(kind, whole),
              ...(only["name"] !== undefined && { points }),
            });
          }
        }
        return { metrics, ...(isCut && { cut: true }) };
      },
    },
    "GET /traces/{trace}": {
      summary:
        "Reads the spans of a trace that were kept, by time. With `cut`, some are left out, as it keeps only so many and reads the last 10,000 that came. `issues` has the ids of the first 20 errors in it, and `events` its first 100 job runs and logs",
      run: async ({ trace }) => {
        const found = await store.trace(trace);
        if (!found.spans.length) throw new BadInput("No span of this trace was kept.", 404);
        const { errors, events } = await store.belongingTo(trace, found.spans);
        return { ...found, issues: errors.map(({ id }) => id), events };
      },
    },
    "POST /backup": {
      summary: "Copies all data to a folder next to it",
      run: async () => {
        const folder = join(dirname(store.folder), "backup");
        await store.backup(folder);
        return { folder };
      },
    },
    "GET /openapi.json": { summary: "Describes this API", run: () => describe() },
  };

  const table = Object.entries(routes).map(([name, route]) => {
    const [method = "", path = ""] = name.split(" ");
    const pattern = path
      .replaceAll(".", "\\.")
      .replace(/\{(\w+)\}/g, (_, part: string) => `(?<${part}>${PARTS[part]?.pattern})`);
    return {
      method,
      path,
      role: roleFor(method, path),
      pattern: new RegExp(`^${pattern}$`),
      ...route,
    };
  });

  function describe() {
    const paths: Record<string, Fields> = {};
    for (const { method, path, role, summary, fields = {}, needed = [] } of table) {
      const parts = [...path.matchAll(/\{(\w+)\}/g)].map(([, name = ""]) => ({
        name,
        in: "path",
        required: true,
        schema: { type: PARTS[name]?.type },
      }));
      const query = Object.entries(method === "GET" ? fields : {}).map(([name, schema]) => ({
        name,
        in: "query",
        schema,
      }));
      const content = { "application/json": { schema: setup.schemaOf(fields, needed) } };
      const takesBody = method !== "GET" && Object.keys(fields).length > 0;
      (paths[BASE + path] ??= {})[method.toLowerCase()] = {
        summary,
        description: `Needs the role ${role}`,
        parameters: [...parts, ...query],
        ...(takesBody && { requestBody: { required: needed.length > 0, content } }),
        responses: {
          "2XX": { description: "Done" },
          "4XX": { description: "Refused. `error` says why" },
        },
      };
    }
    return {
      openapi: "3.1.0",
      info: { title: "Hoofbeat", version: VERSION },
      servers: [{ url: url.origin }],
      security: [{ token: [] }],
      components: {
        securitySchemes: {
          token: {
            type: "http",
            scheme: "bearer",
            description: "The admin token, or a person's own, which has their role or only reads",
          },
        },
      },
      paths,
    };
  }

  function parse(type: string | undefined, body: Buffer): Fields {
    if (!body.length) return {};
    if (!/^application\/json\b/i.test(type ?? ""))
      throw new BadInput("Send JSON, with the header Content-Type: application/json.", 415);
    let sent: unknown;
    try {
      sent = JSON.parse(body.toString());
    } catch {
      throw new BadInput("The body is not valid JSON.");
    }
    if (!sent || typeof sent !== "object" || Array.isArray(sent))
      throw new BadInput("The body must be a JSON object.");
    return sent as Fields;
  }

  return async (
    request: IncomingMessage,
    { pathname, searchParams }: URL,
    read: () => Promise<Buffer>,
    caller: Caller,
  ): Promise<Page> => {
    let status = 200;
    const answer = (body: unknown, headers = {}): Page => ({
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
      body: JSON.stringify(body ?? {}),
    });
    const method = request.method === "HEAD" ? "GET" : request.method;
    const found = table.filter(({ pattern }) => pattern.test(pathname.slice(BASE.length)));
    if (!found.length) throw new BadInput(`Not found. ${BASE}/openapi.json lists what is.`, 404);
    const route = found.find((one) => one.method === method);
    if (!route) {
      status = 405;
      const allow = found.map((one) => one.method).join(", ");
      return answer({ error: `Only ${allow} is supported here.` }, { allow });
    }
    const { fields = {}, needed = [], pattern, role, run } = route;
    if (!may(caller, role))
      throw new BadInput(
        `This needs the role ${role}, and this token has the role ${caller.role}.`,
        403,
      );
    if (method !== "GET" && searchParams.size)
      throw new BadInput("Send the fields in the body, not in the address.");
    const input =
      method === "GET"
        ? { ...Object.fromEntries(searchParams), ...setup.fromText(fields, searchParams) }
        : parse(request.headers["content-type"], await read());
    const { id, key = "", trace = "" } = pattern.exec(pathname.slice(BASE.length))?.groups ?? {};
    const created = () => (status = 201);
    const result = await run({
      id: Number(id),
      key,
      trace,
      input: setup.check(fields, needed, input),
      who: (by = NOBODY) => {
        const name = caller.name && by === SYNC ? `${caller.name}, with ${SYNC}` : caller.name;
        return { by: name ?? String(by), now: clock() };
      },
      created,
    });
    return answer(result);
  };
}
