# Contributing

`pnpm check` runs everything that CI runs, apart from the command-line tool: for that, run `gofmt -l . && go vet ./... && go test ./...` in `cli`.

- **Small on purpose.** The server stays under 6,000 lines, and CI checks it. Prefer deleting code to adding it, and discuss a new dependency first.
- **Rules are pure.** `server/src/rules.ts` never reads a clock, a file or the network. Each rule has a test in plain times.
- **Accepted means stored.** A request is answered only after its data is on disk.
- **All input is hostile.** Keys can be public, so anyone can send anything.
- **Sentry's server code is off limits.** Its licence doesn't allow reuse here. Work from its public protocol docs and MIT-licensed SDKs, and never read or copy the server.

## Release a version

Push a tag from `main`:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

Or [publish a release](https://github.com/lgtmoose/hoofbeat/releases/new) on GitHub with a new tag, from `main`. The files follow within about 15 minutes.

When the release is out, push the same version for `go install`, which looks for a tag of its own. Not earlier: Go keeps what it once saw under a version, even if the tag moves.

```bash
git tag cli/v0.1.0 v0.1.0 && git push origin cli/v0.1.0
```

A tag such as `v0.2.0-beta.1` is a test version. Only the highest version that isn't one becomes `latest`, so a fix to an older version doesn't. Any other form of tag is refused. [`release.yml`](.github/workflows/release.yml) runs the checks and publishes the image, the command-line tool, the SDK as a file, and the templates in `deploy/`. The tag sets the version everywhere, so no file needs to change. Nothing is published before all of it is built. If a job fails after that, run only the failed jobs again, before the next release.

- **The first time,** make the `hoofbeat` package on GitHub public, or nobody can download the image.
- **npm** is off until the repository variable `PUBLISH_NPM` is `true`. First, the package must exist: publish a test version by hand, such as `0.0.1-beta.1`. Then, in its settings on npmjs.com, add this repository and `release.yml` as a [trusted publisher](https://docs.npmjs.com/trusted-publishers), and under **Allowed actions** also allow `npm publish`. Without that npm only takes `npm stage publish`, and the job fails. The trust ends if nothing is published within 2 days, so set it up just before a release.
- **Changes to the tables** need a new step in `MIGRATIONS`. Never edit one that was released. People can't go back past it without their backup, so say so in the release notes.
