<?php
/**
 * Registry credentials for pulls and update checks of private images.
 *
 * The Docker daemon does not read ~/.docker/config.json. Only the docker CLI
 * does, and it sends what it finds there in an X-Registry-Auth header. A
 * client of the Engine API must do the same, or the daemon asks the registry
 * anonymously and a private image fails with 401 (issue #69).
 *
 * The lookup follows Unraid's own DockerClient::getRegistryAuth(): the
 * `auths` entry for the image's registry host, with Docker Hub stored under
 * "https://index.docker.io/v1/" as `docker login` writes it. Credential
 * helpers (credsStore / credHelpers) are not run; an image without a stored
 * `auths` entry is pulled anonymously, as before.
 *
 * The file only declares constants and functions. dfmImageRegistry() comes
 * from pullRateLimit.php, which DockerClient.php loads first.
 */

const DFM_DOCKER_CONFIG_PATH = '/root/.docker/config.json';

/** The `auths` keys `docker login` may have used for this registry host. */
function dfmRegistryAuthKeys($registry)
{
  $registry = strtolower((string) $registry);
  if ($registry === 'docker.io' || $registry === 'index.docker.io' || $registry === 'registry-1.docker.io') {
    return ['https://index.docker.io/v1/', 'index.docker.io', 'docker.io', 'registry-1.docker.io'];
  }
  return [$registry, 'https://' . $registry, 'https://' . $registry . '/'];
}

/**
 * The Docker auth config for an image, from the docker CLI config file.
 *
 * @param string $image  An image reference, e.g. ghcr.io/user/app:latest
 * @param string $configPath The docker CLI config file
 * @return array|null ['username', 'password', 'serveraddress'] or
 *                    ['identitytoken', 'serveraddress'], or null when none is stored
 */
function dfmRegistryAuthConfig($image, $configPath = DFM_DOCKER_CONFIG_PATH)
{
  if (!is_file($configPath) || !is_readable($configPath)) return null;
  $config = json_decode((string) @file_get_contents($configPath), true);
  if (!is_array($config) || !isset($config['auths']) || !is_array($config['auths'])) return null;

  $registry = dfmImageRegistry($image);
  foreach (dfmRegistryAuthKeys($registry) as $key) {
    $entry = $config['auths'][$key] ?? null;
    if (!is_array($entry)) continue;

    $serverAddress = $registry === 'docker.io' ? 'https://index.docker.io/v1/' : $registry;
    if (!empty($entry['identitytoken']) && is_string($entry['identitytoken'])) {
      return ['identitytoken' => $entry['identitytoken'], 'serveraddress' => $serverAddress];
    }
    $username = $entry['username'] ?? '';
    $password = $entry['password'] ?? '';
    if (($username === '' || $password === '') && !empty($entry['auth']) && is_string($entry['auth'])) {
      $decoded = base64_decode($entry['auth'], true);
      if ($decoded === false || strpos($decoded, ':') === false) continue;
      [$username, $password] = explode(':', $decoded, 2);
    }
    if (!is_string($username) || !is_string($password) || $username === '' || $password === '') continue;
    return ['username' => $username, 'password' => $password, 'serveraddress' => $serverAddress];
  }
  return null;
}

/**
 * The X-Registry-Auth header for an image, or null when no credentials are stored.
 * The value is base64url-encoded JSON, as the Engine API expects and the docker CLI sends.
 */
function dfmRegistryAuthHeader($image, $configPath = DFM_DOCKER_CONFIG_PATH)
{
  $auth = dfmRegistryAuthConfig($image, $configPath);
  if ($auth === null) return null;
  return 'X-Registry-Auth: ' . strtr(base64_encode(json_encode($auth, JSON_UNESCAPED_SLASHES)), '+/', '-_');
}
