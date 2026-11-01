import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    parsePep508,
    parseDocument,
    buildSnapshot,
    hasVersionUpdates,
    findDepAtPosition,
    depsOnLine,
} from '../parser';

test('parsePep508: basic == pin', () => {
    const r = parsePep508('faker==40.11.1');
    assert.deepEqual(r, {
        packageName: 'faker',
        packageWithExtras: 'faker',
        specifier: '==40.11.1',
        versionSpec: '==',
        currentVersion: '40.11.1',
    });
});

test('parsePep508: extras', () => {
    const r = parsePep508('fastapi[standard]==0.136.1');
    assert.deepEqual(r, {
        packageName: 'fastapi',
        packageWithExtras: 'fastapi[standard]',
        specifier: '==0.136.1',
        versionSpec: '==',
        currentVersion: '0.136.1',
    });
});

test('parsePep508: range specifier', () => {
    const r = parsePep508('email-validator>=2.3.0');
    assert.deepEqual(r, {
        packageName: 'email-validator',
        packageWithExtras: 'email-validator',
        specifier: '>=2.3.0',
        versionSpec: '>=',
        currentVersion: '2.3.0',
    });
});

test('parsePep508: bare package without version', () => {
    const r = parsePep508('requests');
    assert.deepEqual(r, {
        packageName: 'requests',
        packageWithExtras: 'requests',
        specifier: '',
        versionSpec: '',
        currentVersion: '',
    });
});

test('parsePep508: rejects invalid input', () => {
    assert.equal(parsePep508('!!!nonsense'), null);
    assert.equal(parsePep508(''), null);
});

const SAMPLE_INLINE = `[dependency-groups]
dev = ['faker==40.11.1', 'pytest==9.0.2']

[project]
dependencies = ['cryptography==47.0.0', 'email-validator>=2.3.0', 'fastapi[standard]==0.136.1', 'pymongo==4.17.0', 'httpx>=0.28.1']
description = 'Sample project used by the parser tests'
name = 'sample-service'
readme = 'README.md'
requires-python = '>=3.14'
version = '0.2.6'
`;

test('parseDocument: handles single-quoted inline arrays (regression)', () => {
    const parsed = parseDocument(SAMPLE_INLINE);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.projectVersion, '0.2.6');

    const names = parsed.deps.map(d => d.packageName).sort();
    assert.deepEqual(names, [
        'cryptography',
        'email-validator',
        'faker',
        'fastapi',
        'httpx',
        'pymongo',
        'pytest',
    ]);
});

test('parseDocument: assigns correct sections', () => {
    const parsed = parseDocument(SAMPLE_INLINE);

    const bySection = new Map<string, string[]>();
    for (const dep of parsed.deps) {
        const list = bySection.get(dep.section) ?? [];
        list.push(dep.packageName);
        bySection.set(dep.section, list);
    }

    assert.deepEqual(bySection.get('dependency-groups.dev')?.sort(), ['faker', 'pytest']);
    assert.deepEqual(
        bySection.get('project.dependencies')?.sort(),
        ['cryptography', 'email-validator', 'fastapi', 'httpx', 'pymongo']
    );
});

test('parseDocument: locates each dep on the right line and column', () => {
    const parsed = parseDocument(SAMPLE_INLINE);
    const lines = SAMPLE_INLINE.split('\n');

    for (const dep of parsed.deps) {
        const line = lines[dep.line];
        const slice = line.slice(dep.contentStart, dep.contentEnd);
        assert.equal(slice, dep.raw, `expected '${dep.raw}' at line ${dep.line}, got '${slice}'`);
        // Quote chars surround the content
        assert.match(line[dep.contentStart - 1], /['"]/);
        assert.match(line[dep.contentEnd], /['"]/);
    }
});

test('parseDocument: handles multi-line arrays with double quotes', () => {
    const text = `[project]
name = "demo"
version = "1.2.3"
dependencies = [
    "requests==2.31.0",
    "httpx>=0.28.1",
]

[project.optional-dependencies]
test = ["pytest==8.0.0"]
`;
    const parsed = parseDocument(text);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.projectVersion, '1.2.3');

    const requests = parsed.deps.find(d => d.packageName === 'requests');
    assert.ok(requests, 'requests missing');
    assert.equal(requests!.line, 4);
    assert.equal(requests!.section, 'project.dependencies');
    assert.equal(requests!.currentVersion, '2.31.0');

    const pytest = parsed.deps.find(d => d.packageName === 'pytest');
    assert.ok(pytest, 'pytest missing');
    assert.equal(pytest!.section, 'project.optional-dependencies.test');
});

test('parseDocument: handles mixed quote styles in same file', () => {
    const text = `[project]
dependencies = ['a==1.0', "b==2.0"]
`;
    const parsed = parseDocument(text);
    assert.equal(parsed.deps.length, 2);
    const lines = text.split('\n');
    const a = parsed.deps.find(d => d.packageName === 'a')!;
    const b = parsed.deps.find(d => d.packageName === 'b')!;
    assert.equal(lines[a.line][a.contentStart - 1], "'");
    assert.equal(lines[b.line][b.contentStart - 1], '"');
    assert.equal(lines[a.line].slice(a.contentStart, a.contentEnd), 'a==1.0');
    assert.equal(lines[b.line].slice(b.contentStart, b.contentEnd), 'b==2.0');
});

test('parseDocument: distinguishes duplicate strings across lines', () => {
    const text = `[dependency-groups]
dev = ["pytest==9.0.2"]
ci = ["pytest==9.0.2"]
`;
    const parsed = parseDocument(text);
    const pytestDeps = parsed.deps.filter(d => d.packageName === 'pytest');
    assert.equal(pytestDeps.length, 2);
    assert.notEqual(pytestDeps[0].line, pytestDeps[1].line);
    const sections = pytestDeps.map(d => d.section).sort();
    assert.deepEqual(sections, ['dependency-groups.ci', 'dependency-groups.dev']);
});

test('parseDocument: returns error on invalid TOML', () => {
    const parsed = parseDocument('not = valid = toml = at = all');
    assert.ok(parsed.error);
    assert.equal(parsed.deps.length, 0);
});

test('parseDocument: ignores non-string array entries', () => {
    const text = `[project]
dependencies = ["good==1.0"]
[other]
mixed = [1, 2, 3]
`;
    const parsed = parseDocument(text);
    assert.equal(parsed.deps.length, 1);
    assert.equal(parsed.deps[0].packageName, 'good');
});

test('findDepAtPosition: returns dep when cursor is inside content', () => {
    const parsed = parseDocument(SAMPLE_INLINE);
    const lines = SAMPLE_INLINE.split('\n');
    // The faker dep on line 1
    const fakerLine = lines.findIndex(l => l.includes('faker'));
    const fakerCol = lines[fakerLine].indexOf('faker') + 2;
    const dep = findDepAtPosition(parsed, fakerLine, fakerCol);
    assert.ok(dep);
    assert.equal(dep!.packageName, 'faker');
});

test('findDepAtPosition: returns null when cursor is outside any dep', () => {
    const parsed = parseDocument(SAMPLE_INLINE);
    const dep = findDepAtPosition(parsed, 0, 0);
    assert.equal(dep, null);
});

test('depsOnLine: returns all deps on a single inline line', () => {
    const parsed = parseDocument(SAMPLE_INLINE);
    const projectDepsLine = SAMPLE_INLINE.split('\n').findIndex(l => l.startsWith('dependencies = ['));
    const onLine = depsOnLine(parsed, projectDepsLine);
    assert.equal(onLine.length, 5);
});

test('buildSnapshot: maps section:package to spec+version', () => {
    const parsed = parseDocument(SAMPLE_INLINE);
    const snap = buildSnapshot(parsed);
    assert.equal(snap.projectVersion, '0.2.6');
    assert.equal(snap.dependencyVersions.get('project.dependencies:fastapi'), '==0.136.1');
    assert.equal(snap.dependencyVersions.get('project.dependencies:email-validator'), '>=2.3.0');
    assert.equal(snap.dependencyVersions.get('dependency-groups.dev:pytest'), '==9.0.2');
});

test('buildSnapshot: skips deps without a pinned version', () => {
    const parsed = parseDocument(`[project]
dependencies = ["unpinned"]
`);
    const snap = buildSnapshot(parsed);
    assert.equal(snap.dependencyVersions.size, 0);
});

test('hasVersionUpdates: detects dep version change', () => {
    const before = buildSnapshot(parseDocument(`[project]
version = "1.0.0"
dependencies = ["x==1.0.0"]
`));
    const after = buildSnapshot(parseDocument(`[project]
version = "1.0.0"
dependencies = ["x==1.1.0"]
`));
    const r = hasVersionUpdates(before, after);
    assert.equal(r.dependencyChanged, true);
    assert.equal(r.projectVersionChanged, false);
});

test('hasVersionUpdates: detects project version change', () => {
    const before = buildSnapshot(parseDocument(`[project]
version = "1.0.0"
dependencies = ["x==1.0.0"]
`));
    const after = buildSnapshot(parseDocument(`[project]
version = "1.0.1"
dependencies = ["x==1.0.0"]
`));
    const r = hasVersionUpdates(before, after);
    assert.equal(r.dependencyChanged, false);
    assert.equal(r.projectVersionChanged, true);
});

test('hasVersionUpdates: no previous snapshot means no changes', () => {
    const after = buildSnapshot(parseDocument(SAMPLE_INLINE));
    const r = hasVersionUpdates(undefined, after);
    assert.equal(r.dependencyChanged, false);
    assert.equal(r.projectVersionChanged, false);
});

test('hasVersionUpdates: newly added dep alone is not a change', () => {
    const before = buildSnapshot(parseDocument(`[project]
dependencies = ["x==1.0.0"]
`));
    const after = buildSnapshot(parseDocument(`[project]
dependencies = ["x==1.0.0", "y==2.0.0"]
`));
    const r = hasVersionUpdates(before, after);
    assert.equal(r.dependencyChanged, false);
});

test('parsePep508: several constraints keep the whole specifier and no single version', () => {
    const r = parsePep508('django>=5, <5.2');
    assert.deepEqual(r, {
        packageName: 'django',
        packageWithExtras: 'django',
        specifier: '>=5,<5.2',
        versionSpec: '',
        currentVersion: '',
    });
});

test('parsePep508: a marker is accepted and left out; parentheses too', () => {
    const marker = parsePep508(`tomli>=2.0; python_version < "3.11"`);
    assert.equal(marker?.packageName, 'tomli');
    assert.equal(marker?.specifier, '>=2.0');
    assert.equal(marker?.currentVersion, '2.0');
    const bare = parsePep508(`colorama ; sys_platform == "win32"`);
    assert.equal(bare?.packageName, 'colorama');
    assert.equal(bare?.specifier, '');
    const parens = parsePep508('requests (>=2.0, <3)');
    assert.equal(parens?.specifier, '>=2.0,<3');
});

test('parseDocument: [tool.uv.sources] entries mark their dependencies', () => {
    const parsed = parseDocument(`[project]
name = "demo"
dependencies = [
    "requests>=2.28",
    "My_Lib",
    "httpx",
    "torch>=2",
    "pkg-a",
    "pkg-b",
]

[tool.uv.sources]
my-lib = { workspace = true }
httpx = { git = "https://github.com/encode/httpx", tag = "0.27.0" }
torch = { index = "pytorch" }
pkg-a = { path = "../pkg-a", editable = true }
pkg-b = [
    { url = "https://example.com/pkg_b-1.0-py3-none-any.whl", marker = "sys_platform == 'linux'" },
]

[[tool.uv.index]]
name = "pytorch"
url = "https://download.pytorch.org/whl/cpu"
explicit = true
`);
    const byName = new Map(parsed.deps.map(d => [d.packageName, d]));
    assert.equal(byName.get('requests')?.source, undefined);
    assert.deepEqual(byName.get('My_Lib')?.source, { kind: 'workspace', detail: '' });
    assert.deepEqual(byName.get('httpx')?.source, { kind: 'git', detail: 'https://github.com/encode/httpx' });
    assert.deepEqual(byName.get('torch')?.source, { kind: 'index', detail: 'pytorch' });
    assert.deepEqual(byName.get('pkg-a')?.source, { kind: 'path', detail: '../pkg-a' });
    assert.deepEqual(byName.get('pkg-b')?.source, { kind: 'url', detail: 'https://example.com/pkg_b-1.0-py3-none-any.whl' });
    // An explicit, non-default index is not the project's default index.
    assert.equal(parsed.defaultIndex, undefined);
});

test('parseDocument: a non-PyPI default index is reported, a PyPI one is not', () => {
    const own = parseDocument(`[project]
name = "demo"
dependencies = ["requests"]

[[tool.uv.index]]
name = "internal"
url = "https://pypi.example.com/simple"
default = true
`);
    assert.equal(own.defaultIndex, 'https://pypi.example.com/simple');

    const legacy = parseDocument(`[project]
name = "demo"
dependencies = ["requests"]

[tool.uv]
index-url = "https://pypi.example.com/simple"
`);
    assert.equal(legacy.defaultIndex, 'https://pypi.example.com/simple');

    const pypi = parseDocument(`[project]
name = "demo"
dependencies = ["requests"]

[[tool.uv.index]]
name = "pypi"
url = "https://pypi.org/simple"
default = true
`);
    assert.equal(pypi.defaultIndex, undefined);
});

test('parseDocument: the legacy tool.uv.dev-dependencies list is a section of its own', () => {
    const parsed = parseDocument(`[project]
name = "demo"
dependencies = ["requests>=2"]

[tool.uv]
dev-dependencies = ["pytest>=8", "ruff"]
`);
    assert.deepEqual(parsed.deps.map(d => [d.packageName, d.section]), [
        ['requests', 'project.dependencies'],
        ['pytest', 'tool.uv.dev-dependencies'],
        ['ruff', 'tool.uv.dev-dependencies'],
    ]);
    assert.equal(parsed.deps[1].line, 5);
});

test('parseDocument: a dependency with several constraints or a marker is located', () => {
    const parsed = parseDocument(`[project]
name = "demo"
dependencies = [
    "django>=5,<5.2",
    "tomli>=2.0; python_version < '3.11'",
]
`);
    assert.deepEqual(parsed.deps.map(d => [d.packageName, d.specifier, d.line]), [
        ['django', '>=5,<5.2', 3],
        ['tomli', '>=2.0', 4],
    ]);
});

test('buildSnapshot: keyed on the whole specifier', () => {
    const parsed = parseDocument(`[project]
name = "demo"
dependencies = ["django>=5,<5.2", "requests"]
`);
    const snapshot = buildSnapshot(parsed);
    assert.equal(snapshot.dependencyVersions.get('project.dependencies:django'), '>=5,<5.2');
    assert.equal(snapshot.dependencyVersions.has('project.dependencies:requests'), false);
});
