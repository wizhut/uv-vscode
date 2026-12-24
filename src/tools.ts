import * as vscode from 'vscode';
import * as path from 'path';
import { Finding } from './audit';
import {
    AddTarget,
    GROUP_NAME,
    addArgs,
    checkPackageSpec,
    displayLine,
    planRemovals,
    removeArgs,
    SyncOptions,
    syncArgs,
} from './commands';

// Language-model tools for agent mode (Copilot Chat and any other client of
// `vscode.lm`). Two read what the extension already knows — the dependency
// report and the advisory check — and three change the project through uv,
// each shown to the user with its exact command before it runs.

export interface ReportRow {
    name: string;
    section: string;
    declared: string;
    locked: string;
    latest: string;
    status: string;
    note?: string;
}

export interface ToolHost {
    // The dependency file a tool works on: `filePath` when given (absolute, or
    // relative to a workspace folder), else the active editor's, else the
    // workspace's top-level pyproject.toml.
    resolveDocument(filePath?: string): Promise<vscode.TextDocument | undefined>;
    isScript(document: vscode.TextDocument): boolean;
    isPyproject(document: vscode.TextDocument): boolean;
    report(document: vscode.TextDocument): Promise<ReportRow[]>;
    // The advisories, and the dependencies that have no exact version to check;
    // null when OSV cannot be reached.
    audit(document: vscode.TextDocument): Promise<{ findings: Finding[]; unresolved: string[] } | null>;
    // Why the file could not be read (broken TOML): it then has no
    // dependencies to speak of, which is not the same as declaring none.
    parseError(document: vscode.TextDocument): string | undefined;
    // uv works on the file on disk. False when unsaved changes could not be saved.
    save(document: vscode.TextDocument): Promise<boolean>;
    sections(document: vscode.TextDocument): { name: string; section: string }[];
    // Runs `uv` with these arguments (no shell) and returns its output; the
    // process is stopped when `token` is cancelled.
    runUv(args: string[], cwd: string, token: vscode.CancellationToken): Promise<{ ok: boolean; output: string }>;
}

interface FileInput {
    filePath?: string;
}

interface ChangeInput extends FileInput {
    packages: string[];
    group?: string;
    dev?: boolean;
    optional?: string;
}

interface SyncInput extends FileInput, SyncOptions {
}

function text(value: string): vscode.LanguageModelToolResult {
    return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(value)]);
}

const OUTPUT_LIMIT = 6000;

function clip(output: string): string {
    const trimmed = output.trim();
    return trimmed.length > OUTPUT_LIMIT ? `${trimmed.slice(0, OUTPUT_LIMIT)}\n… (${trimmed.length - OUTPUT_LIMIT} more characters)` : trimmed;
}

function where(document: vscode.TextDocument): string {
    return vscode.workspace.asRelativePath(document.uri);
}

function noFile(filePath?: string): Error {
    return new Error(filePath
        ? `${filePath} is not a pyproject.toml, a requirements file or a Python script with inline metadata.`
        : 'No pyproject.toml, requirements file or PEP 723 script is open, and the workspace has no pyproject.toml. Pass filePath.');
}

async function readableDocument(host: ToolHost, filePath: string | undefined): Promise<vscode.TextDocument> {
    const document = await host.resolveDocument(filePath);
    if (!document) {
        throw noFile(filePath);
    }
    const problem = host.parseError(document);
    if (problem) {
        throw new Error(`${where(document)} could not be read, so its dependencies are unknown: ${problem}`);
    }
    return document;
}

// The place in the project a change goes to, from the tool's input.
function targetOf(host: ToolHost, document: vscode.TextDocument, input: ChangeInput): AddTarget {
    if (host.isScript(document)) {
        return { kind: 'script', path: path.basename(document.fileName) };
    }
    for (const name of [input.optional, input.group]) {
        if (name && !GROUP_NAME.test(name)) {
            throw new Error(`${JSON.stringify(name)} is not a group or extra name.`);
        }
    }
    if (input.optional) {
        return { kind: 'optional', name: input.optional };
    }
    if (input.group && input.group !== 'dev') {
        return { kind: 'group', name: input.group };
    }
    if (input.dev || input.group === 'dev') {
        return { kind: 'dev' };
    }
    return { kind: 'project' };
}

function checkPackages(packages: unknown): string[] {
    if (!Array.isArray(packages) || packages.length === 0) {
        throw new Error('packages must list at least one package.');
    }
    for (const spec of packages) {
        const problem = typeof spec === 'string' ? checkPackageSpec(spec) : 'packages must be strings.';
        if (problem) {
            throw new Error(problem);
        }
    }
    return (packages as string[]).map(p => p.trim());
}

async function projectDocument(host: ToolHost, filePath: string | undefined, verb: string): Promise<vscode.TextDocument> {
    const document = await readableDocument(host, filePath);
    if (!host.isPyproject(document) && !host.isScript(document)) {
        throw new Error(`uv ${verb} works on a pyproject.toml or a PEP 723 script, not ${where(document)}.`);
    }
    return document;
}

function plannedAdd(host: ToolHost, document: vscode.TextDocument, input: ChangeInput): string[][] {
    return [addArgs(checkPackages(input.packages), targetOf(host, document, input))];
}

function plannedRemove(host: ToolHost, document: vscode.TextDocument, input: ChangeInput): string[][] {
    const place = input.optional || input.group || input.dev ? targetOf(host, document, input) : undefined;
    const scriptName = host.isScript(document) ? path.basename(document.fileName) : undefined;
    return removeArgs(planRemovals(checkPackages(input.packages), host.sections(document), place, scriptName));
}

function plannedSync(host: ToolHost, document: vscode.TextDocument, input: SyncInput): string[][] {
    if (input.upgradePackages) {
        checkPackages(input.upgradePackages);
    }
    for (const name of [...(input.groups ?? []), ...(input.extras ?? [])]) {
        if (typeof name !== 'string' || !GROUP_NAME.test(name)) {
            throw new Error(`${JSON.stringify(name)} is not a group or extra name.`);
        }
    }
    const args = syncArgs({
        upgradeAll: input.upgradeAll,
        upgradePackages: input.upgradePackages,
        // A script has no groups or extras.
        ...(host.isScript(document) ? {} : {
            groups: input.groups,
            allGroups: input.allGroups,
            extras: input.extras,
            allExtras: input.allExtras,
            noDev: input.noDev,
        }),
    });
    if (host.isScript(document)) {
        args.push('--script', path.basename(document.fileName));
    }
    return [args];
}

function changeTool<T extends FileInput>(
    host: ToolHost,
    verb: string,
    plan: (host: ToolHost, document: vscode.TextDocument, input: T) => string[][],
): vscode.LanguageModelTool<T> {
    return {
        async prepareInvocation(options) {
            const document = await projectDocument(host, options.input.filePath, verb);
            const commands = plan(host, document, options.input);
            return {
                invocationMessage: `Running ${commands.map(displayLine).join(', then ')}`,
                confirmationMessages: {
                    title: `Run uv ${verb}?`,
                    message: new vscode.MarkdownString(
                        `For \`${where(document)}\`, in its directory:\n\n` +
                        commands.map(c => `\`\`\`\n${displayLine(c)}\n\`\`\``).join('\n'),
                    ),
                },
            };
        },
        async invoke(options, token) {
            const document = await projectDocument(host, options.input.filePath, verb);
            if (!(await host.save(document))) {
                throw new Error(`${where(document)} has unsaved changes that could not be saved, so nothing was run.`);
            }
            const commands = plan(host, document, options.input);
            const dir = path.dirname(document.fileName);
            const parts: string[] = [];
            for (const command of commands) {
                if (token.isCancellationRequested) {
                    throw new vscode.CancellationError();
                }
                const { ok, output } = await host.runUv(command.slice(1), dir, token);
                if (token.isCancellationRequested) {
                    throw new vscode.CancellationError();
                }
                parts.push(`$ ${displayLine(command)}\n${clip(output) || '(no output)'}`);
                if (!ok) {
                    parts.push(`The command failed; nothing after it was run.`);
                    break;
                }
            }
            return text(parts.join('\n\n'));
        },
    };
}

export function registerTools(host: ToolHost): vscode.Disposable[] {
    // Editors built on VS Code without the language-model API (or with it
    // turned off) have no `lm.registerTool`; the extension works without it.
    const lm = (vscode as unknown as { lm?: { registerTool?: typeof vscode.lm.registerTool } }).lm;
    if (!lm || typeof lm.registerTool !== 'function') {
        return [];
    }

    const dependencies: vscode.LanguageModelTool<FileInput> = {
        prepareInvocation() {
            return { invocationMessage: 'Reading dependencies against uv.lock and PyPI' };
        },
        async invoke(options) {
            const document = await readableDocument(host, options.input.filePath);
            const rows = await host.report(document);
            if (rows.length === 0) {
                return text(`${where(document)} declares no dependencies.`);
            }
            const lines = [
                `Dependencies of ${where(document)} (status: current, lock-behind = the constraint admits PyPI's latest but uv.lock holds an older version — fix with uv sync --upgrade-package, constraint-excludes = the declared pin or range keeps the latest out — fix by editing the constraint, unchecked = not from PyPI or no version to compare).`,
                '',
                '| package | section | declared | locked | latest | status |',
                '|---|---|---|---|---|---|',
                ...rows.map(r => `| ${r.name} | ${r.section} | ${r.declared || 'any'} | ${r.locked || '—'} | ${r.latest || '—'} | ${r.status}${r.note ? ` (${r.note})` : ''} |`),
            ];
            return text(lines.join('\n'));
        },
    };

    const security: vscode.LanguageModelTool<FileInput> = {
        async prepareInvocation(options) {
            const enabled = vscode.workspace.getConfiguration('uv').get<boolean>('security.enabled', false);
            return {
                invocationMessage: 'Checking dependencies against the OSV advisory database',
                // The names and versions leave the machine; the user has
                // agreed to that already only when background checks are on.
                ...(enabled ? {} : {
                    confirmationMessages: {
                        title: 'Check dependencies with OSV?',
                        message: 'The names and versions of the declared dependencies will be sent to api.osv.dev.',
                    },
                }),
            };
        },
        async invoke(options) {
            const document = await readableDocument(host, options.input.filePath);
            const audit = await host.audit(document);
            if (audit === null) {
                throw new Error('The OSV advisory database could not be reached.');
            }
            const { findings, unresolved } = audit;
            const unchecked = unresolved.length === 0 ? '' :
                `\n\nNot checked at an exact version (no lock entry or == pin): ${unresolved.join(', ')}. The ranges they declare may admit affected versions.`;
            if (findings.length === 0) {
                return text(unresolved.length === 0
                    ? `No known advisories affect the declared dependencies of ${where(document)} (versions from uv.lock or == pins).`
                    : `No advisories found in ${where(document)} for the dependencies that have an exact version.${unchecked}`);
            }
            const lines = findings.map(f => {
                const id = f.aliases.find(a => a.startsWith('CVE-')) ?? f.id;
                const version = f.resolvedVersion ?? 'declared range';
                const fix = f.recommendedFix ? `fixed in ${f.recommendedFix}` : 'no fixed version';
                return `- ${f.packageName} ${version}: ${id} (${f.severity}) — ${f.summary}; ${fix}. https://osv.dev/vulnerability/${f.id}`;
            });
            return text(`${findings.length} advisor${findings.length === 1 ? 'y' : 'ies'} in ${where(document)}:\n${lines.join('\n')}${unchecked}`);
        },
    };

    return [
        lm.registerTool('practical-uv_dependencies', dependencies),
        lm.registerTool('practical-uv_security', security),
        lm.registerTool('practical-uv_add', changeTool<ChangeInput>(host, 'add', plannedAdd)),
        lm.registerTool('practical-uv_remove', changeTool<ChangeInput>(host, 'remove', plannedRemove)),
        lm.registerTool('practical-uv_sync', changeTool<SyncInput>(host, 'sync', plannedSync)),
    ];
}

