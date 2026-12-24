import * as TOML from '@iarna/toml';
import {
    DepLocation,
    DepSection,
    ParsedDocument,
    collectListSection,
    isTable,
    locateDeps,
    parseDefaultIndex,
    parseSources,
} from './parser';

// PEP 723 inline script metadata: a `# /// script` comment block in a Python
// file, holding TOML with `dependencies` and `requires-python`, which
// `uv run`, `uv add --script` and `uv lock --script` read and write.
//
//     # /// script
//     # requires-python = ">=3.12"
//     # dependencies = [
//     #   "requests<3",
//     # ]
//     # ///

export interface ScriptBlock {
    // The `# /// script` line and the closing `# ///` line, 0-based.
    start: number;
    end: number;
    // The TOML inside, each line with its `# ` (or bare `#`) taken off.
    content: string;
}

export interface ParsedScript extends ParsedDocument {
    block?: ScriptBlock;
    requiresPython?: string;
}

const OPEN = /^# \/\/\/ ([a-zA-Z0-9-]+)\s*$/;
const CLOSE = /^# \/\/\/\s*$/;
const COMMENT = /^#(?: .*)?$/;

// The specification's own regular expression, read line by line: the block
// runs over consecutive comment lines (`#` alone or `# ` and text) and ends at
// the last `# ///` among them. Only the first `script` block counts; a second
// one is an error to the tools that read it, and nothing is done with it here.
export function findScriptBlock(text: string): ScriptBlock | undefined {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const open = lines[i].match(OPEN);
        if (!open || open[1] !== 'script') {
            continue;
        }
        let end = -1;
        for (let j = i + 1; j < lines.length && COMMENT.test(lines[j]); j++) {
            if (CLOSE.test(lines[j])) {
                end = j;
            }
        }
        if (end === -1) {
            return undefined;
        }
        const content = lines
            .slice(i + 1, end)
            .map(line => (line.length > 1 ? line.slice(2) : ''))
            .join('\n');
        return { start: i, end, content };
    }
    return undefined;
}

// A cheap test before the full parse: most Python files have no block.
export function mayHaveScriptBlock(text: string): boolean {
    return text.includes('# /// script');
}

export function parseScript(text: string): ParsedScript {
    const block = findScriptBlock(text);
    if (!block) {
        return { deps: [] };
    }
    let data: TOML.JsonMap;
    try {
        data = TOML.parse(block.content);
    } catch (err) {
        return { deps: [], block, error: err as Error };
    }

    const sections: DepSection[] = [];
    collectListSection(data.dependencies, 'script.dependencies', sections);
    const uv = isTable(data.tool) ? data.tool.uv : undefined;
    const located = locateDeps(block.content, sections, parseSources(uv));

    // Back from the block's content to the file: every line of the content is
    // one line below the opening marker, and a line holding a dependency
    // string started with `# `.
    const deps: DepLocation[] = located.map(dep => ({
        ...dep,
        line: block.start + 1 + dep.line,
        contentStart: dep.contentStart + 2,
        contentEnd: dep.contentEnd + 2,
    }));

    const defaultIndex = parseDefaultIndex(uv);
    const requiresPython = typeof data['requires-python'] === 'string' ? data['requires-python'] as string : undefined;
    return {
        deps,
        block,
        ...(defaultIndex ? { defaultIndex } : {}),
        ...(requiresPython ? { requiresPython } : {}),
    };
}

// `uv lock --script example.py` writes `example.py.lock` beside the script.
export function scriptLockPath(scriptPath: string): string {
    return `${scriptPath}.lock`;
}
