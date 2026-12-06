<?php
/**
 * Generates src/updates/__tests__/php-dependents.fixture.json.
 *
 * Runs PHP's own code over fixed inputs and records what it answers:
 *   - DockerClient::parseSharedModes (template ExtraParams)
 *   - DockerClient::planSharedNamespaces (the preflight that resolves
 *     `container:<ref>` to the parent's current name)
 *   - DockerClient::dependentsByParent (who joins a parent)
 *   - orderParentsFirst (batch order)
 * The vitest suite `shared-namespaces.php-parity.spec.ts` feeds the same
 * inputs to the plugin's port and asserts the same answers.
 *
 * Regenerate only when one of those PHP functions changes. The inputs are
 * made up; no real server data is in the fixture. Run it in the throwaway
 * php:8.4-cli container, never on an Unraid box:
 *
 *   docker run --rm -v "$(pwd)":/work -w /work php:8.4-cli \
 *     php packages/unraid-api-plugin-docker-folders/scripts/dependents-oracle.php </dev/null \
 *     > packages/unraid-api-plugin-docker-folders/src/updates/__tests__/php-dependents.fixture.json
 */

$backend = __DIR__ . '/../../../src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern';
if (!is_dir($backend)) {
    fwrite(STDERR, "Cannot find the backend tree at {$backend}\n");
    exit(1);
}
require_once $backend . '/include/config.php';
require_once $backend . '/classes/DockerClient.php';
date_default_timezone_set('UTC');

// A leaf holds no PHP-array ambiguity: objects are encoded as objects.
function obj(array $a)
{
    return (object) $a;
}

function inspectOf(string $id, string $name, array $host = [], bool $running = true, array $labels = []): array
{
    return [
        'Id' => $id,
        'Name' => '/' . $name,
        'HostConfig' => $host,
        'State' => ['Running' => $running],
        'Config' => ['Labels' => $labels],
    ];
}

$P = str_repeat('p', 64);
$A = str_repeat('a', 64);
$B = str_repeat('b', 64);
$C = str_repeat('c', 64);

// ---- parseSharedModes
$parseInputs = [
    '--net=container:vpn',
    '--network container:vpn --ipc=container:db',
    '--pid=container:app.1 --cpus=2',
    '--net=host',
    '--net=container:a --net=container:b',
    '--restart=always --network=container:vpnparent-1 --pid container:x_y',
    '',
];
$parse = [];
foreach ($parseInputs as $extra) {
    $parse[] = ['extraParams' => $extra, 'modes' => obj(DockerClient::parseSharedModes($extra))];
}

// ---- planSharedNamespaces
$planCases = [];
$addPlan = function (string $name, array $inspect, array $known = [], array $labelMatches = [], array $template = []) use (&$planCases) {
    $asked = [];
    $result = DockerClient::planSharedNamespaces(
        $inspect,
        fn(string $ref) => $known[$ref] ?? null,
        function (array $labels) use (&$asked, $labelMatches) {
            $asked[] = $labels;
            return $labelMatches;
        },
        $template
    );
    $planCases[] = [
        'name' => $name,
        'inspect' => $inspect,
        'known' => obj($known),
        'labelMatches' => $labelMatches,
        'templateModes' => obj($template),
        'expected' => ['modes' => obj($result['modes']), 'error' => $result['error']],
        'labelsAsked' => array_map('obj', $asked),
    ];
};
$child = fn(array $host, array $labels = []) => ['Id' => 'cccc', 'Created' => '2026-01-01T00:00:10.123456789Z', 'Config' => ['Labels' => $labels], 'HostConfig' => $host];
// Container list `Created` is in unix seconds. The child was created at 1767225610.
$NEWER = 1767225710;
$OLDER = 1767225510;
$addPlan('no shared modes', $child(['NetworkMode' => 'bridge']));
$addPlan('parent still there by id', $child(['NetworkMode' => 'container:' . $P]), [$P => ['Id' => $P, 'Name' => '/vpn']]);
$addPlan('parent still there by name', $child(['PidMode' => 'container:vpn']), ['vpn' => ['Id' => $P, 'Name' => '/vpn']]);
$addPlan('all three fields', $child(['NetworkMode' => 'container:' . $P, 'IpcMode' => 'container:' . $P, 'PidMode' => 'container:' . $P]), [$P => ['Id' => $P, 'Name' => '/vpn']]);
$addPlan('empty ref', $child(['NetworkMode' => 'container:']));
$addPlan('ref resolves to the child itself', $child(['NetworkMode' => 'container:self']), ['self' => ['Id' => 'cccc', 'Name' => '/me']]);
$addPlan('stale id, template names the parent', $child(['NetworkMode' => 'container:' . $A]), ['vpn' => ['Id' => $P, 'Name' => '/vpn']], [], ['NetworkMode' => 'vpn']);
$addPlan('stale id, template parent is gone too', $child(['NetworkMode' => 'container:' . $A]), [], [], ['NetworkMode' => 'vpn']);
$labels = ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'vpn:service_started:true'];
$stale = ['NetworkMode' => 'container:' . $A];
$addPlan('stale id, compose depends_on finds one', $child($stale, $labels), [], [['id' => $P, 'name' => 'stack-vpn-1', 'created' => $NEWER]]);
$addPlan('stale id, compose finds two', $child($stale, $labels), [], [['id' => $P, 'name' => 'a', 'created' => $NEWER], ['id' => $B, 'name' => 'b', 'created' => $NEWER]]);
$addPlan('stale id, compose finds only itself', $child($stale, $labels), [], [['id' => 'cccc', 'name' => 'me', 'created' => $NEWER]]);
$addPlan('stale id, the one match is older than the child', $child($stale, $labels), [], [['id' => $P, 'name' => 'stack-vpn-1', 'created' => $OLDER]]);
$addPlan('stale id, child has no Created', ['Id' => 'cccc', 'Config' => ['Labels' => $labels], 'HostConfig' => $stale], [], [['id' => $P, 'name' => 'stack-vpn-1', 'created' => $NEWER]]);
// service:p with an explicit depends_on on p too: Compose writes restart false, the parent is still p.
$addPlan('stale id, service:p with explicit depends_on resolves', $child($stale, ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'vpn:service_healthy:false']), [], [['id' => $P, 'name' => 'stack-vpn-1', 'created' => $NEWER]]);
// network_mode: container:<external> with depends_on db: db was created before the child.
$addPlan('stale id, external parent, depends_on db older than child', $child($stale, ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'db:service_started:false']), [], [['id' => $P, 'name' => 'stack-db-1', 'created' => $OLDER]]);
$addPlan('stale id, external parent, depends_on db restart true, older', $child($stale, ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'db:service_started:true']), [], [['id' => $P, 'name' => 'stack-db-1', 'created' => $OLDER]]);
$addPlan('stale id, two newer candidates in two services', $child($stale, ['com.docker.compose.project' => 'stack', 'com.docker.compose.depends_on' => 'vpn:service_started:true,db:service_healthy:false']), [], [['id' => $P, 'name' => 'x', 'created' => $NEWER]]);
$addPlan('stale id, no labels, no template', $child(['IpcMode' => 'container:' . $A]));
$addPlan('one field fine, another stale', $child(['NetworkMode' => 'container:' . $P, 'PidMode' => 'container:' . $A]), [$P => ['Id' => $P, 'Name' => '/vpn']]);
$addPlan('parent inspect without a name', $child(['NetworkMode' => 'container:' . $P]), [$P => ['Id' => $P, 'Name' => '']]);

// ---- dependentsByParent
$depCases = [];
$addDep = function (string $name, array $parents, array $inspects) use (&$depCases) {
    $depCases[] = [
        'name' => $name,
        'parents' => $parents,
        'inspects' => $inspects,
        'expected' => obj(DockerClient::dependentsByParent($parents, $inspects)),
    ];
};
$addDep('by id, by name, ipc, unrelated', [['id' => $P, 'name' => 'parent']], [
    inspectOf($P, 'parent'),
    inspectOf($A, 'by-id', ['NetworkMode' => 'container:' . $P]),
    inspectOf($B, 'by-name', ['NetworkMode' => 'bridge', 'PidMode' => 'container:parent']),
    inspectOf('cc', 'ipc', ['IpcMode' => 'container:parent']),
    inspectOf('dd', 'other', ['NetworkMode' => 'container:someone-else']),
    inspectOf('ee', 'plain', ['NetworkMode' => 'bridge']),
]);
$addDep('running and stopped', [['id' => $P, 'name' => 'parent']], [
    inspectOf($A, 'up', ['NetworkMode' => 'container:parent']),
    inspectOf($B, 'down', ['NetworkMode' => 'container:parent'], false),
]);
$addDep('two parents, child of each, one joins both', [['id' => $P, 'name' => 'p1'], ['id' => $A, 'name' => 'p2']], [
    inspectOf($P, 'p1'),
    inspectOf($A, 'p2'),
    inspectOf($B, 'c1', ['NetworkMode' => 'container:p1']),
    inspectOf($C, 'c2', ['NetworkMode' => 'container:p1', 'PidMode' => 'container:p2']),
]);
$addDep('a parent that joins another parent', [['id' => $P, 'name' => 'p1'], ['id' => $A, 'name' => 'p2']], [
    inspectOf($P, 'p1'),
    inspectOf($A, 'p2', ['NetworkMode' => 'container:p1']),
]);
$addDep('nothing joins', [['id' => $P, 'name' => 'parent']], [inspectOf($A, 'plain')]);

// ---- orderParentsFirst
$fakeFinder = function (array $inspects) {
    return new class($inspects) {
        public function __construct(private array $inspects)
        {
        }
        public function findDependents(array $parents): array
        {
            return DockerClient::dependentsByParent($parents, $this->inspects);
        }
    };
};
$orderCases = [];
$addOrder = function (string $name, array $targets, array $inspects) use (&$orderCases, $fakeFinder) {
    $ordered = orderParentsFirst($fakeFinder($inspects), $targets);
    $orderCases[] = [
        'name' => $name,
        'targets' => $targets,
        'inspects' => $inspects,
        'expected' => array_column($ordered, 'name'),
    ];
};
$allInspects = [
    inspectOf($P, 'parent'),
    inspectOf($A, 'child', ['NetworkMode' => 'container:' . $P]),
    inspectOf($B, 'other'),
    inspectOf($C, 'grandchild', ['PidMode' => 'container:child']),
];
$addOrder('child listed before its parent', [['id' => $A, 'name' => 'child'], ['id' => $P, 'name' => 'parent'], ['id' => $B, 'name' => 'other']], $allInspects);
$addOrder('parent already first', [['id' => $P, 'name' => 'parent'], ['id' => $A, 'name' => 'child']], $allInspects);
$addOrder('chain of three, reversed', [['id' => $C, 'name' => 'grandchild'], ['id' => $A, 'name' => 'child'], ['id' => $P, 'name' => 'parent']], $allInspects);
$addOrder('unrelated keep their order', [['id' => $B, 'name' => 'other'], ['id' => $P, 'name' => 'parent']], $allInspects);
$addOrder('one target', [['id' => $A, 'name' => 'child']], $allInspects);

echo json_encode([
    'parseSharedModes' => $parse,
    'plan' => $planCases,
    'dependentsByParent' => $depCases,
    'orderParentsFirst' => $orderCases,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
