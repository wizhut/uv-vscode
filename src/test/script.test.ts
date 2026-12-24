import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { findScriptBlock, mayHaveScriptBlock, parseScript, scriptLockPath } from '../script';
import { findDepAtPosition } from '../parser';
import { assess } from '../outdated';

const SCRIPT = [
    '#!/usr/bin/env -S uv run --script',
    '# /// script',
    '# requires-python = ">=3.12"',
    '# dependencies = [',
    '#   "requests<3",',
    '#   "rich",',
    '#   "httpx[http2]>=0.27",',
    '# ]',
    '#',
    '# [tool.uv.sources]',
    '# rich = { git = "https://github.com/Textualize/rich" }',
    '# ///',
    '',
    'import requests',
].join('\n');

test('findScriptBlock: finds the block and strips the comment prefix', () => {
    const block = findScriptBlock(SCRIPT);
    assert.ok(block);
    assert.equal(block.start, 1);
    assert.equal(block.end, 11);
    assert.equal(block.content.split('\n')[0], 'requires-python = ">=3.12"');
    assert.equal(block.content.split('\n')[6], '');
});

test('parseScript: dependencies are located in the file, not the block', () => {
    const parsed = parseScript(SCRIPT);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.requiresPython, '>=3.12');
    assert.deepEqual(parsed.deps.map(d => d.packageName), ['requests', 'rich', 'httpx']);
    const lines = SCRIPT.split('\n');
    for (const dep of parsed.deps) {
        assert.equal(lines[dep.line].slice(dep.contentStart, dep.contentEnd), dep.raw);
        assert.equal(dep.section, 'script.dependencies');
    }
    assert.equal(findDepAtPosition(parsed, 4, 6)?.packageName, 'requests');
});

test('parseScript: [tool.uv.sources] in the block marks a dependency as not from PyPI', () => {
    const parsed = parseScript(SCRIPT);
    const rich = parsed.deps.find(d => d.packageName === 'rich');
    assert.deepEqual(rich?.source, { kind: 'git', detail: 'https://github.com/Textualize/rich' });
    assert.equal(assess(rich!, '14.0.0', parsed.defaultIndex, undefined).kind, 'unchecked');
});

test('parseScript: the single-constraint rewrite fields come through', () => {
    const httpx = parseScript(SCRIPT).deps.find(d => d.packageName === 'httpx');
    assert.equal(httpx?.versionSpec, '>=');
    assert.equal(httpx?.currentVersion, '0.27');
    assert.equal(httpx?.packageWithExtras, 'httpx[http2]');
});

test('findScriptBlock: the closing marker is the last # /// of the comment run', () => {
    const text = ['# /// script', '# dependencies = ["a"]', '# ///', '# ///', 'x = 1'].join('\n');
    assert.equal(findScriptBlock(text)?.end, 3);
});

test('findScriptBlock: an unclosed block, or another block type, is no script block', () => {
    assert.equal(findScriptBlock('# /// script\n# dependencies = []\nimport os\n'), undefined);
    assert.equal(findScriptBlock('# /// pyproject\n# x = 1\n# ///\n'), undefined);
    assert.equal(findScriptBlock('import os\n'), undefined);
});

test('findScriptBlock: a block need not be at the top, and a later script block is found', () => {
    const text = ['"""doc"""', '# /// other', '# a = 1', '# ///', '# /// script', '# dependencies = ["b"]', '# ///'].join('\n');
    const parsed = parseScript(text);
    assert.deepEqual(parsed.deps.map(d => [d.packageName, d.line]), [['b', 5]]);
});

test('findScriptBlock: a comment line without a space after # ends the block', () => {
    const text = ['# /// script', '#dependencies = ["a"]', '# ///'].join('\n');
    assert.equal(findScriptBlock(text), undefined);
});

test('parseScript: invalid TOML is an error, not a throw', () => {
    const parsed = parseScript('# /// script\n# dependencies = [\n# ///\n');
    assert.ok(parsed.error);
    assert.deepEqual(parsed.deps, []);
});

test('parseScript: CRLF line endings', () => {
    const parsed = parseScript(SCRIPT.replace(/\n/g, '\r\n'));
    assert.deepEqual(parsed.deps.map(d => d.packageName), ['requests', 'rich', 'httpx']);
});

test('parseScript: a non-PyPI default index in the block', () => {
    const text = ['# /// script', '# dependencies = ["a"]', '# [[tool.uv.index]]', '# url = "https://example.com/simple"', '# default = true', '# ///'].join('\n');
    assert.equal(parseScript(text).defaultIndex, 'https://example.com/simple');
});

test('mayHaveScriptBlock and scriptLockPath', () => {
    assert.equal(mayHaveScriptBlock(SCRIPT), true);
    assert.equal(mayHaveScriptBlock('import os'), false);
    assert.equal(scriptLockPath('/a/b/run.py'), '/a/b/run.py.lock');
});

test('findScriptBlock: a file that only mentions the marker has no block', () => {
    const text = 'def test_x():\n    assert "# /// script" in open("a.py").read()\n';
    assert.equal(mayHaveScriptBlock(text), true);
    assert.equal(findScriptBlock(text), undefined);
});
