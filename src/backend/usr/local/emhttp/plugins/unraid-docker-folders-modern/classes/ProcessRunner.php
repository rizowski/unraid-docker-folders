<?php

/**
 * Run one command to completion, with a deadline.
 *
 * The one place that reads a child's pipes with stream_select(), so the
 * pitfalls are fixed once: both pipes are read together (reading one to its
 * end can hang while the other fills), a pipe at EOF is not watched again
 * (it stays readable and would spin the loop), and the loop sleeps whenever
 * select has nothing to wait on or fails.
 */
class ProcessRunner
{
  /**
   * @param string|string[] $cmd a shell string, or an argv array (no shell runs)
   * @param int $timeout seconds, 0 for none
   * @param bool $captureStderr false sends stderr to /dev/null
   * @param int $killGrace on timeout the process gets SIGTERM; when this is
   *            above 0 it then gets that many seconds to exit before SIGKILL.
   *            The docker CLI forwards SIGTERM to the compose plugin, but not
   *            SIGKILL, so SIGKILL is only the last resort.
   * @return array|null null when the process cannot start, otherwise
   *         ['stdout', 'stderr', 'exit_code', 'timed_out']. A timed out run
   *         has exit_code -1.
   */
  public static function run($cmd, int $timeout, bool $captureStderr = true, int $killGrace = 0): ?array
  {
    $descriptors = [
      0 => ['file', '/dev/null', 'r'],
      1 => ['pipe', 'w'],
      2 => $captureStderr ? ['pipe', 'w'] : ['file', '/dev/null', 'w'],
    ];
    $process = @proc_open($cmd, $descriptors, $pipes);
    if (!is_resource($process)) {
      return null;
    }

    foreach ($pipes as $pipe) {
      stream_set_blocking($pipe, false);
    }
    $out = ['stdout' => '', 'stderr' => ''];
    $names = [1 => 'stdout', 2 => 'stderr'];
    $exitCode = null;
    $timedOut = false;
    $deadline = time() + $timeout;

    while (true) {
      $read = array_values(array_filter($pipes, function ($p) {
        return !feof($p);
      }));
      $write = null;
      $except = null;
      if (empty($read) || @stream_select($read, $write, $except, 1) === false) {
        usleep(100000);
      } else {
        foreach ($read as $stream) {
          $chunk = fread($stream, 65536);
          if ($chunk !== false && $chunk !== '') {
            $out[$names[array_search($stream, $pipes, true)]] .= $chunk;
          }
        }
      }

      $status = proc_get_status($process);
      if (!$status['running']) {
        // proc_get_status() reports the real exit code only once, and older
        // PHP makes proc_close() return -1 after that. Keep this one.
        $exitCode = $status['exitcode'];
        foreach ($pipes as $i => $pipe) {
          $out[$names[$i]] .= (string) stream_get_contents($pipe);
        }
        break;
      }

      if ($timeout > 0 && time() >= $deadline) {
        $timedOut = true;
        proc_terminate($process, 15);
        $grace = microtime(true) + $killGrace;
        while (microtime(true) < $grace && (proc_get_status($process)['running'] ?? false)) {
          usleep(50000);
        }
        if ($killGrace > 0 && (proc_get_status($process)['running'] ?? false)) {
          proc_terminate($process, 9);
        }
        break;
      }
    }

    foreach ($pipes as $pipe) {
      fclose($pipe);
    }
    $closeCode = proc_close($process);

    return [
      'stdout' => $out['stdout'],
      'stderr' => $out['stderr'],
      'exit_code' => $timedOut ? -1 : ($exitCode ?? $closeCode),
      'timed_out' => $timedOut,
    ];
  }
}
