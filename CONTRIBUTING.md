# Contributing

`pnpm check` runs everything that CI runs.

- **Small on purpose.** The server stays under 6,000 lines, and CI checks it. Prefer deleting code to adding it, and discuss a new dependency first.
- **Rules are pure.** `server/src/rules.ts` never reads a clock, a file or the network. Each rule has a test in plain times.
- **Accepted means stored.** A request is answered only after its data is on disk.
- **All input is hostile.** Keys can be public, so anyone can send anything.
- **Sentry's server code is off limits.** Its licence doesn't allow reuse here. Work from its public protocol docs and MIT-licensed SDKs, and never read or copy the server.

## Release a version

Push a tag such as `v0.1.0` from `main`. A tag such as `v0.2.0-beta.1` is a test version: it doesn't become `latest`. [`release.yml`](.github/workflows/release.yml) runs the checks and publishes the image, the command-line tool and the templates in `deploy/`. The tag sets the version everywhere, so no file needs to change.

- **The first time,** make the `hoofbeat` package on GitHub public, or nobody can download the image.
- **npm** is off until the repository variable `PUBLISH_NPM` is `true`. First, npm must know the package and trust `release.yml` of this repository as its [publisher](https://docs.npmjs.com/trusted-publishers). That trust ends if nothing is published within 2 days.
- **Changes to the tables** need a new step in `MIGRATIONS`. Never edit one that was released. People can't go back past it without their backup, so say so in the release notes.
