# Hoofbeat for PHP

Know when a job didn't run, ran too long or failed, and why. Sends to your own [Hoofbeat](https://github.com/lgtmoose/hoofbeat) server. For PHP 8.1 and later, without dependencies.

It isn't on Packagist yet. All of it is one file, so you can copy [`src/Hoofbeat.php`](src/Hoofbeat.php) and `require` it. Composer can't install from a folder of a repo by itself, so tell it where the file is, in your `composer.json`. Then run `composer require lgtmoose/hoofbeat`:

```json
"repositories": [{
  "type": "package",
  "package": {
    "name": "lgtmoose/hoofbeat",
    "version": "0.0.1",
    "source": { "type": "git", "url": "https://github.com/lgtmoose/hoofbeat", "reference": "<commit>" },
    "autoload": { "psr-4": { "Hoofbeat\\": "sdks/php/src/" } }
  }
}]
```

Set `HOOFBEAT_DSN=https://<key>@hoofbeat.example.com/1`. Hoofbeat's Projects page shows it.

```php
use Hoofbeat\Hoofbeat;

// Reports the start, the end, how long it took, and any error. Returns what the job returns.
Hoofbeat::beat('payout-report', fn () => sendPayouts(), ['schedule' => '0 2 * * *', 'timezone' => 'America/New_York']);

// Reports an error that you handle yourself.
try {
    charge($order);
} catch (PaymentError $error) {
    Hoofbeat::capture($error, ['order.id' => $order->id]);
}
```

- **Your job always runs.** If Hoofbeat is down or not set up, `beat()` runs the job and only logs one warning.
- **PHP waits while it sends.** A request gets two tries of 2 seconds each. So if Hoofbeat hangs, each call to `capture()` or `ping()` takes 4 seconds, a job 8 seconds more, and a job that fails 12. If DNS hangs too, each try can take longer without the curl extension or before PHP 8.3: 10 seconds in our test.
- **Under PHP-FPM, errors are sent after the visitor has the answer.** The FPM process stays busy until then, and an open session stays locked. What `beat()` and `ping()` send, also the error of a job, is still sent at once.
- **Uncaught exceptions and fatal errors** are reported from the first call on. PHP's own output, its exit code and your handlers stay as they are. Call `Hoofbeat::init()` when the program starts, after a framework has set its handlers, or `Hoofbeat::init(uncaught: false)` to turn it off. Not reported: what goes wrong in a shutdown function that runs after Hoofbeat's, if it is a fatal error such as full memory, or, before PHP 8.3, any error.
- **Don't call `exit()` in a job,** not even `exit(0)`. PHP doesn't say how a program ended, so the run is reported as failed.
- **Arguments aren't sent** with a stack trace, as they can be passwords.
- **For a job that can't be wrapped,** send the signals yourself: `Hoofbeat::ping('import', ['state' => 'ok'])`.

| Option of `beat()` | Meaning                                             |
| ------------------ | --------------------------------------------------- |
| `schedule`         | Five cron fields, or `every 5 minutes`              |
| `timezone`         | The schedule's timezone, such as `Europe/Amsterdam` |
| `grace`            | Seconds that a run may start late (300)             |
| `limit`            | Seconds that a run may take (a day)                 |
| `failures`         | Bad results in a row before you hear about it (1)   |
| `rules`            | What the numbers of a run must be                   |
| `numbers`          | Makes those numbers from the result                 |

A job can also report numbers. Hoofbeat draws them, and alerts when a run breaks one of the [rules](https://github.com/lgtmoose/hoofbeat#numbers-of-a-run). `numbers` gets what the job returned:

```php
Hoofbeat::beat('import', fn () => importRows(), [
    'rules' => 'rows > 0, duration < 600',
    'numbers' => fn (array $rows) => ['rows' => count($rows)],
]);
```

If `numbers` throws, the run still counts as finished, without numbers. By hand it is `Hoofbeat::ping('import', ['state' => 'ok', 'numbers' => ['rows' => 5]])`.

| Setting for `init()` | Variable           | Default                   |
| -------------------- | ------------------ | ------------------------- |
| `dsn`                | `HOOFBEAT_DSN`     | None: nothing is sent     |
| `env`                | `HOOFBEAT_ENV`     | `APP_ENV` or `production` |
| `release`            | `HOOFBEAT_RELEASE` | None                      |
| `service`            | `HOOFBEAT_SERVICE` | None                      |

`APP_ENV` is used as `development` when it is `local` or `dev`, and as `test` when it is `testing`, because Hoofbeat sends no alerts for those two.

Tested on Linux with PHP 8.1, 8.3 and 8.5, and with PHP-FPM 8.3, not inside Laravel or Symfony.

## Licence

[Apache-2.0](LICENSE)
