<?php

// Sends to the real Hoofbeat server of this repo and reads it back. Needs Node 24 and `pnpm install`.
// Usage: php test/conformance.php

declare(strict_types=1);

use Hoofbeat\Hoofbeat;

require __DIR__ . '/helper.php';

function import(): never
{
    throw new UnexpectedValueException('no file');
}

function export(): never
{
    throw new UnexpectedValueException('no room');
}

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
// Where Composer puts it. Hoofbeat leaves out what is in there when it groups errors.
mkdir("$folder/vendor");
copy(__DIR__ . '/../src/Hoofbeat.php', "$folder/vendor/Hoofbeat.php");
require "$folder/vendor/Hoofbeat.php";
$root = dirname(__DIR__, 3);
$free = stream_socket_server('tcp://127.0.0.1:0');
$port = explode(':', stream_socket_get_name($free, false))[1];
fclose($free);
$env = ['PORT' => $port, 'HOOFBEAT_DATA' => "$folder/data", 'HOOFBEAT_TOKEN' => 'conformance-token'];
$dsn = start(['node', 'server/src/main.ts'], $env, $root, "$folder/log", static fn () =>
    preg_match('/^HOOFBEAT_DSN=(\S+)/m', (string) @file_get_contents("$folder/log"), $found) ? $found[1] : null);
$api = static function (string $path) use ($port): array {
    $context = stream_context_create(['http' => ['header' => 'authorization: Bearer conformance-token']]);
    return json_decode(file_get_contents("http://127.0.0.1:$port/api/v1/$path", false, $context), true);
};

ini_set('error_log', "$folder/warnings");
Hoofbeat::init(dsn: $dsn, env: 'ci', release: '1.2.3', service: 'shop', uncaught: false);
$numbers = static fn (int $rows): array => ['rows' => $rows];
Hoofbeat::beat('good', static fn () => 1, ['schedule' => '0 2 * * *', 'timezone' => 'Europe/Amsterdam', 'grace' => 60, 'rules' => 'rows >= 1', 'numbers' => $numbers]);
$save = static fn () => throw new RuntimeException('no disk');
foreach ([static fn () => Hoofbeat::beat('bad', $save), [new Shop(), 'total'], [new Shop(), 'total'], [new Shop(), 'refund'],
    static fn () => Hoofbeat::beat('files', 'import'), static fn () => Hoofbeat::beat('files', 'export')] as $work) {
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
same(['0 2 * * *', 'Europe/Amsterdam', 60, 'rows >= 1'], [$config['schedule'], $config['timezone'], $config['grace'], $config['rules']], 'the settings');

// Events can be searched about a second after they were stored.
$events = static fn (string $kind, int $count): array => eventually(static function () use ($api, $kind, $count): ?array {
    $found = $api("events?kind=$kind")['events'];
    return count($found) >= $count ? array_reverse($found) : null;
}, "There aren't $count events of the kind $kind");
$pings = $events('ping', 8);
same(['run good', 'ok good', 'run bad', 'fail bad', 'run files', 'fail files', 'run files', 'fail files'], array_map(static fn ($e) => "$e[level] $e[type]", $pings), 'the pings');
same(1, $pings[1]['data']['rows'], 'the numbers');

$errors = $events('error', 6);
$types = ['RuntimeException', ...array_fill(0, 3, 'InvalidArgumentException'), ...array_fill(0, 2, 'UnexpectedValueException')];
same($types, array_column($errors, 'type'), 'the errors');
foreach ($errors as $error) {
    same(['ci', 'shop', '1.2.3'], [$error['env'], $error['service'], $error['release']], 'where it happened');
}
$sent = $errors[0]['data']['attributes'];
same(['no disk', 'bad', $pings[3]['data']['run']], [$errors[0]['message'], $sent['hoofbeat.job'], $sent['hoofbeat.run']], 'the failure');
same('7', $errors[1]['data']['attributes']['order.id'], 'an attribute');

// The same error twice is one issue, and another error is another.
$issues = array_column($api('issues')['issues'], 'count', 'place');
foreach (['Shop->total' => 2, 'Shop->refund' => 1, 'import' => 1, 'export' => 1] as $function => $count) {
    same($count, $issues["$function in conformance.php"] ?? 0, "$function " . json_encode($issues));
}
same(5, count($issues), json_encode($issues));
echo "ok: what was sent can be read back\n";
