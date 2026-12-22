<?php
/**
 * Plain-words explanations for known docker compose failures.
 *
 * The tables below must stay identical to the plugin's compose-errors.ts and
 * to tests/fixtures/compose-errors/patterns.json. Both test suites compare
 * against that file and run its cases. Change all three together.
 *
 * @package UnraidDockerModern
 */

class ComposeErrorExplainer
{
  /** Longest compose file read when listing its variables. */
  const MAX_FILE_BYTES = 1048576;

  const CODES = [
    'invalid_port' => [
      'summary' => 'A port in the compose file is not valid.',
      'hint' => 'A ports entry resolved to something that is not a port number. If it uses a ${VAR}, that variable may hold an unexpected value: compose reads the environment it runs in before the stack\'s env file. Write the port out in the compose file or rename the variable.',
      'env_vars' => true,
    ],
    'invalid_interpolation' => [
      'summary' => 'A ${VAR} in the compose file is written in a form compose cannot read.',
      'hint' => 'Check the ${...} syntax near the named setting. To write a literal dollar sign, use $$.',
      'env_vars' => true,
    ],
    'port_in_use' => [
      'summary' => 'A port is already in use on this server.',
      'hint' => 'Another container or service uses the same host port. Choose a different host port in the ports entry, or stop the other one.',
      'env_vars' => false,
    ],
    'build_failed' => [
      'summary' => 'An image that the stack builds itself failed to build.',
      'hint' => 'Read the build output in the log. The error is usually in the Dockerfile or in a file that it copies.',
      'env_vars' => false,
    ],
    'command_not_found' => [
      'summary' => 'A container could not start because its command does not exist inside the image.',
      'hint' => 'Check the entrypoint and command entries in the compose file. The path is inside the image, not on this server.',
      'env_vars' => false,
    ],
    'image_access_denied' => [
      'summary' => 'Docker could not pull an image: access was denied or the repository does not exist.',
      'hint' => 'Check the image name for typos. For a private image, log in to its registry first. For an image you build yourself, build it instead of pulling it.',
      'env_vars' => false,
    ],
    'image_not_found' => [
      'summary' => 'The image tag was not found in the registry.',
      'hint' => 'Check the tag in the image entry. The tag may be misspelled or may have been removed.',
      'env_vars' => false,
    ],
    'missing_file' => [
      'summary' => 'A file or folder that the stack needs does not exist.',
      'hint' => 'Check the env_file and bind mount paths in the compose file, and that each path exists on this server.',
      'env_vars' => false,
    ],
    'network_not_found' => [
      'summary' => 'A network that the stack uses does not exist.',
      'hint' => 'The file marks it as external. Create the network first, or remove the external setting so compose creates it.',
      'env_vars' => false,
    ],
    'yaml_syntax' => [
      'summary' => 'The compose file is not valid YAML.',
      'hint' => 'Check the indentation and punctuation near the named line. YAML does not allow tabs for indentation.',
      'env_vars' => false,
    ],
  ];

  /**
   * First match wins. Named group `subject` is the value to show.
   *
   * The image patterns skip a text where a build follows: compose tries to pull
   * an image it is about to build, and that failed pull is harmless.
   */
  const PATTERNS = [
    ['code' => 'build_failed', 'regex' => 'failed to solve:'],
    ['code' => 'command_not_found', 'regex' => 'OCI runtime create failed[^\\n]*exec: (?<subject>"[^"]*"): (?:stat \\S+: no such file or directory|executable file not found)'],
    ['code' => 'invalid_port', 'regex' => 'no port specified:\\s*(?<subject>[^\\s<]+)'],
    ['code' => 'invalid_port', 'regex' => 'invalid (?:container|host)?port:?\\s*(?<subject>"[^"]*"|\\S+)?'],
    ['code' => 'yaml_syntax', 'regex' => 'yaml: (?<subject>line \\d+)'],
    ['code' => 'invalid_interpolation', 'regex' => 'invalid interpolation format(?: for (?<subject>[^:\\s]+))?'],
    ['code' => 'port_in_use', 'regex' => 'Bind for (?<subject>\\S+) failed: port is already allocated'],
    ['code' => 'port_in_use', 'regex' => 'listen \\w+ (?<subject>\\S+): bind: address already in use'],
    ['code' => 'port_in_use', 'regex' => 'port is already allocated|address already in use'],
    ['code' => 'image_access_denied', 'regex' => 'pull access denied for (?<subject>[^,\\s]+)(?![\\s\\S]*\\bBuilding\\b)'],
    ['code' => 'image_not_found', 'regex' => 'manifest for (?<subject>\\S+) not found(?![\\s\\S]*\\bBuilding\\b)'],
    ['code' => 'image_not_found', 'regex' => 'manifest unknown(?![\\s\\S]*\\bBuilding\\b)'],
    ['code' => 'network_not_found', 'regex' => 'network (?<subject>\\S+) declared as external, but could not be found'],
    ['code' => 'network_not_found', 'regex' => 'network (?<subject>\\S+) not found'],
    ['code' => 'missing_file', 'regex' => 'env file (?<subject>\\S+) not found'],
    ['code' => 'missing_file', 'regex' => '(?:stat|open|lstat) (?<subject>\\S+): no such file or directory'],
    ['code' => 'missing_file', 'regex' => 'no such file or directory'],
  ];

  const SERVICE_REGEXES = [
    'services\\.(?<service>[A-Za-z0-9_-]+)',
    'service ["\'](?<service>[A-Za-z0-9._-]+)["\']',
  ];

  /**
   * Explain a compose or Docker failure.
   *
   * @param string        $text        The failure text, as compose printed it.
   * @param string|null   $composeFile Path of the stack's compose file, to list its variables.
   * @param callable|null $getEnv      fn(string $name): bool, true when the variable is set. Defaults to getenv().
   * @return array|null {code, summary, hint, subject, service, env_vars} or null when nothing matches.
   */
  public static function explain($text, $composeFile = null, $getEnv = null)
  {
    $text = (string) $text;
    if (trim($text) === '') {
      return null;
    }

    foreach (self::PATTERNS as $pattern) {
      if (!preg_match('~' . $pattern['regex'] . '~i', $text, $m)) {
        continue;
      }

      $code = $pattern['code'];
      $info = self::CODES[$code];
      $envVars = [];
      if ($info['env_vars'] && $composeFile) {
        $envVars = self::variablesSetInEnvironment($composeFile, $getEnv);
      }

      return [
        'code' => $code,
        'summary' => $info['summary'],
        'hint' => $info['hint'],
        'subject' => self::clean($m['subject'] ?? ''),
        'service' => self::serviceIn($text),
        'env_vars' => $envVars,
      ];
    }

    return null;
  }

  /** Trim whitespace and quotes. An empty value becomes null. */
  private static function clean($value)
  {
    $value = trim((string) $value, " \t\r\n'\"");
    return $value === '' ? null : $value;
  }

  private static function serviceIn($text)
  {
    foreach (self::SERVICE_REGEXES as $regex) {
      if (preg_match('~' . $regex . '~i', $text, $m)) {
        return self::clean($m['service'] ?? '');
      }
    }
    return null;
  }

  /**
   * Names of the ${VAR}s the compose file uses that are set in the environment
   * compose runs with. Names only: a value could be a secret.
   */
  public static function variablesSetInEnvironment($composeFile, $getEnv = null)
  {
    if (!is_string($composeFile) || !is_file($composeFile) || !is_readable($composeFile)) {
      return [];
    }
    $content = @file_get_contents($composeFile, false, null, 0, self::MAX_FILE_BYTES);
    if ($content === false) {
      return [];
    }

    return self::variablesSetIn($content, $getEnv);
  }

  public static function variablesSetIn($content, $getEnv = null)
  {
    $getEnv = $getEnv ?: function ($name) {
      // local_only: under php-fpm, plain getenv() also answers from the
      // FastCGI request (SERVER_PORT, HTTP_HOST...), which compose never sees.
      return getenv($name, true) !== false;
    };

    // "$$" is a literal dollar sign, not a variable.
    preg_match_all('/(?<!\$)\$\{?([A-Za-z_][A-Za-z0-9_]*)/', $content, $found);
    $set = [];
    foreach (array_unique($found[1]) as $name) {
      if ($getEnv($name)) {
        $set[] = $name;
      }
    }
    sort($set);

    return $set;
  }
}
