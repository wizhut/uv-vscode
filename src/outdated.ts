// Whether a declared dependency is behind, judged the way uv resolves it: by
// the version uv.lock holds, or by what the declared constraint admits — not
// by the number written after the operator. No `vscode` imports: unit-tested.
import { DepLocation, normalizePackageName } from './parser';
import { compareVersions, intervalContains, parseVersion, specToInterval } from './audit';

export type UncheckedReason =
    // A `[tool.uv.sources]` entry: uv takes it from git, a path, a URL, a
    // workspace member or a named index, so PyPI's versions do not apply.
    | 'source'
    // The project's default index is not PyPI.
    | 'index'
    // No constraint and no locked version: nothing to compare.
    | 'unversioned';

export type Verdict =
    | { kind: 'unchecked'; reason: UncheckedReason }
    | { kind: 'current'; latest: string; resolved?: string }
    // The constraint admits the latest version but uv.lock holds an older one;
    // the fix is a lock upgrade, not an edit.
    | { kind: 'lock-behind'; latest: string; locked: string }
    // The declared constraint (an == pin included) keeps the latest version out;
    // the fix is an edit.
    | { kind: 'constraint-excludes'; latest: string; resolved?: string };

export interface Resolution {
    version: string;
    from: 'lock' | 'pin';
}

// The exact version the dependency stands at: uv.lock's entry, else an == pin.
export function resolutionOf(dep: DepLocation, lock?: Map<string, string>): Resolution | undefined {
    const locked = lock?.get(normalizePackageName(dep.packageName));
    if (locked) {
        return { version: locked, from: 'lock' };
    }
    if ((dep.versionSpec === '==' || dep.versionSpec === '===') && dep.currentVersion && !dep.currentVersion.includes('*')) {
        return { version: dep.currentVersion, from: 'pin' };
    }
    return undefined;
}

// Why a dependency is not checked against PyPI, or undefined when it is.
export function uncheckedReason(dep: DepLocation, defaultIndex: string | undefined, lock?: Map<string, string>): UncheckedReason | undefined {
    if (dep.source) {
        return 'source';
    }
    if (defaultIndex) {
        return 'index';
    }
    if (!dep.specifier && !resolutionOf(dep, lock)) {
        return 'unversioned';
    }
    return undefined;
}

export function assess(dep: DepLocation, latest: string, defaultIndex: string | undefined, lock?: Map<string, string>): Verdict {
    const reason = uncheckedReason(dep, defaultIndex, lock);
    if (reason) {
        return { kind: 'unchecked', reason };
    }
    const resolution = resolutionOf(dep, lock);
    const latestVersion = parseVersion(latest);
    if (!latestVersion) {
        return { kind: 'current', latest, resolved: resolution?.version };
    }
    if (!intervalContains(specToInterval(dep.specifier), latestVersion)) {
        return { kind: 'constraint-excludes', latest, resolved: resolution?.version };
    }
    if (resolution?.from === 'lock') {
        const locked = parseVersion(resolution.version);
        if (locked && compareVersions(locked, latestVersion) < 0) {
            return { kind: 'lock-behind', latest, locked: resolution.version };
        }
    }
    return { kind: 'current', latest, resolved: resolution?.version };
}

// The one command that moves a locked dependency forward: the lockfile and the
// environment together, the constraint untouched.
export function upgradeCommand(packageNames: string[]): string {
    return `uv sync ${packageNames.map(n => `--upgrade-package ${n}`).join(' ')}`;
}

export function isPinned(dep: DepLocation): boolean {
    return dep.versionSpec === '==' || dep.versionSpec === '===';
}

// The diagnostic's text.
export function describe(dep: DepLocation, verdict: Verdict): string | undefined {
    switch (verdict.kind) {
        case 'lock-behind':
            return `${dep.packageName} is locked at ${verdict.locked}; ${verdict.latest} is available. Run ${upgradeCommand([dep.packageName])} to take it.`;
        case 'constraint-excludes':
            if (isPinned(dep)) {
                return `${dep.packageName} is pinned to ${dep.currentVersion}; ${verdict.latest} is available.`;
            }
            return `${dep.packageName}'s constraint ${dep.specifier} excludes the latest version, ${verdict.latest}`
                + (verdict.resolved ? ` (locked at ${verdict.resolved}).` : '.');
        default:
            return undefined;
    }
}

// A short account of where the dependency stands, for the hover.
export function sourceLabel(dep: DepLocation): string | undefined {
    const s = dep.source;
    if (!s) {
        return undefined;
    }
    switch (s.kind) {
        case 'git': return `from git: ${s.detail}`;
        case 'path': return `from path: ${s.detail}`;
        case 'url': return `from URL: ${s.detail}`;
        case 'workspace': return 'a workspace member';
        case 'index': return `from the index "${s.detail}"`;
    }
}
