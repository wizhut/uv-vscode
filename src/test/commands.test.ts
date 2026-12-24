import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    activateCommand,
    addArgs,
    groupsAndExtras,
    checkFileName,
    checkPackageSpec,
    displayLine,
    initArgs,
    installOptions,
    lockPackageNames,
    planRemovals,
    pypiProjectUrl,
    pypiSearchUrl,
    quoteArg,
    removeArgs,
    requirementName,
    runScriptArgs,
    splitPackageInput,
    syncArgs,
    targetOfSection,
    toLine,
} from '../commands';
import { parseDocument } from '../parser';

test('quoteArg: plain words stay bare; operators and spaces are quoted', () => {
    assert.equal(quoteArg('requests'), 'requests');
    assert.equal(quoteArg('requests==2.31.0'), 'requests==2.31.0');
    assert.equal(quoteArg('django>=5,<6'), '"django>=5,<6"');
    assert.equal(quoteArg('httpx[http2]'), '"httpx[http2]"');
    assert.equal(quoteArg('my script.py'), '"my script.py"');
});

test('checkPackageSpec: requirements pass, shell syntax does not', () => {
    for (const ok of ['requests', 'django>=5,<6', 'httpx[http2]>=0.27', 'pkg @ git+https://github.com/a/b']) {
        assert.equal(checkPackageSpec(ok), undefined, ok);
    }
    // A marker needs quotes and a `;`, which are not passed to a shell: add
    // those by editing the file.
    for (const bad of ['', 'tomli; python_version < "3.11"', 'requests; rm -rf ~', 'a && b', 'x$(id)', 'a`b`', '>=1.0', 'a"b']) {
        assert.notEqual(checkPackageSpec(bad), undefined, bad);
    }
});

test('splitPackageInput: spaces separate, constraints stay together', () => {
    assert.deepEqual(splitPackageInput(' requests  django >= 5, <6 httpx[http2] '), ['requests', 'django>=5,<6', 'httpx[http2]']);
    assert.deepEqual(splitPackageInput('mypy "types-six >= 1" \'rich\''), ['mypy', 'types-six>=1', 'rich']);
    assert.deepEqual(splitPackageInput(''), []);
});

test('targetOfSection: every parser section maps to uv add/remove flags', () => {
    assert.deepEqual(targetOfSection('project.dependencies'), { kind: 'project' });
    assert.deepEqual(targetOfSection('dependency-groups.dev'), { kind: 'dev' });
    assert.deepEqual(targetOfSection('tool.uv.dev-dependencies'), { kind: 'dev' });
    assert.deepEqual(targetOfSection('dependency-groups.lint'), { kind: 'group', name: 'lint' });
    assert.deepEqual(targetOfSection('project.optional-dependencies.cli'), { kind: 'optional', name: 'cli' });
    assert.deepEqual(targetOfSection('script.dependencies', 'run.py'), { kind: 'script', path: 'run.py' });
    assert.equal(targetOfSection('script.dependencies'), undefined);
    assert.equal(targetOfSection('requirements'), undefined);
});

test('addArgs and toLine', () => {
    assert.equal(toLine(addArgs(['requests'], { kind: 'project' })), 'uv add requests');
    assert.equal(toLine(addArgs(['pytest', 'ruff>=0.6'], { kind: 'dev' })), 'uv add --dev pytest "ruff>=0.6"');
    assert.equal(toLine(addArgs(['mypy'], { kind: 'group', name: 'lint' })), 'uv add --group lint mypy');
    assert.equal(toLine(addArgs(['click'], { kind: 'optional', name: 'cli' })), 'uv add --optional cli click');
    assert.equal(toLine(addArgs(['rich'], { kind: 'script', path: 'run.py' })), 'uv add --script run.py rich');
});

test('removeArgs: one command per place, names deduplicated by normalized name', () => {
    const commands = removeArgs([
        { name: 'requests', target: { kind: 'project' } },
        { name: 'pytest', target: { kind: 'dev' } },
        { name: 'Requests', target: { kind: 'project' } },
        { name: 'six', target: { kind: 'project' } },
        { name: 'mypy', target: { kind: 'group', name: 'lint' } },
    ]).map(toLine);
    assert.deepEqual(commands, ['uv remove requests six', 'uv remove --dev pytest', 'uv remove --group lint mypy']);
});

test('syncArgs and initArgs', () => {
    assert.deepEqual(syncArgs(), ['uv', 'sync']);
    assert.deepEqual(syncArgs({ upgradeAll: true }), ['uv', 'sync', '--upgrade']);
    assert.deepEqual(syncArgs({ upgradePackages: ['a', 'b'] }), ['uv', 'sync', '--upgrade-package', 'a', '--upgrade-package', 'b']);
    assert.deepEqual(initArgs('app'), ['uv', 'init', '--app', '--no-package']);
    assert.deepEqual(initArgs('lib'), ['uv', 'init', '--lib']);
});

test('installOptions: Astral first on every platform; Homebrew on macOS, winget on Windows', () => {
    assert.match(installOptions('linux')[0].command, /astral\.sh\/uv\/install\.sh/);
    assert.equal(installOptions('linux').length, 1);
    assert.deepEqual(installOptions('darwin').map(o => o.label), ['Official installer', 'Homebrew']);
    assert.match(installOptions('win32')[0].command, /install\.ps1/);
    assert.match(installOptions('win32')[1].command, /^winget /);
});

test('checkFileName', () => {
    assert.equal(checkFileName('run.py'), undefined);
    assert.equal(checkFileName('my script.py'), undefined);
    assert.notEqual(checkFileName('a$b.py'), undefined);
    assert.notEqual(checkFileName('a;b.py'), undefined);
});

const LOCK = `version = 1
requires-python = ">=3.12"

[[package]]
name = "certifi"
version = "2024.8.30"
source = { registry = "https://pypi.org/simple" }
sdist = { url = "https://files.pythonhosted.org/x.tar.gz" }

[[package]]
name = "demo"
version = "0.1.0"
source = { editable = "." }
dependencies = [
    { name = "certifi" },
]

[package.metadata]
requires-dist = [{ name = "certifi" }]

[[package]]
name = "internal-lib"
version = "1.0.0"
source = { registry = "https://pkgs.example.com/simple" }

[[package]]
name = "rich"
version = "13.9.0"
source = { git = "https://github.com/Textualize/rich#abc" }

[[package]]
name = "Typing_Extensions"
version = "4.12.2"
source = { registry = "https://pypi.org/simple" }
`;

test('lockPackageNames: only PyPI packages, at the name\'s exact span', () => {
    const spans = lockPackageNames(LOCK);
    assert.deepEqual(spans.map(s => s.name), ['certifi', 'Typing_Extensions']);
    const lines = LOCK.split('\n');
    for (const s of spans) {
        assert.equal(lines[s.line].slice(s.start, s.end), s.name);
    }
});

test('PyPI URLs', () => {
    assert.equal(pypiProjectUrl('Typing_Extensions'), 'https://pypi.org/project/typing-extensions/');
    assert.equal(pypiSearchUrl(' http client '), 'https://pypi.org/search/?q=http%20client');
});

test('syncArgs: groups, extras and --no-dev, in uv\'s order', () => {
    assert.equal(toLine(syncArgs({ groups: ['lint', 'docs'], extras: ['cli'], noDev: true })), 'uv sync --group lint --group docs --extra cli --no-dev');
    assert.equal(toLine(syncArgs({ allGroups: true, groups: ['lint'], allExtras: true, upgradeAll: true })), 'uv sync --all-groups --all-extras --upgrade');
});

test('groupsAndExtras: dev left out; empty and include-only groups kept', () => {
    const parsed = parseDocument([
        '[project]', 'name = "x"', 'version = "1"',
        '[project.optional-dependencies]', 'cli = ["click"]', 'none = []',
        '[dependency-groups]', 'dev = ["pytest"]', 'lint = ["ruff"]', 'all = [{include-group = "lint"}]',
    ].join('\n'));
    assert.deepEqual(groupsAndExtras(parsed), { groups: ['lint', 'all'], extras: ['cli', 'none'] });
    assert.deepEqual(groupsAndExtras({}), { groups: [], extras: [] });
});

test('toLine refuses names that would run in a shell; displayLine only shows them', () => {
    for (const bad of ['x$(id)', 'a`id`', 'a"b', 'a;b', 'a|b', 'a&b', 'a\nb', 'a\\b', 'a!b', 'a\u201db']) {
        assert.throws(() => toLine(removeArgs([{ name: 'requests', target: { kind: 'group', name: bad } }])[0]), /not safe/, bad);
        assert.throws(() => toLine(['uv', 'lock', '--script', `${bad}.py`]), /not safe/, bad);
        assert.throws(() => toLine(syncArgs({ extras: [bad] })), /not safe/, bad);
    }
    assert.equal(displayLine(['uv', 'add', '--group', 'a\n```', 'six']), 'uv add --group "a\\n```" six');
});

test('direct references and != are accepted as typed', () => {
    const url = 'git+https://github.com/encode/httpx';
    for (const typed of [`httpx @ ${url}`, `httpx@${url}`, `"httpx @ ${url}"`]) {
        assert.deepEqual(splitPackageInput(`six ${typed} rich`), ['six', `httpx @ ${url}`, 'rich'], typed);
    }
    assert.equal(checkPackageSpec(`httpx @ ${url}`), undefined);
    assert.equal(checkPackageSpec('requests!=2.31'), undefined);
    assert.equal(toLine(addArgs(splitPackageInput('requests != 2.31'), { kind: 'project' })), 'uv add "requests!=2.31"');
    assert.deepEqual(splitPackageInput('ruff@latest'), ['ruff@latest']);
});

test('requirementName', () => {
    assert.equal(requirementName('django>=5,<6'), 'django');
    assert.equal(requirementName('httpx[http2]'), 'httpx');
    assert.equal(requirementName('httpx @ https://example.com/x.whl'), 'httpx');
    assert.equal(requirementName(' six '), 'six');
});

test('planRemovals: specifiers are ignored, every declaring section is covered', () => {
    const declared = [
        { name: 'Django', section: 'project.dependencies' },
        { name: 'django', section: 'dependency-groups.lint' },
    ];
    assert.deepEqual(removeArgs(planRemovals(['django>=5,<6'], declared)).map(toLine), ['uv remove django', 'uv remove --group lint django']);
    assert.deepEqual(removeArgs(planRemovals(['django>=5,<6'], declared, { kind: 'dev' })).map(toLine), ['uv remove --dev django']);
    assert.throws(() => planRemovals(['flask'], declared), /flask is not declared/);
    assert.deepEqual(planRemovals(['six'], [{ name: 'six', section: 'script.dependencies' }], undefined, 'run.py'),
        [{ name: 'six', target: { kind: 'script', path: 'run.py' } }]);
});

test('runScriptArgs: --script for a script with no Python extension', () => {
    assert.deepEqual(runScriptArgs('run.py'), ['uv', 'run', 'run.py']);
    assert.deepEqual(runScriptArgs('run.pyw'), ['uv', 'run', 'run.pyw']);
    assert.deepEqual(runScriptArgs('tool'), ['uv', 'run', '--script', 'tool']);
});

test('activateCommand: one line per shell', () => {
    assert.equal(activateCommand('darwin', '/bin/zsh', '.venv'), 'source .venv/bin/activate');
    assert.equal(activateCommand('linux', '/usr/bin/fish', '.venv'), 'source .venv/bin/activate.fish');
    assert.equal(activateCommand('linux', '/bin/tcsh', 'venv'), 'source venv/bin/activate.csh');
    assert.equal(activateCommand('darwin', '/opt/homebrew/bin/nu', '.venv'), 'overlay use .venv/bin/activate.nu');
    assert.equal(activateCommand('darwin', '/usr/local/bin/pwsh', '.venv'), '& .venv/bin/Activate.ps1');
    assert.equal(activateCommand('win32', 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '.venv'), '& .venv\\Scripts\\Activate.ps1');
    assert.equal(activateCommand('win32', 'C:\\Windows\\System32\\cmd.exe', '.venv'), '.venv\\Scripts\\activate.bat');
    assert.equal(activateCommand('win32', 'C:\\Program Files\\Git\\bin\\bash.exe', '.venv'), 'source .venv/Scripts/activate');
});
