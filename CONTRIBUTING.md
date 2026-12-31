# Contributing

`pnpm check` runs everything that CI runs, apart from the parts that aren't in TypeScript:

- The command-line tool and the Go SDK: `gofmt -l . && go vet ./... && go test ./...` in `cli` and in `sdks/go`.
- The Python SDK: `pip install -e sdks/python && python -m unittest discover sdks/python/tests`.
- The Ruby and PHP SDKs: `ruby sdks/ruby/test/sdk_test.rb` and `php sdks/php/test/sdk.php`, and the conformance tests beside them.

The SDKs' tests take about a minute, because they wait for servers that hang. They and those of the command-line tool also start the real server, so run `pnpm install` first.

`pnpm check` doesn't try the JavaScript SDK and the script of the pages in a browser, but CI does: `pnpm -r test:browser`. Before the first time, get the browser with `pnpm exec playwright install --only-shell chromium`. The BullMQ test is skipped without `redis-server`.

- **Small on purpose.** Make things work with as little code as possible. Prefer deleting code to adding it, and discuss a new dependency first.
- **Rules are pure.** `server/src/rules.ts` never reads a clock, a file or the network. Each rule has a test in plain times.
- **Accepted means stored.** A request is answered only after its data is on disk.
- **All input is hostile.** Keys can be public, so anyone can send anything.
- **Sentry's server code is off limits.** Its licence doesn't allow reuse here. Work from its public protocol docs and MIT-licensed SDKs, and never read or copy the server.

## Release a version

Push a tag from `main`:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

Or [publish a release](https://github.com/lgtmoose/hoofbeat/releases/new) on GitHub with a new tag, such as `v0.1.0`, from `main`. **Tick "Set as a pre-release".** That release is public at once, but its files and the image follow only after about 15 minutes, and until then the GitHub Action would find nothing in the latest release. The workflow takes the tick away at the end. If the workflow doesn't start or can't be fixed, delete the release and its tag.

When the release is out, push the same version for `go install`, which looks for a tag of its own. Not earlier: Go keeps what it once saw under a version, even if the tag moves.

```bash
git tag cli/v0.1.0 v0.1.0 && git push origin cli/v0.1.0
```

A tag such as `v0.2.0-beta.1` is a test version. Only the highest version that isn't one becomes `latest`, so a fix to an older version doesn't. The workflow does nothing with any other form of tag. [`release.yml`](.github/workflows/release.yml) runs the checks and publishes the image, the command-line tool, the SDK as a file, and the templates in `deploy/`. The tag sets the version everywhere, so no file needs to change. The workflow publishes nothing before all of it is built. If a job fails after that, run only the failed jobs again, before the next release.

- **The first time,** make the `hoofbeat` package on GitHub public, or nobody can download the image.
- **npm** is off until the repository variable `PUBLISH_NPM` is `true`. First, the package must exist: publish a test version by hand, such as `0.0.1-beta.1`. Then, in its settings on npmjs.com, add this repository and `release.yml` as a [trusted publisher](https://docs.npmjs.com/trusted-publishers), and under **Allowed actions** also allow `npm publish`. Without that npm only takes `npm stage publish`, and the job fails. The trust ends if nothing is published within 2 days, so set it up just before a release.
- **Changes to the tables** need a new step in `MIGRATIONS`. Never edit one that was released. People can't go back past it without their backup, so say so in the release notes.
