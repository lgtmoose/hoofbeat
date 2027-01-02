# Hoofbeat

Open-source production monitoring in one process: know when a job didn't run, ran too long or failed, and why. From the makers of [LGTMoose](https://github.com/lgtmoose/lgtmoose).

> [!WARNING]
> Early development. Jobs, errors, alerts and the dashboard work, but nothing has run in production yet.

## Try it

```bash
docker build -t hoofbeat .
docker run --name hoofbeat -p 4417:4417 -v hoofbeat:/data hoofbeat
```

Or without Docker, with Node 24 and pnpm: `pnpm install && pnpm start`.

The first start prints an admin token, which signs you in at <http://localhost:4417>, and a `HOOFBEAT_DSN`, which only sends data.

Watch any job with one request:

```bash
curl "http://localhost:4417/p/<key>/nightly-backup?schedule=every+1+day"
curl -H "Authorization: Bearer <admin token>" http://localhost:4417/api/v1/jobs
```

Or wrap it in JavaScript or TypeScript. The package has no dependencies ([all options](sdks/js/README.md)):

```ts
import { beat, capture } from "hoofbeat"; // reads HOOFBEAT_DSN

await beat("payout-report", sendPayouts, { schedule: "0 2 * * *", timezone: "America/New_York" });
```

There are SDKs for [Python](sdks/python/README.md), [Go](sdks/go/README.md), [Ruby](sdks/ruby/README.md) and [PHP](sdks/php/README.md) too. They aren't published yet, so install them from this repository.

If Hoofbeat is down, your job still runs.

The same package has one line each for Express, Fastify, NestJS and Next.js, for node-cron, node-schedule, BullMQ and Agenda, and for [errors in the browser](sdks/js/README.md#browsers).

## Command line

`hoofbeat` watches any command, in any language. It is one file that needs nothing else, for Linux, macOS and Windows:

```bash
go install github.com/lgtmoose/hoofbeat/cli/hoofbeat@latest
export HOOFBEAT_DSN=...

hoofbeat exec --schedule "0 2 * * *" --timezone America/New_York backup -- ./backup.sh --full
hoofbeat ping backup fail --message "The disk is full"
hoofbeat discover
```

- **`exec`** reports the start, the end, the time it took and the last 9,900 bytes of output. The command always runs, and its exit code or signal is passed on. If its output can't be written, such as on a full disk, the run has failed, and an exit code of 0 becomes 1. If Hoofbeat can't be reached, that adds 8 seconds at most. `--no-output` sends no output.
- **`discover`** lists the jobs in crontabs, systemd timers and Kubernetes CronJobs, with the line that would watch each. `hoofbeat discover --apply` changes your own crontab, or only the jobs you name, and `--undo` takes the last change back. Every old crontab is kept in your settings folder, under `hoofbeat`. It writes your `HOOFBEAT_DSN` into the crontab, because cron doesn't read your shell's settings. Keys are shown as `<key>`, so put yours back in lines that you copy.
- **Wrong options** exit with 2, before the command runs. So run a changed line once by hand.

Good to know:

- If a command leaves a process behind, the run is reported at once, but `exec` stays until that process closes its output. `--no-output` avoids that.
- Programs notice that they don't write to a terminal, and may print without colors or later. `--no-output` avoids that too.
- A signal to the whole group reaches the command twice: once directly, and once from `exec`. systemd and `timeout` do that. If the command minds, set `KillMode=mixed` in the systemd service, or use `timeout --foreground`.
- Signals that were ignored before `exec` started aren't ignored in the command, other than SIGHUP (`nohup`) and SIGINT. So systemd's `IgnoreSIGPIPE=` has no effect on it. If the command needs that, use `-- sh -c 'trap "" PIPE; exec ./backup.sh'`.
- Ctrl+C on the terminal reaches the command by itself, so `exec` doesn't pass it on. It can't tell when somebody sends SIGINT or SIGQUIT to `exec` alone, and then the command misses it. Send SIGTERM instead.
- `discover` leaves a line alone when it seems to use Hoofbeat already but can't be read for sure, or when its command gives no name. It says so.
- `discover` names jobs after their command. Two machines that send the same name count as one job, so change one.
- `discover` believes a `CRON_TZ` line. Debian's and Ubuntu's cron ignores it.

Tested on Linux only, with a stand-in for `crontab`, `systemctl` and `kubectl`. The macOS and Windows versions are built but haven't been run.

## Jobs and checks in a file

Keep your jobs and website checks in your repository, in a file called `.hoofbeat.yaml`, and let CI apply it:

```yaml
source: shop # A name for this file. No other file may use it
jobs:
  - name: nightly-backup
    schedule: "0 2 * * *"
    timezone: America/New_York
    grace: 600
  - name: nightly-backup
    env: staging
checks:
  - name: shop
    url: https://shop.example.com/api/health?key=${HEALTH_KEY}
    schedule: every 1 minute
    headers:
      Authorization: Bearer ${SHOP_TOKEN}
    jsonPath: status
    jsonValue: ok
```

```bash
export HOOFBEAT_DSN=...     # says where the server is, and which project is meant
export HOOFBEAT_TOKEN=...   # from the Account page of somebody with the role member

hoofbeat sync --check   # changes nothing, and shows what differs
hoofbeat sync           # makes the server match the file, and says what it did
```

The fields are those of the [API](#api), which `/api/v1/openapi.json` lists, and the server checks them. `--file` names another file. `sync` exits with 0 when it is done and 2 for an error. `sync --check` exits with 0 when nothing differs, 1 when something does, and 2 for an error.

With GitHub Actions, as `.github/workflows/hoofbeat.yml`:

```yaml
name: Hoofbeat
on:
  pull_request:
    paths: [.hoofbeat.yaml]
  push:
    branches: [main]
  workflow_dispatch: # After you changed a secret.

permissions:
  contents: read
concurrency: hoofbeat-${{ github.ref }}

jobs:
  sync:
    # A pull request from a fork gets no secrets.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    env:
      HOOFBEAT_DSN: ${{ secrets.HOOFBEAT_DSN }}
      HOOFBEAT_TOKEN: ${{ secrets.HOOFBEAT_TOKEN }}
      HEALTH_KEY: ${{ secrets.HEALTH_KEY }}
      SHOP_TOKEN: ${{ secrets.SHOP_TOKEN }}
    steps:
      - uses: actions/checkout@v7
      # Installs the command.
      - uses: lgtmoose/hoofbeat@v0.4.0
      # In a pull request, a difference (1) is fine, and an error (2) isn't.
      - if: github.event_name == 'pull_request'
        run: hoofbeat sync --check || test $? -eq 1
      - if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'
        run: hoofbeat sync
```

- **It touches only what is its own.** The server keeps the `source` with each job of the file. A job that somebody added by hand, or that appeared with its first ping, belongs to no file until one names it, and then that file keeps it from then on.
- **Two files can't have the same job.** The second one is refused, and the message names the first one's `source`. To move a job, take it out of the first file and sync that, and then add it to the second. If you copy a file to another repository, change its `source`: with the same one, each would pause the other's jobs. `sync` stops when none of several jobs that a source has are in the file any more. If that is right, use `--pause-all`.
- **What you take out of the file is paused, not deleted,** and then belongs to no file. If you put it back, it is resumed, unless a person had paused it. A new name is a new job, and the old one is paused. Delete old ones on their pages, also before a job becomes a check with the same name.
- **A setting that isn't in the file stays as it is on the server,** such as a schedule that the job's own code sends. One that you take out of the file goes back to its default. Set a schedule only in one place: a ping that brings another one replaces it until the next `sync`.
- **One mistake, and nothing is changed.** You see the problems of all entries at once, each with its line. The server says one for each entry. If the server fails in the middle of the changes, you see what was done and what wasn't, and can run it again. A missing or empty file is an error.
- **Secrets come from the environment:** `${NAME}` works in the values of `headers`, in `body`, and in a `url` after its `?`, where it is encoded for you. In a body it is put in as it is, so mind quotes in JSON. One that isn't set, or is empty, is an error. `sync` never prints the values of headers, a body or what follows the `?`. It does notice that one of them changed, because the server compares them. Remember that the server shows the whole address of a check to your team.
- **YAML** reads some values in another way than you may expect. `sync` refuses `012`, `2026-01-31`, `true`, anchors and `*` references, and says so. Put quotes around a schedule that starts with `*`, and around a number that is meant as text, such as `jsonValue: "200"`. After a space and a `#`, the rest of a line is a comment.
- **Everybody who can push to the repository can use the token** in a workflow of their own. So [add a person](#people-and-roles) with the role `member` for it, who can't delete anything or change people and projects. The admin token works too, but can do all of that.

Not covered: alert channels and who is responsible for a job, which can't be set over the API yet. `env` is `production` unless the entry says something else, whatever `HOOFBEAT_ENV` is. The server must be at least as new as the command line. `sync` asks once for each entry, one after the other. There is no command that writes a file from what the server has: `GET /api/v1/jobs` lists it.

### Move from another tool

`hoofbeat import` reads your monitors from Cronitor (now Monitor.io), Healthchecks, UptimeRobot or Sentry, and writes such a file. It only reads: nothing changes in the other tool or in Hoofbeat.

```bash
CRONITOR_API_KEY=...     hoofbeat import cronitor -o .hoofbeat.yaml
HEALTHCHECKS_API_KEY=... hoofbeat import healthchecks -o .hoofbeat.yaml   # one project for each key
UPTIMEROBOT_API_KEY=...  hoofbeat import uptimerobot -o .hoofbeat.yaml
SENTRY_AUTH_TOKEN=...    hoofbeat import sentry --org acme -o .hoofbeat.yaml
```

Without `-o` it prints the file. It never overwrites one. `--url` is the address of your own Healthchecks or Sentry. `--file monitors.yaml` reads the YAML that Cronitor exports, without a key. For Cronitor, a key with the scope `monitor:read` is enough, for Sentry one with `org:read`, and for the others a read-only one. A read-only key of Healthchecks doesn't show who is alerted, so the notes can't say it.

- **What is carried over:** the schedule and its time zone, the grace time, the longest time of a run, how many failures count, and rules for numbers. For a check also the address, the method, the timeout, and what the answer must be: a status, a text, a time, and one value in the JSON or a header. From Sentry, one job for each environment.
- **What isn't is listed,** with the monitor's name, on the terminal and as comments in the file. That is who is alerted, tags, groups, regions, further schedules, and rules that Hoofbeat doesn't have. Monitors that Hoofbeat has nothing for, such as ping, UDP and real users, are left out and listed too.
- **Secrets aren't written.** Headers, bodies, cookies and sign-ins are only named. Add them with `${NAME}`. An address stays as it is, also after its `?`, so look for keys there before you commit the file.
- **Names** are those that pings use: Cronitor's key, and the slug of Healthchecks and Sentry. A name that was there twice or isn't possible gets another one, and a note says so. Change it in your pings too.
- **A paused monitor is a comment in the file.** Take the `#` and the space after it away to use it.
- **Two files need two sources.** For a second project, use `--source` with another name, or `sync` thinks that it is the same file.

Where the other tool names no value, the defaults of Hoofbeat count, such as a warning 14 days before a certificate expires. A few things mean something else here. Cronitor adds the grace time to the longest time of a run, so the file has the sum. Healthchecks uses its grace time for both, but only for a run that says when it starts. With `hoofbeat exec`, each run says so, so raise the `limit` of a job that takes longer than its grace time. Cronitor skips a number that a run doesn't send, and here that run has failed once an earlier one sent it. A run that didn't start counts like one that failed.

**Use both for a while.** Read the notes, then `hoofbeat sync --check` and `hoofbeat sync`. Website checks can run in both tools at once. For jobs, leave the old pings, and put `hoofbeat exec <job> --` in front of the command or add a second ping. A new job is late if nothing pings it, so add the pings before you sync. When both have said the same for as long as your slowest schedule takes, take the old pings out and pause the monitors in the other tool.

Not covered: past runs, status pages, maintenance windows, and pings by UUID from Healthchecks. The four were written from the public documentation and tested with a local stand-in. None was tried with a real account yet.

## Releases

Say what you deployed, and the Releases page shows who brought what: the commits since the deploy before, and the errors that are new or came back with it. Coding agents see the same in `recent_changes`, and deploys are on the Events page, next to what happened around them.

Deploys have an address of their own, on the Releases page of anyone who can change things. Keep it secret, unlike the DSN, which browsers show to everybody: put it into your CI's secrets. It stops working when you delete the project's key that it was made from, which is the newest one.

- **With GitHub's deployments,** nothing in CI changes. They exist when a workflow job has an `environment`, and when a host such as Vercel reports to GitHub. In the repository's settings, add a webhook to `https://hoofbeat.example.com/deploy/<deploy key>` with the content type `application/json` and only the event "Deployment statuses". This has a link to compare the commits, but not a list of them. Capital letters in the name of an environment make no difference, so Vercel's `Production` is the `production` of your errors. With several projects, Vercel calls it `Production – web`, which nothing else does, so use the command line for that. If you add `?service=web` or `?env=production`, that counts for all of them.
- **With the command line,** as the last step of a deploy, with `HOOFBEAT_DEPLOY_DSN` from the Releases page, and after `actions/checkout` with `fetch-depth: 200`, and `fetch-tags: true` if you name tags. A release that isn't a tag, with or without a `v` before it, is taken to be what is checked out:

  ```bash
  hoofbeat deploy --env production          # the commit that is checked out
  hoofbeat deploy 1.4.2 --service checkout  # or a name of your own
  ```

  In GitHub Actions, the whole job is this. It works from version 0.4.0 on, once that is [released](https://github.com/lgtmoose/hoofbeat/releases): the versions before have neither this action nor `deploy`. `lgtmoose/hoofbeat` installs the command on Linux, macOS and Windows. The tag says which release you get. `@main` is the latest one, and an input `version: 0.4.0` chooses another. If you pin the action to a commit, add the `version` too. The checksums that it compares are from that release too, so they find a broken download, not a file that somebody replaced. If the download fails, this deploy still succeeds:

  ```yaml
  - uses: actions/checkout@v7
    with:
      fetch-depth: 200
  - run: ./deploy.sh # What you have already.
  - uses: lgtmoose/hoofbeat@v0.4.0
    id: hoofbeat
    continue-on-error: true
    timeout-minutes: 2
  - if: steps.hoofbeat.outcome == 'success'
    run: hoofbeat deploy --env production
    env:
      HOOFBEAT_DEPLOY_DSN: ${{ secrets.HOOFBEAT_DEPLOY_DSN }}
  ```

  It sends the last 200 commits: their IDs, their authors' names and the first lines of their messages. The server keeps those that are new to that environment and service. Like `ping`, it never fails a deploy.

- **With plain HTTP:** `curl -X POST "https://hoofbeat.example.com/deploy/<deploy key>/1.4.2?env=production"`. The other fields are `service`, `by`, `url` and `repo`, and the body can be `{"commits": [{"id": "…", "author": "…", "message": "…"}]}`, newest first. They must reach back to the commit that was deployed before, or what is new isn't known, and the answer says so. Without `parents`, a list of IDs, each commit is taken to follow the next.

Use one of these, or a deploy can be there twice. If your code also says its release, with `HOOFBEAT_RELEASE` in our SDKs, give both the same name: then an error belongs to the release that it was first seen in. Errors without a release belong to the deploy before them, and if that names a service, only those of that service. Sentry's SDKs send the name of the machine as the service, so set a release there. Even then, an error that arrives before a deploy with a service is reported isn't listed with it. From other senders, errors of the new release count when they arrive in the hour before, but not when you go back to a release that was replaced less than an hour ago: machines that still ran it look the same. Nor do they if the release keeps its name while its code changes, so give each deploy a name of its own. An error that comes back moves to the deploy that brought it back. The same release twice in a row is one deploy, unless its latest commit is another one, so several machines can all send it. After a rollback, with fewer than all new commits in the checkout, or when you deploy everything after a single service, the commits aren't known.

### Source maps

Minified code gives stack traces that nobody can read, with names that change in every build. Send its source maps, and errors show the files, lines and mostly the functions that you wrote. The same error in the next build is then the same issue.

1. **Make the maps, but don't link to them.** In Vite, that is `build.sourcemap: "hidden"`, in esbuild `--sourcemap=external`, in webpack `devtool: "hidden-source-map"`, and in Next.js `productionBrowserSourceMaps: true`.
2. **Give your code a release,** such as `init({ release })` in the browser. Without it, nobody knows which map belongs to an error.
3. **Send them after the build,** with the same release and `HOOFBEAT_DEPLOY_DSN` from the Releases page. The folder is the one that your site or your app serves:

   ```bash
   hoofbeat sourcemaps dist --release 1.4.2 --delete
   ```

`--delete` deletes the source maps from the folder, with compressed copies but without those in `node_modules`, so that they don't get onto your site, even when they couldn't be sent. Like `deploy`, the command doesn't fail your build when the server can't be reached. Without `--release` it takes `HOOFBEAT_RELEASE`, or the commit that is checked out.

Your code stays with you: only names of files and functions and their places are sent. Maps are found by the release and the file's path, so the file's address must end with its path in the folder. Give two apps in one project release names of their own, such as `api-1.4.2`, or the maps of one replace those of the other where files have the same name. Another script whose address ends the same way as one of yours is taken for yours, such as `/app/config/index.js` when you sent `index.js`. Names with a hash in them avoid that. Send no maps of a server that reads them itself, with Node's `--enable-source-maps`: its errors are readable already. If a map is missing, the page of the error says which. Send maps before the release goes out: an error that arrives earlier can still be read later, but it may be an issue of its own.

Maps are deleted when they weren't needed for as long as [other data](#old-data), unless their release still runs, and beyond 500 MB in a project, those of releases that run last. Whether one runs is known from its [deploys](#releases). One map can have 10 MB without the code in it. Not covered: maps that are inside the script itself, finding maps by a debug ID, React's component stacks, and native apps.

An alert names the deploy that may be the cause. An error says which one it came with, once that is reported and unless another release has replaced it long ago. Without a release it does so only within an hour of the deploy. A job says what was deployed in the hour before its first bad run started, and after that until the alert, such as "Deployed at 25 Dec, 10:00: api 1.4.2 by Kim". Of many, it names the three that are closest to that start. For a job that only reports its end, that end is what counts. Those are deploys to its environment, of any service, because a job doesn't say its service. It isn't proof: it is where to look first. A deploy that is reported only after the alert isn't in the message.

**When a release does worse,** you are told once, as an error that names the deploy: "1.4.2 does worse: 240 times in 20 minutes, and at most 12 in half an hour before: TimeoutError". From 5 to 30 minutes after a deploy, Hoofbeat counts the errors that are open and were first seen more than a day before it. One stands out when it came at least 10 times, and at least 10 times more than twice what its worst half hour had in the day before and on the same day a week ago. It must also come twice as often as in the 2 minutes before the deploy, and if your code says its release, in the 2 minutes before that release was first seen. It isn't proof either: an outage that begins while a release is rolled out can be blamed on it. New errors and those that came back are told anyway. If your code says its release, errors of another one don't count. With a deploy of one service, only errors with that name as their service do, or with its release and no name or one that nothing is deployed as, such as a machine's, unless several services have that release. And they are compared with those of all services. One message for each deploy is all: an error that rises after it isn't told, so look at the Errors page then. Not noticed: many errors that each rise a little, a rise that began minutes before the deploy was reported if your code doesn't say its release, or more than an hour before it if it does, more errors after the half hour or after the next deploy, a rise that is no larger than one a day before, a project with so many events that counting them takes over 10 seconds (30 million took a tenth of one here), and any rise in a project whose events of the last week were [deleted early](#old-data). In the first week, or when you keep events for less than 8 days, what a week ago was usual isn't known, so a weekly peak can be told as a rise. A deploy of everything isn't compared after one of a single service.

**When endpoints get slower with a release,** or fail more often, you are told too, if you send [traces](#traces) and report deploys: "POST /checkout is slower since 1.4.2: typically about 860 ms, and at most 300 ms before". There is nothing to set up. All endpoints of one deploy come in one message, up to 10 of them, and it says how many more there are. Up to 5 of the 10 can be [slower pages](#page-speed). Each is an error on the Errors page, with a link to the endpoint's numbers.

- **It takes at least 3 whole hours after the deploy,** as requests are counted by the hour, and up to 23, or until the service is deployed again. The hour of a deploy has requests of both versions, so it counts for neither. These hours are cut into three parts, and each part must be worse by itself. If your code says its release, requests of another one don't count.
- **It is compared with five times:** the 24 hours before the deploy, the last 3 of them, the last one alone, the same hours one day before and one week before. It must be worse than each. So what was slow already, or is slow at this time every day or week, isn't told. A time with less than 100 requests is left out, but each of the three parts and the 24 hours must have them. So with less than 100 requests in the last hour before a deploy, what got slow in that hour can be blamed on it, as with a fix that is deployed during an outage. If a release ran before its deploy was reported, as on a few machines first, its requests from that time are left out, unless an earlier deploy had the same name.
- **Worse is** at least twice as long, and 100 ms or more, for half of the requests or for the slowest 5%. Or a share of failures more than twice as high and by over one in 100. In each part, at least 10 more requests must be slow or fail than would have before, and at least twice as many for each other one. So it isn't told when 6% of the requests miss a cache instead of 4.5%, though the time of the slowest 5% then jumps. If an endpoint fails more and is slower, only the failures are told. A repair isn't told as slower: failures are often fast, so more requests must have got slow than stopped failing.
- **It closes itself** once the last 24 whole hours are as the 24 before the deploy: nothing in them is over half as much again, by 100 ms or by one in 100. They must all be after the latest deploy of the service, and only its requests count. So it closes about a day after the fix is out, and later if you deploy again before that. With less than 100 requests in these hours, or with a deploy every day, it stays open until you mark it. On a weekend with little to do, it can still close too early. If the day before the deploy was a quiet one, such as the Sunday before a Monday, or if many failed fast on it, it stays open until a day like it comes, or until you mark it. What you open again stays open until you close it.
- **To turn it off** for an endpoint or a page, ignore its error. For a project, add the rule `type: slower` to its [errors to drop](#errors-you-dont-want). This rule is asked before, so its count stays at 0. [Quiet environments](#settings) send nothing here either.

It isn't proof: something else can have become slow in the hour of the deploy. Whoever has your project's key can send slow requests for your endpoints, but can't report a deploy, so that is one wrong message for each deploy at most. Fast ones that are made up can also hide that an endpoint got slower, or close what was told. Not told: what got worse without a deploy, which the [Endpoints page](#traces) shows, a deploy with another one of the same service in the 3 hours before it or before its first 3 whole hours are over, as nobody knows which one it was, one that was replaced while Hoofbeat didn't run, an endpoint that gets worse later or gets its 100 requests later than the first ones that were told, one that is open already and gets even worse, one that you marked as fixed, until there are 3 whole hours after that, one that comes back with a release of the same name, and calls that aren't requests. With a deploy of one service, only endpoints with that name as their service are compared. In the first week, a weekly peak can be told. With 1,000 endpoints, it took 0.1 to 0.4 seconds each hour, in steps that held up nothing else for more than 12 ms, or about 40 when all of them got slower.

**When pages get slower for their visitors,** you are told in the same message, if you [measure them](#page-speed): "/checkout on phones loads slower since 2.14.1: 1 in 4 takes over about 4.1 s, and at most 2.6 s before". That is about LCP, and "answers slower" is about INP. It works as for endpoints, with the same hours and times, and closes itself once the last 24 whole hours are as good as the day before the deploy, also when you deployed again since. The differences:

- **Each device is compared by itself,** so more visitors on phones aren't a slower page. It needs 50 loads in each of the three parts and in the day before. The number must be about 1.6 times as high or more, and not good by Google's borders, and the loads that slow must be twice as many for each other one.
- **It goes by time only:** all loads after the deploy are compared with all before it, whatever release they say. Nearly all loads after a deploy have the new files. Where a cache or a slow rollout keeps the old ones for hours, a slower page can go unnoticed.
- **A page doesn't say of which service it is.** So any deploy of the project and environment counts, and another one in the 3 hours before, or before a page was told, means that nothing is said. Several services that are deployed from the same commit within 3 hours count as one, and so do those with the same release if they come without commits.
- **Not told:** layout that jumps more (CLS), most pages that are 1.5 times as slow, and those with fewer loads. Right after a deploy, nobody has the new files yet. If that alone makes the page 3 times as slow, it can be told, and closes itself.
- **Whoever has the project's key,** which is in every page, can send slow loads for your pages, so one wrong message for each deploy is possible. Fast ones that are made up can hide a slow page, or close what was told.

In a simulation of 1,000 pages that didn't change, 0 or 1 were told with uneven hours and a few very slow loads, and up to 15 where the share of slow loads itself moved between 15% and 35%. Of pages twice as slow, it found 98% or more with even hours, about 85% with uneven ones and 41% to 49% when some loads always take very long too. With uneven hours and half of the loads still on the old version, it found 15% to 20%.

**Sessions without a crash** are shown for each release, next to the share of the release before in the same environment and service: "99.2% of 1,204 sessions without a crash, and 99.8% with 1.4.1". They come from the [browser SDK](sdks/js#browsers), where a session is one load of a page, and from Sentry's SDKs. A crash is an error that nothing caught, also when the page or program went on. Your code must say the same release and environment as the deploy. Kept are two numbers for each release and environment, and the random IDs that Sentry's SDKs gave the latest crashed sessions of a project (5,000 or more), so that each is counted once. Nothing says who it was. With several services in one release, they share these numbers. Anyone who has the project's key, which a page shows to every visitor, can send wrong ones.

Not covered: pages that are loaded while Hoofbeat is down, crashes within the moment that the first report takes, a report that Sentry's SDKs send twice, which can count twice, a crash that they report when the start of its session was lost, which makes the share too low, sessions of our SDKs for servers, how the share changes over time, and an alert when it falls. A project keeps the last 300 deploys of each environment and service, 2000 in all, for as long as [other data](#old-data), and the last one of each for a year. Beyond that, the oldest deploys are forgotten first, and the last one of each environment and service only at the end.

## What it accepts

| Sender                     | What to change                                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plain HTTP                 | `/p/<key>/<job>?state=run`, `ok`, `fail` or `log`                                                                                                                 |
| Cronitor pings             | The host and key                                                                                                                                                  |
| Healthchecks pings by name | The host and key. Pings by UUID don't work yet                                                                                                                    |
| OpenTelemetry logs         | `OTEL_EXPORTER_OTLP_ENDPOINT`, with JSON encoding and the key as a bearer token                                                                                   |
| OpenTelemetry traces       | The same. See [Traces](#traces)                                                                                                                                   |
| OpenTelemetry metrics      | The same. See [Metrics](#metrics)                                                                                                                                 |
| Sentry SDKs                | The DSN. Errors, cron check-ins, the number of sessions, [traces](#traces) and [page speed](#page-speed) are kept; other data is ignored, and the answer names it |

Tested with unmodified clients: Sentry's Node and Python SDKs, OpenTelemetry's [Node and Python SDKs](#traces) and its Collector. Others should work but haven't been tried. Hoofbeat is not affiliated with these projects.

A run's state comes from the address. If it isn't there, it comes from a field called `state` in a JSON or form body (`status` on Sentry's address). A state that Hoofbeat doesn't know is refused. Any other body is what the job printed, and is kept with the run. With no state at all, a ping means `ok`.

Schedules are cron expressions with five fields, or `every 5 minutes`. The shortest is one minute.

### Keep Sentry while you try Hoofbeat

Your apps can go on sending to Sentry through Hoofbeat, so only one DSN changes. Give the Sentry SDK in your app the DSN of a Hoofbeat project. Then, on the Projects page, open "Copies to Sentry" of that project and enter the DSN that the app had before. Or use the API: `PUT /api/v1/projects/<id>` with `{"sentryDsn": "https://..."}`, and `null` to stop. Only an admin can change it, and the Activity page shows who did.

- **Whole envelopes go on to Sentry.** That is what Sentry's SDKs send, also with replays, attachments and the rest that Hoofbeat itself ignores. Only the DSN and the key are changed, also the key inside a trace. The address, browser and site of the sender go with it. If there is a proxy in front of Hoofbeat, it has to send `X-Forwarded-For`, as those in `deploy/` do.
- **The copy still has personal data in it.** It is what your app sent, before Hoofbeat [removes anything](#secrets-and-personal-data), because Sentry got the same before.
- **Hoofbeat never waits for Sentry.** A copy leaves after the app has its answer, and has 10 seconds. At most 100 copies of a project are on their way at once, and 20 MB, with 60 MB for all projects together. Above that, copies are dropped, so one Sentry that hangs doesn't hold up other projects. A copy of more than 32 KB is packed before it leaves. It needs room for its unpacked size until then, so a large one can be dropped while others are on their way, and after that only its packed size counts. Each copy does take some work: on one core, 200 events of 4 kB a second, or 50 of 40 kB, are answered as fast as without copies. At 500 of 4 kB, 99% were answered within 0.4 to 1 second instead of 0.1.
- **When Hoofbeat can't store or read an envelope,** such as with a full disk, Sentry still gets its copy. But it goes nowhere if its key is wrong, if it is more than 20 MB unpacked, if it can't be unpacked, or if Hoofbeat is too busy to read it. All but the first count as dropped, unless the key is only inside the envelope, as with a tunnel.
- **Errors that Hoofbeat [drops](#errors-you-dont-want)** still go to Sentry. The copy is all that your app sent.
- **When Sentry answers 429,** copies wait out its `Retry-After`, an hour at most, and are dropped until then. Only envelopes with the same types of data wait, so a used-up quota for replays doesn't stop errors or traces.
- **The Projects page and the API count** what was passed on, failed and dropped since the last start, with the last reason. Another DSN starts at 0.
- **The DSN needs HTTPS and a public host.** Only with `HOOFBEAT_CHECK_PRIVATE=true` can it be a Sentry of your own at a private address. It can't be Hoofbeat's own DSN, and a copy that comes from a Hoofbeat isn't passed on again.

Tested with a stand-in for Sentry and Sentry's Node SDK, not with Sentry itself yet.

Not covered: what goes to Sentry's other addresses, which Hoofbeat refuses, so it gets to neither: `/store/` of old SDKs, `/minidump/` and `/unreal/` for crashes of native apps and games, and `/security/` for reports of browsers. Trying again, except once when Sentry closes an open connection before it answers, so a copy that fails is lost, as are those on their way during a restart. The limits that Sentry reports in an answer other than 429, which the SDK doesn't hear about. The key inside a trace that began in an app of another Hoofbeat project, which stays as it is, so Sentry's rules for sampling that trace may not apply. What comes in by other routes than the Sentry SDK's, such as pings and OpenTelemetry. Pings to other cron services.

## How a job is judged

| Status    | Meaning                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------ |
| `late`    | No run started within `grace` seconds (300) of its scheduled time                                                  |
| `failing` | The run reported a failure, broke a [rule](#numbers-of-a-run), took longer than `limit` (a day), or never finished |
| `ok`      | The last run finished                                                                                              |

- If runs of a job can overlap, send a `run` ID with each start and finish. `beat()` does.
- If Hoofbeat itself was down, or only restarted, it skips the runs it could not have seen: those that were due meanwhile, or up to 10 seconds before.

### A schedule from its runs

A job that only sends pings has no schedule, so nobody hears when it stops. Once its runs show one, its page suggests it, and one click takes it: every so many minutes or hours, every day, every weekday, every week or every month, in the time zone of the job. Nothing alerts before that. If its pings or a file bring its schedule, set it there: they would replace it.

At least 95% of the last 2,000 runs must fit it, and the job can have paused once in 4 days, or twice in 8 days or more. A job with more runs than that in 8 days can't have paused for over an hour in them. Hoofbeat waits for a day of runs at least, 8 days for a daily job, 3 weeks for a weekly one and 2 months for a monthly one. It can't know what it hasn't seen: a job that ran every 5 minutes from Monday to Wednesday may not run on Saturday.

Not covered: several times a day that aren't evenly spread, such as 9:00 and 17:00, and guessing the time zone.

### Planned maintenance

Say when planned work will stop a job or a check, and nobody is alerted about it then. Set `maintenance` on its page, [in the file](#jobs-and-checks-in-a-file) or over the [API](#api), in the time zone of the job:

```
0 2 * * 0 for 2 hours; 2026-01-31T22:00 for 90 minutes
```

The first part is every Sunday at 2:00, as cron with five fields, and the second is once. Each takes from 1 minute to a week. During that time, nothing that goes wrong counts:

- a run that reports a failure or breaks a rule then
- a run that should start then
- a run that was open then and never finishes
- a check that finds a problem then, also with a certificate, a domain name or the tools of an MCP server. It runs again when the maintenance ends, unless its method may change something, such as a `POST`

Everything else stays as it was. A good run counts, and a job that was failing before it still is, with its open alert and reminders. A run that was due more than a minute before it and didn't start counts too, and you hear about it afterwards, unless the job has run again by then. Several that were still within their grace time count as one.

When it ends, a cron job is expected at its next time, and a job with an interval within a whole interval. The interval begins again once: if another maintenance also stops the job before it could ping, it is late. A cron job whose times are all during a maintenance is never expected. If you are done earlier, change the setting: that ends it at once, and isn't that one time.

The status page names the next maintenance from a week before, for jobs that have a public name. A ping can't bring this setting, because the key of a project may be public. But a ping that brings another time zone moves it, as it does the schedule.

Not covered: maintenance for a whole environment or project at once, and errors that apps send themselves, which still alert.

## Numbers of a run

A job can say what it did when it finishes: how many rows it imported, or how long the queue still is. Its page has a chart of the last 60 runs for the duration and for each number, and a list with every value.

```bash
curl "http://localhost:4417/p/<key>/nightly-import?state=ok&metric=rows:1200&metric=queue:3"
```

In JSON that is `{"state": "ok", "numbers": {"rows": 1200, "queue": 3}}`. `count=1200` is short for a number called `count`. All [SDKs](sdks) can send numbers too. In JavaScript, they are made from what the job returned:

```ts
await beat("nightly-import", importRows, {
  rules: "rows > 0, duration < 600",
  numbers: (rows) => ({ rows: rows.length }),
});
```

**Rules** say what the numbers must be: a name, one of `>`, `>=`, `<`, `<=` and `=`, and a number, with a comma between two rules. Or `rows usual`, which [learns the limits](#what-is-usual). `duration` is the seconds that the run took. Set them on the job's page, with `rules` in the [API](#api), through a coding agent, or with a ping, where they replace what was set before, as a schedule does. An empty `rules=` takes them away.

A run that finished but broke a rule counts as a failed one: "The run finished, but rows is 0 and must be > 0." So the settings for bad and good runs in a row, pauses and grouped alerts work the same. The next good run recovers it.

- **A number that wasn't sent breaks its rule only if a finished run sent it before,** since it got that rule. So a new rule, or one with a typing mistake, raises no alert, and the job's page says that no run has sent the number yet. A job that stops sending it does alert. If a job sends a number only sometimes, don't give it a rule, or send 0.
- **`duration` is never missed.** Without a start there is none, and then its rule isn't checked.
- **Only the numbers sent with the finish count,** not those with `run` or `log`. A failed run is already an alert, so its numbers aren't checked.
- **A run can have 30 numbers and a job 20 rules.** A name has up to 50 letters, digits, `_`, `.` and `-`. `run`, `seconds` and `broke` are taken. What doesn't fit is ignored, and the answer to the ping says so. The page draws 30 numbers at most: those with a rule first, then those that most runs sent.

### What is usual

If you don't know the limits, let Hoofbeat learn them: `rows usual` is a rule too, and so is `duration usual`. Once 10 good runs, and nearly all of the last 60, had a number, its chart on the job's page has a button for it, unless the pings or a file bring the rules.

It alerts when a number is far outside that of the last 50 good runs: "The run finished, but rows is 3 and is usually 3800 to 4200."

- **Far outside** is lower than the lowest or higher than the highest, by more than most of them differ, and by at least a fifth of the middle one. For `duration` it is at least 10 seconds.
- **It learns from the runs before the rule,** if they broke no other, or else needs 10 runs first. The job's page says so meanwhile. A rule that comes with a ping learns only from the runs after it.
- **An unusual number isn't learned,** so the next one alerts too. If it is fine, press **This is fine** on the job's page: it counts as usual, and the run as a good one.
- **A quiet weekend is usual** once there was one. So a job that finds nothing on Saturdays can also find nothing on a Tuesday without an alert. Add a plain rule if that matters.

Not covered: what is usual at a time of the day or week, rules that compare with the run before, and numbers from the command line tool or from the wrappers for node-cron, node-schedule, BullMQ and Agenda.

## Website checks

Hoofbeat can also ask for a web page or an API itself, as often as every 30 seconds. Add one on the Checks page: an address is enough. A check is a job like any other, with the same alerts, history, status page and answers for coding agents. Its page has a chart of the response time.

- **What is right:** any status from 200 to 299 after up to 5 redirects, or the one status that you expect. You can also ask for a text in the page's source, for an answer within some seconds, for a header of the answer, and for a value in a JSON answer. The value has a path such as `data.items[0].state` and equals something, contains something, or only exists. A name that has a dot in it can't be reached.
- **A failure is tried again at once,** and counts only if it fails twice. The reason says what happened, such as "Answered 503, expected 200", and the start of the answer is kept with the run. A `POST`, `PUT`, `PATCH` or `DELETE` may change something each time, so it is tried again only if no connection was made. Set "Failures in a row" to 2 if one failure of those shouldn't alert you.
- **Own headers and a body** let you check an API behind a key. Set `Content-Type` yourself. Once saved, the values are not shown again anywhere, also not by the API or to agents, but they are in the database and its backups as they are, so protect those. An answer can repeat a secret, so the answers of such a check aren't kept. After a redirect to another scheme, host or port, the headers and the body aren't sent on, and a request that isn't `GET`, `HEAD` or `OPTIONS` fails there. When you change the address to another server, fill them in again.
- **Before a certificate expires,** 14 days unless you change it, you hear about it once, as an error on the Errors page. The site still counts as working. The same goes for the **domain name** of an `https://` address. Hoofbeat asks its registry for the date, once a day, through [RDAP](https://about.rdap.org), and gets the list of registries from `data.iana.org`. Many country domains, such as `.de` and `.io`, aren't in that list, and some registries don't answer or give no date. You then hear nothing. A name that renews itself may renew only on its last day, so you may be warned for nothing. 0 days turns this off, and then nothing is asked for that check.
- **An MCP server** is checked as an agent uses it: Hoofbeat connects over streamable HTTP, initializes and lists the tools, if it has any. When a tool is gone or its input schema has changed, you hear about it once, as an error. Mark it as fixed when you have seen it. After you change the check, it starts from the tools of that moment. Servers with only the older HTTP and SSE transport, or only the newer protocol without `initialize`, can't be checked. No tool is called.
- **A TCP port,** such as `db.example.com:5432`, is right when it accepts a connection. Nothing is sent. **A DNS record** (`A`, `AAAA`, `CNAME`, `MX`, `TXT` or `NS`) is right when it exists, or when one of the records has the value that you expect. Hoofbeat asks the name servers of its own machine, which may remember an old answer.
- **Private addresses are refused** for every kind of check, also when a name or a redirect leads to one, so nobody can use a check to look around your network. `HOOFBEAT_CHECK_PRIVATE=true` allows them, but not the addresses where AWS, Google Cloud, Azure, Oracle, Alibaba, Linode and Scaleway keep a server's own keys. Another cloud may use one that isn't in that list.
- **When something stops arriving:** see [Silence](#silence).
- **50 checks run at the same time,** and slow sites get at most half of the places. If checks fall 5 minutes behind, `/health` says so.

Not covered: checks from more than one place, steps in a browser, and ping (ICMP). Only the first 1 MB of a page is read. Names come from DNS, so one that is only in `/etc/hosts` isn't found, and proxy settings aren't used.

### Silence

The worst failures send no error: the checkout is broken, so nothing arrives. A check can count the errors and logs that you send, and alert when there are too few or too many. Search for them on the Events page and choose **Tell me when these stop**. Or add a check of the kind `events` with a text such as `checkout.done`, or `events:?text=checkout&kind=log&service=web&level=info`, as its address. It counts what its own project and environment sent.

- **What is right** is one of three: there are some, as many as usual, or between two limits. It counts the last hour, or any number of minutes from 5 that fits into a day.
- **"As many as usual"** compares with the same time on the same weekday in the last 4 weeks. Up to 2 hours at a time, it also takes the time just before and after it: "Only 3 events in 1 hour, usually 36 to 45 at this time of the week". The highest and the lowest quarter of these numbers are left out, so one bad week doesn't count from the third week on. It alerts when there are fewer or more than usual by all of these: the distance between the usual numbers, a third of the higher one, and four times its square root. A planned maintenance in these weeks is left out too. It needs two weeks with such events, so `HOOFBEAT_KEEP_DAYS` must be 16 or more, and says nothing before that, or at a time that usually has none. What it told about is over when about as many as usual arrive again, not when the night begins. If fewer are right from now on, change the check. At about 30 events at a time and fewer, it can't tell a stop from chance, so use "There are some" or limits.
- **See it first:** "When would it have alerted?" goes through the last 30 days, before you save anything. It looks once at each hour, or at what else you count, and the check itself as often as you say, so that can find more. A time when Hoofbeat was down looks like a stop there, but the check says nothing then.
- **When you are closed,** nothing should alert. Add a maintenance on the check's page, such as `0 20 * * * for 12 hours`, as such a check can't have a cron schedule. It counts at least once in the minutes that it looks at. Something is wrong only when a whole count without any of that time says so, so the check counts again as soon as one fits. The same goes for the time when Hoofbeat itself was down for more than a minute, or before which it had to delete events to make room.
- **The last minute isn't counted,** as SDKs collect events before they send them. Events that arrive later than that are missed, and so are those of a server whose clock is slow by more than the minutes that are counted, as its own time is what counts.

In a simulated month with busy and quiet hours and known incidents of 3 hours, "as many as usual" noticed every stop at a peak of 60 an hour or more, counted by the hour. It alerted for no reason less than once a month at most. We haven't tried it on a real shop yet.

Not covered: a share, such as 99.9% of checkouts, and an hour that moves when the clocks change.

## Alerts

An admin adds these on the **Channels** page or with `PUT /api/v1/channels`, as many as you like of each kind. Or set one of each with environment variables. Without a choice, each one gets every alert, so a second one covers for the first when it's down.

| Channel         | Variables                                                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Slack           | `HOOFBEAT_SLACK_TOKEN` (a bot token with `chat:write`) and `HOOFBEAT_SLACK_CHANNEL`. Invite the bot first                                        |
| Email           | `HOOFBEAT_SMTP_URL` (`smtps://user:password@host`), `HOOFBEAT_EMAIL_FROM` and `HOOFBEAT_EMAIL_TO`                                                |
| Signed webhook  | `HOOFBEAT_WEBHOOK_URL` and `HOOFBEAT_WEBHOOK_SECRET`                                                                                             |
| PagerDuty       | `HOOFBEAT_PAGERDUTY_KEY`, the integration key of an "Events API v2" integration, and `HOOFBEAT_PAGERDUTY_REGION=eu` if your account is in the EU |
| Microsoft Teams | `HOOFBEAT_TEAMS_URL`, from the Workflows template "Send webhook alerts to a channel"                                                             |
| Discord         | `HOOFBEAT_DISCORD_URL`, the address of a webhook                                                                                                 |
| Google Chat     | `HOOFBEAT_GOOGLE_CHAT_URL`, the address of a webhook                                                                                             |
| Telegram        | `HOOFBEAT_TELEGRAM_TOKEN` (from @BotFather) and `HOOFBEAT_TELEGRAM_CHAT`, the chat's number or a channel's `@name`                               |
| ntfy            | `HOOFBEAT_NTFY_URL` (`https://ntfy.sh/<topic>` or your own server), and `HOOFBEAT_NTFY_TOKEN` if the topic needs one                             |
| Pushover        | `HOOFBEAT_PUSHOVER_TOKEN` (an app's) and `HOOFBEAT_PUSHOVER_USER` (a user or group)                                                              |

> [!NOTE]
> The channels from PagerDuty to Pushover were written from each service's public documentation and tested with a local stand-in. None was tried against the real service yet, so send a test first. The addresses of webhooks and the ntfy topic are secrets too.

Then send a test, with the button on the page or with `curl -X POST -H "Authorization: Bearer <admin token>" http://localhost:4417/api/v1/alerts/test`

- **Who hears about what:** a channel from the page can be for some environments, one project or some jobs, such as `#staging` for staging only. The page names the jobs that no channel hears about. Those from environment variables hear everything, so move one to the page to limit it. An alert that several jobs share goes whole to everybody who hears about one of them. A channel for some jobs hears about an error only in the alert of such a job, and when the certificate or domain name of its check expires soon. Any other error that gets an alert of its own goes only to the channels for all jobs, so keep one of those. Once there are errors that no channel hears about, the page says so. When a project has errors in more than 50 environments, those of new ones count as `other`, and after 5,000 new errors in a day the rest count as `production`, so choose who hears about those too. `HOOFBEAT_QUIET_ENVS` still counts for all.
- **Settings of a channel are secret:** nobody can read them back, apart from which Slack channel, mail address or chat it is, which doesn't count as secret. They are in the database and its backups as they are, so protect those. To change one, give all of them again. Open problems then start a new thread. Who already heard about a problem also hears how it ends, so a smaller choice counts from the next one.
- **To replace a channel that refuses messages,** give it new settings, and what waits for it is sent at once. If you remove it, what waited is not sent to any other channel. The Alerts and Errors pages still show it.
- **Channels from the page don't reach private addresses,** unless `HOOFBEAT_CHECK_PRIVATE=true`.
- **One problem is one thread:** when it opens, when it changes and when it recovers. Jobs that break within 5 minutes of each other share it.
- **"I'm on it" or snooze:** every message links to a page with both, and needs no sign-in, so it works from a phone. Your answer goes to every channel. Anyone who has the link can use it.
- **No answer** means a reminder every 4 hours until someone answers or it recovers. Errors have no reminders, so nothing to snooze.
- **Refused messages are tried again** for a day, in order. The Alerts page shows what happened to each and why, and the first page names a channel that refuses them. In rare cases a message arrives twice; a webhook's `id` stays the same, so you can drop the repeat.
- **PagerDuty** keeps one incident for each problem. An answer in Hoofbeat acknowledges it there, and it is resolved when the problem is over. PagerDuty calls nobody again about an acknowledged incident. So when a snooze ends, or another job breaks, Hoofbeat opens a new incident and resolves the old one. Answers given in PagerDuty don't come back to Hoofbeat: its reminders go on, but they call nobody after such an answer. If someone resolves it there while the problem goes on, the next message opens a new one. Deleting a job closes its incident, but deleting a project or an environment leaves its open incidents open, so resolve those by hand. Closing an incident is tried until its alert is deleted as old data, after the first day once an hour. If PagerDuty can't be reached until a problem is over or somebody answered, it calls nobody about it later. A test opens an incident and resolves it at once. If that fails three times, the answer says that the incident may still be open.
- **Before you remove a PagerDuty channel, or change its key or the Telegram chat,** resolve open incidents in PagerDuty by hand. Hoofbeat closes them only with the new key, which doesn't reach the old ones. In a new Telegram chat, messages about an open problem don't find the first one.
- **Other incident tools** have no channel of their own. Use the signed webhook, with something of yours that passes it on.
- **Threads:** Slack, email, Google Chat and Telegram keep a problem together. Discord, Teams, ntfy and Pushover get a new message each time.
- **ntfy and Pushover** are urgent when something breaks that wasn't broken before and in reminders, and normal for the rest, or when the problem was over or answered before the message could be sent. Urgent goes past Pushover's quiet hours.
- **PagerDuty and Teams** only say that they took a message, not that it was shown.
- **Long errors are cut** in these channels: a message has at most 1,000 characters, and each job has the same share of them. The link leads to the rest. Text from jobs can't mention anyone or hide a link behind other words, but an app may still make an address that is written out in an error clickable.
- **Webhooks** carry `X-Coworker-Timestamp` and `X-Coworker-Signature`: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>`. LGTMoose's coworker routines accept them as they are. `deploys` lists what was [deployed](#releases) when the jobs in it broke. The names and reasons in `jobs` and `changes` are as they were sent, line breaks and control characters included.

## Errors

Errors with the same type, thrown at the same place in your own code, are one issue. Line numbers, IDs and build hashes don't matter, and a `fingerprint` from a Sentry SDK is respected.

- **You hear about an error once,** when it is new. More new errors within 5 minutes share the next message.
- **A new error that makes a job fail is in the message about the job,** and gets none of its own. Our SDKs say which job it came from. You get two messages if more than five jobs change at once, or in the rare case that the error arrives too late or two jobs throw it in the same second. PagerDuty isn't told of the error if the job works again before PagerDuty can be reached, but another channel was.
- **Mark it as fixed,** and you hear about it again only if it comes back in a release that didn't have it. Without release names, that is an hour after the fix.
- **Ignore it,** and it is still counted, but you never hear about it. Or ignore it for 1 day, 1 week or 100 more times. When it happens after that, it is open again, you are told once, and it says why: "Happened again after 1 week of being ignored".
- **Merge errors that are the same problem.** Choose open ones of one project and environment, spelled the same, on the Errors page. One that is in the open alert of a job can be merged when that is over. The oldest stays, and what arrives later for the others counts for it too. You aren't told again if one of them is in an open alert. Its page lists the others, and each can be taken out again. Both then have the mark and the alert that the merged one has now, until you mark one of them. So the oldest doesn't get back what it was before, and an alert that began with another error doesn't name the deploy of this one. Nor does an alert name the deploy of one that was taken out, until it comes back.
- **Split an error whose events are different problems.** When it is open and the latest 10 say different things, its page has a button for it. From then on, each message is an error of its own, without its numbers, IDs and quoted text. The old one keeps what it had, and you mark it as fixed yourself. The new ones name no deploy, because a message can be older than the split. For the same reason they begin with the releases of the old one, so none of those brings them back after a fix.

The Errors page searches titles, places and services. `route:/checkout` also finds the errors that had this tag in the last 30 days, and `user:42` those that hit this person or had such a tag. An email address works too, though only its code is stored.

The page of an error shows how many people it hit in the last 30 days, if your code says who with `setUser()`, ours or Sentry's. Of the latest one it shows your own code first, then the steps before it (`addStep()`, or Sentry's breadcrumbs), the request, the person and the tags. A tag or a person leads to the errors with it that have the same status, such as open, unless it is cut, a list, or has a name that the search can't take. Coding agents see the number of people in `get_issue`.

**To make an issue of it,** set `HOOFBEAT_TRACKER` to the page that makes a new one, such as `https://github.com/acme/shop/issues/new` or `https://linear.app/acme/team/ENG/new`. Then the page of an error has a link that opens it with the title, the place, how often it happened, how many people it hit, the release and a link back already filled in. Hoofbeat asks for no access and keeps nothing about it, so you see and send it yourself.

- **People are counted by one name,** the first that is there of the ID, the email address and the username. Somebody who is sometimes known by one and sometimes by another counts twice. An IP address isn't a person, also when it is sent as the ID, and neither is a name that was [removed](#secrets-and-personal-data).
- **A tag is a name, a colon and a value** without a space between them. The name starts with a letter and has no space or colon. `TypeError: x`, `127.0.0.1:5432` and `https://example.com` are only text. `cart.js:12` could be a tag, so it is looked up as both.
- **Searches for a tag wait in the same line as those of the Events page:** one at a time, for at most 5 seconds. On 4 cores, 300,000 errors of 5 kB took under a second.
- **The page of an error doesn't wait for them.** While one runs, the people aren't counted, and a count stops after a second. That is enough for hundreds of thousands of errors of 5 kB. The page and `get_issue` say so when there is no count.

Not covered: a tag's value in another case or only a part of it, a value that was stored [shortened or removed](#secrets-and-personal-data), such as an IP address, tags that an old Sentry SDK sends as a list of pairs, and trackers whose address takes other names than `title` and `body`, such as GitLab's.

Not covered: undoing a split, but you can merge the new errors into the old one. The search doesn't find an error by the title of one that was merged into it. After one is taken out, both name the releases of both, and the oldest may show the time of the other as its last. What Hoofbeat itself found, such as a certificate that expires or a release that does worse, is told once. So it can't be merged or split, and only be ignored for good. The number for "100 more times" can only be changed over the API.

Some places say too little, so there the message counts too, without its numbers, IDs and quoted text: a function without a name, a library that your code doesn't show up in, and Go's `errors.New`, `errors.Join` and `fmt.Errorf` without `%w`. In Go, `fmt.Errorf("user %s not found", name)` is therefore one issue for each name. Write `%q` instead of `%s`, and they are one issue, apart from names with a `"` in them. `%w` helps only if the error that it wraps has a type of its own, such as `*fs.PathError`. Of a Python `ExceptionGroup`, only the last error in it counts.

### Errors you don't want

After an upgrade, this is on for the projects that you have already, as it is for new ones. Hoofbeat drops two kinds of errors that aren't yours to fix: those that a browser extension throws, and those that happen in the browser of a known web crawler, such as Googlebot. An admin can keep either kind, and add rules, under "Errors to drop" of a project on the Projects page.

**If your project is a browser extension,** press "Keep them" beside the errors of extensions, or use the API. Otherwise all of its own errors are dropped. This is for Sentry's SDKs and OpenTelemetry: our own browser SDK never sends errors from an extension.

```
message: *is not defined*
type: ChunkLoadError
release: *-beta
env: preview
address: https://shop.example/old/*
```

- **A rule is a field and a text.** The whole field has to fit, and capitals don't matter. `*` is any text, also none. The message is without the type. The address is that of the page or request. Our own SDK for browsers sends only its path, such as `/old/cart`, up to 200 characters. A project can have 50 rules of up to 200 characters.
- **You see what it would do first.** Press "Check", and the page shows which stored issues the rules would have dropped, by the last 500 errors of the project, or fewer if those are long. Then you save.
- **A dropped error is gone.** It isn't stored, makes no issue and alerts nobody. An error that you ignore for a number of times doesn't count it. If it made a job fail, the message about the job doesn't name it. Errors that came before a rule stay, so mark those as fixed or ignore them.
- **Every rule counts** how many errors it dropped, and when the last one was. The first that fits counts, those from the start before your own. If you remove a rule, its count goes too.
- **Copies to Sentry** still have [everything](#keep-sentry-while-you-try-hoofbeat).
- **What Hoofbeat itself finds,** such as a certificate that expires, is never dropped.

Or use the API: `PUT /api/v1/projects/<id>` with `{"drop": ["env: preview"]}`, which replaces all your rules, and `"extensions": "keep"` or `"crawlers": "keep"`. `POST /api/v1/projects/<id>/filters/test` with `drop` says what such rules would have dropped, and changes nothing.

Not covered: logs, pings, deploys and sessions, so a session that crashed with a dropped error still counts as crashed. Rules see an error after [secrets are removed](#secrets-and-personal-data), so they can't look for what was removed. An extension counts only when the innermost place of the last error is in it, so if an extension wraps something that your page calls, such as `fetch`, an error there is dropped too. When it can't be read where an error was thrown, it is kept, also when an extension hides where its code is from. A crawler counts only if it says its name in its browser's user agent, and an error on your server is kept even when a crawler caused it. Regular expressions, and rules that need two fields to fit.

Minified code can only be grouped well with its [source maps](#source-maps), because its names change with every build.

## Events

The Events page searches everything that was sent: errors, logs, job runs and deploys, by text, kind, project, environment, service, level and time. Each event opens to all of its data and to what happened around it: what the same service and the jobs sent, and what was deployed, in the 5 minutes before and after.

- **Text** is found in messages, error types and job names, in any case. The rest of an event's data isn't searched.
- **One search runs at a time,** for at most 5 seconds, and pings don't wait for it. On 4 cores, looking for a text in 21 million events took 1.3 seconds, and 90 million were too many.
- **The order is by arrival,** so an event that was sent late is listed with those it arrived with.

## Traces

Hoofbeat counts every request that your apps report, and keeps the details of only a few: how many requests each endpoint had in each hour, how many failed, and how long they took. So the numbers are true, and the disk stays small. The Endpoints page shows them, and so does the [API](#api).

In Node, with OpenTelemetry:

```bash
npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node

export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4417
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20<project key>"
export OTEL_SERVICE_NAME=shop
export OTEL_RESOURCE_ATTRIBUTES=service.version=1.2.3,deployment.environment.name=production
node --require @opentelemetry/auto-instrumentations-node/register app.js
```

An app with `import` needs `--experimental-loader=@opentelemetry/instrumentation/hook.mjs --import @opentelemetry/auto-instrumentations-node/register` instead, or its requests have no route. Two more things need a line of code:

- **An app without a handler for SIGTERM no longer stops on it,** as OpenTelemetry has one that only sends what is left. Add `process.on("SIGTERM", () => setTimeout(() => process.exit(), 1000))`.
- **Fastify's routes** need its own package, `@fastify/otel`: `await app.register(new FastifyOtel().plugin())` before the first route.

In Python, set the same variables and three more:

```bash
pip install opentelemetry-distro opentelemetry-exporter-otlp-json-http
opentelemetry-bootstrap -a install

export OTEL_TRACES_EXPORTER=otlp_json_http
export OTEL_LOGS_EXPORTER=otlp_json_http
export OTEL_METRICS_EXPORTER=otlp_json_http
opentelemetry-instrument flask run
```

This exporter is OpenTelemetry's own, and still a beta. Without all three, Python sends another format, which Hoofbeat refuses, or nothing at all.

- **If nothing arrives,** such as with a wrong key, both say nothing by themselves. `OTEL_LOG_LEVEL=error` in Node and `OTEL_PYTHON_LOG_CORRELATION=true` in Python make them print why.
- **When Hoofbeat can't be reached,** both try again for about 10 seconds, and then these requests aren't counted.
- **Errors come with the logs:** an exception that is logged with pino or with Python's `logging` is an error here, with a link to its trace. So is one that nothing catches in Flask. In Express and FastAPI, one that nothing catches is only a failed request, unless you log it. One that is logged deeper and raised again then counts twice.

  In Express, after the last route, with pino as `log`. Before your own error handlers it also logs what those answer, such as a wrong input without a `status`. After them, it only gets what they pass on:

  ```js
  app.use((err, req, res, next) => {
    // Broken JSON and the like have a 4xx. If the answer has begun, Express cuts the connection.
    const isStatus = (code) => Number.isInteger(code) && code >= 400 && code < 600;
    const status = [err.status, err.statusCode].find(isStatus) ?? 500;
    if (res.headersSent || status >= 500) log.error({ err }, "request failed");
    next(err);
  });
  ```

  That leaves out every error with a 4xx in its `status` or `statusCode`, such as for broken JSON, but also one that an HTTP client took over from another service: catch that one yourself. A visitor who leaves during a streamed answer can be an error too, with the code `ERR_STREAM_PREMATURE_CLOSE`. And `pino-http` logs one of its own beside it for each answer of 500 or more.

  In FastAPI:

  ```python
  import logging
  from fastapi.responses import PlainTextResponse

  @app.exception_handler(Exception)
  async def log_error(request, exc):
      logging.error("request failed", exc_info=exc)
      return PlainTextResponse("Internal Server Error", 500)
  ```

- **Health checks count** as any other endpoint. In Python, `OTEL_PYTHON_EXCLUDED_URLS=health` leaves out addresses with "health" in them.

Tried with Node 24, `auto-instrumentations-node` 0.85, Express 5.3, Fastify 5.12, pg 8.23, pino 10.4 and pino-http 11.0, and with Python 3.13, `opentelemetry-distro` 0.67b2, Flask 3.1 also in gunicorn 27, FastAPI 0.170 in uvicorn 0.58 and psycopg 3.3. Not tried: other frameworks, databases and languages.

A Sentry SDK needs only the DSN and `tracesSampleRate: 1`. With less, it leaves requests out before Hoofbeat can count them. That was tried with Express 5.

An OpenTelemetry Collector takes every format, also from other languages, and sends JSON with this exporter:

```yaml
exporters:
  otlp_http:
    endpoint: http://localhost:4417
    encoding: json
    headers: { authorization: Bearer <project key> }
    sending_queue: { batch: { sizer: items, min_size: 512, max_size: 512, flush_timeout: 5s } }
```

Tried with version 0.167, with what both SDKs send by default. When Hoofbeat was stopped for 15 seconds, no request was lost.

```bash
curl -H "$auth" "$api/endpoints?env=production&hours=168"
curl -H "$auth" "$api/traces/<trace ID>"
```

- **The Endpoints page** lists them for the last hour, 24 hours or 7 days, those that took the most time in all first. Each has its numbers from the same time one week before, but only when its service was counted in that environment since before that time began. For 7 days, that takes more than 14 days of counts. The number of requests before is about, as the current hour isn't over. An arrow marks what got worse or better: a time at least twice as long or short, or a share of failures more than twice as high and by over 0.5%, with 5 failures or more. With less than 50 requests in one of the two weeks, there is no arrow. It counts by whole hours, so "1 hour" is the last 60 to 120 minutes. It shows the first 100, and the search finds the others.
- **The page of an endpoint** has the same by release, says which release is slower or fails more than the one before. Which came before is known from [deploys](#releases), or else from the hour in which each was first counted. Of two in the same hour without deploys, nothing is said, and neither is when one that isn't in the list could have come in between. It also lists up to 20 of the requests with details: the slowest, the failed or the latest of those that were kept, which may not be all.
- **The page of a trace** is a timeline. Any part of a trace can be missing, so what it says is about the spans that are here. Above it are the span with the most time in which no span that is here says what ran, and up to 3 queries that 5 spans or more ran and that took 5% of the time or more. "The same query" means the same text without its values, in the same database. A span whose text isn't kept counts only when it names an operation and a collection or table, as "the same operation". A span inside of another one for the same, such as that of a driver inside that of its library, isn't counted again. One that has a query only in its name isn't counted. When something inside of a span goes on after it, the time from the first to the last of that counts as known. When two computers' clocks differ, these times can be wrong. "Failed", "Fine" or "Didn't fail" is about one request, which it names: one that isn't inside of another request here, and that failed if any did. It is "Fine" only when what began the trace didn't fail, no span here is inside of a missing one, and the trace isn't cut. How many other spans failed is said apart from that. It shows the 2,000 longest spans, and says how many it leaves out and how many are inside of a span that never came.
- **A trace and what belongs to it link to each other:** its page lists up to 20 errors, and up to 100 job runs and logs, from an hour before it to a day after. Each of those links to the trace, if its details were kept. There is nothing to set up: logs and Sentry's SDKs say their trace by themselves, and so do `capture()` and `beat()` of our [JavaScript SDK](sdks/js) in an app with OpenTelemetry. With plain HTTP, add `&trace=<trace ID>` to a ping. In the API, `GET /traces/<trace ID>` has them as `issues` and `events`, and over MCP, errors, runs and events have their `trace`. With a million events in a day, finding what belongs to a trace took about 15 ms, and the links of 50 log lines 6 ms.
- **An endpoint is a method and a route,** such as `GET /orders/:id`, in one service and environment. A request whose route isn't known counts as `GET without a route`, and never by its address, or each order would be an endpoint. Only `/` is taken from it. The route is kept as the app sends it, only without a query string, so nothing secret should be in one. When a framework such as Next.js has a span of its own for a request inside that of Node's server, also with others of the app in between, both are one request, if they come in the same message. A project can use 1,000 endpoints in a day. New ones beyond that are counted together as "other endpoints", which belong to no environment and are in the answer for each, and an error on the Errors page says so. Of one endpoint, 10 releases are told apart in an hour, but only 48 in 24 hours, where one that runs in 3 hours counts as 3. That is enough for 2 at any time. Past that, all of them count as "other" until there is room again, apart from the one that was [deployed](#releases) last. Of the name of a release, 100 characters count.
- **A message can have 10,000 spans, and 5 MB of JSON.** A larger one is refused with a 413, and OpenTelemetry doesn't send it again, so its requests aren't counted. Its SDKs send 512 spans at a time. A Collector has no upper limit unless you set one, as `max_size` does above.
- **You can look back 7 days,** with `hours`, though the counts are kept longer.
- **A project key is no secret in a browser.** Whoever has it can use up the 1,000 endpoints of a day, so that your new ones count as "other endpoints", or choose IDs of traces that are always kept, so that yours are deleted sooner. It never costs you errors. Of the environments that only endpoints have, the 20 latest can be chosen in the side bar, so made up ones can take the place of yours there.
- **A request failed** when it was answered with 500 or more. Without a status, it is what its span says. A request that is reported more than an hour late counts in the hour before it arrived.
- **Durations are counted in steps,** each 1.41 times the one before. So `p50` and `p95` are at most 19% off, between 1 ms and 46 seconds. Shorter and longer ones aren't told apart. The total time, which gives the order and the share, is the sum of what the requests really took, with at most 24 hours for each. Hours that were counted before Hoofbeat kept that sum go by the steps.
- **The details of these requests are kept:** the first 3 of an endpoint in each hour, the first 100 that failed, those that are slower than 99% of its others in this hour and the one before, and 1 in 100 of all traces, chosen by the trace's ID, so that all services keep the same ones. There is nothing to set up.
- **So are those with an error or a job run in them,** also when the request was fast and answered as usual: in each hour, 500 more parts of traces of a project for errors and 500 for job runs, whichever come first. A run that failed counts as an error. Of one trace, 200 parts are kept, and up to 200 more after each error in it, so the end of a long job that fails is there, but that of one that goes well may not be. A short request is mostly one part, and a job that runs for hours has one every few seconds. So a loop of errors can't fill the disk, but for the rest of that hour it can leave other errors without a trace, as a few long jobs can do to other job runs. The others above have limits of their own. The error or the start of the run has to arrive before the spans. Mostly it does, as our SDKs send at once and OpenTelemetry every few seconds. Hoofbeat remembers the latest 10,000 such traces of each project, and forgets them when it restarts.
- **What is chosen is what came in one message.** OpenTelemetry sends spans every few seconds, so a trace arrives in parts. When a request turns out slow or failed, the spans of its trace in the same message are kept. Those that came before it are gone, and so are those of other services, unless their own part was slow or failed too. With an error or a job run, what comes after it is kept too, up to the limits above, from every service of the same project. Only the traces that are chosen by their ID are always whole.
- **Of a trace, the last 10,000 spans are read** that came, from up to 200 parts of 100 KB each. With more, the page says so, and the answer of the API has `"cut": true`. So they do when a limit above left out a part of a trace with an error or a job run.
- **A span keeps** its name, its times and a fixed list of attributes by OpenTelemetry's names: what says which request, query, call, queue or line of code it was, and the type and message of an exception. All others are left out, also those that your app adds, and `leftOut` says how many. Addresses are cut at the first `?` or `#`, and [secrets are removed](#secrets-and-personal-data) as from errors.
- **The text of a query is kept** only for PostgreSQL, CockroachDB, Redshift, MySQL, MariaDB, Oracle, SQL Server and SQLite, with `?` for each text and number, and only when it begins with SELECT, INSERT, UPDATE, DELETE, MERGE, REPLACE or WITH. Of any other, such as ALTER USER, only the first word is kept. It ends with `…` at the first thing that could be read in two ways, such as a comment, a backslash or a doubled quote, and at a second query. For other databases, only the operation and the table are kept.
- **The name of a span** follows the same rules when it is a query or an address. Those that Sentry's SDKs give to other things, such as the key in a cache, become the kind of operation. The names of all other spans are kept as your code or a library gives them, only without secrets, and so are the path of an address and the message of an exception. So don't put what is private in those.
- **Traces are the first to go.** When events take [too much](#old-data), the traces of all projects are deleted before any error or log, until they are 1% of the text. The counts are kept as many days as events, but outside that limit: 500 endpoints take about 90 MB in 90 days. The most that anyone can make a project take is about 1 GB in 90 days, or 2 GB with releases that aren't in Latin letters.

Measured on one core of a 2.1 GHz Intel Xeon, with messages of 512 spans, 8 for each request, and 4 at once: about 38,000 spans a second were taken, and every request was counted. A million spans took 4.4 MB of disk, as 3% of the traces were kept. With 100 errors a second at the same time, all errors were stored: half were answered within 2 ms at 5,000 spans a second, as without spans, and 99% within 60 to 120 ms instead of 9. With as many spans as it can take, it was 12 and 129 ms, and the slowest took 0.9 seconds. The Endpoints page of 7 days took 0.8 seconds with 1,000 endpoints in 2 releases, which is 336,000 rows, and as many of the week before. That of 24 hours took 0.2 seconds. It reads in steps, so nothing else waited longer than 20 milliseconds, and a trace of 2,000 spans held up everything for 45. The worst traces that we could make, of up to 200,000 spans or 20 MB, held it up for up to about 130.

Not covered: alerts for endpoints that get slower [without a deploy](#releases), protobuf and gRPC, which are refused, though a Collector can turn them into JSON. Calls over gRPC, jobs, queues and page loads aren't counted (for those, see [page speed](#page-speed)), and their details are kept only for 1 trace in 100 and with an error or a job run in them. An exception on a span doesn't become an error, only its type and message are kept with the span: send errors with an SDK or as logs. The search and the Events page don't find traces. An error that arrives after the spans of its request, such as one that our SDK had to send again, mostly has no link, as what is fast and didn't fail is gone by then. A log line alone doesn't keep its trace. A job that runs by itself, such as by a timer, has none unless your code starts one around it, as `beat()` doesn't. Our SDKs for other languages don't say the trace. The requests that count as "other endpoints" have no list of those with details. In a list of requests with details, a part of a trace in one message is one row, that of its longest request that failed, or else of its longest. Details that OpenTelemetry has apart from attributes, such as links, other events of a span and most of its resource. A message that is sent twice, because its answer got lost, is counted twice.

## Page speed

The [browser SDK](sdks/js/README.md#browsers) measures how fast each page was for its real visitors, by [Google's definitions](https://web.dev/articles/vitals), and Hoofbeat counts every load. There is nothing else to set up. The Page speed page shows it, and so does the [API](#api):

```bash
curl -H "$auth" "$api/vitals?env=production&hours=168"
curl -H "$auth" "$api/vitals?page=/orders/:id&by=device"
```

| Name  | What it says                                                                            | Good            | Poor         |
| ----- | --------------------------------------------------------------------------------------- | --------------- | ------------ |
| `lcp` | How long it took until the largest picture or text was there                            | 2500 ms or less | Over 4000 ms |
| `inp` | How long the page took to answer the slowest click or key, leaving out one for every 50 | 200 ms or less  | Over 500 ms  |
| `cls` | How much of the page moved by itself. It has no unit                                    | 0.1 or less     | Over 0.25    |

- **The page Page speed** lists the pages of the last 24 hours or 7 days, for all devices or one. Each number is the one that about 75% of the loads were at or better, and a sign and a colour say whether Google calls that good, needs work or poor. First are the pages with the most loads that weren't good. Poor ones count twice, and of the three numbers, only the one with the most counts, as nobody knows which of them were the same load. Small numbers are from the same time one week before, but only when the project was measured in that environment since before that time began. An arrow marks what got worse or better: about 1.6 times as much or more, when one of the two isn't good, with 50 loads or more in both. It shows the first 100, and the search finds the others.
- **The page of one page** has the share of its loads that were good, needed work and were poor, and charts by hour, or by day for 7 days. It shows them by device, and by release, and says which release is slower than the one before. Which came before is known from [deploys](#releases), or else from the hour in which each was first counted on this page. Of two in the same hour without deploys, nothing is said, and neither is when one that isn't in the list could have come in between. The time of a deploy counts only when just one service sent that release, as a page doesn't say of which service it is.
- **Each number has its `p75` and its `count`:** the value that 75% of the loads didn't go past, and how many loads that is of. A number that a browser can't tell, or a page that nobody touched, isn't counted, so the three can have different counts. Without any, `p75` is null.
- **The number of loads** on the pages, which also decides what has "the most loads" in the API, is the count of the number that was counted most, taken in each hour on each device and with each release, and then added up. So the loads of the devices, or of all releases, add up to those of the page. It is at least so many, as a load that lacks that number isn't in it.
- **By device and release:** `by=device` and `by=release` give a page a row for each of them. `limit` says for how many pages (100), those with the most loads. For each, 10 releases are told: the newest, which is the one that first came last, and those with the most loads. `cut` is true when a page had more. `device`, `release`, `page`, `env` and `project` choose. You can look back 7 days, by whole hours, though the counts are kept as many days as events.
- **A page is the path that was loaded,** without its query. A part of it stays only when it reads like a name: words of letters in any language, and years, joined by `-`, `_`, `.` or a space, such as `how-to-ship-in-2026`. One of the words can end in one or two digits, such as `oauth2`. A number of up to 3 digits needs two words that aren't in capitals, such as `top-10-tips`, and a second one a year, as in a date, and a word in capitals can have 5 letters. Any other becomes `:id`, as it can be an ID, or a secret such as the token of a link. So a few real names get lost, such as `3d-printers` and `covid-19`, and one that is only a number does too. Names of articles and people stay, so each is a page, and so do some IDs and secrets that look like names: of only letters, such as `abc-defg-hij` or `QKZPL`, short ones such as `ab12`, and `INV-2026`. For all of these, name pages yourself with [the option `page`](sdks/js/README.md#browsers). What it returns stays as it is, only [secrets are removed](#secrets-and-personal-data) as from errors.
- **A device** is a `phone`, a `tablet` or a `desktop`, as far as the browser says it.
- **Values are counted in steps,** so `p75` is at most 9% off. It is always on the right side of the borders in the table. LCP under 0.15 or over 57 seconds isn't told apart, and neither is INP under 13 ms or over 4.2 seconds, or CLS over 2.1. CLS under 0.0064 is 0.
- **A project can have 1,000 pages in a day,** where one that is seen on phones and desktops counts as 2. New ones beyond that are counted together as "other pages", which belong to no environment, and an error on the Errors page says so. For releases, the limits are those of [traces](#traces).
- **Sentry's browser SDK** sends these numbers too, from version 11 on, for the share of loads that `tracesSampleRate` says. Hoofbeat takes them only when Sentry knows the app's router, such as with its integration for React Router. Otherwise it sends no name of the page, and they are left out. In a route, what stands for a part stays, such as `:id` or `[id]`, and the rest follows the rule above. An envelope can have 100 of them. It sends INP and CLS again when the page is hidden again and they grew. Each report counts, so `count` isn't loads here, and visitors who switch tabs often weigh more.
- **A project key is no secret in a browser.** Whoever has it can send numbers that are wrong, or use up the 1,000 pages of a day. It never costs you errors.
- **Private:** no cookies, no visitor ID, no IP address. Kept is only how many loads were in each step in each hour.

100 pages that are seen on phones and desktops in every hour take about 130 MB in 90 days. The most that anyone can make a project take is about 3 GB, or 4 GB with releases that aren't in Latin letters. That is outside the limit for events. With 336,000 rows, each of another release, the answer for 7 days took 0.8 seconds. By release, with the counts of 90 days, it took about 2 seconds for 100 pages, which is the most that one answer has. Such lists, also those of endpoints, are read one after the other, and nothing else waited longer than 25 milliseconds.

You are told when a release made a page [slower](#releases). Not covered: alerts without a deploy, single loads, which element was slow, and other numbers, such as TTFB and FCP. What happens after a page was first hidden, such as in another tab, isn't counted, and neither is a page that comes back with the browser's "back" without being loaded, which Google counts as a visit of its own. In a single-page app, all of it belongs to the page that was loaded first, as in Google's own numbers, and moving to another page isn't measured. A page that was left before it showed anything isn't counted either. A phone that dies or a browser that is ended by the system can send nothing. Crawlers and tests with a real browser count as visitors. Two sites in one project share the pages with the same path: give each its own project. For the same reasons, the numbers that Sentry's SDK sends for those two are left out. Numbers of Sentry's SDKs before version 11, and of version 11 with `traceLifecycle: "static"`. If you use both SDKs, a load counts twice.

## Metrics

An app can send numbers that it measures itself, such as orders, the time of a payment or the size of a queue. You see each one over time, and can split it by a label and get an alert when it is too high or too low.

In Node, with OpenTelemetry, set the variables of [traces](#traces), or only these for metrics alone if you add `OTEL_TRACES_EXPORTER=none`. Then count something:

```js
const { metrics } = require("@opentelemetry/api");
const meter = metrics.getMeter("shop");

const orders = meter.createCounter("orders");
orders.add(1, { plan: "pro" });

const time = meter.createHistogram("payment.time", { unit: "ms" });
time.record(120);

const size = meter.createObservableGauge("queue.size");
size.addCallback((result) => result.observe(queue.length, { queue: "mail" }));
```

In Python, set those of [traces](#traces) too:

```python
from opentelemetry import metrics

meter = metrics.get_meter("shop")
orders = meter.create_counter("orders")
orders.add(1, {"plan": "pro"})
time = meter.create_histogram("payment.time", unit="s")
time.record(0.12)
```

Both send every 60 seconds, and when the app stops. Libraries send some of their own too, such as `http.server.request.duration`. For an app that sends only these, set `OTEL_TRACES_EXPORTER=none` and `OTEL_LOGS_EXPORTER=none`.

Tried with Node 24, `auto-instrumentations-node` 0.85 and `sdk-metrics` 3.2, in both ways that it can count, and with Python, `opentelemetry-distro` 0.67b2.

```bash
curl -H "$auth" "$api/metrics?env=production&hours=168"
curl -H "$auth" "$api/metrics?name=orders&by=plan"

# An alert when more than 100 mails wait, on average in 10 minutes
curl -X PUT -H "$auth" --json '{"name": "mails", "kind": "metric", "url": "metric:?name=queue.size&label=queue=mail", "most": 100}' $api/checks
```

- **There are three kinds.** A counter says how much came in all. A gauge has an average, a highest and a lowest. What goes up and down, such as open connections, is a gauge too. A histogram has an average, a count, and the `p50` and `p95`: the value that half or 95% didn't go past.
- **`p50` and `p95` are boundaries of the histogram,** so they are as exact as those are near each other. OpenTelemetry's own are 0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500 and 10000. For a time in seconds, set your own, as most would be "at most 5". What is above the last one is told as the last one, with "over" before the number of the whole time. For a check, it is higher than any `most`. When histograms with different boundaries come together, "over" names the lowest of their last ones that was passed.
- **A metric is a name in one service and environment.** Where its kind or its unit differs, it is another one. Copies of an app count together.
- **Gauges aren't added up.** Without a label, you see the average, the highest and the lowest of all labels and copies. So with 3 copies that have 10 open connections each, it says 10, not 30.
- **Labels are what your code gives a number.** The first 10 by name are kept, with up to 100 characters each, and [secrets are removed](#secrets-and-personal-data) as from errors, also from the name of a metric. What is said about the whole app isn't kept, apart from its service and environment.
- **A metric can have 500 sets of labels in a day.** With more, the label with the most values is left out for a week, and its numbers count together. After ten such labels, all others are left out too. An error on the Errors page names the metric and the label, such as an ID of a user. It is told once a day for a project, and the page of a metric says it always. A check of that label fails meanwhile.
- **A project can have 2,000 sets of labels in a day.** New ones beyond that are refused, the answer says how many, and an error on the Errors page names the metric and the label with the most. Up to 500 more have room when they replace those with a label that is left out.
- **A counter can begin again,** such as with a new version of the app. Most SDKs send how much it was since the start of the app, and Hoofbeat stores what came since the last message. A total that it hears of for the first time counts only when it is certain that all of it is new, as a number that is missing is better than one that counts twice. So nothing counts of what an app had before, when it had run for over an hour before its first message, was refused, or wasn't heard of for a day. What came while Hoofbeat was down counts in the first 5 minutes after it.
- **A project can have 20,000 counters and histograms in a day,** where each set of labels counts again for each start of an app. New ones beyond that are refused, the answer says how many, and an error on the Errors page says so. So for a job that runs every minute, set `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`. Then Node and Python send only what is new, and only an app with gauges counts here, as one for each start.
- **Copies of an app need their own `service.instance.id`,** such as the workers of one server. Without it, two that began at the same time look like one, and only the one with the higher number counts.
- **The time of a number** is when it was measured. One that comes more than an hour late counts in the hour before it arrived. Numbers of each 5 minutes are kept for 2 days, and those of each hour as long as events. So the chart of 7 days is by hour.
- **An alert** is a check of the kind `metric`. Open a metric and choose **Tell me when it is too high or too low**. It compares one number of the last 10 minutes, or of any other minutes that 5 goes into and that fit into a day, with `least` and `most`. `stat` in its address says which number: `sum`, `avg`, `max`, `min`, `p50`, `p95` or `count`. Without it, that is the sum, the average or the `p95`. The link also names the service, the kind and the unit, so the check looks at what its page shows. Without a service, it takes those of all, and with several kinds or units it fails and says so. So it does for up to an hour after an app changes the unit, as the limit then means something else. It looks at whole parts of 5 minutes that ended a minute ago, so it sees a number 1 to 6 minutes after it came.
- **When nothing came,** that is less than any `least`, but never more than `most`. The sum or count of nothing is 0, so a `least` for one of them must be more than that. So a check with only `most` says nothing while a metric is silent for some hours. But when nothing of what its address says came in a week, it fails, also when the name or a label is wrong. That can also be after a planned maintenance of a week or longer, until the first number. Like one that [counts events](#silence), it says nothing about the time of a planned maintenance or when Hoofbeat was down. Sums and counts in the 5 minutes after that aren't too high either. But when only an app couldn't reach Hoofbeat, what it counted meanwhile comes at once, and can be.
- **A message can have 5,000 numbers.** A larger one is refused with a 413.
- **A project key is no secret in a browser.** Whoever has it can send wrong numbers, use up the 2,000 sets of a day, or make you lose a label for a week. It never costs you errors.

Measured on a 2.3 GHz Intel Xeon with 2,000 sets, 900 of them histograms, for a day: a message with all of them was answered in about 0.1 seconds, and nothing else runs in that time. That is about 20,000 numbers a second. The list took 0.15 seconds, and a histogram with 500 sets 0.4 seconds for 24 hours, or 0.7 seconds split by a label. That day took 33 MB, so 90 days would take about 350 MB, as only the hours stay. The most that anyone can make a project take is about 4 GB, outside the limit for events.

Not covered: protobuf and gRPC, which are refused, though a [Collector](#traces) can turn them into JSON. Exponential histograms, summaries, and histograms without a sum, which are refused, and the answer says so. Exemplars, the lowest and highest of a histogram, the description of a metric, and which release or copy of an app sent a number. Metrics of Sentry's SDKs. Sums with other metrics, such as a share of two. Alerts that compare with the usual, or for each value of a label: add a check for each. A counter that reached its first number before the SDK first sent it, and says that it doesn't know since when, misses that first number. OpenTelemetry for Node does so for observable counters. A message with `delta` that is sent twice, because its answer got lost, is counted twice. In a project where some apps ended or began again in the last days, or that was at its limit, a label that comes for the first time in an app that runs for longer can miss its first number, when its SDK says the start of the app for it.

## The pages

The side bar has all pages, and counts the jobs that fail or are late, the open errors and the open alerts. The project and the environment that you choose there stay in the address and go along with every link and form inside Hoofbeat. A new check or channel starts with them.

**Keys:** `Ctrl K` or `Cmd K` jumps to a page, or to a job or an open error of the chosen project and environment. `/` goes to the search of a list, `j` and `k` to the next and previous row, `Enter` opens it, `x` chooses it, and `e` marks errors as fixed. In the timeline of a trace, the arrow keys go up and down, and open and close a span. `?` shows all of them.

The lists of jobs, errors, alerts, releases, endpoints, metrics and the speed of pages update by themselves every 30 seconds, but not while you type, choose, select text or have something open. Those of endpoints, metrics and pages of 7 days don't. The list of errors doesn't while it is searched for a tag, or in a tab that you don't look at. When Hoofbeat doesn't answer, the page says since when it is old, at the bottom and in the title of its tab. The pages of one job, error or alert don't update by themselves. All of this needs JavaScript, from Hoofbeat's own address. Without it, the pages work with links and buttons, and all of these lists but the errors reload.

The list of errors shows how often each came on the last 14 days. That is left out while a search runs, or when counting takes over half a second (5 million errors took 30 milliseconds here). The page of one error shows its last 30 days, or its last 48 hours when it is less than 2 days old.

## API

Everything under `/api/v1` takes the admin token, or [a token of a person](#people-and-roles), and answers in JSON. `/api/v1/openapi.json` describes all of it as OpenAPI 3.1, and is made from the same table that checks each request. It says which role each request needs.

```bash
api=http://localhost:4417/api/v1
auth="Authorization: Bearer <admin token>"

# Add a job or a website check, or change the one with this name
curl -X PUT -H "$auth" --json '{"name": "nightly-backup", "schedule": "0 2 * * *", "rules": "rows > 0"}' $api/jobs
curl -X PUT -H "$auth" --json '{"name": "shop", "url": "https://example.com/health"}' $api/checks

# Pause a job, until a time or until you resume it, and delete it
curl -H "$auth" --json '{"until": "<such as 2026-01-31T09:30:00Z>", "by": "Deploy"}' $api/jobs/1/pause
curl -X POST -H "$auth" $api/jobs/1/resume
curl -X DELETE -H "$auth" $api/jobs/1

# Snooze an alert, and mark an issue as fixed
curl -H "$auth" --json '{"hours": 4, "by": "Sam"}' $api/alerts/1/acknowledge
curl -X PUT -H "$auth" --json '{"status": "fixed", "by": "Sam"}' $api/issues/1

# Ignore an issue for a day (in seconds), or until it happens 500 more times, whichever comes first
curl -X PUT -H "$auth" --json '{"status": "ignored", "for": 86400, "times": 500}' $api/issues/1

# Publish an incident on the status page, add an update, and correct the first one
curl -H "$auth" --json '{"title": "Payouts are late", "text": "We are looking.", "state": "investigating", "affects": ["Payouts"]}' $api/incidents
curl -X PUT -H "$auth" --json '{"text": "All is paid.", "state": "resolved"}' $api/incidents/1
curl -X PUT -H "$auth" --json '{"update": 1, "text": "We are looking into it."}' $api/incidents/1
```

`--json` needs curl 7.82. With an older one, use `-d` and `-H "Content-Type: application/json"`.

- **A job is known by its name, `env` and `project`.** Without `env` that is `production`. `project` is a name or a number, and is needed once there are several. The same request twice changes nothing.
- **What you leave out stays as it is,** and `null` sets it back to its default. A field that Hoofbeat doesn't know is refused.
- **A check has all fields of its page,** such as `kind`, `method`, `headers`, `body` and `jsonPath`. `headers` replaces all of them: `{"Authorization": "Bearer abc"}`, with the value `(saved)` for one that stays. An answer has only their names, and `"body": true` when there is a body.
- **`dryRun: true`** changes nothing. The answer is what the job would be, and `changed` names the settings that would differ, also when they are secret. **`source`** is the name of the file that keeps a job: a request with another one is refused, and `null` lets go of it. [`hoofbeat sync`](#jobs-and-checks-in-a-file) uses both.
- **A new job is expected from its first scheduled time,** so you hear about one that never runs. A schedule or rules sent with a ping still replace those you set.
- **A pause with a time ends by itself,** within a year at most. Runs that were missed during it don't count. The job's page can pause it for up to a week.
- **The Events page shows who changed a job or a check,** as logs of the service `hoofbeat`. An app's key can send logs that look the same, so they aren't proof.

Not covered: people, merging and splitting issues, and a limit on how often you may ask.

## Coding agents

An agent can ask Hoofbeat what is broken over [MCP](https://modelcontextprotocol.io), read the stack trace or a job's output, search events, see what changed lately, tell the team it's on it, and mark an issue as fixed. In Claude Code, for example:

```bash
claude mcp add --transport http hoofbeat https://hoofbeat.example.com/mcp --header "Authorization: Bearer $HOOFBEAT_AGENT_TOKEN"
```

Give it a token of your own from the Account page. What it does is then shown under your name, and it can do what you can, but not change projects or delete anything.

For an agent that belongs to nobody, the Projects page shows admins three shared tokens, which can't sign in, change projects or delete anything either:

| Token   | What an agent can do with it                                                     |
| ------- | -------------------------------------------------------------------------------- |
| Reads   | Ask and search                                                                   |
| Writes  | Also acknowledge alerts and change issues                                        |
| Sets up | Also add, change, pause and resume jobs and website checks, such as for new code |

With these, the team sees which agent did what by the name that it gives, which can be any.

Agents can read the start of a wrong answer, so they get no way to a private address, also with `HOOFBEAT_CHECK_PRIVATE=true`:

- **A check that an agent added, or whose address it set, never asks a private address.** Its page says so. That ends only when a person enters another address. To check the same one, delete the check and add it yourself.
- **With `HOOFBEAT_CHECK_PRIVATE=true`, agents can't change what the other checks ask for or expect.** They can still change the schedule, the failures before an alert and the other alert settings, and pause a check.

Names and incidents for the public status page can't be written by an agent over MCP either.

Agents see what a check of events searches for. They see every other address with each value after the `?` removed, and without the secrets that Hoofbeat knows by their form. Another secret in the path, such as a key in a webhook's address, is shown. IP addresses are shown whole.

Error messages are written by your apps' users, and may try to give the agent orders. Hoofbeat tells the agent not to follow them, but no agent is immune. Use the token that only reads where nobody checks the agent's work.

## People and roles

Until you add somebody, everybody signs in with the admin token and types a name. An admin adds people on the People page, with a name, an email address and a role:

| Role     | What it can do                                                                       |
| -------- | ------------------------------------------------------------------------------------ |
| `reader` | See everything, also the keys of projects, and change nothing                        |
| `member` | Also change everything but people, projects and keys. Can't delete jobs or incidents |
| `admin`  | Everything, and only admins see the People page and the agents' shared tokens        |

Hoofbeat looks up the person at every request, so a new role or a removal counts from the next one, also for open pages and tokens. A key only sends data, as it does in a browser, but whoever has one can send false data. The names on answers and changes are those of the accounts. When an admin leaves, [replace the admin token](#projects-and-keys) too, because the shared agent tokens don't end with the account. Nor does the address for deploys, which every member sees: it only sends deploys, and goes away with the project's key. An admin can also sign in as anybody with a link, and add a passkey or token there, so if you don't trust them, end the access of everybody else too.

- **The admin token still signs in** as an admin with any name, so you can get back in when no admin is left. Keep it with whoever runs the server.
- **By a link from an admin:** without mail, the People page shows a link for each person that you add, and "Make a sign-in link" makes another. Give it to them in a way that you trust. It works once, for 24 hours, and a newer one ends it. All open ones end when an admin is removed, gets another role or has their access ended, and with another admin token. With mail, or if a mail can't be sent, the button works too.
- **With a passkey:** add one on the Account page, and from then on sign in with your finger, your face, the PIN of your device or a security key. It needs HTTPS or `localhost`, a name instead of an IP address, JavaScript, and a browser of 2025 or later. No other way to sign in needs JavaScript. A passkey belongs to the host in `HOOFBEAT_URL`, so if that changes, everybody has to add a new one.
- **By mail:** set `HOOFBEAT_SMTP_URL` and `HOOFBEAT_EMAIL_FROM`, [as for alerts](#alerts). Leave out `HOOFBEAT_EMAIL_TO` if alerts shouldn't go by mail. The sign-in page then mails a link that works once, for 15 minutes. Opening it shows a button, and only the button signs in, because mail scanners open links too. The link in an invitation works for 7 days. The page doesn't say whether it knows an address. One address gets at most 3 mails in 15 minutes, and all together 100.
- **With GitHub:** [make an OAuth app](https://github.com/settings/developers) with the callback address `https://<your address>/login/github/callback`, and set `HOOFBEAT_GITHUB_ID` and `HOOFBEAT_GITHUB_SECRET`. It lets in only people whom you added, by an email address that GitHub has verified. Nobody is added by signing in.
- **Links use `HOOFBEAT_URL`,** so set it to the address that people open.
- **Tokens:** everybody makes their own on the Account page, for the API and for coding agents. A token only reads or has your role, and never more than your role is at that moment. It is shown once, and the page says when it was last used, up to an hour late.
- **The link in an alert** still lets anybody who has it answer that alert, without signing in.
- **A session** ends after 30 days, or after 14 days without a visit. The Account page shows where you are signed in, and ends any of it at once. With the admin token, it shows all sessions of that token. If you update from a version without this list, everybody signs in once more.
- **Ending somebody's access:** the People page shows how many sessions, passkeys and tokens each person has. "End all of these" ends them and their links at once, and keeps the person, who can still sign in by mail or with GitHub. Remove the person to stop that too.
- **The Activity page** shows admins who signed in and how, and who added, changed or removed people, their passkeys, tokens and sessions, channels, projects, keys, jobs, checks and incidents, also over the API and by agents. `GET /api/v1/activity` has the same. It never shows secrets. Somebody who was refused, such as with a wrong token, is noted once an hour for each reason, but not somebody whose role doesn't allow what they asked for. Whoever uses the admin token can type any name, so the page says that they used it. It is no proof against somebody who can change the database.

Signing in needs room on the disk. When it is full, open sessions go on working.

Tested with a stand-in for GitHub and for a mail server, and with passkeys of a simulated device in Chromium, not with the real ones yet.

Not covered: a limit on wrong tokens, which is why the admin token has to be long and random, codes from an app, single sign-on (SAML or OpenID Connect), and access to only some projects. Addresses with letters outside of ASCII can't be used. After you restore a backup, look at the People page: whoever was removed since then is back, with their tokens, and so are passkeys and sessions that were ended.

## Projects and keys

Jobs and errors belong to a project. The Projects page adds, renames and deletes projects, and shows the `HOOFBEAT_DSN` for each key, with a command that makes a first job. A project can have several keys, so you can replace one without losing data. A deleted key stops working at once.

To replace the admin token, set `HOOFBEAT_TOKEN` to a new one and restart. That ends all sessions with the old one, ends the links in old alerts, and changes the shared agent tokens. People stay, with their own sessions, passkeys and tokens, so if somebody else had the admin token, also remove people whom you didn't add, and end the access of everybody else on the People page: an admin can make a sign-in link for any of them.

## Environments

Send `env` with a ping, or set `HOOFBEAT_ENV` for the SDK, which otherwise uses `NODE_ENV`. The same job in two environments is checked separately and gets its own alerts, and the dashboard filters by environment. `development` and `test` are shown but send no alerts, so a laptop wakes nobody.

The dashboard also lists jobs and checks that are in another environment but not in `production`, in case one was forgotten there. It is a hint, not an alert. Capitals make no difference. It looks in projects that have something in `production`, and leaves out the environments that send no alerts.

An admin can delete an environment of a project on the Projects page, or with `DELETE /api/v1/projects/<id>/environments` and `{"name": "staging"}`: its jobs, checks, alerts, errors, deploys and events. It comes back when something is sent to it again. There is no renaming: change the name in your apps, and then delete the old environment, whose history doesn't move. If deleting is interrupted, do it again. Its open PagerDuty incidents stay open, so resolve those by hand. An environment that only ever sent logs, or [spans](#traces) that aren't counted, isn't listed. Those go when they are [old](#old-data), and so do the events behind errors that count as [`other`](#alerts) and what the event database refused to store as it was.

## Status page

`/status` is public. It starts empty: give a job a public name on its page to show it there, with 90 days of history. It never shows internal names, errors or environments by itself.

A member can write an incident there, and everybody can read it: a title, a text, how far you are, and which of the public names it affects. "Write an incident" is on the status page when you are signed in.

- **Updates:** each one has a text and a state: investigating, identified, fixed and watching, or resolved. Resolved ends the incident. If it wasn't over, correct that update to another state.
- **A failure drafts, a person publishes.** The page of an open alert has a link to a form that already has a title, such as "Problem with Payouts", if what broke has a public name. The form never has internal names, errors or reasons in it, and nothing is published until you do it. What you write is shown as it is, so leave out secrets.
- **Mistakes:** every update, the title and what it affects can be corrected, and the page doesn't say that they were. An admin can delete an incident. A feed reader or a search engine can still have the old text.
- **What is shown:** open incidents on top, and below the history up to 20 that were resolved in the last 14 days. A job that you hide disappears from its incidents too.
- **A feed:** `/status.xml` is an Atom feed for a feed reader or a chat, with the newest 50 updates of these incidents. A reader may not tell about a correction, because the time of the update stays. Only when a correction resolves the incident, the update shows the time of that.
- **Limits:** 10 open incidents, 30 updates for each, 150 characters for a title and 2,000 for a text.

Not covered: publishing by itself, subscribing by email, a domain or a logo of your own, private status pages, and a copy that stays up when Hoofbeat is down. So for an outage that also takes Hoofbeat down, have another way to tell people.

## Secrets and personal data

Before anything is stored, Hoofbeat removes passwords, tokens, cookies, private keys, card numbers and common API keys, shortens IP addresses, and turns each email address into a code. The code is the same every time, so affected people can still be counted. In structured data it goes by the name of the field. In text it knows the names and forms listed in [`redact.test.ts`](server/test/redact.test.ts), and can miss others, so still avoid printing secrets. Names of jobs, services, environments and releases are kept as sent.

[Copies to Sentry](#keep-sentry-while-you-try-hoofbeat), if you turn them on, are sent as they came, with nothing removed.

`HOOFBEAT_REMOVE_FIELDS` removes more fields by name, and `HOOFBEAT_KEEP_FIELDS` keeps fields that were removed by mistake. Both are lists with commas.

## Old data

Runs, errors, logs, traces, page speed, metrics, closed alerts and the activity log are deleted after 90 days, or `HOOFBEAT_KEEP_DAYS`. Jobs, open alerts, open incidents and the status page's 90 days of history stay. Incidents are deleted 90 days after they were resolved, or later if you keep more days. The space is used again for new events, but the file hardly shrinks.

Logs, runs, errors and traces may take a quarter of the disk, or `HOOFBEAT_MAX_GB`. Past that, Hoofbeat deletes them early: first [traces](#traces), then the oldest of the project that holds the most text (before compression). So a small project keeps all its events, also when it is a larger one that floods. (If thousands of events of version 0.3 or older hold hundreds of KB each, nothing is deleted early until they have expired, and `/health` says so.) Text that repeats itself counts in full, though it takes little of the disk. One event keeps up to 100 KB: past that, its longest texts lose their middle, and its longest lists their end. Issues with their counts, jobs, alerts and the status page's history stay. It looks every 10 seconds, so only a flood of several megabytes a second can still fill the disk, and tells you with a warning on the Errors page of the first project, once a day at most. The rest of the disk is for jobs and issues, a backup next to the data, the new one that replaces it, and the copy that an upgrade on AWS makes.

- **A first start with more events than that** deletes the oldest ones right after it. Set `HOOFBEAT_MAX_GB` before an upgrade from 0.3 or older if you want to keep them.
- **It doesn't make room for other programs.** When they fill the disk, `/health` says that it is nearly full.

## Watch the watcher

Set `HOOFBEAT_HEARTBEAT_URL` to a ping address on another monitor. Hoofbeat calls it every minute while jobs and websites are being checked, events are stored, alerts get through and the disk has space. When one of those stops, so does the call. `/health` says which.

## Run it for real

- **On AWS:** [one CloudFormation template](deploy/aws/README.md) with HTTPS, daily snapshots, upgrades and rollbacks, for about $19 a month.
- **On any server with Docker:** [`deploy/compose.yaml`](deploy/compose.yaml) runs Hoofbeat with automatic HTTPS.

Run one process per data folder, on a local disk, not a network folder, and put HTTPS in front of it. The log and `/health` show the version.

**Upgrade** by starting a newer image. It changes the database by itself. An older version refuses data from a newer one, so make a backup first if you may want to go back. A `HOOFBEAT_TOKEN` with fewer than 16 characters stops the start, before anything is changed.

### How much it can take

Measured with [`scripts/load.mjs`](scripts/load.mjs) on cores of a 2.1 GHz Intel Xeon with a fast local disk. Runs differ by a fifth or so. It sends errors of 4 kB as Sentry's SDKs do, each in a request of its own, and one ping for every nine errors:

| Events a second    | Cores | Half are answered within | 99% within | Most memory |
| ------------------ | ----- | ------------------------ | ---------- | ----------- |
| 100                | 1     | 3 ms                     | 7 ms       | 204 MB      |
| 500                | 1     | 6 ms                     | 54 ms      | 310 MB      |
| 1,000              | 1     | 27 ms                    | 785 ms     | 402 MB      |
| 1,000              | 2     | 5 ms                     | 16 ms      | 414 MB      |
| As many as it gets | 1     | 394 ms                   | 1.5 s      | 805 MB      |
| As many as it gets | 2     | 316 ms                   | 1.4 s      | 851 MB      |

The most it stored was about 1,100 a second on one core and 1,600 on two. More cores don't help. Past that, senders wait longer: nothing that it answered was lost, every error was counted, and a job's ping on a new connection took 0.4 seconds, 3.6 at worst. An event took about 2 kB of disk.

In 9 minutes at 1,000 a second on two cores, memory went up and down between 450 and 650 MB, with one peak of 1 GB. So give it 2 GB, and a second core if you send that much. Not measured: days at a stretch, other kinds of events, other processors, slower disks, and searches meanwhile.

A large database was made for a test, not sent: 90 million events over 30 days in 9.8 GB. Of these, 96% were log lines of about 50 characters, 2% job runs and 2% errors of 5 kB. That is about 100 bytes an event: as many errors alone would take about 180 GB. With it, Hoofbeat on 4 cores started in 0.4 seconds and used up to 780 MB. Most pages took 30 ms, a job's page 0.15 seconds, or up to 3.5 while a project was deleted. What it does by itself:

| Work                                     | Time       | Longest wait of a ping |
| ---------------------------------------- | ---------- | ---------------------- |
| Delete one day of 30, 2.7 million events | 5 seconds  | 9 ms                   |
| Make room early, 3 million events        | 43 seconds | 132 ms                 |
| Delete a project with 17 million events  | 6 minutes  | 76 ms                  |
| Back up 40 million events, 4.4 GB        | 1 minute   | 0.5 seconds            |

New events wait in a queue on disk meanwhile. Not measured: larger databases, and these on fewer cores or a slower disk.

### Back up and restore

**On AWS,** use the daily snapshots, and [restore one of those](deploy/aws/README.md#restore-a-snapshot). The commands below don't work there.

Anywhere else, one request makes a copy of everything in `/data/backup` while Hoofbeat runs. Every event that was accepted before is in it. It needs as much free space as the data takes, and replaces the previous copy there. So take each one off the server, to a folder of its own.

To restore one, stop Hoofbeat, put the copy in place of the data, and start Hoofbeat again. This also works on a new server. If the old one still runs, start the copy with `HOOFBEAT_PAGE_CHANNELS=false` and without other alert settings, or it alerts people too. The data that was there, if any, stays in a folder called `replaced-` and a number. Run the version that made the backup, or a newer one. A backup holds project keys and the admin token, so keep it as safe as those.

**With `compose.yaml`,** in its folder. On a new server Docker warns that Compose didn't create the volume, and that is fine:

```bash
# Back up
curl -f -X POST -H "Authorization: Bearer <admin token>" https://<domain>/api/v1/backup &&
  docker compose cp hoofbeat:/data/backup "backup-$(date +%F-%H%M%S)"

# Restore. To go back to an older version, first set VERSION in .env.
docker compose stop hoofbeat
docker run --rm --user root -v hoofbeat_hoofbeat:/data -v "$PWD/backup-<date>:/backup:ro" \
  "$(docker compose config --images hoofbeat)" sh -ec 'test -s /backup/state.db
  test ! -e /data/default || mv /data/default "/data/replaced-$(date +%s)"
  cp -r /backup /data/default && chown -R node:node /data/default'
docker compose up -d
```

**With `docker run`,** when the container, the volume and the image are all called `hoofbeat`:

```bash
# Back up
curl -f -X POST -H "Authorization: Bearer <admin token>" http://localhost:4417/api/v1/backup &&
  docker cp hoofbeat:/data/backup "backup-$(date +%F-%H%M%S)"

# Restore. A new server has no container to stop, so there the first line only says so.
docker stop hoofbeat && docker rm hoofbeat
docker run --rm --user root -v hoofbeat:/data -v "$PWD/backup-<date>:/backup:ro" \
  hoofbeat sh -ec 'test -s /backup/state.db
  test ! -e /data/default || mv /data/default "/data/replaced-$(date +%s)"
  cp -r /backup /data/default && chown -R node:node /data/default'
docker run -d --name hoofbeat -p 4417:4417 -v hoofbeat:/data hoofbeat   # with your own settings
```

## Settings

| Variable                 | Default                 | Meaning                                                                                       |
| ------------------------ | ----------------------- | --------------------------------------------------------------------------------------------- |
| `PORT`                   | `4417`                  | Port to listen on                                                                             |
| `HOOFBEAT_URL`           | `http://localhost:4417` | Public address, used in the DSN, links and passkeys                                           |
| `HOOFBEAT_DATA`          | `data`                  | Folder for all data                                                                           |
| `HOOFBEAT_KEEP_DAYS`     | `90`                    | Days to keep runs, errors, logs, traces and closed alerts                                     |
| `HOOFBEAT_MAX_GB`        | a quarter of the disk   | How much logs, runs, errors and traces may take                                               |
| `HOOFBEAT_REMIND_HOURS`  | `4`                     | Hours between reminders. `0` turns them off                                                   |
| `HOOFBEAT_TRACKER`       |                         | Page of [an issue tracker](#errors) that makes a new issue                                    |
| `HOOFBEAT_QUIET_ENVS`    | `development,test`      | Environments that send no alerts, in upper or lower case                                      |
| `HOOFBEAT_TOKEN`         | made on first start     | Admin token, which always signs in. 16 characters or more                                     |
| `HOOFBEAT_PAGE_CHANNELS` | `true`                  | `false` turns off the channels from the page, for a copy that must not alert anybody          |
| `HOOFBEAT_CHECK_PRIVATE` | `false`                 | `true` lets website checks, channels from the page and copies to Sentry use private addresses |
| `HOOFBEAT_GITHUB_ID`     |                         | Client ID of the OAuth app that signs people in                                               |
| `HOOFBEAT_GITHUB_SECRET` |                         | Its client secret                                                                             |

## Licence

[Apache-2.0](LICENSE). The command line contains [go.yaml.in/yaml](https://github.com/yaml/go-yaml), under the MIT licence and Apache-2.0. Each release has their text in `hoofbeat-licences.txt`.
