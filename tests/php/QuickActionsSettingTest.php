<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/quickActions.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\TestCase;
use PHPUnit\Framework\Attributes\Test;

/**
 * The quick_actions setting. settings.php ends in exit() and needs a session,
 * so its part is checked in the source. The plugin's settings service reads
 * the same fixture.
 */
final class QuickActionsSettingTest extends TestCase
{
    private const PLUGIN_DIR = __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern';

    private static function fixture(): array
    {
        return json_decode(file_get_contents(__DIR__ . '/../fixtures/quick-actions.json'), true, 8, JSON_THROW_ON_ERROR);
    }

    #[Test]
    public function acceptsTheStoredFormat(): void
    {
        foreach (self::fixture()['valid'] as $value) {
            $this->assertTrue(dfmIsValidQuickActions($value), var_export($value, true));
        }
    }

    #[Test]
    public function rejectsAnythingElse(): void
    {
        foreach ([...self::fixture()['invalid'], null, 0, true, [], ['favorites:edit']] as $value) {
            $this->assertFalse(dfmIsValidQuickActions($value), var_export($value, true));
        }
    }

    #[Test]
    public function settingsEndpointAllowsTheKeyAndCallsTheValidator(): void
    {
        $source = file_get_contents(self::PLUGIN_DIR . '/api/settings.php');
        $this->assertStringContainsString("/include/quickActions.php'", $source);
        $this->assertMatchesRegularExpression("/allowedKeys = \[[^\]]*'quick_actions',/", $source);
        $this->assertStringContainsString("\$key === 'quick_actions' && !dfmIsValidQuickActions(\$value)", $source);
    }
}
