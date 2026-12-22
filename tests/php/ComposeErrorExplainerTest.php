<?php

declare(strict_types=1);

require_once __DIR__ . '/../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/classes/ComposeErrorExplainer.php';

error_reporting(E_ALL);
ini_set('display_errors', '1');

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;

/**
 * Plain-words explanations for compose failures. The plugin's compose-errors.spec.ts
 * reads the same fixture, so the two backends cannot drift apart.
 */
final class ComposeErrorExplainerTest extends TestCase
{
    private const FIXTURE = __DIR__ . '/../fixtures/compose-errors/patterns.json';

    private static function fixture(): array
    {
        return json_decode((string) file_get_contents(self::FIXTURE), true, 512, JSON_THROW_ON_ERROR);
    }

    public static function cases(): array
    {
        $out = [];
        foreach (self::fixture()['cases'] as $case) {
            $out[$case['name']] = [$case['text'], $case['expect']];
        }
        return $out;
    }

    public static function envCases(): array
    {
        $out = [];
        foreach (self::fixture()['envCases'] as $case) {
            $out[$case['name']] = [$case['composeFile'], $case['environment'], $case['expect']];
        }
        return $out;
    }

    #[Test]
    public function theTablesMatchTheSharedFixture(): void
    {
        $fixture = self::fixture();

        $this->assertEquals($fixture['codes'], ComposeErrorExplainer::CODES);
        $this->assertEquals($fixture['patterns'], ComposeErrorExplainer::PATTERNS);
        $this->assertEquals($fixture['serviceRegexes'], ComposeErrorExplainer::SERVICE_REGEXES);
    }

    #[Test]
    #[DataProvider('cases')]
    public function itExplainsKnownFailures(string $text, ?array $expect): void
    {
        $got = ComposeErrorExplainer::explain($text);

        if ($expect === null) {
            $this->assertNull($got);
            return;
        }
        $this->assertSame($expect['code'], $got['code']);
        $this->assertSame($expect['subject'], $got['subject']);
        $this->assertSame($expect['service'], $got['service']);
        $this->assertSame(ComposeErrorExplainer::CODES[$expect['code']]['summary'], $got['summary']);
        $this->assertSame(ComposeErrorExplainer::CODES[$expect['code']]['hint'], $got['hint']);
    }

    #[Test]
    #[DataProvider('envCases')]
    public function itNamesVariablesThatTheEnvironmentAlreadySets(string $compose, array $environment, array $expect): void
    {
        $got = ComposeErrorExplainer::variablesSetIn($compose, fn ($name) => in_array($name, $environment, true));

        $this->assertSame($expect, $got);
    }

    #[Test]
    public function aPortFailureListsTheVariablesOfTheComposeFileThatAreSet(): void
    {
        $file = tempnam(sys_get_temp_dir(), 'dfm-compose');
        file_put_contents($file, "services:\n  a:\n    ports:\n      - \"\${PORT}:80\"\n");
        try {
            $got = ComposeErrorExplainer::explain('no port specified: 192.0.2.1:/x:/x<empty>', $file, fn ($n) => $n === 'PORT');
            $other = ComposeErrorExplainer::explain('Bind for 0.0.0.0:80 failed: port is already allocated', $file, fn ($n) => true);
        } finally {
            unlink($file);
        }

        $this->assertSame(['PORT'], $got['env_vars']);
        $this->assertSame([], $other['env_vars']);
    }
}
