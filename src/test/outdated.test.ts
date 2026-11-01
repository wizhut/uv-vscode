import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { DepLocation, parseDocument, parseRequirements } from '../parser';
import { assess, describe, resolutionOf, uncheckedReason, upgradeCommand } from '../outdated';

function dep(raw: string, extra: Partial<DepLocation> = {}): DepLocation {
    const parsed = parseRequirements(raw).deps[0];
    assert.ok(parsed, `parses ${raw}`);
    return { ...parsed, ...extra };
}

const lock = new Map([['requests', '2.31.0'], ['six', '1.16.0'], ['django', '5.1.2']]);

test('assess: a range the lock satisfies but behind the latest is lock-behind', () => {
    const v = assess(dep('requests>=2.28'), '2.32.3', undefined, lock);
    assert.deepEqual(v, { kind: 'lock-behind', latest: '2.32.3', locked: '2.31.0' });
});

test('assess: a range whose lock is at the latest is current', () => {
    const v = assess(dep('requests>=2.28'), '2.31.0', undefined, lock);
    assert.deepEqual(v, { kind: 'current', latest: '2.31.0', resolved: '2.31.0' });
});

test('assess: a range with no lock is current when it admits the latest', () => {
    const v = assess(dep('requests>=2.28'), '2.32.3', undefined, undefined);
    assert.deepEqual(v, { kind: 'current', latest: '2.32.3', resolved: undefined });
});

test('assess: a constraint that excludes the latest is constraint-excludes, with or without a lock', () => {
    assert.deepEqual(assess(dep('django>=5,<5.2'), '5.2.1', undefined, lock),
        { kind: 'constraint-excludes', latest: '5.2.1', resolved: '5.1.2' });
    assert.deepEqual(assess(dep('django>=5,<5.2'), '5.2.1', undefined, undefined),
        { kind: 'constraint-excludes', latest: '5.2.1', resolved: undefined });
    assert.deepEqual(assess(dep('django~=5.1.0'), '5.2.1', undefined, undefined),
        { kind: 'constraint-excludes', latest: '5.2.1', resolved: undefined });
});

test('assess: an == pin behind the latest is constraint-excludes; at the latest, current', () => {
    assert.deepEqual(assess(dep('six==1.15.0'), '1.16.0', undefined, undefined),
        { kind: 'constraint-excludes', latest: '1.16.0', resolved: '1.15.0' });
    assert.deepEqual(assess(dep('six==1.16.0'), '1.16.0', undefined, undefined),
        { kind: 'current', latest: '1.16.0', resolved: '1.16.0' });
    assert.deepEqual(assess(dep('six==1.*'), '1.16.0', undefined, undefined),
        { kind: 'current', latest: '1.16.0', resolved: undefined });
});

test('assess: a bare name with a lock entry is judged by the lock', () => {
    assert.deepEqual(assess(dep('requests'), '2.32.3', undefined, lock),
        { kind: 'lock-behind', latest: '2.32.3', locked: '2.31.0' });
});

test('uncheckedReason: sources, a non-PyPI default index and bare names without a lock', () => {
    assert.equal(uncheckedReason(dep('requests'), undefined, undefined), 'unversioned');
    assert.equal(uncheckedReason(dep('requests'), undefined, lock), undefined);
    assert.equal(uncheckedReason(dep('requests>=2'), 'https://pypi.example.com/simple', lock), 'index');
    assert.equal(uncheckedReason(dep('requests>=2', { source: { kind: 'git', detail: 'https://github.com/psf/requests' } }), undefined, lock), 'source');
    assert.deepEqual(assess(dep('requests>=2', { source: { kind: 'workspace', detail: '' } }), '2.32.3', undefined, lock),
        { kind: 'unchecked', reason: 'source' });
});

test('resolutionOf: the lock wins over a pin; a pin alone; nothing for a range', () => {
    assert.deepEqual(resolutionOf(dep('Requests==2.0'), lock), { version: '2.31.0', from: 'lock' });
    assert.deepEqual(resolutionOf(dep('flask==2.2.4')), { version: '2.2.4', from: 'pin' });
    assert.equal(resolutionOf(dep('flask>=2')), undefined);
});

test('describe: the diagnostic texts name the fix', () => {
    const behind = describe(dep('requests>=2.28'), { kind: 'lock-behind', latest: '2.32.3', locked: '2.31.0' });
    assert.equal(behind, 'requests is locked at 2.31.0; 2.32.3 is available. Run uv sync --upgrade-package requests to take it.');
    assert.equal(describe(dep('six==1.15.0'), { kind: 'constraint-excludes', latest: '1.16.0', resolved: '1.15.0' }),
        'six is pinned to 1.15.0; 1.16.0 is available.');
    assert.equal(describe(dep('django>=5,<5.2'), { kind: 'constraint-excludes', latest: '5.2.1', resolved: '5.1.2' }),
        "django's constraint >=5,<5.2 excludes the latest version, 5.2.1 (locked at 5.1.2).");
    assert.equal(describe(dep('django>=5,<5.2'), { kind: 'constraint-excludes', latest: '5.2.1' }),
        "django's constraint >=5,<5.2 excludes the latest version, 5.2.1.");
    assert.equal(describe(dep('six==1.16.0'), { kind: 'current', latest: '1.16.0' }), undefined);
    assert.equal(describe(dep('six'), { kind: 'unchecked', reason: 'unversioned' }), undefined);
});

test('upgradeCommand: one --upgrade-package per name', () => {
    assert.equal(upgradeCommand(['requests']), 'uv sync --upgrade-package requests');
    assert.equal(upgradeCommand(['requests', 'six']), 'uv sync --upgrade-package requests --upgrade-package six');
});

test('assess through parseDocument: sources attach to their dependency', () => {
    const parsed = parseDocument(`[project]
name = "demo"
dependencies = ["requests>=2.28", "mylib", "httpx>=0.27,<1"]

[tool.uv.sources]
mylib = { workspace = true }
`);
    const [requests, mylib, httpx] = parsed.deps;
    assert.equal(uncheckedReason(mylib, parsed.defaultIndex, lock), 'source');
    assert.equal(assess(requests, '2.32.3', parsed.defaultIndex, lock).kind, 'lock-behind');
    assert.equal(assess(httpx, '1.0.0', parsed.defaultIndex, lock).kind, 'constraint-excludes');
});
