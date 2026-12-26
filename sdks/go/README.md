# Hoofbeat for Go

Know when a job didn't run, ran too long or failed, and why. Sends to your own [Hoofbeat](https://github.com/lgtmoose/hoofbeat) server. For Go 1.21 and later, without dependencies.

There is no released version yet. Install it from the repository:

```bash
go get github.com/lgtmoose/hoofbeat/sdks/go@main
export HOOFBEAT_DSN=https://<key>@hoofbeat.example.com/1 # Hoofbeat's Projects page shows it
```

```go
import hoofbeat "github.com/lgtmoose/hoofbeat/sdks/go"

func main() {
	defer hoofbeat.Flush() // Sends what Capture left. os.Exit and log.Fatal skip it.

	// Reports the start, the end, how long it took, and any error. Returns sendPayouts' own error.
	options := hoofbeat.JobOptions{Schedule: "0 2 * * *", Timezone: "America/New_York"}
	if err := hoofbeat.Beat(context.Background(), "payout-report", options, sendPayouts); err != nil {
		fmt.Println(err)
	}

	// Reports an error that you handle yourself.
	if err := charge(order); err != nil {
		hoofbeat.Capture(err, map[string]any{"order.id": order.ID})
	}
}
```

- **Your job always runs.** If Hoofbeat is down or not set up, the job runs and you get only one warning. A request gets two tries of 2 seconds each. So a server that hangs adds 8 seconds at most to a job, after its work. When both fail, it goes on in the background: 15 tries more, 2 seconds apart, as long as the program runs, and for at most 100 reports at once. So errors and the ends of runs outlast a restart of Hoofbeat. Each says how long it had to wait, so a run keeps its real duration. Only the start of a run is dropped after two tries. When it is lost, or arrives after the end, Hoofbeat can't say how long the run took.
- **`Capture()` doesn't wait.** `Flush()` does, 8 seconds at most. At most 100 reports wait at once, and errors after that are dropped. A program that a signal ends, such as SIGTERM, loses what is still on its way.
- **A panic in a job** is reported, and then goes on with the same value. Go can't report a panic outside `Beat`, also not one in a goroutine that the job starts.
- **Go's errors don't know where they were made.** `Capture` sends the place that calls it, so call it close to the problem. Errors of the same type from the same place count as one issue, whatever they say. An error that a job returns is sent without a place, and there the message tells them apart.
- **Built with `-trimpath`,** a program's places can't be read by the server yet. Then errors with the same type and message are one issue.
- **For a job that can't be wrapped,** send the signals yourself: `hoofbeat.Ping("import", hoofbeat.PingOptions{State: "ok"})`. `Count` says how much the job did: `hoofbeat.Number(0)` is sent, and leaving it out sends nothing.

`JobOptions` has `Schedule` (five cron fields, or `every 5 minutes`), `Timezone`, `Grace` (seconds that a run may start late, such as `hoofbeat.Number(60)`), `Limit` (seconds that it may take), `Failures` (bad results in a row before you hear about it) and `Rules` (what the numbers of a run must be).

A job can also report numbers. Hoofbeat draws them, and alerts when a run breaks one of the [rules](https://github.com/lgtmoose/hoofbeat#numbers-of-a-run). Set them with the context that `Beat` gives to the job:

```go
options := hoofbeat.JobOptions{Rules: "rows > 0, duration < 600"}
err := hoofbeat.Beat(ctx, "import", options, func(ctx context.Context) error {
	rows, err := importRows(ctx)
	hoofbeat.SetNumber(ctx, "rows", float64(len(rows)))
	return err
})
```

A run that fails sends no numbers. By hand it is `hoofbeat.Ping("import", hoofbeat.PingOptions{Numbers: map[string]float64{"rows": 5}})`.

| Setting for `Init()` | Variable           | Default               |
| -------------------- | ------------------ | --------------------- |
| `DSN`                | `HOOFBEAT_DSN`     | None: nothing is sent |
| `Env`                | `HOOFBEAT_ENV`     | `production`          |
| `Release`            | `HOOFBEAT_RELEASE` | None                  |
| `Service`            | `HOOFBEAT_SERVICE` | None                  |

## Versions

This module is in a subfolder, so its versions are tags that start with that folder, such as `sdks/go/v0.1.0`. You install that one with `go get github.com/lgtmoose/hoofbeat/sdks/go@v0.1.0`.

## Licence

[Apache-2.0](LICENSE)
