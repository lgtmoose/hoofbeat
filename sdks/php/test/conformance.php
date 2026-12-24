<?php

// Sends to the real Hoofbeat server of this repo and reads it back. Needs Node 24 and `pnpm install`.
// Usage: php test/conformance.php

declare(strict_types=1);

use Hoofbeat\Hoofbeat;

require __DIR__ . '/helper.php';

final class Shop
{
    public function total(): never
    {
        throw new InvalidArgumentException('no price for ' . random_int(1, 1_000_000));
    }

    public function refund(): never
    {
        throw new InvalidArgumentException('no payment for ' . random_int(1, 1_000_000));
    }
}

$folder = folder();
$root = dirname(__DIR__, 3);
$free = stream_socket_server('tcp://127.0.0.1:0');
$port = explode(':', stream_socket_get_name($free, false))[1];
fclose($free);
$env = ['PORT' => $port, 'HOOFBEAT_DATA' => "$folder/data", 'HOOFBEAT_TOKEN' => 'test'];
$dsn = start(['node', 'server/src/main.ts'], $env, $root, "$folder/log", static fn () =>
    preg_match('/^HOOFBEAT_DSN=(\S+)/m', (string) @file_get_contents("$folder/log"), $found) ? $found[1] : null);
$api = static function (string $path) use ($port): array {
    $context = stream_context_create(['http' => ['header' => 'authorization: Bearer test']]);
    return json_decode(file_get_contents("http://127.0.0.1:$port/api/v1/$path", false, $context), true);
};

ini_set('error_log', "$folder/warnings");
Hoofbeat::init(dsn: $dsn, env: 'ci', release: '1.2.3', service: 'shop', uncaught: false);
Hoofbeat::beat('good', static fn () => 1, ['schedule' => '0 2 * * *', 'timezone' => 'Europe/Amsterdam', 'grace' => 60]);
$save = static fn () => throw new RuntimeException('no disk');
foreach ([static fn () => Hoofbeat::beat('bad', $save), [new Shop(), 'total'], [new Shop(), 'total'], [new Shop(), 'refund']] as $work) {
    try {
        $work();
    } catch (InvalidArgumentException $error) {
        Hoofbeat::capture($error, ['order.id' => 7]);
    } catch (RuntimeException) {
    }
}
same(false, @file_get_contents("$folder/warnings"), 'there are no warnings');

$jobs = array_column($api('jobs')['jobs'], null, 'name');
same(['ok', 'failing'], [$jobs['good']['state']['status'], $jobs['bad']['state']['status']], 'the jobs');
$config = $jobs['good']['config'];
same(['0 2 * * *', 'Europe/Amsterdam', 60], [$config['schedule'], $config['timezone'], $config['grace']], 'the settings');

// Events can be searched about a second after they were stored.
$events = static fn (string $kind): array => eventually(static function () use ($api, $kind): ?array {
    $found = $api("events?kind=$kind")['events'];
    return count($found) >= 4 ? array_reverse($found) : null;
}, "There aren't 4 events of the kind $kind");
$pings = $events('ping');
same(['run good', 'ok good', 'run bad', 'fail bad'], array_map(static fn ($e) => "$e[level] $e[type]", $pings), 'the pings');

$errors = $events('error');
$types = ['RuntimeException', ...array_fill(0, 3, 'InvalidArgumentException')];
same($types, array_column($errors, 'type'), 'the errors');
foreach ($errors as $error) {
    same(['ci', 'shop', '1.2.3'], [$error['env'], $error['service'], $error['release']], 'where it happened');
}
$sent = $errors[0]['data']['attributes'];
same(['no disk', 'bad', $pings[3]['data']['run']], [$errors[0]['message'], $sent['hoofbeat.job'], $sent['hoofbeat.run']], 'the failure');
same('7', $errors[1]['data']['attributes']['order.id'], 'an attribute');

// The same error twice is one issue, and another error is another.
$issues = array_column($api('issues')['issues'], 'count', 'place');
same([1, 1, 2], [min($issues), $issues['Shop->refund in conformance.php'], $issues['Shop->total in conformance.php']], json_encode($issues));
same(3, count($issues), json_encode($issues));
echo "ok: what was sent can be read back\n";
