# Contributing

`pnpm check` runs everything that CI runs, apart from the command-line tool: for that, run `gofmt -l . && go vet ./... && go test ./...` in `cli`.

- **Small on purpose.** The server stays under 6,000 lines, and CI checks it. Prefer deleting code to adding it, and discuss a new dependency first.
- **Rules are pure.** `server/src/rules.ts` never reads a clock, a file or the network. Each rule has a test in plain times.
- **Accepted means stored.** A request is answered only after its data is on disk.
- **All input is hostile.** Keys can be public, so anyone can send anything.
- **Sentry's server code is off limits.** Its licence doesn't allow reuse here. Work from its public protocol docs and MIT-licensed SDKs, and never read or copy the server.
