<?php

declare(strict_types=1);

ini_set('display_errors', 'stderr');
function same(mixed $expected, mixed $actual, string $about): void
{
    if ($expected !== $actual) {
        throw new Exception("$about\nExpected: " . var_export($expected, true) . "\nActual: " . var_export($actual, true));
    }
}

function check(bool $isTrue, string $about): void
{
    same(true, $isTrue, $about);
}

/** Runs a program of its own, and returns its exit code, output and errors. */
function run(array $command, array $env = [], ?string $folder = null): array
{
    $files = [tmpfile(), tmpfile()];
    // Xdebug adds the memory in use to PHP's error messages, and that differs each time.
    $env += ['XDEBUG_MODE' => 'off'];
    $process = proc_open($command, [1 => $files[0], 2 => $files[1]], $pipes, $folder, $env + getenv());
    $code = proc_close($process);
    return [$code, ...array_map(static function ($file): string {
        rewind($file);
        return stream_get_contents($file);
    }, $files)];
}

/** Starts a program and waits until $ready returns something. The program ends with this one. */
function start(array $command, array $env, string $folder, string $log, callable $ready): mixed
{
    $output = [1 => ['file', $log, 'a'], 2 => ['file', $log, 'a']];
    $process = proc_open($command, $output, $pipes, $folder, $env + getenv());
    register_shutdown_function(static function () use ($process): void {
        proc_terminate($process);
        proc_close($process);
    });
    return eventually($ready, "It didn't start: " . implode(' ', $command));
}

function eventually(callable $ready, string $problem): mixed
{
    for ($end = microtime(true) + 15; microtime(true) < $end; usleep(50_000)) {
        if ($found = $ready()) {
            return $found;
        }
    }
    throw new Exception($problem);
}

function folder(): string
{
    $folder = sys_get_temp_dir() . '/hoofbeat-' . bin2hex(random_bytes(6));
    mkdir($folder);
    register_shutdown_function(static function () use ($folder): void {
        $all = new RecursiveDirectoryIterator($folder, FilesystemIterator::SKIP_DOTS);
        foreach (new RecursiveIteratorIterator($all, RecursiveIteratorIterator::CHILD_FIRST) as $file) {
            $file->isDir() ? rmdir((string) $file) : unlink((string) $file);
        }
        rmdir($folder);
    });
    return $folder;
}
