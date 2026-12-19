<?php

// A fake Docker daemon on a unix socket, for tests that need a real HTTP
// round trip (client timeouts cannot be faked in-process).
//
// Usage: php fake-docker-socket.php <socket> <rules.json> <log>
// A rule is {method, match, status, delay?, body?, times?}. The first rule
// whose method matches, whose `match` is a substring of the path and that has
// tries left answers. `delay` is seconds of silence before the answer.
// Each request is appended to <log> as "METHOD path".

[, $socket, $rulesFile, $log] = $argv;
$rules = json_decode(file_get_contents($rulesFile), true);
$server = stream_socket_server("unix://{$socket}", $errno, $errstr);
if (!$server) {
    fwrite(STDERR, "listen failed: {$errstr}\n");
    exit(1);
}

while (($conn = @stream_socket_accept($server, 3600)) !== false) {
    $head = '';
    while (strpos($head, "\r\n\r\n") === false) {
        $chunk = fread($conn, 8192);
        if ($chunk === '' || $chunk === false) {
            break;
        }
        $head .= $chunk;
    }
    [$method, $target] = explode(' ', strtok($head, "\r\n"));
    $path = preg_replace('#^/v[0-9.]+#', '', $target);
    file_put_contents($log, "{$method} {$path}\n", FILE_APPEND);

    $status = 404;
    $body = '{"message":"no such container"}';
    foreach ($rules as &$rule) {
        if ($rule['method'] === $method && strpos($path, $rule['match']) !== false
            && ($rule['times'] ?? 1) !== 0) {
            if (isset($rule['times'])) {
                $rule['times']--;
            }
            if (!empty($rule['delay'])) {
                usleep((int) ($rule['delay'] * 1000000));
            }
            $status = $rule['status'];
            $body = $rule['body'] ?? '';
            break;
        }
    }
    unset($rule);
    @fwrite($conn, "HTTP/1.1 {$status} X\r\nContent-Type: application/json\r\nContent-Length: " . strlen($body) . "\r\nConnection: close\r\n\r\n{$body}");
    fclose($conn);
}
