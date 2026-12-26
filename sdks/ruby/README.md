# Hoofbeat for Ruby

Know when a job didn't run, ran too long or failed, and why. Sends to your own [Hoofbeat](https://github.com/lgtmoose/hoofbeat) server. For Ruby 3.3 and later, without dependencies.

It isn't on RubyGems yet. Install it from this repo with Bundler, in your `Gemfile`:

```ruby
gem "hoofbeat", git: "https://github.com/lgtmoose/hoofbeat", glob: "sdks/ruby/*.gemspec"
```

Set `HOOFBEAT_DSN=https://<key>@hoofbeat.example.com/1`. Hoofbeat's Projects page shows it.

```ruby
require "hoofbeat"

# Reports the start, the end, how long it took, and any error. Returns what the block returns.
Hoofbeat.beat("payout-report", schedule: "0 2 * * *", timezone: "America/New_York") { send_payouts }

# Reports an error that you handle yourself.
begin
  charge(order)
rescue PaymentError => e
  Hoofbeat.capture(e, "order.id" => order.id)
end
```

- **Your job always runs.** If Hoofbeat is down or not set up, `beat` runs the job and only prints one warning. A request gets two tries of 2 seconds each, so a job takes 9 seconds longer at most. When both fail, it goes on in the background: 15 tries more, 2 seconds apart, as long as the program runs, and for at most 100 reports at once. So errors and the ends of runs outlast a restart of Hoofbeat. Each says how long it had to wait, so a run keeps its real duration. Only the start of a run is dropped after two tries. When it is lost, or arrives after the end, Hoofbeat can't say how long the run took.
- **`capture` doesn't wait,** unless 20 errors are being sent already. They are sent before the program ends. Before `exit!`, call `Hoofbeat.flush`.
- **An error that ends the program** is reported from the first call on. Call `Hoofbeat.init` when the program starts to have this from the beginning, or `Hoofbeat.init(uncaught: false)` to turn it off. An error that only ends a thread isn't reported.
- **`exit`, `return` and `break`** in the block are fine. `exit 1`, Ctrl+C and a killed thread make the run fail, without an error on the Errors page. So does a `Timeout.timeout` around `beat`, but then its `Timeout::Error` is reported if nothing rescues it.
- **If the program ends while a job runs in another thread,** that run fails. Ruby allows no new threads then, so the 2 seconds count for each step of the request, not for all of it, and not for DNS.
- **After a fork,** as in Puma or Sidekiq, nothing needs to be set up again. A child that a job forks doesn't report the end of that job.
- **For a job that can't be wrapped,** send the signals yourself: `Hoofbeat.ping("import", state: "ok")`.

| Option of `beat` | Meaning                                             |
| ---------------- | --------------------------------------------------- |
| `schedule`       | Five cron fields, or `every 5 minutes`              |
| `timezone`       | The schedule's timezone, such as `Europe/Amsterdam` |
| `grace`          | Seconds that a run may start late (300)             |
| `limit`          | Seconds that a run may take (a day)                 |
| `failures`       | Bad results in a row before you hear about it (1)   |
| `rules`          | What the numbers of a run must be                   |
| `numbers`        | Makes those numbers from the result                 |

A job can also report numbers. Hoofbeat draws them, and alerts when a run breaks one of the [rules](https://github.com/lgtmoose/hoofbeat#numbers-of-a-run). `numbers` gets what the block returned:

```ruby
count = ->(rows) { { rows: rows.size } }
Hoofbeat.beat("import", rules: "rows > 0, duration < 600", numbers: count) { import_rows }
```

If `numbers` raises an error, or the block was left with `return` or `break`, the run still counts as finished, without numbers. By hand it is `Hoofbeat.ping("import", state: "ok", numbers: { rows: 5 })`.

| Setting for `init` | Variable           | Default                                 |
| ------------------ | ------------------ | --------------------------------------- |
| `dsn`              | `HOOFBEAT_DSN`     | None: nothing is sent                   |
| `env`              | `HOOFBEAT_ENV`     | `RAILS_ENV`, `RACK_ENV` or `production` |
| `release`          | `HOOFBEAT_RELEASE` | None                                    |
| `service`          | `HOOFBEAT_SERVICE` | None                                    |

Tested on Linux with Ruby 3.3 and 4.0, and with plain `fork`, not inside Puma, Sidekiq or Rails.

## Licence

[Apache-2.0](LICENSE)
