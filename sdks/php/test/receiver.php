<?php

// A real HTTP server that can misbehave. It writes each request to a file, as a line of JSON.
// Usage: php receiver.php <folder>. The folder's file "answer" says how to answer.

declare(strict_types=1);

$folder = $argv[1];
$server = stream_socket_server('tcp://127.0.0.1:0');
file_put_contents("$folder/port.new", explode(':', stream_socket_get_name($server, false))[1]);
rename("$folder/port.new", "$folder/port");
$write = static function ($socket, string $text): bool {
    return @fwrite($socket, $text) !== false;
};
$open = [];
while (true) {
    if (!$socket = @stream_socket_accept($server, 60)) {
        exit;
    }
    [$method, $path] = explode(' ', (string) fgets($socket)) + [1 => ''];
    $length = 0;
    while (($line = trim((string) fgets($socket))) !== '') {
        if (stripos($line, 'content-length:') === 0) {
            $length = (int) substr($line, 15);
        }
    }
    $body = json_decode((string) stream_get_contents($socket, $length));
    $answer = file_get_contents("$folder/answer");
    file_put_contents("$folder/requests", json_encode([$path, $body, microtime(true)]) . "\n", FILE_APPEND);
    if ($answer === 'late') {
        usleep(1_500_000);
        $answer = '202';
    }
    if (is_numeric($answer)) {
        fwrite($socket, "HTTP/1.1 $answer X\r\nlocation: /moved\r\ncontent-length: 2\r\n\r\n{}");
    } elseif ($answer === 'rubbish') {
        fwrite($socket, "\xFF\x00 not HTTP\r\n\r\n");
    } elseif ($answer === 'silence') {
        $open[] = $socket; // Kept open.
    } elseif ($answer === 'one byte at a time') {
        while ($write($socket, 'H')) {
            usleep(200_000);
        }
    } elseif ($answer === 'a slow body') {
        $write($socket, "HTTP/1.1 202 X\r\ncontent-length: 1000\r\n\r\n");
        while ($write($socket, 'a')) {
            usleep(200_000);
        }
    } elseif ($answer === 'no end') {
        $write($socket, "HTTP/1.1 202 X\r\n\r\n");
        while ($write($socket, str_repeat('a', 100_000))) {
        }
    }
    unset($socket); // Closed without an answer.
}
