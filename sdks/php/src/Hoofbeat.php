<?php

declare(strict_types=1);

namespace Hoofbeat;

/**
 * Hoofbeat's SDK: beat() watches a job, capture() reports an error. It must never break the program
 * it watches, so nothing here throws, and every request gives up after 2 seconds.
 */
final class Hoofbeat
{
    private const TIMEOUT = 2;
    private const MAX_ANSWER = 10_000;
    private const FATAL = E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR | E_RECOVERABLE_ERROR;

    private static ?array $target = null;
    private static ?array $settings = null;
    private static bool $warned = false;
    private static bool $isRegistered = false;
    /** @var callable|null The handler that was there before ours. */
    private static $previous = null;
    /** Errors that were reported, so one that nothing catches after that is not reported again. */
    private static ?\WeakMap $reported = null;
    /** Errors that wait to be sent. */
    private static array $waiting = [];
    /** Jobs that have started, by run: the name, the process that runs it, and the environment. */
    private static array $running = [];
    /** Given back when the program ends, or there may be no memory to report that it ran out. */
    private static string $reserve = '';
    private static bool $isHandled = false;
    /** The last send at shutdown is done, so nothing may wait any more. */
    private static bool $isOver = false;

    /**
     * Optional. $dsn is https://<key>@<host>/<project>, and defaults to HOOFBEAT_DSN.
     * With $uncaught, it reports the error that ends the program.
     */
    public static function init(
        ?string $dsn = null,
        ?string $env = null,
        ?string $release = null,
        ?string $service = null,
        bool $uncaught = true,
    ): void {
        self::quietly(static fn () => self::start($dsn, $env, $release, $service, $uncaught));
    }

    private static function start(?string $dsn, ?string $env, ?string $release, ?string $service, bool $uncaught): void
    {
        self::$settings = [
            'env' => $env ?? self::setting('HOOFBEAT_ENV') ?? self::appEnv(),
            'release' => $release ?? self::setting('HOOFBEAT_RELEASE'),
            'service' => $service ?? self::setting('HOOFBEAT_SERVICE'),
            'uncaught' => $uncaught,
        ];
        self::$reported ??= new \WeakMap();
        $dsn ??= self::setting('HOOFBEAT_DSN');
        self::$target = $dsn ? self::parse($dsn) : null;
        if (!self::$target) {
            self::warn('HOOFBEAT_DSN is not ' . ($dsn ? 'a valid URL' : 'set') . ', so nothing is sent');
        } elseif (!self::$isRegistered) {
            self::$isRegistered = true;
            self::$reserve = str_repeat(' ', 256 * 1024);
            self::$previous = set_exception_handler(self::onUncaught(...));
            register_shutdown_function(self::onShutdown(...));
        }
    }

    /**
     * Runs $work as the job: reports its start, its end, how long it took and any error.
     * Options: schedule, timezone, grace, limit, failures and rules. 'numbers' is a function that
     * gets the result, and returns the numbers of the run: fn ($result) => ['rows' => count($result)].
     */
    public static function beat(string $job, callable $work, array $options = []): mixed
    {
        $run = '';
        $count = $options['numbers'] ?? null;
        $numbers = null;
        unset($options['numbers']);
        try {
            self::quietly(static function () use ($job, $options, &$run): void {
                $id = vsprintf('%s%s-%s-4%.3s-a%.3s-%s%s%s', str_split(bin2hex(random_bytes(16)), 4));
                self::$running[$id] = [$job, self::process(), $options['env'] ?? null];
                $run = $id;
                self::signal($job, ['state' => 'run', 'run' => $run] + $options);
            });
            $result = $work();
        } catch (\Throwable $error) {
            self::ended($run, $error);
            throw $error;
        }
        // The job is done, so what goes wrong here must not make it fail.
        $count && self::quietly(static function () use ($count, $result, &$numbers): void {
            $numbers = $count($result);
        });
        self::ended($run, null, $numbers);
        return $result;
    }

    private static function ended(string $run, ?\Throwable $error = null, mixed $numbers = null): void
    {
        self::quietly(static function () use ($run, $error, $numbers): void {
            [$job, $process, $env] = self::$running[$run] ?? [null, null, null];
            // A child that the job forked doesn't speak for the job.
            if ($job !== null && $process === self::process()) {
                $end = $error ? ['state' => 'fail', 'message' => $error->getMessage()] : ['state' => 'ok', 'numbers' => $numbers];
                // The error first, so the message about the job can name it. Only one try, because the
                // end of the run matters more.
                if ($error) {
                    self::report($error, ['hoofbeat.job' => $job, 'hoofbeat.run' => $run], $env);
                    self::sendErrors(1);
                }
                self::signal($job, $end + ['run' => $run, 'env' => $env]);
                self::sendIfDue();
            }
            unset(self::$running[$run]);
        });
    }

    /**
     * Sends one signal by hand, for a job that can't be wrapped in beat(). Options: state (run, ok,
     * fail or log), run, message, count, numbers (an array), and the settings of beat().
     */
    public static function ping(string $job, array $options = []): void
    {
        self::quietly(static fn () => self::signal($job, $options));
    }

    private static function signal(string $job, array $options): void
    {
        self::$settings ?? self::init();
        $given = array_filter($options, static fn (mixed $value): bool => $value !== null);
        $numbers = $given['numbers'] ?? null;
        $body = array_map(self::plain(...), $given + ['state' => 'ok', 'env' => self::$settings['env']]);
        if (is_array($numbers)) {
            $body['numbers'] = (object) array_map(self::plain(...), $numbers);
        }
        self::post('/p/' . (self::$target['key'] ?? '') . '/' . rawurlencode($job), $body);
    }

    /** JSON has no NAN. As text, the server says that it isn't a number. */
    private static function plain(mixed $value): mixed
    {
        return is_int($value) || (is_float($value) && is_finite($value)) ? $value : self::text($value);
    }

    /** Reports an error. Under PHP-FPM it is sent once the visitor has the answer. */
    public static function capture(mixed $error, array $attributes = []): void
    {
        self::quietly(static function () use ($error, $attributes): void {
            self::report($error, $attributes);
            self::sendIfDue();
        });
    }

    /** Sends the errors that wait. Only useful under PHP-FPM, in a script that runs for long. */
    public static function flush(): void
    {
        self::quietly(static fn () => self::sendErrors());
    }

    /** What a single try can't send still waits. */
    private static function sendErrors(int $tries = 2): void
    {
        if ($errors = self::$waiting) {
            self::$waiting = [];
            if (!self::post('/v1/logs', ['resourceLogs' => $errors], $tries) && $tries === 1) {
                self::$waiting = [...$errors, ...self::$waiting];
            }
        }
    }

    /** Under PHP-FPM a visitor waits. Elsewhere, what waits could be lost when the program is stopped. */
    private static function sendIfDue(): void
    {
        if (self::$isOver || !self::canAnswerFirst() || count(self::$waiting) >= 20) {
            self::flush();
        }
    }

    private static function report(mixed $error, array $attributes, mixed $env = null): void
    {
        self::$settings ?? self::init();
        if ($error instanceof \Throwable) {
            self::$reported[$error] = true;
            self::add(self::name($error::class), $error->getMessage(), self::trace($error), $attributes, $env);
        } else {
            self::add('Error', $error, '', $attributes, $env);
        }
    }

    /**
     * Runs $work, and never throws what goes wrong in it. The program's error handler doesn't see it
     * either. The program's signal handlers run after it, and what those throw is passed on.
     */
    private static function quietly(callable $work): void
    {
        $isAsync = function_exists('pcntl_async_signals') && pcntl_async_signals(false);
        set_error_handler(static fn (): bool => true);
        try {
            $work();
        } catch (\Throwable $error) {
            self::warn($error->getMessage());
        } finally {
            restore_error_handler();
        }
        if ($isAsync) {
            pcntl_async_signals(true);
            pcntl_signal_dispatch();
        }
    }

    /** A host can turn getmypid() off. Then a forked child can't be told from the job. */
    private static function process(): int
    {
        return function_exists('getmypid') ? (int) getmypid() : 0;
    }

    private static function parse(string $dsn): ?array
    {
        $url = parse_url($dsn) ?: [];
        $scheme = strtolower($url['scheme'] ?? '');
        if (!in_array($scheme, ['http', 'https'], true) || !isset($url['host'], $url['user'])) {
            return null;
        }
        $host = $url['host'] . ':' . ($url['port'] ?? ($scheme === 'https' ? 443 : 80));
        return ['scheme' => $scheme, 'host' => $host, 'key' => $url['user']];
    }

    private static function setting(string $name): ?string
    {
        // Loaders of .env files don't all fill the same one.
        $value = $_SERVER[$name] ?? $_ENV[$name] ?? getenv($name);
        return is_string($value) && trim($value) !== '' ? trim($value) : null;
    }

    /** Hoofbeat sends no alerts for development and test. Laravel and Symfony call those otherwise. */
    private static function appEnv(): string
    {
        $env = self::setting('APP_ENV') ?? 'production';
        return ['local' => 'development', 'dev' => 'development', 'testing' => 'test'][$env] ?? $env;
    }

    private static function warn(string $problem): void
    {
        if (!self::$warned && function_exists('error_log')) {
            self::$warned = true;
            error_log('Hoofbeat: ' . substr($problem, 0, 500) . ' (shown once)');
        }
    }

    /** At the end of a program, and once per request on a website. */
    private static function onShutdown(): void
    {
        self::$reserve = '';
        $last = error_get_last();
        // A warning in the shutdown function of others hides a fatal error.
        $problem = 'The program ended before the job did: the job called exit() or die(), or a fatal error stopped it';
        $isFatal = $last && ($last['type'] & self::FATAL);
        if ($isFatal) {
            // First: the reserve isn't enough for a list of objects that must grow, as for a closure.
            function_exists('ini_set') && @ini_set('memory_limit', '-1');
        }
        $jobs = array_filter(self::$running, static fn (array $one): bool => $one[1] === self::process());
        if ($isFatal) {
            // For an uncaught error, PHP puts the stack trace in the message.
            $problem = explode("\nStack trace:", $last['message'])[0];
            if (self::$settings['uncaught'] && !self::$isHandled) {
                // PHP has no trace of a fatal error. "?" is for a function that isn't known.
                $trace = "$problem in {$last['file']}:{$last['line']}\nStack trace:\n#0 {$last['file']}({$last['line']}): ?()";
                $run = array_key_last($jobs);
                [$job, , $env] = $jobs[$run ?? ''] ?? [null, null, null];
                $attributes = ['hoofbeat.uncaught' => true, 'hoofbeat.job' => $job, 'hoofbeat.run' => $run];
                self::add('Fatal error', $problem, $trace, $attributes, $env);
            }
        }
        $send = static function () use ($problem, $jobs): void {
            self::quietly(static fn () => self::sendErrors(1));
            foreach ($jobs as $run => [$job, , $env]) {
                self::ping($job, ['state' => 'fail', 'run' => $run, 'message' => $problem, 'env' => $env]);
            }
            self::flush();
            self::$isOver = true;
        };
        // Registered now, it runs after the shutdown functions of others, which may still print.
        self::canAnswerFirst() ? register_shutdown_function(static function () use ($send): void {
            fastcgi_finish_request();
            $send();
        }) : $send();
    }

    private static function onUncaught(\Throwable $error): void
    {
        self::$isHandled = true;
        // It is sent at shutdown, so what the program or PHP prints comes first.
        self::quietly(static function () use ($error): void {
            if (self::$settings['uncaught'] && !isset(self::$reported[$error])) {
                self::report($error, ['hoofbeat.uncaught' => true]);
                self::$isOver && self::flush();
            }
        });
        if (self::$previous) {
            (self::$previous)($error);
        } else {
            set_exception_handler(null);
            throw $error; // PHP prints it and ends with 255, as it would have done.
        }
    }

    private static function canAnswerFirst(): bool
    {
        return PHP_SAPI === 'fpm-fcgi' && function_exists('fastcgi_finish_request');
    }

    private static function add(string $type, mixed $message, string $trace, array $attributes, mixed $env): void
    {
        $message = self::text($message);
        $record = [
            'timeUnixNano' => sprintf('%.0f000', microtime(true) * 1e6),
            'severityNumber' => 17,
            'severityText' => 'ERROR',
            'body' => ['stringValue' => $message],
            'attributes' => self::pairs([
                'exception.type' => $type,
                'exception.message' => $message,
                'exception.stacktrace' => $trace,
            ] + $attributes),
        ];
        $resource = self::pairs([
            'service.name' => self::$settings['service'],
            'service.version' => self::$settings['release'],
            'deployment.environment.name' => $env ?? self::$settings['env'],
        ]);
        self::$waiting[] = ['resource' => ['attributes' => $resource], 'scopeLogs' => [['logRecords' => [$record]]]];
    }

    private static function pairs(array $values): array
    {
        $pairs = [];
        foreach ($values as $key => $value) {
            if ($value !== null) {
                $pairs[] = ['key' => (string) $key, 'value' => ['stringValue' => self::text($value, 100_000)]];
            }
        }
        return $pairs;
    }

    /** An error may hold a whole query or response. The server keeps this much of a message. */
    private static function text(mixed $value, int $max = 10_000): string
    {
        try {
            return substr(is_bool($value) || is_array($value) ? (string) json_encode($value) : (string) $value, 0, $max);
        } catch (\Throwable) {
            return '[unprintable]';
        }
    }

    /** After a NUL, the name of an anonymous class goes on with its file and line. */
    private static function name(string $name): string
    {
        return explode("\0", $name)[0];
    }

    /**
     * As PHP prints it, but without arguments, which can be passwords, and with the causes last.
     * PHP puts a function on the line that called it. For a job that is a line in here, where nobody
     * would look for it, so the job's function gets the line that called beat().
     */
    private static function trace(\Throwable $error): string
    {
        $text = '';
        for ($depth = 0; $error && $depth < 6; $depth++, $error = $error->getPrevious()) {
            $text .= ($depth ? "\nCaused by: " : '') . self::name($error::class) . ': ' . self::text($error->getMessage())
                . " in {$error->getFile()}:{$error->getLine()}\nStack trace:";
            $frames = array_slice($error->getTrace(), 0, 500);
            $isOurs = static fn (int $index): bool => ($frames[$index]['file'] ?? '') === __FILE__;
            $count = 0;
            foreach ($frames as $index => $frame) {
                if ($isOurs($index - 1)) {
                    continue; // This is beat().
                }
                $caller = $isOurs($index) ? $frames[$index + 1] ?? [] : $frame;
                $place = isset($caller['file']) ? "{$caller['file']}({$caller['line']})" : '[internal function]';
                $class = isset($frame['class']) ? self::name($frame['class']) . $frame['type'] : '';
                $text .= "\n#$count $place: $class" . self::name($frame['function']) . '()';
                $count++;
            }
            $text .= "\n#$count {main}";
        }
        return $text;
    }

    /** Did the server answer? What it refused isn't sent again. */
    private static function post(string $path, array $body, int $tries = 2): bool
    {
        if (!self::$target) {
            return true;
        }
        $json = json_encode($body, JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR
            | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $attempt = function_exists('curl_exec') ? self::withCurl(...) : self::withStream(...);
        $problem = '';
        for ($try = 0; $try < $tries; $try++) {
            [$status, $answer] = $attempt($path, (string) $json);
            $problem = $status ? trim("the server answered $status $answer") : $answer;
            if ($status && $status < 500) {
                break;
            }
        }
        // A redirect is never followed: it can turn a POST into a GET, which would mean "ok".
        if ($status < 200 || $status > 299 || str_contains($answer, '"warnings"')) {
            self::warn($problem);
        }
        return $status && $status < 500;
    }

    /** The status and the answer, or 0 and what went wrong. */
    private static function withCurl(string $path, string $json): array
    {
        $answer = '';
        $curl = curl_init(self::$target['scheme'] . '://' . self::$target['host'] . $path);
        curl_setopt_array($curl, [
            CURLOPT_POSTFIELDS => $json,
            CURLOPT_HTTPHEADER => [...self::headers(), 'expect:'],
            CURLOPT_TIMEOUT_MS => self::TIMEOUT * 1000,
            CURLOPT_NOSIGNAL => true,
            CURLOPT_WRITEFUNCTION => static function ($curl, string $part) use (&$answer): int {
                $answer .= $part;
                return strlen($answer) > self::MAX_ANSWER ? 0 : strlen($part); // 0 stops it.
            },
        ]);
        if (defined('CURLOPT_QUICK_EXIT')) { // PHP 8.3. Without it, curl waits for DNS after its time is up.
            curl_setopt($curl, CURLOPT_QUICK_EXIT, true);
        }
        curl_exec($curl);
        $isDone = in_array(curl_errno($curl), [CURLE_OK, CURLE_WRITE_ERROR], true);
        return $isDone ? [curl_getinfo($curl, CURLINFO_RESPONSE_CODE), $answer] : [0, curl_error($curl)];
    }

    /** The same without the curl extension. PHP's own HTTP client has no limit for a whole request. */
    private static function withStream(string $path, string $json): array
    {
        $end = microtime(true) + self::TIMEOUT;
        ['scheme' => $scheme, 'host' => $host] = self::$target;
        $context = stream_context_create(['ssl' => ['peer_name' => trim(preg_replace('/:\d+$/', '', $host), '[]')]]);
        $socket = stream_socket_client("tcp://$host", $code, $problem, self::TIMEOUT, STREAM_CLIENT_CONNECT, $context);
        if (!$socket) {
            return [0, "can't connect: $problem"];
        }
        stream_set_blocking($socket, false);
        $request = "POST $path HTTP/1.1\r\nhost: $host\r\n" . implode("\r\n", self::headers())
            . "\r\nconnection: close\r\ncontent-length: " . strlen($json) . "\r\n\r\n$json";
        $isReady = $scheme === 'http';
        $answer = '';
        while (microtime(true) < $end && !feof($socket) && strlen($answer) < self::MAX_ANSWER) {
            if (!$isReady) {
                $isReady = stream_socket_enable_crypto($socket, true, STREAM_CRYPTO_METHOD_TLS_CLIENT);
                if ($isReady === false) {
                    return [0, 'no secure connection to the server'];
                }
            } elseif ($request !== '') {
                $request = substr($request, (int) fwrite($socket, $request));
            } else {
                $answer .= fread($socket, 8192);
            }
            usleep(1000);
        }
        $isAnswer = preg_match('#^HTTP/1\.\d (\d{3}).*?\r\n\r\n(.*)#s', $answer, $found);
        return $isAnswer ? [(int) $found[1], $found[2]] : [0, 'no answer from the server'];
    }

    private static function headers(): array
    {
        return ['content-type: application/json', 'authorization: Bearer ' . self::$target['key']];
    }
}
