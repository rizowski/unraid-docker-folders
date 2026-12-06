<?php
/**
 * Environment overrides for the end-to-end test suite.
 *
 * Every default is the production value. The overrides exist so the suite can
 * point the plugin at a scratch directory, a test registry and a fast clock.
 * They are read from the process environment only, never from a request.
 *
 * The file only declares functions and requires nothing.
 */

/** Define a constant unless something (a test, an earlier include) already did. */
function dfmDefineOnce($name, $value)
{
  if (!defined($name)) {
    define($name, $value);
  }
}

/**
 * Prefix for every plugin path, from DFM_ROOT. Empty by default. Only an
 * absolute path without ".." segments counts; anything else is ignored, so a
 * typo cannot send the plugin's writes somewhere unexpected.
 */
function dfmRootPrefix()
{
  $root = getenv('DFM_ROOT');
  if (!is_string($root) || $root === '' || $root[0] !== '/') return '';
  if (in_array('..', explode('/', $root), true)) return '';
  return rtrim($root, '/');
}

/** Multiplier for retry and poll waits, from DFM_RETRY_SCALE. 1 by default. */
function dfmRetryScale()
{
  $scale = getenv('DFM_RETRY_SCALE');
  if (!is_string($scale) || !is_numeric($scale) || (float) $scale < 0) return 1.0;
  return (float) $scale;
}

/** Microseconds a wait of $ms milliseconds takes under DFM_RETRY_SCALE. */
function dfmScaledSleepMicros($ms)
{
  return (int) round(max(0, $ms) * 1000 * dfmRetryScale());
}

/** The one place a retry or poll wait sleeps. */
function dfmSleepMs($ms)
{
  $micros = dfmScaledSleepMicros($ms);
  if ($micros > 0) usleep($micros);
}

/**
 * Base URL of the registry that update checks and pulls talk to, from
 * DFM_REGISTRY_BASE. The plugin asks the Docker daemon, which resolves the
 * registry from the image name, so no PHP code builds a registry URL itself.
 * The value is exposed for the test driver and its stub registry.
 */
function dfmRegistryBase()
{
  $base = getenv('DFM_REGISTRY_BASE');
  return is_string($base) && $base !== '' ? rtrim($base, '/') : 'https://registry-1.docker.io';
}
