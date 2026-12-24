import * as TOML from '@iarna/toml';
import { normalizePackageName } from './names';

// name[extras] (specifier,specifier...) ; marker
// The specifier may be absent, a single constraint or a comma-separated list,
// optionally in parentheses; a marker after `;` is accepted and ignored.
const OPERATOR = '(?:===|==|!=|>=|<=|~=|>|<)';
const VERSION = '[0-9][0-9a-zA-Z.*+!_\\-]*';
const PEP508_REGEX = new RegExp(
    `^([a-zA-Z0-9_][a-zA-Z0-9._\\-]*(?:\\[[^\\]]*\\])?)\\s*` +
    `(?:\\(?\\s*(${OPERATOR}\\s*${VERSION}(?:\\s*,\\s*${OPERATOR}\\s*${VERSION})*)\\s*\\)?)?` +
    `\\s*(?:;.*)?$`
);
const CONSTRAINT_REGEX = new RegExp(`^(${OPERATOR})\\s*(${VERSION})$`);

export interface DepSpec {
    packageName: string;
    packageWithExtras: string;
    // The whole version specifier as written, without spaces: ">=2.0,<3", "==1.4" or "".
    specifier: string;
    // The operator and version of a single-constraint specifier; both empty when
    // the specifier is absent or has several constraints, since a rewrite of the
    // version alone has no single place to go then.
    versionSpec: string;
    currentVersion: string;
}

// Where uv gets a dependency from instead of the default index — a
// `[tool.uv.sources]` entry. Such a dependency is never checked against PyPI.
export type DepSourceKind = 'git' | 'path' | 'url' | 'workspace' | 'index';

export interface DepSource {
    kind: DepSourceKind;
    // The git URL, the path, the URL or the index name; empty for a workspace member.
    detail: string;
}

export interface DepLocation extends DepSpec {
    raw: string;
    line: number;
    contentStart: number;
    contentEnd: number;
    section: string;
    source?: DepSource;
}

export interface ParsedDocument {
    projectVersion?: string;
    deps: DepLocation[];
    // The project's default index when it is not PyPI (`[[tool.uv.index]]` with
    // `default = true`, or the legacy `tool.uv.index-url`): PyPI's versions say
    // nothing about what such a project resolves.
    defaultIndex?: string;
    // Every dependency group and extra the file declares, in its order — a
    // group that is empty or only includes others has no entry in `deps`.
    groups?: string[];
    extras?: string[];
    error?: Error;
}

export interface SnapshotState {
    projectVersion?: string;
    dependencyVersions: Map<string, string>;
}

export { normalizePackageName } from './names';

export function parsePep508(spec: string): DepSpec | null {
    const m = spec.trim().match(PEP508_REGEX);
    if (!m) {
        return null;
    }
    const specifier = (m[2] ?? '').replace(/\s+/g, '');
    const constraints = specifier ? specifier.split(',') : [];
    let versionSpec = '';
    let currentVersion = '';
    if (constraints.length === 1) {
        const c = constraints[0].match(CONSTRAINT_REGEX);
        if (c) {
            versionSpec = c[1];
            currentVersion = c[2];
        }
    }
    return {
        packageName: m[1].replace(/\[.*?\]$/, ''),
        packageWithExtras: m[1],
        specifier,
        versionSpec,
        currentVersion,
    };
}

function locateString(lines: string[], target: string, used: Set<string>): { line: number; contentStart: number; contentEnd: number } | null {
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        for (const quote of ['"', "'"]) {
            const needle = quote + target + quote;
            let from = 0;
            while (true) {
                const idx = line.indexOf(needle, from);
                if (idx === -1) {
                    break;
                }
                const key = `${li}:${idx}`;
                if (!used.has(key)) {
                    used.add(key);
                    return { line: li, contentStart: idx + 1, contentEnd: idx + 1 + target.length };
                }
                from = idx + 1;
            }
        }
    }
    return null;
}

export function isTable(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function collectListSection(value: unknown, section: string, out: DepSection[]): void {
    if (Array.isArray(value)) {
        const strings = value.filter((v): v is string => typeof v === 'string');
        if (strings.length > 0) {
            out.push({ items: strings, section });
        }
    }
}

function collectGroupedSection(value: unknown, prefix: string, out: DepSection[]): void {
    if (!isTable(value)) {
        return;
    }
    for (const [group, list] of Object.entries(value)) {
        collectListSection(list, `${prefix}.${group}`, out);
    }
}

function listNames(value: unknown): string[] {
    return isTable(value) ? Object.keys(value).filter(name => Array.isArray(value[name])) : [];
}

// One `[tool.uv.sources]` value: a table, or a list of tables each with a
// marker. The first entry decides the kind; they are all non-PyPI anyway.
function sourceOf(value: unknown): DepSource | undefined {
    const entry = Array.isArray(value) ? value[0] : value;
    if (!isTable(entry)) {
        return undefined;
    }
    const text = (key: string): string => (typeof entry[key] === 'string' ? entry[key] as string : '');
    if (entry.workspace === true) {
        return { kind: 'workspace', detail: '' };
    }
    if (typeof entry.git === 'string') {
        return { kind: 'git', detail: text('git') };
    }
    if (typeof entry.path === 'string') {
        return { kind: 'path', detail: text('path') };
    }
    if (typeof entry.url === 'string') {
        return { kind: 'url', detail: text('url') };
    }
    if (typeof entry.index === 'string') {
        return { kind: 'index', detail: text('index') };
    }
    return undefined;
}

export function parseSources(uv: unknown): Map<string, DepSource> {
    const sources = new Map<string, DepSource>();
    if (!isTable(uv) || !isTable(uv.sources)) {
        return sources;
    }
    for (const [name, value] of Object.entries(uv.sources)) {
        const source = sourceOf(value);
        if (source) {
            sources.set(normalizePackageName(name), source);
        }
    }
    return sources;
}

const PYPI_HOSTS = new Set(['pypi.org', 'www.pypi.org', 'files.pythonhosted.org']);

function isPypiUrl(url: string): boolean {
    try {
        return PYPI_HOSTS.has(new URL(url).hostname.toLowerCase());
    } catch {
        return false;
    }
}

// The default index uv resolves from, when it is not PyPI.
export function parseDefaultIndex(uv: unknown): string | undefined {
    if (!isTable(uv)) {
        return undefined;
    }
    if (Array.isArray(uv.index)) {
        for (const entry of uv.index) {
            if (isTable(entry) && entry.default === true && typeof entry.url === 'string') {
                return isPypiUrl(entry.url) ? undefined : entry.url;
            }
        }
    }
    if (typeof uv['index-url'] === 'string') {
        const url = uv['index-url'] as string;
        return isPypiUrl(url) ? undefined : url;
    }
    return undefined;
}

export interface DepSection {
    items: string[];
    section: string;
}

// Maps each declared requirement string back to where it is written in `text`,
// in the order of `sections`. A string that occurs twice is matched to its
// occurrences in turn.
export function locateDeps(text: string, sections: DepSection[], sources: Map<string, DepSource>): DepLocation[] {
    const lines = text.split(/\r?\n/);
    const used = new Set<string>();
    const deps: DepLocation[] = [];

    for (const { items, section } of sections) {
        for (const raw of items) {
            const parsed = parsePep508(raw);
            if (!parsed) {
                continue;
            }
            const loc = locateString(lines, raw, used);
            if (!loc) {
                continue;
            }
            const source = sources.get(normalizePackageName(parsed.packageName));
            deps.push({
                ...parsed,
                raw,
                section,
                line: loc.line,
                contentStart: loc.contentStart,
                contentEnd: loc.contentEnd,
                ...(source ? { source } : {}),
            });
        }
    }
    return deps;
}

export function parseDocument(text: string): ParsedDocument {
    let data: TOML.JsonMap;
    try {
        data = TOML.parse(text);
    } catch (err) {
        return { deps: [], error: err as Error };
    }

    const project = isTable(data.project) ? data.project : undefined;
    const projectVersion = typeof project?.version === 'string' ? project.version : undefined;
    const uv = isTable(data.tool) ? data.tool.uv : undefined;

    const sections: DepSection[] = [];
    if (project) {
        collectListSection(project.dependencies, 'project.dependencies', sections);
        collectGroupedSection(project['optional-dependencies'], 'project.optional-dependencies', sections);
    }
    collectGroupedSection(data['dependency-groups'], 'dependency-groups', sections);
    if (isTable(uv)) {
        // uv's own dev list from before PEP 735; uv still reads it.
        collectListSection(uv['dev-dependencies'], 'tool.uv.dev-dependencies', sections);
    }
    const sources = parseSources(uv);
    const defaultIndex = parseDefaultIndex(uv);

    const deps = locateDeps(text, sections, sources);

    return {
        projectVersion,
        deps,
        groups: listNames(data['dependency-groups']),
        extras: listNames(project?.['optional-dependencies']),
        ...(defaultIndex ? { defaultIndex } : {}),
    };
}

export function buildSnapshot(parsed: ParsedDocument): SnapshotState {
    const dependencyVersions = new Map<string, string>();
    for (const dep of parsed.deps) {
        if (!dep.specifier) {
            continue;
        }
        dependencyVersions.set(`${dep.section}:${dep.packageName}`, dep.specifier);
    }
    return { projectVersion: parsed.projectVersion, dependencyVersions };
}

export function hasVersionUpdates(previous: SnapshotState | undefined, current: SnapshotState): { dependencyChanged: boolean; projectVersionChanged: boolean } {
    if (!previous) {
        return { dependencyChanged: false, projectVersionChanged: false };
    }

    let dependencyChanged = false;
    for (const [key, value] of current.dependencyVersions.entries()) {
        const previousValue = previous.dependencyVersions.get(key);
        if (previousValue !== undefined && previousValue !== value) {
            dependencyChanged = true;
            break;
        }
    }

    const projectVersionChanged = previous.projectVersion !== undefined
        && current.projectVersion !== undefined
        && previous.projectVersion !== current.projectVersion;

    return { dependencyChanged, projectVersionChanged };
}

export function findDepAtPosition(parsed: ParsedDocument, line: number, character: number): DepLocation | null {
    return parsed.deps.find(d => d.line === line && character >= d.contentStart && character <= d.contentEnd) || null;
}

export function depsOnLine(parsed: ParsedDocument, line: number): DepLocation[] {
    return parsed.deps.filter(d => d.line === line);
}

export function parseRequirements(text: string): ParsedDocument {
    const lines = text.split(/\r?\n/);
    const deps: DepLocation[] = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const hashIdx = line.indexOf('#');
        const codePart = hashIdx === -1 ? line : line.slice(0, hashIdx);
        const trimmed = codePart.trim();
        if (!trimmed) {
            continue;
        }
        // Pip directives (-r, -e, -c, --index-url, etc.) and direct URL specs (pkg @ url)
        if (trimmed.startsWith('-') || trimmed.includes('@')) {
            continue;
        }

        const leading = codePart.length - codePart.trimStart().length;
        const trailingWs = codePart.length - codePart.trimEnd().length;
        let specEnd = codePart.length - trailingWs;

        // Strip PEP 508 environment marker: `pkg==1.0; python_version >= "3.8"`
        const semiRel = codePart.slice(leading, specEnd).indexOf(';');
        if (semiRel !== -1) {
            specEnd = leading + semiRel;
            while (specEnd > leading && /\s/.test(codePart[specEnd - 1])) {
                specEnd--;
            }
        }

        const specText = codePart.slice(leading, specEnd);
        const parsed = parsePep508(specText);
        if (!parsed) {
            continue;
        }

        deps.push({
            ...parsed,
            raw: specText,
            section: 'requirements',
            line: i,
            contentStart: leading,
            contentEnd: specEnd,
        });
    }

    return { deps };
}
