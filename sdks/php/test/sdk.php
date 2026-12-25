<?php

// Usage: php test/sdk.php. Runs every test with the curl extension, if it is there, and without.

declare(strict_types=1);

use Hoofbeat\Hoofbeat;

require __DIR__ . '/../src/Hoofbeat.php';
require __DIR__ . '/helper.php';

$folder = folder();
file_put_contents("$folder/answer", '202');
$port = start([PHP_BINARY, __DIR__ . '/receiver.php', $folder], [], $folder, "$folder/log", static fn () => @file_get_contents("$folder/port"));
$dsn = "http://key@127.0.0.1:$port/1";

/** What the server got since the last call: the path and the body of each. */
$requests = static function () use ($folder): array {
    $lines = @file("$folder/requests") ?: [];
    @unlink("$folder/requests");
    return array_map(static fn (string $line): array => json_decode($line, true), $lines);
};
$states = static fn (array $all): array => array_values(array_filter(array_map(static fn ($one) => $one[1]['state'] ?? null, $all)));
$errors = static function (array $all): array {
    $found = [];
    foreach ($all as [$path, $body]) {
        foreach ($body['resourceLogs'] ?? [] as ['resource' => $resource, 'scopeLogs' => [['logRecords' => [$record]]]]) {
            $all = [...$record['attributes'], ...$resource['attributes']];
            $found[] = array_map(static fn ($value) => $value['stringValue'], array_column($all, 'value', 'key'));
        }
    }
    return $found;
};
$isWithCurl = function_exists('curl_exec');
$php = [PHP_BINARY, '-d', 'display_errors=stderr', '-d', 'log_errors=0', '-d', 'error_log='];
/** Runs PHP code that has the SDK, in a program of its own. A file, as `php -r` ignores exception handlers. */
$program = static function (string $code, string $without = '') use ($php, $dsn, $folder, $isWithCurl): array {
    array_push($php, '-d', 'disable_functions=' . ($isWithCurl ? '' : 'curl_exec,') . $without);
    $load = 'require ' . var_export(realpath(__DIR__ . '/../src/Hoofbeat.php'), true) . '; use Hoofbeat\Hoofbeat; ';
    file_put_contents("$folder/program.php", '<?php ' . $load . $code);
    return run([...$php, "$folder/program.php"], ['HOOFBEAT_DSN' => $dsn]);
};

$tests = [];

$tests['beat reports the start and the end, and returns the result'] = static function () use ($requests, $dsn): void {
    Hoofbeat::init(dsn: $dsn, env: 'test');
    $options = ['schedule' => '0 2 * * *', 'grace' => 60];
    same(7, Hoofbeat::beat('nightly report/ü', static fn () => 7, $options), 'the result');
    [$start, $end] = $requests();
    same('/p/key/nightly%20report%2F%C3%BC', $start[0], 'the path');
    check(preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/', $start[1]['run']) === 1, 'a UUID');
    same(['state' => 'run', 'run' => $start[1]['run']] + $options + ['env' => 'test'], $start[1], 'the start');
    same(['state' => 'ok', 'run' => $start[1]['run'], 'env' => 'test'], $end[1], 'the end');
};

$tests['beat sends numbers that are made from the result'] = static function () use ($requests, $dsn): void {
    Hoofbeat::init(dsn: $dsn);
    $numbers = static fn (array $rows): array => ['rows' => count($rows), 'share' => NAN];
    same([1, 2], Hoofbeat::beat('job', static fn () => [1, 2], ['rules' => 'rows > 0', 'numbers' => $numbers]), 'the result');
    [[, $start], [, $end]] = $requests();
    same(['rows > 0', false], [$start['rules'], isset($start['numbers'])], 'the start');
    same(['ok', false, ['rows' => 2, 'share' => 'NAN']], [$end['state'], isset($end['rules']), $end['numbers']], 'the end');
    Hoofbeat::ping('job', ['numbers' => ['rows' => 5]]);
    same(['rows' => 5], $requests()[0][1]['numbers'], 'a ping');
};

$tests['a job whose numbers cannot be made has still finished'] = static function () use ($requests, $states, $program): void {
    [$code, $output, $warning] = $program('echo Hoofbeat::beat("job", fn () => 7, ["numbers" => fn (array $rows) => []]);');
    same([0, '7'], [$code, $output], $warning);
    check(str_contains($warning, 'Hoofbeat:'), $warning);
    same(['run', 'ok'], $states($requests()), 'the states');
};

$tests['beat reports a failure, and throws the same error'] = static function () use ($requests, $states, $errors, $dsn): void {
    Hoofbeat::init(dsn: $dsn);
    $login = static function (string $password): void {
        throw new RuntimeException('root');
    };
    $error = null;
    try {
        Hoofbeat::beat('job', static function () use ($login, &$error): void {
            try {
                $login('hunter2');
            } catch (RuntimeException $root) {
                throw $error = new LogicException('no disk', 0, $root);
            }
        });
    } catch (LogicException $caught) {
    }
    check($error !== null && $error === $caught, 'the same error');
    $all = $requests();
    same(['run', 'fail'], $states($all), 'the states');
    same('no disk', $all[2][1]['message'], 'the message');
    $sent = $errors($all)[0];
    same(['LogicException', 'no disk', 'job', $all[0][1]['run']], [$sent['exception.type'], $sent['exception.message'],
        $sent['hoofbeat.job'], $sent['hoofbeat.run']], 'the error');
    $trace = $sent['exception.stacktrace'];
    check(preg_match('/^LogicException: no disk in .+sdk.php:\d+\nStack trace:\n#0 .+sdk.php\(\d+\): .*closure.*\(\)\n/', $trace) === 1, $trace);
    check(preg_match('/\n#\d {main}\nCaused by: RuntimeException: root in .+sdk.php:\d+\n/', $trace) === 1, $trace);
    check(!str_contains($trace, 'hunter2'), 'arguments are not sent');
};

$bad = ['500' => 2, 'nothing' => 2, 'rubbish' => 2, 'silence' => 2, 'one byte at a time' => 2, 'a slow body' => $isWithCurl ? 2 : 1];
foreach ($bad as $answer => $tries) {
    $tests["a server that answers $answer never breaks the job"] = static function () use ($answer, $tries, $folder, $requests, $states, $program): void {
        file_put_contents("$folder/answer", $answer);
        $begin = microtime(true);
        [$code, $output, $warning] = $program('Hoofbeat::init(); echo Hoofbeat::beat("job", fn () => 7);');
        check(microtime(true) - $begin < 9, 'it takes 8 seconds at most');
        same([0, '7'], [$code, $output], $warning);
        same([...array_fill(0, $tries, 'run'), ...array_fill(0, $tries, 'ok')], $states($requests()), 'the start comes first');
        same($tries - 1, substr_count($warning, 'Hoofbeat:'), $warning);
    };
}

$tests['a server that is silent still gets the failure of a job, after one try to send its error'] = static function () use ($folder, $requests, $states, $program): void {
    file_put_contents("$folder/answer", 'silence');
    $program('Hoofbeat::init(); Hoofbeat::beat("job", fn () => throw new DomainException("x"));');
    $all = array_map(static fn (array $one): string => $one[1]['state'] ?? 'error', $requests());
    same(['run', 'run', 'error', 'fail', 'fail', 'error', 'error'], $all, 'the requests');
};

$tests['a program that ends in a job is not disturbed by a server that is gone'] = static function () use ($program): void {
    [, $output, $warning] = $program('set_error_handler(fn ($c, $text) => throw new ErrorException($text));
        Hoofbeat::init(dsn: "http://key@127.0.0.1:1/1");
        Hoofbeat::beat("job", function () { register_shutdown_function(fn () => print("end")); throw new DomainException("mine"); });');
    check(str_contains($output . $warning, 'mine') && !str_contains($output . $warning, 'ErrorException'), "$output $warning");
};

$tests['an answer without an end is not read to the end'] = static function () use ($folder, $dsn): void {
    file_put_contents("$folder/answer", 'no end');
    $begin = microtime(true);
    Hoofbeat::init(dsn: $dsn);
    Hoofbeat::ping('job');
    check(microtime(true) - $begin < 1, 'it stops early');
};

$tests['a server that is gone never breaks the job'] = static function () use ($program): void {
    foreach (['http://key@127.0.0.1:1/1', 'http://key@no-such-host.invalid/1', 'https://key@127.0.0.1:1/1', 'nonsense', 'http://', ''] as $dsn) {
        // A handler that turns each warning into an error is common.
        $code = 'set_error_handler(fn ($c, $text) => throw new ErrorException($text));
            Hoofbeat::init(dsn: ' . var_export($dsn, true) . ');
            try { Hoofbeat::beat("job", fn () => throw new DomainException("mine")); } catch (DomainException) {}
            Hoofbeat::ping("job", ["grace" => NAN, "schedule" => "\xFF"]);
            echo Hoofbeat::beat("job", fn () => 7);';
        [$status, $output, $warning] = $program($code);
        same([0, '7', 1], [$status, $output, substr_count($warning, 'Hoofbeat:')], "$dsn $warning");
        check(!str_contains($warning, 'Warning'), "PHP's own warnings are not shown: $warning");
    }
};

$tests['a redirect is not followed, and a refusal is not tried again'] = static function () use ($folder, $requests, $program): void {
    foreach (['301', '307', '404'] as $status) {
        file_put_contents("$folder/answer", $status);
        [, , $warning] = $program('Hoofbeat::ping("job", ["state" => "fail"]);');
        check(str_contains($warning, "the server answered $status"), $warning);
        same([['/p/key/job', 'fail']], array_map(static fn ($one) => [$one[0], $one[1]['state']], $requests()), $status);
    }
};

$tests['odd values never throw'] = static function () use ($requests, $errors, $dsn): void {
    Hoofbeat::init(dsn: $dsn);
    foreach ([null, new stdClass(), "half \xFF", [1], new Exception("half \xFF")] as $value) {
        Hoofbeat::capture($value, ['query' => new stdClass(), 'list' => [1], 'yes' => true, 'no' => null, 7 => 7]);
    }
    $all = $errors($requests());
    same(['', '[unprintable]', "half \u{FFFD}", '[1]', "half \u{FFFD}"], array_column($all, 'exception.message'), 'messages');
    same(['query' => '[unprintable]', 'list' => '[1]', 'yes' => 'true', 7 => '7'], array_slice($all[0], 3, -1, true), 'attributes');
};

$tests['an uncaught error is sent once, and PHP ends as it does without Hoofbeat'] = static function () use ($requests, $errors, $program): void {
    $ends = [
        'throw new RangeException("lost");' => 'RangeException',
        'function deep() { return deep2(); } function deep2() { $x = null; $x->y(); } deep();' => 'Error',
        // Many small pieces, so nothing is left when the memory is full.
        'ini_set("memory_limit", "8M"); $all = []; while (true) { $all[] = new stdClass(); }' => 'Fatal error',
        'set_time_limit(1); while (true) {}' => 'Fatal error',
        'trigger_error("stop", E_USER_ERROR);' => 'Fatal error',
        'exit(4);' => null,
    ];
    foreach ($ends as $code => $type) {
        $code = "register_shutdown_function(fn () => print('mine')); $code";
        // The same length, so the lines and columns in PHP's own text are the same.
        $usual = $program('$off = "00000000000";' . $code);
        same([], $requests(), 'nothing is sent without init');
        same($usual, $program(str_pad('Hoofbeat::init();', 21) . $code), "$code");
        same($type === null ? [] : [$type], array_column($errors($requests()), 'exception.type'), $code);
    }
    $program('Hoofbeat::beat("job", fn () => throw new Exception("lost"));');
    same(1, count($errors($requests())), 'beat() has reported it too');
    $program('Hoofbeat::init(uncaught: false); throw new Exception("lost");');
    same([], $requests(), 'turned off');
};

$tests['the handler that was there before still runs'] = static function () use ($requests, $errors, $program): void {
    $handler = 'set_exception_handler(function ($e) { print("mine: " . $e->getMessage()); exit(3); });';
    foreach ([$handler, str_replace('exit(3);', '', $handler)] as $code) {
        $usual = $program($code . 'throw new Exception("lost");');
        same('mine: lost', $usual[1], 'without Hoofbeat');
        same($usual, $program($code . 'Hoofbeat::init(); throw new Exception("lost");'), 'as without Hoofbeat');
    }
    same(['lost', 'lost'], array_column($errors($requests()), 'exception.message'), 'the error');
};

$tests['a job that ends the program has not finished'] = static function () use ($requests, $states, $program): void {
    same(3, $program('Hoofbeat::beat("job", fn () => exit(3));')[0], 'the exit code');
    $all = $requests();
    same(['run', 'fail'], $states($all), 'the states');
    check(str_contains($all[1][1]['message'], 'exit()'), $all[1][1]['message']);

    $program('ini_set("memory_limit", "8M"); Hoofbeat::beat("job", function () { $all = []; while (true) { $all[] = new stdClass(); } });');
    $all = $requests();
    same(['run', 'fail'], $states($all), 'the states');
    check(str_contains($all[2][1]['message'], 'memory size'), $all[2][1]['message']);

    // The warning takes the place of the fatal error, so the message must be right for both.
    $program('register_shutdown_function(fn () => @file_get_contents("/none"));
        Hoofbeat::beat("job", function () { set_time_limit(1); while (true) {} });');
    check(str_contains($requests()[1][1]['message'], 'or a fatal error stopped it'), 'the message');
};

$tests['an error after the last send is still sent'] = static function () use ($requests, $errors, $program): void {
    $program('Hoofbeat::init(); register_shutdown_function(fn () => throw new Exception("at shutdown"));');
    $program('Hoofbeat::init(); class A { function __destruct() { throw new Exception("in a destructor"); } } $a = new A();
        function f() { static $kept; $kept = new A(); } f(); unset($GLOBALS["a"]);');
    // Before PHP 8.3, no handler is called for an error in a shutdown function.
    $expected = PHP_VERSION_ID < 80300 ? ['in a destructor'] : ['at shutdown', 'in a destructor'];
    same($expected, array_column($errors($requests()), 'exception.message'), 'the errors');
};

$tests['an environment goes with all of a run'] = static function () use ($requests, $errors, $dsn): void {
    Hoofbeat::init(dsn: $dsn, env: 'test');
    try {
        Hoofbeat::beat('job', static fn () => throw new DomainException('x'), ['env' => 'staging']);
    } catch (DomainException) {
    }
    Hoofbeat::beat('job', static fn () => 1, ['env' => 'staging']);
    $all = $requests();
    same(['staging', null, 'staging', 'staging', 'staging'], array_map(static fn ($one) => $one[1]['env'] ?? null, $all), 'signals');
    same('staging', $errors($all)[0]['deployment.environment.name'], 'the error');
};

$tests['the job runs and is reported where getmypid() is turned off'] = static function () use ($requests, $states, $program): void {
    same([0, '7', ''], $program('echo Hoofbeat::beat("job", fn () => 7);', 'getmypid'), 'the program');
    same(['run', 'ok'], $states($requests()), 'the states');
    same([0, '7'], array_slice($program('echo Hoofbeat::beat("job", fn () => 7);', 'random_bytes'), 0, 2), 'another one');
    $requests();
};

$tests['a fatal error in a job names the job'] = static function () use ($requests, $errors, $program): void {
    $program('Hoofbeat::beat("job", function () { set_time_limit(1); while (true) {} });');
    $all = $requests();
    $sent = $errors($all)[0];
    same(['job', $all[0][1]['run']], [$sent['hoofbeat.job'] ?? null, $sent['hoofbeat.run'] ?? null], 'the job and the run');
};

$tests['a long text is cut, so the signal is not refused'] = static function () use ($requests, $dsn): void {
    Hoofbeat::init(dsn: $dsn);
    Hoofbeat::ping('job', ['state' => 'fail', 'message' => str_repeat('x', 2_000_000), 'count' => 3, 'grace' => null]);
    [[, $body]] = $requests();
    same([10_000, 3, false], [strlen($body['message']), $body['count'], array_key_exists('grace', $body)], 'what is sent');
};

$tests['a laptop with Laravel or Symfony is quiet'] = static function () use ($requests, $program): void {
    $names = ['local' => 'development', 'dev' => 'development', 'testing' => 'test', 'staging' => 'staging'];
    foreach ($names as $name => $env) {
        $program("putenv('APP_ENV=$name'); Hoofbeat::ping('job');");
        same($env, $requests()[0][1]['env'], $name);
    }
    $program("putenv('APP_ENV=dev'); putenv('HOOFBEAT_ENV=local'); Hoofbeat::ping('job');");
    same('local', $requests()[0][1]['env'], 'HOOFBEAT_ENV is used as it is');
};

if (function_exists('pcntl_fork')) {
    $tests['a child that a job forks does not speak for the job'] = static function () use ($requests, $states, $errors, $program): void {
        foreach (['exit(0);' => 0, 'return;' => 0, 'throw new Exception("in the child");' => 1] as $end => $count) {
            $program('Hoofbeat::beat("job", function () { if (!pcntl_fork()) { ' . $end . ' } pcntl_wait($status); });');
            $all = $requests();
            same(['run', 'ok'], $states($all), $end);
            same($count, count($errors($all)), $end);
        }
    };

    $tests['what a signal handler throws while something is sent is passed on'] = static function () use ($folder, $requests, $states, $errors, $program): void {
        file_put_contents("$folder/answer", 'late'); // After 1.5 seconds.
        $handler = 'pcntl_async_signals(true); pcntl_signal(SIGALRM, fn () => throw new RuntimeException("signal"));';
        $ends = [
            'pcntl_alarm(1); Hoofbeat::ping("job");' => [['ok'], 0],
            'pcntl_alarm(1); Hoofbeat::beat("job", fn () => print("not reached"));' => [['run', 'fail'], 1],
            'Hoofbeat::beat("job", fn () => pcntl_alarm(1));' => [['run', 'ok'], 0],
        ];
        foreach ($ends as $code => [$expected, $count]) {
            $output = $program("$handler try { $code } catch (RuntimeException \$e) { echo \$e->getMessage(); }")[1];
            $all = $requests();
            same(['signal', $expected, $count], [$output, $states($all), count($errors($all))], $code);
        }
    };
}

ini_set('error_log', "$folder/log");
foreach ($tests as $name => $test) {
    file_put_contents("$folder/answer", '202');
    $requests();
    try {
        $test();
        echo "ok: $name\n";
    } catch (Throwable $error) {
        echo "FAILED: $name\n{$error->getMessage()}\n";
        exit(1);
    }
}
if ($isWithCurl) {
    echo "Again, without the curl extension:\n";
    passthru(escapeshellarg(PHP_BINARY) . ' -d disable_functions=curl_exec ' . escapeshellarg(__FILE__), $code);
    exit($code);
}
