import * as vscode from 'vscode';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import {
    DepLocation,
    ParsedDocument,
    SnapshotState,
    buildSnapshot,
    depsOnLine,
    findDepAtPosition,
    hasVersionUpdates,
    parseDocument,
    parseRequirements,
    normalizePackageName,
} from './parser';
import {
    Finding,
    OsvClient,
    OsvVulnerability,
    Severity,
    auditDependencies,
    parseUvLock,
    resolveVersion,
    unresolvedNames,
} from './audit';
import {
    Verdict,
    assess,
    describe,
    isPinned,
    resolutionOf,
    sourceLabel,
    uncheckedReason,
    upgradeCommand,
} from './outdated';
import {
    IncludedRequirements,
    classifyRequirementsFile,
    collectMainIncludes,
    convertChoices,
    convertCommands,
    convertPrompt,
} from './convert';
import { ParsedScript, findScriptBlock, mayHaveScriptBlock, parseScript, scriptLockPath } from './script';
import {
    AddTarget,
    GROUP_NAME,
    InitKind,
    SyncOptions,
    VENV_DIRS,
    activateCommand,
    addArgs,
    checkFileName,
    checkPackageSpec,
    displayLine,
    groupsAndExtras,
    initArgs,
    installOptions,
    lockPackageNames,
    pypiProjectUrl,
    pypiSearchUrl,
    removeArgs,
    runScriptArgs,
    splitPackageInput,
    syncArgs,
    targetLabel,
    targetOfSection,
    toLine,
} from './commands';
import { ReportRow, registerTools } from './tools';

const pypiCache = new Map<string, any>();

const FALLBACK_PYTHON_VERSIONS = [
    '3.14', '3.13', '3.12', '3.11', '3.10',
    '3.9', '3.8', '3.7', '3.6', '3.5',
    '3.4', '3.3', '3.2', '3.1', '3.0',
];

let pythonVersionCache: { quickFix: string[]; all: string[] } | null = null;

function isPyprojectTomlDocument(document: vscode.TextDocument): boolean {
    const scheme = document.uri.scheme;
    if (scheme === 'output' || scheme === 'debug') {
        return false;
    }
    return path.basename(document.fileName).toLowerCase() === 'pyproject.toml';
}

function isRequirementsTxtDocument(document: vscode.TextDocument): boolean {
    const scheme = document.uri.scheme;
    if (scheme === 'output' || scheme === 'debug') {
        return false;
    }
    const base = path.basename(document.fileName).toLowerCase();
    if (base === 'requirements.txt') {
        return true;
    }
    if (/^requirements[-_].+\.txt$/.test(base)) {
        return true;
    }
    if (base.endsWith('.txt') && path.basename(path.dirname(document.fileName)).toLowerCase() === 'requirements') {
        return true;
    }
    return false;
}

// A Python file that carries PEP 723 inline metadata (`# /// script`). A plain
// substring test comes first: most Python files have none, and this runs on
// every edit. A file that only mentions the marker has no block.
function isScriptDocument(document: vscode.TextDocument): boolean {
    const scheme = document.uri.scheme;
    if (scheme === 'output' || scheme === 'debug') {
        return false;
    }
    if (!isPythonDocument(document)) {
        return false;
    }
    const text = document.getText();
    return mayHaveScriptBlock(text) && findScriptBlock(text) !== undefined;
}

function isPythonDocument(document: vscode.TextDocument): boolean {
    return document.languageId === 'python' || /\.pyw?$/i.test(document.fileName);
}

function isSupportedDocument(document: vscode.TextDocument): boolean {
    return isPyprojectTomlDocument(document) || isRequirementsTxtDocument(document) || isScriptDocument(document);
}

const OPEN_A_FILE = 'Open a pyproject.toml, a requirements file or a Python script with inline metadata (# /// script) first.';

async function fetchPythonVersions(): Promise<{ quickFix: string[]; all: string[] }> {
    if (pythonVersionCache) {
        return pythonVersionCache;
    }
    return new Promise((resolve) => {
        https.get('https://endoflife.date/api/python.json', (res: any) => {
            if (res.statusCode !== 200) {
                resolve({ quickFix: FALLBACK_PYTHON_VERSIONS.slice(0, 5), all: FALLBACK_PYTHON_VERSIONS });
                return;
            }
            let data = '';
            res.on('data', (chunk: any) => data += chunk);
            res.on('end', () => {
                try {
                    const cycles: Array<{ cycle: string; latest: string }> = JSON.parse(data);
                    const python3 = cycles.filter(c => {
                        const parts = c.cycle.split('.');
                        return parseInt(parts[0], 10) === 3;
                    });
                    const quickFix = python3
                        .filter(c => parseInt(c.cycle.split('.')[1], 10) >= 10)
                        .map(c => c.latest);
                    const all = python3
                        .filter(c => parseInt(c.cycle.split('.')[1], 10) >= 1)
                        .map(c => c.latest);
                    pythonVersionCache = { quickFix, all };
                    resolve(pythonVersionCache);
                } catch {
                    resolve({ quickFix: FALLBACK_PYTHON_VERSIONS.slice(0, 5), all: FALLBACK_PYTHON_VERSIONS });
                }
            });
        }).on('error', () => {
            resolve({ quickFix: FALLBACK_PYTHON_VERSIONS.slice(0, 5), all: FALLBACK_PYTHON_VERSIONS });
        });
    });
}

async function fetchPypiData(packageName: string): Promise<any> {
    if (pypiCache.has(packageName)) {
        return pypiCache.get(packageName);
    }
    return new Promise((resolve, reject) => {
        https.get(`https://pypi.org/pypi/${packageName}/json`, (res: any) => {
            if (res.statusCode !== 200) {
                reject(new Error(`Status: ${res.statusCode}`));
                return;
            }
            let data = '';
            res.on('data', (chunk: any) => data += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    pypiCache.set(packageName, parsed);
                    resolve(parsed);
                } catch (e) {
                    reject(e);
                }
            });
        }).on('error', reject);
    });
}

export function activate(context: vscode.ExtensionContext) {
    const outputChannel = vscode.window.createOutputChannel('UV PyPI');
    vscode.window.setStatusBarMessage('Practical UV extension active', 5000);
    const pyprojectSelector: vscode.DocumentSelector = [
        { language: 'toml', pattern: '**/pyproject.toml' },
        { pattern: '**/pyproject.toml' }
    ];

    const supportedSelector: vscode.DocumentSelector = [
        ...(pyprojectSelector as vscode.DocumentFilter[]),
        { pattern: '**/requirements.txt' },
        { pattern: '**/requirements-*.txt' },
        { pattern: '**/requirements_*.txt' },
        { pattern: '**/requirements/*.txt' },
        // PEP 723 scripts; every provider still checks for the block itself.
        { language: 'python' },
    ];

    // One `uv` terminal per directory: a command bound to a project or a
    // script runs where that project or script is, whatever an earlier
    // command left the shell's directory as.
    const terminalCwd = (terminal: vscode.Terminal): string | undefined => {
        const cwd = (terminal.creationOptions as vscode.TerminalOptions).cwd;
        return typeof cwd === 'string' ? cwd : cwd?.fsPath;
    };
    // Several commands go as separate lines rather than joined with `&&`,
    // which Windows PowerShell 5 does not know.
    const runInTerminal = (commandName: string, commandText: string | string[], cwd?: string) => {
        let terminal = vscode.window.terminals.find(t =>
            t.exitStatus === undefined && t.name.startsWith('uv') && terminalCwd(t) === cwd);
        if (!terminal) {
            const folder = cwd ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd)) : undefined;
            const name = !cwd || (folder && folder.uri.fsPath === cwd)
                ? 'uv'
                : `uv: ${vscode.workspace.asRelativePath(cwd)}`;
            terminal = vscode.window.createTerminal({ name, ...(cwd ? { cwd } : {}) });
        }
        terminal.show();
        for (const line of Array.isArray(commandText) ? commandText : [commandText]) {
            terminal.sendText(line);
        }
        outputChannel.appendLine(`[terminal] ${cwd ?? '.'}: ${commandName}`);
    };

    // Runs uv commands in the terminal, unless one holds a name that is not
    // safe there: file, group and extra names come from the repository.
    const runCommands = (commands: string[][], cwd?: string) => {
        let lines: string[];
        try {
            lines = commands.map(toLine);
        } catch (e: any) {
            vscode.window.showWarningMessage(e.message);
            return;
        }
        runInTerminal(lines.join('; '), lines, cwd);
    };

    // uv reads and writes the file on disk, so unsaved changes are saved
    // before a command that edits it. The save handler is told not to offer a
    // sync for that save: a uv command follows it anyway.
    const quietSaves = new Set<string>();
    async function saveFirst(document: vscode.TextDocument): Promise<boolean> {
        if (!document.isDirty) {
            return true;
        }
        const key = document.uri.toString();
        quietSaves.add(key);
        if (await document.save()) {
            return true;
        }
        quietSaves.delete(key);
        vscode.window.showWarningMessage(`${vscode.workspace.asRelativePath(document.uri)} could not be saved, so nothing was run.`);
        return false;
    }

    // Broken TOML reads as a file with no dependencies; say what it is instead.
    function reportParseError(document: vscode.TextDocument): boolean {
        const error = getParsedDocument(document).error;
        if (error) {
            vscode.window.showErrorMessage(`${vscode.workspace.asRelativePath(document.uri)} could not be read: ${error.message.split('\n')[0]}`);
        }
        return !!error;
    }

    const isDirectory = async (uri: vscode.Uri): Promise<boolean> =>
        vscode.workspace.fs.stat(uri).then(s => (s.type & vscode.FileType.Directory) !== 0, () => false);

    // The project a command acts on: the explorer's file when the command came
    // from a context menu, else the active editor's pyproject.toml or script,
    // else the workspace's top-level pyproject.toml (asked for when there are
    // several). undefined: there is none; null: the user closed the picker, and
    // nothing may run.
    async function pickProject(uri?: vscode.Uri, allowScript = false): Promise<vscode.TextDocument | undefined | null> {
        const candidates: vscode.Uri[] = [];
        if (uri instanceof vscode.Uri && !(await isDirectory(uri))) {
            candidates.push(uri);
        }
        const active = vscode.window.activeTextEditor?.document;
        if (active) {
            candidates.push(active.uri);
        }
        for (const candidate of candidates) {
            const document = await vscode.workspace.openTextDocument(candidate);
            if (isPyprojectTomlDocument(document) || (allowScript && isScriptDocument(document))) {
                return document;
            }
            if (isRequirementsTxtDocument(document) || isPythonDocument(document)) {
                // A file of the project: its nearest pyproject.toml.
                const found = await nearestPyproject(document.uri);
                if (found) {
                    return vscode.workspace.openTextDocument(found);
                }
            }
        }
        const all = await vscode.workspace.findFiles('**/pyproject.toml', '**/{node_modules,.venv,venv,.tox,site-packages}/**', 50);
        if (all.length === 0) {
            return undefined;
        }
        all.sort((a, b) => a.fsPath.split(path.sep).length - b.fsPath.split(path.sep).length || a.fsPath.localeCompare(b.fsPath));
        if (all.length === 1) {
            return vscode.workspace.openTextDocument(all[0]);
        }
        const picked = await vscode.window.showQuickPick(
            all.map(u => ({ label: vscode.workspace.asRelativePath(u), uri: u })),
            { title: 'Which project?' },
        );
        return picked ? vscode.workspace.openTextDocument(picked.uri) : null;
    }

    async function nearestPyproject(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
        const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
        let dir = path.dirname(uri.fsPath);
        for (let depth = 0; depth < 12; depth++) {
            const candidate = vscode.Uri.file(path.join(dir, 'pyproject.toml'));
            try {
                await vscode.workspace.fs.stat(candidate);
                return candidate;
            } catch {
                // keep looking
            }
            const parent = path.dirname(dir);
            if (!folder || dir === folder || parent === dir) {
                return undefined;
            }
            dir = parent;
        }
        return undefined;
    }

    // The directory a project-wide command runs in: the chosen project's, or
    // the first workspace folder when there is no pyproject.toml anywhere. A
    // folder from the explorer's menu is the directory itself. null: cancelled.
    async function projectDir(uri?: vscode.Uri): Promise<{ dir?: string } | null> {
        if (uri instanceof vscode.Uri && await isDirectory(uri)) {
            return { dir: uri.fsPath };
        }
        const document = await pickProject(uri);
        if (document === null) {
            return null;
        }
        return { dir: document ? path.dirname(document.fileName) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath };
    }

    const runProjectCommand = async (args: string[], uri?: vscode.Uri) => {
        const project = await projectDir(uri);
        if (project) {
            runCommands([args], project.dir);
        }
    };

    const uvSyncCmd = vscode.commands.registerCommand('uv.sync', async (uri?: vscode.Uri) => {
        await runProjectCommand(syncArgs(), uri);
    });

    // `uv sync` installs the project and the dev group; this picks what else
    // goes in, or what stays out, from the groups and extras the file declares.
    const uvSyncWithCmd = vscode.commands.registerCommand('uv.syncWith', async (uri?: vscode.Uri) => {
        const document = await pickProject(uri);
        if (document === null) {
            return;
        }
        if (!document) {
            vscode.window.showWarningMessage('No pyproject.toml in this workspace.');
            return;
        }
        if (reportParseError(document)) {
            return;
        }
        const { groups, extras } = groupsAndExtras(getParsedDocument(document));
        type Item = vscode.QuickPickItem & { apply: (o: SyncOptions) => void };
        const items: Item[] = [];
        if (groups.length > 0) {
            items.push({ label: 'Groups', kind: vscode.QuickPickItemKind.Separator, apply: () => undefined });
            items.push({ label: 'All groups', description: '--all-groups', apply: o => { o.allGroups = true; } });
            for (const g of groups) {
                items.push({ label: g, description: `--group ${g}`, apply: o => { (o.groups ??= []).push(g); } });
            }
        }
        if (extras.length > 0) {
            items.push({ label: 'Extras', kind: vscode.QuickPickItemKind.Separator, apply: () => undefined });
            items.push({ label: 'All extras', description: '--all-extras', apply: o => { o.allExtras = true; } });
            for (const e of extras) {
                items.push({ label: e, description: `--extra ${e}`, apply: o => { (o.extras ??= []).push(e); } });
            }
        }
        items.push({ label: 'Options', kind: vscode.QuickPickItemKind.Separator, apply: () => undefined });
        items.push({ label: 'Without the dev group', description: '--no-dev', apply: o => { o.noDev = true; } });
        items.push({ label: 'Upgrade every package', description: '--upgrade', apply: o => { o.upgradeAll = true; } });
        const picked = await vscode.window.showQuickPick(items, {
            title: `uv sync ${vscode.workspace.asRelativePath(document.uri)} with…`,
            canPickMany: true,
            placeHolder: 'Nothing picked: a plain uv sync',
        });
        if (!picked) {
            return;
        }
        const options: SyncOptions = {};
        for (const item of picked) {
            item.apply(options);
        }
        runCommands([syncArgs(options)], path.dirname(document.fileName));
    });

    // A new terminal in the project's directory with its environment
    // activated, for the shell VS Code opens. No environment yet: offer to
    // make one.
    const uvActivateCmd = vscode.commands.registerCommand('uv.activateVenv', async (uri?: vscode.Uri) => {
        const project = await projectDir(uri);
        if (!project) {
            return;
        }
        const dir = project.dir;
        if (!dir) {
            vscode.window.showWarningMessage('Open a folder first.');
            return;
        }
        let venv: string | undefined;
        for (const candidate of VENV_DIRS) {
            try {
                await vscode.workspace.fs.stat(vscode.Uri.file(path.join(dir, candidate, 'pyvenv.cfg')));
                venv = candidate;
                break;
            } catch {
                // not this one
            }
        }
        if (!venv) {
            const hasProject = await vscode.workspace.fs.stat(vscode.Uri.file(path.join(dir, 'pyproject.toml'))).then(() => true, () => false);
            const create = hasProject ? 'Run uv sync' : 'Run uv venv';
            const choice = await vscode.window.showWarningMessage(
                `${vscode.workspace.asRelativePath(dir) || path.basename(dir)} has no virtual environment yet.`, create);
            if (choice) {
                const line = hasProject ? 'uv sync' : 'uv venv';
                runInTerminal(line, line, dir);
            }
            return;
        }
        const shell = vscode.env.shell || (process.platform === 'win32' ? 'powershell.exe' : '/bin/sh');
        const terminal = vscode.window.createTerminal({ name: `${venv} (${path.basename(dir)})`, cwd: dir });
        terminal.show();
        terminal.sendText(activateCommand(process.platform, shell, venv));
    });

    async function askPackages(prompt: string): Promise<string[] | undefined> {
        const input = await vscode.window.showInputBox({
            prompt,
            placeHolder: 'requests django>=5,<6 httpx[http2]',
            validateInput: value => {
                const specs = splitPackageInput(value);
                if (specs.length === 0) {
                    return 'Enter at least one package name.';
                }
                for (const spec of specs) {
                    const problem = checkPackageSpec(spec);
                    if (problem) {
                        return problem;
                    }
                }
                return undefined;
            },
        });
        return input ? splitPackageInput(input) : undefined;
    }

    // `uv add` into the place the user picks: the project, the dev group,
    // another dependency group or an extra the project already declares, or a
    // script's own metadata.
    async function addPackages(uri: vscode.Uri | undefined, fixed?: AddTarget) {
        const document = await pickProject(uri, true);
        if (document === null) {
            return;
        }
        if (!document) {
            vscode.window.showWarningMessage('No pyproject.toml in this workspace. Run "UV: Initialize Project" first.');
            return;
        }
        if (reportParseError(document)) {
            return;
        }
        const script = isScriptDocument(document);
        let target: AddTarget | undefined = script ? { kind: 'script', path: path.basename(document.fileName) } : fixed;
        if (!target) {
            const { groups, extras } = groupsAndExtras(getParsedDocument(document));
            const places: AddTarget[] = [
                { kind: 'project' },
                { kind: 'dev' },
                ...groups.map(name => ({ kind: 'group' as const, name })),
                ...extras.map(name => ({ kind: 'optional' as const, name })),
            ];
            const items: (vscode.QuickPickItem & { target?: AddTarget; ask?: 'group' | 'optional' })[] = [
                ...places.map(t => ({ label: targetLabel(t), description: `${displayLine(addArgs([], t))} …`, target: t })),
                { label: 'Another dependency group…', description: 'uv add --group <name>', ask: 'group' as const },
                { label: 'Another extra…', description: 'uv add --optional <name>', ask: 'optional' as const },
            ];
            const picked = await vscode.window.showQuickPick(items, { title: `Add to ${vscode.workspace.asRelativePath(document.uri)}` });
            if (!picked) {
                return;
            }
            if (picked.ask) {
                const name = await vscode.window.showInputBox({
                    prompt: picked.ask === 'group' ? 'Name of the dependency group' : 'Name of the extra',
                    validateInput: v => GROUP_NAME.test(v.trim()) ? undefined : 'Letters, digits, ".", "_" and "-" only, starting and ending with a letter or digit.',
                });
                if (!name) {
                    return;
                }
                target = { kind: picked.ask, name: name.trim() };
            } else {
                target = picked.target;
            }
        }
        if (!target) {
            return;
        }
        if (target.kind === 'script') {
            const problem = checkFileName(target.path);
            if (problem) {
                vscode.window.showWarningMessage(problem);
                return;
            }
        }
        const packages = await askPackages(`Packages to add to the ${targetLabel(target)} (uv add)`);
        if (!packages || !(await saveFirst(document))) {
            return;
        }
        runCommands([addArgs(packages, target)], path.dirname(document.fileName));
    }

    const uvAddCmd = vscode.commands.registerCommand('uv.add', (uri?: vscode.Uri) => addPackages(uri));
    const uvAddDevCmd = vscode.commands.registerCommand('uv.addDev', (uri?: vscode.Uri) => addPackages(uri, { kind: 'dev' }));

    const uvRemoveCmd = vscode.commands.registerCommand('uv.remove', async (uri?: vscode.Uri) => {
        const document = await pickProject(uri, true);
        if (document === null) {
            return;
        }
        if (!document) {
            vscode.window.showWarningMessage('No pyproject.toml in this workspace.');
            return;
        }
        if (reportParseError(document)) {
            return;
        }
        const scriptName = isScriptDocument(document) ? path.basename(document.fileName) : undefined;
        const parsed = getParsedDocument(document);
        const items = parsed.deps
            .map(dep => ({ dep, target: targetOfSection(dep.section, scriptName) }))
            .filter((x): x is { dep: DepLocation; target: AddTarget } => !!x.target)
            .map(({ dep, target }) => ({
                label: dep.packageName,
                description: dep.specifier || undefined,
                detail: targetLabel(target),
                name: dep.packageName,
                target,
            }));
        if (items.length === 0) {
            vscode.window.showInformationMessage(`${vscode.workspace.asRelativePath(document.uri)} declares no dependencies.`);
            return;
        }
        const picked = await vscode.window.showQuickPick(items, {
            title: `Remove from ${vscode.workspace.asRelativePath(document.uri)} (uv remove)`,
            canPickMany: true,
            matchOnDetail: true,
        });
        if (!picked || picked.length === 0) {
            return;
        }
        if (scriptName && checkFileName(scriptName)) {
            vscode.window.showWarningMessage(checkFileName(scriptName)!);
            return;
        }
        if (await saveFirst(document)) {
            runCommands(removeArgs(picked.map(p => ({ name: p.name, target: p.target }))), path.dirname(document.fileName));
        }
    });

    const uvSearchCmd = vscode.commands.registerCommand('uv.searchPackage', async () => {
        const query = await vscode.window.showInputBox({ prompt: 'Search PyPI for', placeHolder: 'http client' });
        if (!query?.trim()) {
            return;
        }
        // An exact project name goes to its page; anything else to the search.
        const name = query.trim();
        if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
            try {
                await fetchPypiData(name);
                vscode.env.openExternal(vscode.Uri.parse(pypiProjectUrl(name)));
                return;
            } catch {
                // not a project name
            }
        }
        vscode.env.openExternal(vscode.Uri.parse(pypiSearchUrl(name)));
    });

    const uvRunCmd = vscode.commands.registerCommand('uv.run', async (uri?: vscode.Uri) => {
        const commandToRun = await vscode.window.showInputBox({
            prompt: 'The command to run in the project\'s environment (uv run …)',
            placeHolder: 'pytest -q'
        });
        if (commandToRun) {
            const project = await projectDir(uri);
            if (project) {
                runInTerminal('uv run', `uv run ${commandToRun}`, project.dir);
            }
        }
    });

    const uvInitCmd = vscode.commands.registerCommand('uv.init', async (uri?: vscode.Uri) => {
        const folder = uri instanceof vscode.Uri
            ? vscode.workspace.getWorkspaceFolder(uri)
            : vscode.workspace.workspaceFolders?.length === 1
                ? vscode.workspace.workspaceFolders[0]
                : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Where to create the project' });
        if (!folder) {
            vscode.window.showWarningMessage('Open a folder first.');
            return;
        }
        // A folder from the explorer's menu is the directory to initialise.
        let dir = folder.uri.fsPath;
        if (uri instanceof vscode.Uri) {
            try {
                const stat = await vscode.workspace.fs.stat(uri);
                dir = stat.type & vscode.FileType.Directory ? uri.fsPath : path.dirname(uri.fsPath);
            } catch {
                // keep the workspace folder
            }
        }
        try {
            await vscode.workspace.fs.stat(vscode.Uri.file(path.join(dir, 'pyproject.toml')));
            vscode.window.showWarningMessage(`${vscode.workspace.asRelativePath(dir) || folder.name} already has a pyproject.toml.`);
            return;
        } catch {
            // none: go on
        }
        const kinds: (vscode.QuickPickItem & { init: InitKind })[] = [
            { label: 'Application', description: 'uv init --app --no-package', detail: 'A main.py, a pyproject.toml, a README and a .python-version', init: 'app' },
            { label: 'Packaged application', description: 'uv init --package', detail: 'A src/ package with a build backend and a command-line entry point', init: 'package' },
            { label: 'Library', description: 'uv init --lib', detail: 'A src/ package with a build backend and a py.typed marker', init: 'lib' },
            { label: 'pyproject.toml only', description: 'uv init --bare', detail: 'Nothing but the pyproject.toml', init: 'bare' },
        ];
        const picked = await vscode.window.showQuickPick(kinds, { title: `New uv project in ${vscode.workspace.asRelativePath(dir) || folder.name}` });
        if (picked) {
            runCommands([initArgs(picked.init)], dir);
        }
    });

    const uvLockCmd = vscode.commands.registerCommand('uv.lock', async (uri?: vscode.Uri) => {
        await runProjectCommand(['uv', 'lock'], uri);
    });

    const uvUpgradeAllCmd = vscode.commands.registerCommand('uv.upgradeAll', async (uri?: vscode.Uri) => {
        await runProjectCommand(syncArgs({ upgradeAll: true }), uri);
    });

    const uvVenvCmd = vscode.commands.registerCommand('uv.venv', async (uri?: vscode.Uri) => {
        await runProjectCommand(['uv', 'venv'], uri);
    });

    const uvCacheCmd = vscode.commands.registerCommand('uv.cacheClean', async () => {
        const picked = await vscode.window.showQuickPick([
            { label: 'Prune', description: 'uv cache prune', detail: 'Remove only the entries nothing uses any more', args: ['uv', 'cache', 'prune'] },
            { label: 'Clean', description: 'uv cache clean', detail: 'Remove the whole cache; every package is downloaded again', args: ['uv', 'cache', 'clean'] },
        ], { title: 'uv cache' });
        if (picked) {
            runCommands([picked.args], vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
        }
    });

    async function pickPython(title: string): Promise<string | undefined> {
        const versions = await fetchPythonVersions();
        // Minor versions (3.13) first: uv picks the latest patch of each.
        const minors = [...new Set(versions.all.map(v => v.split('.').slice(0, 2).join('.')))];
        return vscode.window.showQuickPick([...minors, ...versions.all.filter(v => !minors.includes(v))], { title });
    }

    const uvPythonInstallCmd = vscode.commands.registerCommand('uv.pythonInstall', async () => {
        const version = await pickPython('Install a Python with uv (uv python install)');
        if (version) {
            runCommands([['uv', 'python', 'install', version]], vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
        }
    });

    const uvPythonPinCmd = vscode.commands.registerCommand('uv.pythonPin', async (uri?: vscode.Uri) => {
        const project = await projectDir(uri);
        if (!project) {
            return;
        }
        const version = await pickPython(`Pin the project's Python (uv python pin writes .python-version)`);
        if (version) {
            runCommands([['uv', 'python', 'pin', version]], project.dir);
        }
    });

    const uvxCmd = vscode.commands.registerCommand('uv.runTool', async () => {
        const command = await vscode.window.showInputBox({
            prompt: 'A tool to run in a throwaway environment (uvx …)',
            placeHolder: 'ruff check .',
        });
        if (command) {
            const project = await projectDir();
            if (project) {
                runInTerminal('uvx', `uvx ${command}`, project.dir);
            }
        }
    });

    const uvToolInstallCmd = vscode.commands.registerCommand('uv.installTool', async () => {
        const packages = await askPackages('A tool to install for every shell (uv tool install)');
        if (packages) {
            runCommands(packages.map(p => ['uv', 'tool', 'install', p]), vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
        }
    });

    // ---- PEP 723 scripts ---------------------------------------------------

    async function pickScript(uri?: vscode.Uri): Promise<vscode.Uri | undefined> {
        const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
        // A script may have no extension (a `uv run --script` shebang): its
        // language says it is Python.
        const document = target && !(await isDirectory(target)) ? await vscode.workspace.openTextDocument(target) : undefined;
        if (!target || !document || !isPythonDocument(document)) {
            vscode.window.showWarningMessage('Open a Python file first.');
            return undefined;
        }
        if (document.isUntitled) {
            vscode.window.showWarningMessage('Save the script to a file first.');
            return undefined;
        }
        if (!(await saveFirst(document))) {
            return undefined;
        }
        const problem = checkFileName(path.basename(target.fsPath));
        if (problem) {
            vscode.window.showWarningMessage(problem);
            return undefined;
        }
        return target;
    }

    const runScriptCmd = vscode.commands.registerCommand('uv.runScript', async (uri?: vscode.Uri) => {
        const script = await pickScript(uri);
        if (script) {
            runCommands([runScriptArgs(path.basename(script.fsPath))], path.dirname(script.fsPath));
        }
    });

    const addScriptDepCmd = vscode.commands.registerCommand('uv.addScriptDependency', async (uri?: vscode.Uri) => {
        const script = await pickScript(uri);
        if (!script) {
            return;
        }
        const packages = await askPackages(`Packages to declare in ${path.basename(script.fsPath)}'s inline metadata (uv add --script)`);
        if (packages) {
            runCommands([addArgs(packages, { kind: 'script', path: path.basename(script.fsPath) })], path.dirname(script.fsPath));
        }
    });

    const lockScriptCmd = vscode.commands.registerCommand('uv.lockScript', async (uri?: vscode.Uri) => {
        const script = await pickScript(uri);
        if (script) {
            runCommands([['uv', 'lock', '--script', path.basename(script.fsPath)]], path.dirname(script.fsPath));
        }
    });

    // `uv sync --script` makes the script's own environment, `uv python find
    // --script` names its interpreter, and the Python extension is told to use
    // it — through its API when it is installed, else through the setting it
    // reads for a workspace with no interpreter chosen yet. `quiet` is the
    // automatic mode: progress in the status bar, failures in the output
    // channel, no message when it works.
    async function prepareScriptEnvironment(script: vscode.Uri, quiet: boolean): Promise<string | undefined> {
        const uv = await findUv();
        if (!uv) {
            if (!quiet) {
                offerUvInstall(true);
            }
            return undefined;
        }
        const name = path.basename(script.fsPath);
        const cwd = path.dirname(script.fsPath);
        return vscode.window.withProgress(
            {
                location: quiet ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
                title: `Preparing ${name}'s environment (uv sync --script)…`,
            },
            async () => {
                const sync = await runUv(uv, ['sync', '--script', name, '--no-progress'], cwd, { allowDownloads: true, timeoutMs: 600_000 });
                if (sync.code !== 0) {
                    throw new Error(sync.stderr.trim() || `uv sync --script exited with ${sync.code}`);
                }
                const find = await runUv(uv, ['python', 'find', '--script', name], cwd, { allowDownloads: true });
                if (find.code !== 0 || !find.stdout.trim()) {
                    throw new Error(find.stderr.trim() || 'uv python find --script found no interpreter (it needs uv 0.6 or later).');
                }
                return find.stdout.trim().split(/\r?\n/).pop()!;
            },
        ).then(p => p, (e: Error) => {
            outputChannel.appendLine(`[script] ${name}: ${e.message}`);
            const message = `Could not prepare ${name}'s environment: ${e.message.split('\n')[0]}`;
            if (quiet) {
                vscode.window.showWarningMessage(message, 'Show Output').then(c => c && outputChannel.show());
            } else {
                vscode.window.showErrorMessage(message);
            }
            return undefined;
        });
    }

    async function pointPythonAt(script: vscode.Uri, interpreter: string, quiet: boolean) {
        const name = path.basename(script.fsPath);
        const scope = vscode.workspace.getWorkspaceFolder(script) ?? script;
        const python = vscode.extensions.getExtension<any>('ms-python.python');
        if (python) {
            try {
                const api = python.isActive ? python.exports : await python.activate();
                if (api?.environments) {
                    if (api.environments.getActiveEnvironmentPath?.(scope)?.path === interpreter) {
                        return;
                    }
                    await api.environments.updateActiveEnvironmentPath(interpreter, scope);
                    outputChannel.appendLine(`[script] interpreter for ${name}: ${interpreter}`);
                    if (quiet) {
                        vscode.window.setStatusBarMessage(`$(check) Python: ${name}'s environment`, 5000);
                    } else {
                        vscode.window.showInformationMessage(`Python interpreter set to ${name}'s environment: ${interpreter}`);
                    }
                    return;
                }
            } catch (e: any) {
                outputChannel.appendLine(`[script] Python extension API: ${e.message}`);
            }
        }
        // The setting exists only while the Python extension is installed, and
        // needs a workspace to be written to.
        try {
            await vscode.workspace.getConfiguration('python', script).update('defaultInterpreterPath', interpreter, vscode.ConfigurationTarget.Workspace);
        } catch (e: any) {
            outputChannel.appendLine(`[script] could not select ${interpreter} for ${name}: ${e.message}`);
            if (!quiet) {
                const install = 'Find the Python extension';
                const choice = await vscode.window.showWarningMessage(
                    `${name}'s environment is ready, but its interpreter could not be selected${python ? '' : ' because the Python extension is not installed'}. It is ${interpreter}`,
                    ...(python ? [] : [install]),
                );
                if (choice === install) {
                    vscode.commands.executeCommand('workbench.extensions.search', 'ms-python.python');
                }
            }
            return;
        }
        if (!quiet) {
            vscode.window.showInformationMessage(`python.defaultInterpreterPath set to ${name}'s environment: ${interpreter}`);
        }
    }

    const scriptInterpreterCmd = vscode.commands.registerCommand('uv.useScriptEnvironment', async (uri?: vscode.Uri) => {
        const script = await pickScript(uri);
        if (!script) {
            return;
        }
        const interpreter = await prepareScriptEnvironment(script, false);
        if (interpreter) {
            const document = await vscode.workspace.openTextDocument(script);
            preparedScripts.set(script.fsPath, { key: scriptKey(document), interpreter });
            failedScripts.delete(script.fsPath);
            await pointPythonAt(script, interpreter, false);
        }
    });

    // The automatic mode (`uv.scripts.autoSelectInterpreter`, off by default):
    // a script's environment is prepared the first time it is opened or
    // focused and again when its metadata changes; focusing a script already
    // prepared only points the Python extension back at it. A script that could
    // not be prepared is tried again when it is saved, not on every focus.
    const preparedScripts = new Map<string, { key: string; interpreter: string }>();
    const failedScripts = new Map<string, string>();
    const preparingScripts = new Set<string>();

    function scriptKey(document: vscode.TextDocument): string {
        const parsed = getParsedDocument(document) as ParsedScript;
        return parsed.block?.content ?? '';
    }

    async function maybeSelectScriptInterpreter(document: vscode.TextDocument, saved = false) {
        if (!vscode.workspace.getConfiguration('uv').get<boolean>('scripts.autoSelectInterpreter', false)) {
            return;
        }
        if (document.uri.scheme !== 'file' || document.isDirty || !isScriptDocument(document)) {
            return;
        }
        const parsed = getParsedDocument(document) as ParsedScript;
        if (!parsed.block || parsed.error || checkFileName(path.basename(document.fileName))) {
            return;
        }
        const fsPath = document.uri.fsPath;
        if (preparingScripts.has(fsPath)) {
            return;
        }
        const key = parsed.block.content;
        const prepared = preparedScripts.get(fsPath);
        if (!saved && failedScripts.get(fsPath) === key) {
            return;
        }
        preparingScripts.add(fsPath);
        try {
            if (prepared && prepared.key === key) {
                // The environment lives in uv's cache, which may have been
                // cleaned since.
                if (await vscode.workspace.fs.stat(vscode.Uri.file(prepared.interpreter)).then(() => true, () => false)) {
                    await pointPythonAt(document.uri, prepared.interpreter, true);
                    return;
                }
                preparedScripts.delete(fsPath);
            }
            // No uv is not the script's failure: look again next time.
            if (!(await findUv())) {
                return;
            }
            const interpreter = await prepareScriptEnvironment(document.uri, true);
            if (interpreter) {
                preparedScripts.set(fsPath, { key, interpreter });
                failedScripts.delete(fsPath);
                // Still the script in front? Then it is the one to point at.
                if (vscode.window.activeTextEditor?.document.uri.fsPath === fsPath) {
                    await pointPythonAt(document.uri, interpreter, true);
                }
            } else {
                failedScripts.set(fsPath, key);
            }
        } finally {
            preparingScripts.delete(fsPath);
        }
    }

    // ---- Installing uv -------------------------------------------------------

    const uvInstallCmd = vscode.commands.registerCommand('uv.installUv', async () => {
        const options = installOptions(process.platform);
        const picked = options.length === 1
            ? options[0]
            : await vscode.window.showQuickPick(options.map(o => ({ ...o, description: o.command })), { title: 'Install uv' });
        if (!picked) {
            return;
        }
        const ok = await vscode.window.showInformationMessage(
            'Install uv?',
            { modal: true, detail: `This runs, in a terminal:\n\n${picked.command}` },
            'Install',
        );
        if (ok !== 'Install') {
            return;
        }
        runInTerminal(picked.command, picked.command);
    });

    const INSTALL_DISMISSED = 'uv.installPrompt.dismissed';
    let installOffered = false;

    // Once a session, and only for a project uv locks: a pyproject.toml alone
    // may be anyone's.
    async function offerUvInstall(asked = false) {
        if (!asked && (installOffered || context.globalState.get<boolean>(INSTALL_DISMISSED))) {
            return;
        }
        installOffered = true;
        const choice = await vscode.window.showWarningMessage(
            asked
                ? 'uv was not found on this machine.'
                : 'This project is locked by uv, but uv was not found, so the lockfile is not checked.',
            'Install uv',
            'Set its path…',
            ...(asked ? [] : ['Don\'t ask again']),
        );
        if (choice === 'Install uv') {
            vscode.commands.executeCommand('uv.installUv');
        } else if (choice === 'Set its path…') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'uv.executable');
        } else if (choice === 'Don\'t ask again') {
            context.globalState.update(INSTALL_DISMISSED, true);
        }
    }

    const diagnosticCollection = vscode.languages.createDiagnosticCollection('uv-pypi');
    // Kept separate from uv-pypi so advisories and outdated-version warnings can
    // be filtered independently in the Problems panel.
    const securityCollection = vscode.languages.createDiagnosticCollection('uv-security');
    context.subscriptions.push(diagnosticCollection, securityCollection);

    let timeout: NodeJS.Timeout | undefined = undefined;
    let securityTimeout: NodeJS.Timeout | undefined = undefined;
    const lastSavedSnapshot = new Map<string, SnapshotState>();
    const parsedDocCache = new Map<string, { version: number; parsed: ParsedDocument }>();

    // Advisory bodies are immutable, so this survives for the session and is
    // shared across every document the user opens.
    const vulnCache = new Map<string, OsvVulnerability>();
    const osvClient = new OsvClient(undefined, vulnCache);
    const securityFindings = new Map<string, Finding[]>();
    const lockCache = new Map<string, { mtime: number; lock: Map<string, string> }>();

    function securityConfig() {
        const config = vscode.workspace.getConfiguration('uv');
        return {
            enabled: config.get<boolean>('security.enabled', false),
            // Constraint-only findings are honest but noisy — `requests>=2.0`
            // permits every advisory since 2014 — so they are off by default.
            includeRangeFindings: config.get<boolean>('security.includeRangeFindings', false),
        };
    }

    // uv.lock sits next to the pyproject.toml — or, for a workspace member, next
    // to the workspace root's pyproject.toml above it. Only a parent that
    // declares [tool.uv.workspace] counts: an unrelated project's lock would
    // pin the wrong versions.
    async function findLock(document: vscode.TextDocument): Promise<vscode.Uri | undefined> {
        if (isScriptDocument(document)) {
            const candidate = vscode.Uri.file(scriptLockPath(document.fileName));
            try {
                await vscode.workspace.fs.stat(candidate);
                return candidate;
            } catch {
                return undefined;
            }
        }
        const folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
        let dir = path.dirname(document.fileName);
        for (let depth = 0; depth < 8; depth++) {
            const candidate = vscode.Uri.file(path.join(dir, 'uv.lock'));
            try {
                await vscode.workspace.fs.stat(candidate);
                return candidate;
            } catch {
                // no lock here
            }
            const parent = path.dirname(dir);
            if (!folder || dir === folder || parent === dir) {
                return undefined;
            }
            try {
                const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(parent, 'pyproject.toml')));
                if (!/\[tool\.uv\.workspace\]/.test(Buffer.from(bytes).toString('utf8'))) {
                    return undefined;
                }
            } catch {
                return undefined;
            }
            dir = parent;
        }
        return undefined;
    }

    // The locked version of each package. Transitive entries are never queried
    // on their own.
    async function loadLock(document: vscode.TextDocument): Promise<Map<string, string> | undefined> {
        if (!isPyprojectTomlDocument(document) && !isScriptDocument(document)) {
            return undefined;
        }
        const lockUri = await findLock(document);
        if (!lockUri) {
            return undefined;
        }
        const key = lockUri.toString();
        try {
            const stat = await vscode.workspace.fs.stat(lockUri);
            const cached = lockCache.get(key);
            if (cached && cached.mtime === stat.mtime) {
                return cached.lock;
            }
            const bytes = await vscode.workspace.fs.readFile(lockUri);
            const lock = parseUvLock(Buffer.from(bytes).toString('utf8'));
            lockCache.set(key, { mtime: stat.mtime, lock });
            outputChannel.appendLine(`[lock] loaded ${lockUri.fsPath} (${lock.size} packages)`);
            return lock;
        } catch {
            lockCache.delete(key);
            return undefined;
        }
    }

    // ---- uv lock --check -------------------------------------------------
    // uv's own answer to "is the lockfile current": it exits 1 and says so
    // when pyproject.toml has moved past uv.lock. Never writes anything.
    type LockCheck = 'fresh' | 'stale' | 'nolock' | 'unavailable' | 'error';
    const lockCollection = vscode.languages.createDiagnosticCollection('uv-lock');
    context.subscriptions.push(lockCollection);
    const UV_FALLBACKS = [
        path.join(os.homedir(), '.local', 'bin', 'uv'),
        path.join(os.homedir(), '.cargo', 'bin', 'uv'),
        '/opt/homebrew/bin/uv',
        '/usr/local/bin/uv',
    ];
    // Kept once found. A failed search is not: uv may be installed a moment
    // later, and looking again costs only a few failed spawns.
    let uvExecutable: string | undefined;
    let uvMissingLogged = false;

    function lockCheckEnabled(): boolean {
        return vscode.workspace.getConfiguration('uv').get<boolean>('lockCheck', true);
    }

    // The background checks never let uv download a Python; a command the user
    // asked for (or confirmed, for an agent's tool) may.
    function runUv(
        executable: string,
        args: string[],
        cwd?: string,
        options: { allowDownloads?: boolean; timeoutMs?: number; token?: vscode.CancellationToken } = {},
    ): Promise<{ code: number | string | null; stdout: string; stderr: string }> {
        return new Promise(resolve => {
            const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
            if (!options.allowDownloads) {
                env.UV_PYTHON_DOWNLOADS = 'never';
            }
            let cancel: vscode.Disposable | undefined;
            const child = execFile(executable, args, {
                cwd,
                timeout: options.timeoutMs ?? 60_000,
                maxBuffer: 16 * 1024 * 1024,
                env,
            }, (error, stdout, stderr) => {
                cancel?.dispose();
                const code = error ? ((error as NodeJS.ErrnoException).code ?? null) : 0;
                resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
            });
            cancel = options.token?.onCancellationRequested(() => child.kill());
        });
    }

    // VS Code started from the Dock does not see the shell's PATH, so the
    // usual install locations are tried after the configured name.
    async function findUv(): Promise<string | null> {
        if (uvExecutable !== undefined) {
            return uvExecutable;
        }
        const configured = vscode.workspace.getConfiguration('uv').get<string>('executable', 'uv') || 'uv';
        for (const candidate of [configured, ...UV_FALLBACKS]) {
            const { code } = await runUv(candidate, ['--version']);
            if (code === 0) {
                uvExecutable = candidate;
                outputChannel.appendLine(`[lock] using ${candidate}`);
                return candidate;
            }
        }
        if (!uvMissingLogged) {
            uvMissingLogged = true;
            outputChannel.appendLine('[lock] uv not found; set uv.executable to its path to check uv.lock on save');
        }
        return null;
    }

    function renderLockDiagnostic(document: vscode.TextDocument, verdict: LockCheck) {
        if (verdict !== 'stale') {
            lockCollection.delete(document.uri);
            return;
        }
        const script = isScriptDocument(document);
        let line = 0;
        for (let i = 0; i < document.lineCount; i++) {
            const text = document.lineAt(i).text.trim();
            if (script ? text === '# /// script' : text === '[project]') {
                line = i;
                break;
            }
        }
        const diagnostic = new vscode.Diagnostic(
            document.lineAt(line).range,
            script
                ? `${path.basename(scriptLockPath(document.fileName))} is out of date with the script's metadata. Run uv lock --script to bring it up to date.`
                : 'uv.lock is out of date with pyproject.toml. Run uv sync (or uv lock) to bring it up to date.',
            vscode.DiagnosticSeverity.Warning
        );
        diagnostic.source = 'uv-lock';
        diagnostic.code = 'stale';
        lockCollection.set(document.uri, [diagnostic]);
    }

    async function runLockCheck(document: vscode.TextDocument): Promise<LockCheck> {
        const script = isScriptDocument(document);
        if ((!isPyprojectTomlDocument(document) && !script) || document.uri.scheme !== 'file' || !lockCheckEnabled()) {
            return 'unavailable';
        }
        // A script is locked only when someone ran uv lock --script; most are
        // not, and uv need not be asked about those.
        if (script && !(await findLock(document))) {
            lockCollection.delete(document.uri);
            return 'nolock';
        }
        const uv = await findUv();
        if (!uv) {
            if (await findLock(document)) {
                offerUvInstall();
            }
            return 'unavailable';
        }
        const args = ['lock', '--check', '--no-progress', ...(script ? ['--script', path.basename(document.fileName)] : [])];
        const { code, stderr } = await runUv(uv, args, path.dirname(document.fileName));
        let verdict: LockCheck;
        if (code === 0) {
            verdict = 'fresh';
        } else if (/needs to be updated/.test(stderr)) {
            verdict = 'stale';
        } else if (/Unable to find lockfile/.test(stderr)) {
            verdict = 'nolock';
        } else {
            verdict = 'error';
            outputChannel.appendLine(`[lock] uv lock --check failed (${code}): ${stderr.trim()}`);
        }
        outputChannel.appendLine(`[lock] ${document.fileName}: ${verdict}`);
        if (!clearIfUnsupported(document)) {
            renderLockDiagnostic(document, verdict);
        }
        return verdict;
    }

    function severityToDiagnostic(severity: Severity): vscode.DiagnosticSeverity {
        switch (severity) {
            case 'CRITICAL':
            case 'HIGH':
                return vscode.DiagnosticSeverity.Error;
            case 'MODERATE':
                return vscode.DiagnosticSeverity.Warning;
            default:
                return vscode.DiagnosticSeverity.Information;
        }
    }

    function findingLabel(finding: Finding): string {
        return finding.aliases.find(a => a.startsWith('CVE-')) ?? finding.id;
    }

    async function runAudit(document: vscode.TextDocument): Promise<Finding[] | null> {
        const parsed = getParsedDocument(document);
        if (parsed.deps.length === 0) {
            return [];
        }
        const lock = await loadLock(document);
        try {
            return await auditDependencies(parsed.deps, lock, osvClient);
        } catch (e: any) {
            outputChannel.appendLine(`[security] audit failed: ${e.message}`);
            return null;
        }
    }

    // Rebuilds the whole collection from `findings`, which is the full set for
    // the document — a single-package re-check merges into that set first.
    function renderSecurityDiagnostics(document: vscode.TextDocument, findings: Finding[]) {
        const parsed = getParsedDocument(document);
        const locations = new Map<string, DepLocation[]>();
        for (const dep of parsed.deps) {
            const key = normalizePackageName(dep.packageName);
            const list = locations.get(key) ?? [];
            list.push(dep);
            locations.set(key, list);
        }

        const diagnostics: vscode.Diagnostic[] = [];
        for (const finding of findings) {
            for (const dep of locations.get(normalizePackageName(finding.packageName)) ?? []) {
                const range = new vscode.Range(
                    new vscode.Position(dep.line, dep.contentStart),
                    new vscode.Position(dep.line, dep.contentEnd)
                );
                const where = finding.resolvedVersion
                    ? `${finding.packageName} ${finding.resolvedVersion}`
                    : `${finding.packageName} (declared range permits an affected version)`;
                const fix = finding.recommendedFix ? ` Fixed in ${finding.recommendedFix}.` : ' No fixed version published.';
                const diagnostic = new vscode.Diagnostic(
                    range,
                    `${where}: ${findingLabel(finding)} (${finding.severity}) — ${finding.summary}${fix}`,
                    severityToDiagnostic(finding.severity)
                );
                diagnostic.source = 'uv-security';
                diagnostic.code = {
                    value: finding.id,
                    target: vscode.Uri.parse(`https://osv.dev/vulnerability/${finding.id}`),
                };
                diagnostics.push(diagnostic);
            }
        }

        securityCollection.set(document.uri, diagnostics);
    }

    async function updateSecurityDiagnostics(document: vscode.TextDocument, force = false): Promise<Finding[] | null> {
        if (!isSupportedDocument(document)) {
            return null;
        }
        const { enabled, includeRangeFindings } = securityConfig();
        if (!enabled && !force) {
            return null;
        }

        const findings = await runAudit(document);
        if (findings === null) {
            return null;
        }

        if (clearIfUnsupported(document)) {
            return null;
        }
        const visible = findings.filter(f => includeRangeFindings || f.confidence === 'exact');
        securityFindings.set(document.uri.toString(), visible);
        renderSecurityDiagnostics(document, visible);
        outputChannel.appendLine(`[security] ${document.fileName}: ${visible.length} finding(s)`);
        return visible;
    }

    function triggerSecurityCheck(document: vscode.TextDocument) {
        if (!isSupportedDocument(document) || !securityConfig().enabled) {
            return;
        }
        if (securityTimeout) {
            clearTimeout(securityTimeout);
        }
        securityTimeout = setTimeout(() => updateSecurityDiagnostics(document), 1500);
    }

    function getParsedDocument(document: vscode.TextDocument): ParsedDocument {
        const key = document.uri.toString();
        const cached = parsedDocCache.get(key);
        if (cached && cached.version === document.version) {
            return cached.parsed;
        }
        const text = document.getText();
        const parsed: ParsedDocument | ParsedScript = isPyprojectTomlDocument(document)
            ? parseDocument(text)
            : isRequirementsTxtDocument(document)
                ? parseRequirements(text)
                : parseScript(text);
        parsedDocCache.set(key, { version: document.version, parsed });
        if (parsed.error) {
            outputChannel.appendLine(`[parser] parse error: ${parsed.error.message}`);
        }
        return parsed;
    }

    // A Python file whose metadata block is gone is no longer checked, so what
    // was reported on it goes too.
    function clearIfUnsupported(document: vscode.TextDocument): boolean {
        if (isSupportedDocument(document)) {
            return false;
        }
        if (isPythonDocument(document)) {
            diagnosticCollection.delete(document.uri);
            securityCollection.delete(document.uri);
            lockCollection.delete(document.uri);
            securityFindings.delete(document.uri.toString());
        }
        return true;
    }

    async function updateDiagnostics(document: vscode.TextDocument) {
        if (!isSupportedDocument(document)) {
            return;
        }

        const parsed = getParsedDocument(document);
        const lock = await loadLock(document);
        const checked = parsed.deps.filter(dep => !uncheckedReason(dep, parsed.defaultIndex, lock));

        const results = await Promise.all(checked.map(async dep => {
            try {
                const pypiData = await fetchPypiData(dep.packageName);
                const verdict = assess(dep, pypiData.info.version, parsed.defaultIndex, lock);
                outputChannel.appendLine(`[outdated] ${dep.packageName} ${dep.specifier || '(any)'}: ${verdict.kind}`);
                return { dep, verdict };
            } catch (e: any) {
                outputChannel.appendLine(`[outdated] Error fetching ${dep.packageName}: ${e.message}`);
                return undefined;
            }
        }));

        const diagnostics: vscode.Diagnostic[] = [];
        for (const result of results) {
            if (!result) {
                continue;
            }
            const message = describe(result.dep, result.verdict);
            if (!message) {
                continue;
            }
            const { dep } = result;
            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(dep.line, dep.contentStart, dep.line, dep.contentEnd),
                message,
                vscode.DiagnosticSeverity.Warning
            );
            diagnostic.source = 'uv-pypi';
            diagnostic.code = result.verdict.kind;
            diagnostics.push(diagnostic);
        }

        // The block may have been deleted while PyPI was being asked.
        if (!clearIfUnsupported(document)) {
            diagnosticCollection.set(document.uri, diagnostics);
        }
    }

    function triggerUpdateDiagnostics(document: vscode.TextDocument) {
        if (clearIfUnsupported(document)) {
            return;
        }
        if (timeout) {
            clearTimeout(timeout);
        }
        timeout = setTimeout(() => updateDiagnostics(document), 500);
    }

    const convertStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    convertStatusBar.text = '$(arrow-up) Convert to uv';
    convertStatusBar.tooltip = 'Import this requirements file into a uv project (asks before running anything)';
    convertStatusBar.command = 'uv.convertToUv';
    context.subscriptions.push(convertStatusBar);

    const refreshActiveDocContext = (document: vscode.TextDocument | undefined) => {
        const isReq = !!document && isRequirementsTxtDocument(document);
        vscode.commands.executeCommand('setContext', 'uv.requirementsActive', isReq);
        vscode.commands.executeCommand('setContext', 'uv.scriptActive', !!document && isScriptDocument(document));
        if (isReq) {
            convertStatusBar.show();
        } else {
            convertStatusBar.hide();
        }
    };

    if (vscode.window.activeTextEditor) {
        const activeDoc = vscode.window.activeTextEditor.document;
        if (isPyprojectTomlDocument(activeDoc)) {
            lastSavedSnapshot.set(activeDoc.uri.toString(), buildSnapshot(getParsedDocument(activeDoc)));
            runLockCheck(activeDoc);
        } else if (isScriptDocument(activeDoc)) {
            runLockCheck(activeDoc);
            maybeSelectScriptInterpreter(activeDoc);
        }
        triggerUpdateDiagnostics(activeDoc);
        triggerSecurityCheck(activeDoc);
        refreshActiveDocContext(activeDoc);
    }

    // uv sync and uv lock rewrite uv.lock: the locked versions, the lock's
    // currency and the advisories of every open pyproject.toml follow it.
    // A script's lock is its whole name and .lock (run.py.lock, run.pyw.lock,
    // tool.lock), so every .lock is watched and the others are passed over.
    const lockWatcher = vscode.workspace.createFileSystemWatcher('**/*.lock');
    let lockWatcherTimeout: NodeJS.Timeout | undefined;
    const onLockChanged = (uri: vscode.Uri) => {
        if (path.basename(uri.fsPath) !== 'uv.lock' && !vscode.workspace.textDocuments.some(d =>
            isScriptDocument(d) && vscode.Uri.file(scriptLockPath(d.fileName)).fsPath === uri.fsPath)) {
            return;
        }
        if (lockWatcherTimeout) {
            clearTimeout(lockWatcherTimeout);
        }
        lockWatcherTimeout = setTimeout(() => {
            for (const document of vscode.workspace.textDocuments) {
                if (!isPyprojectTomlDocument(document) && !isScriptDocument(document)) {
                    continue;
                }
                updateDiagnostics(document);
                runLockCheck(document);
                triggerSecurityCheck(document);
            }
        }, 1000);
    };
    lockWatcher.onDidChange(onLockChanged);
    lockWatcher.onDidCreate(onLockChanged);
    lockWatcher.onDidDelete(onLockChanged);
    context.subscriptions.push(lockWatcher);

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(editor => {
            refreshActiveDocContext(editor?.document);
            if (editor && isScriptDocument(editor.document)) {
                maybeSelectScriptInterpreter(editor.document);
            }
            if (editor) {
                triggerUpdateDiagnostics(editor.document);
                triggerSecurityCheck(editor.document);
            }
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            triggerUpdateDiagnostics(event.document);
        }),
        vscode.workspace.onDidOpenTextDocument(document => {
            // package.json names uv.lock, *.py.lock and *.pyw.lock as TOML; the
            // lock of a script with no extension is known by its content.
            if (document.languageId === 'plaintext' && document.fileName.endsWith('.lock') && lockPackageNames(document.getText()).length > 0) {
                vscode.languages.setTextDocumentLanguage(document, 'toml');
                return;
            }
            if (isScriptDocument(document)) {
                runLockCheck(document);
                return;
            }
            if (!isPyprojectTomlDocument(document)) {
                return;
            }
            lastSavedSnapshot.set(document.uri.toString(), buildSnapshot(getParsedDocument(document)));
            runLockCheck(document);
        }),
        vscode.workspace.onDidSaveTextDocument(async document => {
            const quiet = quietSaves.delete(document.uri.toString());
            if (isScriptDocument(document)) {
                // In the automatic mode, uv sync --script brings the script's
                // lock up to date itself: sync first, then check, no prompt.
                if (vscode.workspace.getConfiguration('uv').get<boolean>('scripts.autoSelectInterpreter', false)) {
                    await maybeSelectScriptInterpreter(document, true);
                    await runLockCheck(document);
                    return;
                }
                if (await runLockCheck(document) === 'stale' && !quiet) {
                    const name = path.basename(document.fileName);
                    const choice = await vscode.window.showInformationMessage(
                        `${name}.lock is out of date with the script's metadata. Run uv lock --script now?`, 'Run uv lock --script', 'Later');
                    if (choice === 'Run uv lock --script') {
                        vscode.commands.executeCommand('uv.lockScript', document.uri);
                    }
                }
                return;
            }
            if (!isPyprojectTomlDocument(document)) {
                return;
            }

            const key = document.uri.toString();
            const previous = lastSavedSnapshot.get(key);
            const current = buildSnapshot(getParsedDocument(document));
            lastSavedSnapshot.set(key, current);
            const { dependencyChanged, projectVersionChanged } = hasVersionUpdates(previous, current);

            // uv's own verdict when uv can be run; the snapshot's otherwise.
            const check = await runLockCheck(document);
            let prompt: string | undefined;
            if (check === 'stale') {
                prompt = 'uv.lock is out of date with pyproject.toml. Run uv sync now?';
            } else if (check !== 'fresh' && (dependencyChanged || projectVersionChanged)) {
                const parts: string[] = [];
                if (dependencyChanged) {
                    parts.push('package versions');
                }
                if (projectVersionChanged) {
                    parts.push('project version');
                }
                prompt = `Detected updates to ${parts.join(' and ')}. Run uv sync now?`;
            }

            if (prompt && !quiet) {
                const selection = await vscode.window.showInformationMessage(prompt, 'Run uv sync', 'Later');
                if (selection === 'Run uv sync') {
                    runInTerminal('uv sync', 'uv sync', path.dirname(document.fileName));
                    vscode.window.showInformationMessage('Running uv sync...');
                }
            }

            // uv sync may have rewritten uv.lock, so re-resolve versions.
            triggerSecurityCheck(document);
        }),
        vscode.workspace.onDidCloseTextDocument(document => {
            diagnosticCollection.delete(document.uri);
            securityCollection.delete(document.uri);
            lockCollection.delete(document.uri);
            const key = document.uri.toString();
            parsedDocCache.delete(key);
            lastSavedSnapshot.delete(key);
            securityFindings.delete(key);
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('uv.executable')) {
                uvExecutable = undefined;
            }
            if (event.affectsConfiguration('uv.lockCheck') || event.affectsConfiguration('uv.executable')) {
                if (!lockCheckEnabled()) {
                    lockCollection.clear();
                } else {
                    for (const document of vscode.workspace.textDocuments) {
                        if (isPyprojectTomlDocument(document) || isScriptDocument(document)) {
                            runLockCheck(document);
                        }
                    }
                }
            }
            if (!event.affectsConfiguration('uv.security')) {
                return;
            }
            const editor = vscode.window.activeTextEditor;
            if (!securityConfig().enabled) {
                securityCollection.clear();
                securityFindings.clear();
            } else if (editor) {
                triggerSecurityCheck(editor.document);
            }
        })
    );

    const pypiHoverProvider = vscode.languages.registerHoverProvider(supportedSelector, {
        async provideHover(document, position, token) {
            if (!isSupportedDocument(document)) {
                return null;
            }

            const parsed = getParsedDocument(document);
            const dep = findDepAtPosition(parsed, position.line, position.character);
            if (!dep) return null;

            const wordRange = document.getWordRangeAtPosition(position, /[a-zA-Z0-9_][a-zA-Z0-9._\-]*/);
            if (!wordRange) return null;
            const hoveredWord = document.getText(wordRange);
            if (hoveredWord !== dep.packageName) return null;

            const markdown = new vscode.MarkdownString();
            // Not trusted: text from the file must not become a command link.
            markdown.supportThemeIcons = true;
            markdown.appendMarkdown(`**${dep.packageName}**`);

            const lock = await loadLock(document);
            const reason = uncheckedReason(dep, parsed.defaultIndex, lock);
            if (reason === 'source') {
                markdown.appendText(` — ${sourceLabel(dep)}`);
                markdown.appendMarkdown(`\n\nNot checked against PyPI: uv takes it from \`[tool.uv.sources]\`.`);
            } else if (reason === 'index') {
                markdown.appendMarkdown('\n\nNot checked against PyPI: this project\'s default index is ');
                markdown.appendText(`${parsed.defaultIndex}.`);
            } else {
                try {
                    const pypiData = await fetchPypiData(dep.packageName);
                    const latest: string = pypiData.info.version;
                    const resolution = resolutionOf(dep, lock);
                    const facts = [`Declared: \`${dep.specifier || 'any version'}\``];
                    if (resolution) {
                        facts.push(`${resolution.from === 'lock' ? 'Locked' : 'Pinned'}: \`${resolution.version}\``);
                    }
                    facts.push(`Latest on PyPI: \`${latest}\``);
                    markdown.appendMarkdown(`\n\n${facts.join(' · ')}`);

                    if (!reason) {
                        const verdict = assess(dep, latest, parsed.defaultIndex, lock);
                        const message = describe(dep, verdict);
                        if (message) {
                            markdown.appendMarkdown(`\n\n$(warning) ${message}`);
                        } else if (resolution) {
                            markdown.appendMarkdown('\n\n$(check) Up to date.');
                        } else {
                            markdown.appendMarkdown(`\n\n$(check) The constraint admits ${latest}.`);
                        }
                    }
                    markdown.appendMarkdown(`\n\n[View on PyPI](https://pypi.org/project/${dep.packageName}/)`);
                } catch (err: any) {
                    outputChannel.appendLine(`[hover] Error: ${err.message}`);
                    return null;
                }
            }

            const advisories = (securityFindings.get(document.uri.toString()) ?? [])
                .filter(f => normalizePackageName(f.packageName) === normalizePackageName(dep.packageName));
            if (advisories.length > 0) {
                markdown.appendMarkdown(`\n\n---\n\n**$(shield) ${advisories.length} known ${advisories.length === 1 ? 'advisory' : 'advisories'}**\n\n`);
                for (const finding of advisories) {
                    const fix = finding.recommendedFix ? ` — fixed in \`${finding.recommendedFix}\`` : ' — no fix published';
                    markdown.appendMarkdown(`- [${findingLabel(finding)}](https://osv.dev/vulnerability/${finding.id}) (${finding.severity})${fix}\n\n  ${finding.summary}\n`);
                }
            }

            return new vscode.Hover(markdown, wordRange);
        }
    });

    const pypiCodeActionProvider = vscode.languages.registerCodeActionsProvider(
        supportedSelector,
        {
            async provideCodeActions(document, range, context, token) {
                if (!isSupportedDocument(document)) {
                    return [];
                }

                const parsed = getParsedDocument(document);
                const lineIndex = range.start.line;
                const lineDeps = depsOnLine(parsed, lineIndex);
                if (lineDeps.length === 0) {
                    return [];
                }
                const dep = findDepAtPosition(parsed, lineIndex, range.start.character) || lineDeps[0];

                const lock = await loadLock(document);
                if (uncheckedReason(dep, parsed.defaultIndex, lock)) {
                    return [];
                }

                const lineText = document.lineAt(lineIndex).text;

                try {
                    const pypiData = await fetchPypiData(dep.packageName);
                    const latestVersion: string = pypiData.info.version;
                    const allVersions = Object.keys(pypiData.releases).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
                    const verdict = assess(dep, latestVersion, parsed.defaultIndex, lock);
                    const lineDiagnostics = context.diagnostics.filter(d => d.source === 'uv-pypi' && d.range.start.line === lineIndex);

                    const actions: vscode.CodeAction[] = [];

                    // The lock holds an older version the constraint already
                    // admits: move the lock, leave the file alone.
                    if (verdict.kind === 'lock-behind') {
                        const upgrade = new vscode.CodeAction(
                            `Upgrade ${dep.packageName} to ${latestVersion} in uv.lock (${upgradeCommand([dep.packageName])})`,
                            vscode.CodeActionKind.QuickFix
                        );
                        upgrade.command = {
                            command: 'uv.upgradePackage',
                            title: 'Upgrade in uv.lock',
                            arguments: [[dep.packageName], document.uri]
                        };
                        upgrade.diagnostics = lineDiagnostics;
                        upgrade.isPreferred = true;
                        actions.push(upgrade);
                    }

                    // An edit of the version is only possible with one constraint.
                    if (dep.versionSpec) {
                        const createReplacementLine = (newVer: string) => {
                            const newItem = `${dep.packageWithExtras}${dep.versionSpec}${newVer}`;
                            return lineText.slice(0, dep.contentStart) + newItem + lineText.slice(dep.contentEnd);
                        };

                        if (latestVersion !== dep.currentVersion) {
                            const label = isPinned(dep)
                                ? `Upgrade ${dep.packageName} to latest (${latestVersion})`
                                : `Change the constraint to ${dep.versionSpec}${latestVersion}`;
                            const rewrite = new vscode.CodeAction(label, vscode.CodeActionKind.QuickFix);
                            const edit = new vscode.WorkspaceEdit();
                            edit.replace(document.uri, document.lineAt(lineIndex).range, createReplacementLine(latestVersion));
                            rewrite.edit = edit;
                            if (verdict.kind === 'constraint-excludes') {
                                rewrite.diagnostics = lineDiagnostics;
                                rewrite.isPreferred = true;
                            }
                            actions.push(rewrite);
                        }

                        const selectAction = new vscode.CodeAction(`Select version for ${dep.packageName}...`, vscode.CodeActionKind.QuickFix);
                        selectAction.command = {
                            command: 'uv.selectVersion',
                            title: 'Select Version',
                            arguments: [document.uri, lineIndex, allVersions, lineText, dep.contentStart, dep.contentEnd, `${dep.packageWithExtras}${dep.versionSpec}`]
                        };
                        actions.push(selectAction);
                    }

                    return actions;
                } catch (err: any) {
                    outputChannel.appendLine(`[codeAction] Error: ${err.message}`);
                    return [];
                }
            }
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    );

    // The stale-lock warning's one fix.
    const lockCodeActionProvider = vscode.languages.registerCodeActionsProvider(
        supportedSelector,
        {
            provideCodeActions(document, range, context) {
                const stale = context.diagnostics.filter(d => d.source === 'uv-lock');
                if (stale.length === 0) {
                    return [];
                }
                if (isScriptDocument(document)) {
                    const lock = new vscode.CodeAction('Run uv lock --script', vscode.CodeActionKind.QuickFix);
                    lock.command = { command: 'uv.lockScript', title: 'Run uv lock --script', arguments: [document.uri] };
                    lock.diagnostics = stale;
                    lock.isPreferred = true;
                    return [lock];
                }
                const sync = new vscode.CodeAction('Run uv sync', vscode.CodeActionKind.QuickFix);
                sync.command = { command: 'uv.sync', title: 'Run uv sync', arguments: [document.uri] };
                sync.diagnostics = stale;
                sync.isPreferred = true;
                return [sync];
            }
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    );

    // A script's lock moves with `uv lock --script`; a project's with
    // `uv sync`, which also brings the environment along.
    const upgradePackageCmd = vscode.commands.registerCommand('uv.upgradePackage', async (packageNames: string[], uri?: vscode.Uri) => {
        if (!Array.isArray(packageNames) || packageNames.length === 0) {
            return;
        }
        const document = uri instanceof vscode.Uri ? await vscode.workspace.openTextDocument(uri) : undefined;
        if (document && isScriptDocument(document)) {
            const args = ['uv', 'lock', '--script', path.basename(document.fileName)];
            for (const name of packageNames) {
                args.push('--upgrade-package', name);
            }
            runCommands([args], path.dirname(document.fileName));
            return;
        }
        const project = document ? { dir: path.dirname(document.fileName) } : await projectDir();
        if (project) {
            const command = upgradeCommand(packageNames);
            runInTerminal(command, command, project.dir);
        }
    });

    // Separate from the outdated-version provider, which bails on deps that have
    // no pinned version — a security fix is worth offering there too.
    const securityCodeActionProvider = vscode.languages.registerCodeActionsProvider(
        supportedSelector,
        {
            provideCodeActions(document, range, context) {
                if (!isSupportedDocument(document)) {
                    return [];
                }

                const parsed = getParsedDocument(document);
                const lineIndex = range.start.line;
                const lineDeps = depsOnLine(parsed, lineIndex);
                if (lineDeps.length === 0) {
                    return [];
                }
                const dep = findDepAtPosition(parsed, lineIndex, range.start.character) || lineDeps[0];

                const findings = securityFindings.get(document.uri.toString()) ?? [];
                const relevant = findings.filter(f => normalizePackageName(f.packageName) === normalizePackageName(dep.packageName));
                const actions: vscode.CodeAction[] = [];

                if (relevant.length > 0) {
                    // One bump has to clear every advisory on this package, so
                    // take the highest recommended fix rather than the first.
                    const fixes = relevant.map(f => f.recommendedFix).filter((v): v is string => !!v);
                    if (fixes.length > 0) {
                        const target = fixes.reduce((a, b) => (b.localeCompare(a, undefined, { numeric: true }) > 0 ? b : a));
                        const spec = dep.versionSpec === '==' || dep.versionSpec === '===' ? dep.versionSpec : '>=';
                        const labels = relevant.map(findingLabel).join(', ');

                        const upgrade = new vscode.CodeAction(
                            `Upgrade ${dep.packageName} to ${target} (fixes ${labels})`,
                            vscode.CodeActionKind.QuickFix
                        );
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(
                            document.uri,
                            new vscode.Range(
                                new vscode.Position(lineIndex, dep.contentStart),
                                new vscode.Position(lineIndex, dep.contentEnd)
                            ),
                            `${dep.packageWithExtras}${spec}${target}`
                        );
                        upgrade.edit = edit;
                        upgrade.isPreferred = true;

                        const securityDiagnostics = context.diagnostics.filter(d => d.source === 'uv-security' && d.range.start.line === lineIndex);
                        if (securityDiagnostics.length > 0) {
                            upgrade.diagnostics = securityDiagnostics;
                        }
                        actions.push(upgrade);
                    }
                }

                // Offered unconditionally, so the check is reachable from the
                // lightbulb even when uv.security.enabled is off.
                const check = new vscode.CodeAction(
                    relevant.length > 0
                        ? `Re-check ${dep.packageName} for security advisories`
                        : `Check ${dep.packageName} for security advisories`,
                    vscode.CodeActionKind.QuickFix
                );
                check.command = {
                    command: 'uv.checkPackageSecurity',
                    title: 'Check for security advisories',
                    arguments: [document.uri, dep.packageName]
                };
                actions.push(check);

                return actions;
            }
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    );

    // Project Version & Python Version Bump Code Action Provider
    // Matches: version = "1.2.3" or requires-python = ">=3.14" / ">=3.14.1"
    const VERSION_LINE_REGEX = /^(\s*version\s*=\s*["'])([\d]+)\.([\d]+)\.([\d]+)(["'])/;
    const PYTHON_VERSION_REGEX = /^(\s*requires-python\s*=\s*["'](?:>=|<=|~=|==|!=|>|<|===)?)([\d]+)\.([\d]+)(?:\.([\d]+))?(["'])/;
    // The same line inside a PEP 723 block: `# requires-python = ">=3.12"`.
    const SCRIPT_PYTHON_VERSION_REGEX = /^(#\s*requires-python\s*=\s*["'](?:>=|<=|~=|==|!=|>|<|===)?)([\d]+)\.([\d]+)(?:\.([\d]+))?(["'])/;

    const versionBumpProvider = vscode.languages.registerCodeActionsProvider(
        supportedSelector,
        {
            async provideCodeActions(document, range) {
                const script = isScriptDocument(document);
                if (!isPyprojectTomlDocument(document) && !script) {
                    return [];
                }

                const lineIndex = range.start.line;
                const lineText = document.lineAt(lineIndex).text;

                // In a pyproject.toml, the line must be in [project]; in a
                // script, at the top level of the metadata block, before any
                // table such as [tool.uv].
                let inProject = false;
                if (script) {
                    const block = (getParsedDocument(document) as ParsedScript).block;
                    if (block && lineIndex > block.start && lineIndex < block.end) {
                        inProject = true;
                        for (let i = lineIndex; i > block.start; i--) {
                            if (/^#\s*\[/.test(document.lineAt(i).text)) {
                                inProject = false;
                                break;
                            }
                        }
                    }
                } else {
                    for (let i = lineIndex; i >= 0; i--) {
                        const t = document.lineAt(i).text.trim();
                        if (t.startsWith('[')) {
                            inProject = t === '[project]';
                            break;
                        }
                    }
                }
                if (!inProject) {
                    return [];
                }

                const actions: vscode.CodeAction[] = [];
                const fullLineRange = document.lineAt(lineIndex).range;

                const versionMatch = script ? null : lineText.match(VERSION_LINE_REGEX);
                if (versionMatch) {
                    const prefix = versionMatch[1];
                    const major = parseInt(versionMatch[2], 10);
                    const minor = parseInt(versionMatch[3], 10);
                    const build = parseInt(versionMatch[4], 10);
                    const suffix = versionMatch[5];

                    const bumps: [string, string][] = [
                        [`${major}.${minor}.${build + 1}`, 'build'],
                        [`${major}.${minor + 1}.0`, 'minor'],
                        [`${major + 1}.0.0`, 'major'],
                    ];

                    for (const [newVersion, label] of bumps) {
                        const action = new vscode.CodeAction(
                            `Bump version ${label} → ${newVersion}`,
                            vscode.CodeActionKind.QuickFix
                        );
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(document.uri, fullLineRange, `${prefix}${newVersion}${suffix}`);
                        action.edit = edit;
                        actions.push(action);
                    }
                }

                const pyMatch = lineText.match(script ? SCRIPT_PYTHON_VERSION_REGEX : PYTHON_VERSION_REGEX);
                if (pyMatch) {
                    const prefix = pyMatch[1];
                    // The closing quote and whatever follows it (a comment).
                    const suffix = pyMatch[5] + lineText.slice(pyMatch[0].length);
                    const currentPyVersion = pyMatch[4] !== undefined
                        ? `${pyMatch[2]}.${pyMatch[3]}.${pyMatch[4]}`
                        : `${pyMatch[2]}.${pyMatch[3]}`;

                    const pyVersions = await fetchPythonVersions();

                    const quickFixItems = pyVersions.quickFix.filter(v => v !== currentPyVersion);
                    for (const ver of quickFixItems) {
                        const action = new vscode.CodeAction(
                            `Python ${ver}`,
                            vscode.CodeActionKind.QuickFix
                        );
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(document.uri, fullLineRange, `${prefix}${ver}${suffix}`);
                        action.edit = edit;
                        actions.push(action);
                    }

                    const selectPyAction = new vscode.CodeAction(
                        'More Python versions…',
                        vscode.CodeActionKind.QuickFix
                    );
                    selectPyAction.command = {
                        command: 'uv.selectPythonVersion',
                        title: 'Select Python Version',
                        arguments: [document.uri, lineIndex, lineText, prefix, suffix, pyVersions.all]
                    };
                    actions.push(selectPyAction);
                }

                return actions;
            }
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    );

    const upgradeVersionCmd = vscode.commands.registerCommand('uv.upgradeVersion', async (uri: vscode.Uri, lineIndex: number, newText: string) => {
        const edit = new vscode.WorkspaceEdit();
        const document = await vscode.workspace.openTextDocument(uri);
        const line = document.lineAt(lineIndex);
        edit.replace(uri, line.range, newText);
        await vscode.workspace.applyEdit(edit);
    });

    const selectVersionCmd = vscode.commands.registerCommand('uv.selectVersion', async (uri: vscode.Uri, lineIndex: number, versions: string[], originalLine: string, itemStart: number, itemEnd: number, itemPrefix: string) => {
        const selected = await vscode.window.showQuickPick(versions, {
            title: 'Select Package Version'
        });

        if (selected) {
            const newText = originalLine.slice(0, itemStart) + `${itemPrefix}${selected}` + originalLine.slice(itemEnd);

            const edit = new vscode.WorkspaceEdit();
            const document = await vscode.workspace.openTextDocument(uri);
            const line = document.lineAt(lineIndex);
            edit.replace(uri, line.range, newText);
            await vscode.workspace.applyEdit(edit);
        }
    });

    const selectPythonVersionCmd = vscode.commands.registerCommand('uv.selectPythonVersion', async (uri: vscode.Uri, lineIndex: number, originalLine: string, prefix: string, suffix: string, versions?: string[]) => {
        const versionList = versions || (await fetchPythonVersions()).all;
        const selected = await vscode.window.showQuickPick(versionList, {
            title: 'Select Python Version'
        });

        if (selected) {
            const newText = `${prefix}${selected}${suffix}`;
            const edit = new vscode.WorkspaceEdit();
            const document = await vscode.workspace.openTextDocument(uri);
            const line = document.lineAt(lineIndex);
            edit.replace(uri, line.range, newText);
            await vscode.workspace.applyEdit(edit);
        }
    });

    // Every declared dependency against uv.lock and PyPI: the dashboard's rows
    // and the agent tool's report.
    async function analyse(document: vscode.TextDocument): Promise<DepRow[]> {
        const parsed = getParsedDocument(document);
        const lock = await loadLock(document);
        return Promise.all(parsed.deps.map(async (dep: DepLocation): Promise<DepRow> => {
            const resolution = resolutionOf(dep, lock);
            const base: DepRow = {
                name: dep.packageName,
                section: dep.section,
                declared: dep.specifier,
                locked: resolution?.from === 'lock' ? resolution.version : '',
                latest: '',
                versionSpec: dep.versionSpec,
                currentVersion: dep.currentVersion,
                lineIndex: dep.line,
                lineText: document.lineAt(dep.line).text,
                status: 'current',
            };
            const reason = uncheckedReason(dep, parsed.defaultIndex, lock);
            if (reason) {
                const label = reason === 'source' ? dep.source!.kind : reason === 'index' ? 'own index' : 'unversioned';
                return { ...base, status: 'unchecked', note: label };
            }
            try {
                const pypiData = await fetchPypiData(dep.packageName);
                const verdict: Verdict = assess(dep, pypiData.info.version, parsed.defaultIndex, lock);
                const status: DepRow['status'] = verdict.kind === 'unchecked' ? 'unchecked' : verdict.kind;
                return { ...base, latest: pypiData.info.version, status };
            } catch {
                return { ...base, status: 'error' };
            }
        }));
    }

    const showDependenciesCmd = vscode.commands.registerCommand('uv.showDependencies', async (clicked?: vscode.Uri) => {
        // The file right-clicked in the explorer, else the active editor's.
        const document = clicked instanceof vscode.Uri
            ? await vscode.workspace.openTextDocument(clicked)
            : vscode.window.activeTextEditor?.document;
        if (!document || !isSupportedDocument(document)) {
            vscode.window.showWarningMessage(clicked instanceof vscode.Uri
                ? `${vscode.workspace.asRelativePath(clicked)} is not a pyproject.toml, a requirements file or a Python script with inline metadata.`
                : OPEN_A_FILE);
            return;
        }
        if (reportParseError(document)) {
            return;
        }

        const uri = document.uri;
        const parsed = getParsedDocument(document);

        if (parsed.deps.length === 0) {
            vscode.window.showInformationMessage('No dependencies found in this file.');
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'uvDependencies',
            'UV: Dependencies',
            vscode.ViewColumn.One,
            { enableScripts: true }
        );

        panel.webview.html = getDependencyHtml([], true, [], false);

        const securityEnabled = securityConfig().enabled;
        const auditPromise = securityEnabled
            ? updateSecurityDiagnostics(document).then(f => f ?? [])
            : Promise.resolve<Finding[]>([]);

        const rows = await analyse(document);

        panel.webview.html = getDependencyHtml(rows, false, await auditPromise, securityEnabled);

        const rewrite = (line: vscode.TextLine, row: DepRow): string => {
            const escapedSpec = row.versionSpec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const escapedVer = row.currentVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return line.text.replace(new RegExp(`(${escapedSpec})${escapedVer}`), `${row.versionSpec}${row.latest}`);
        };

        panel.webview.onDidReceiveMessage(async (message: { command: string; name?: string }) => {
            if (message.command === 'upgrade') {
                const row = rows.find(r => r.name === message.name);
                if (!row) {
                    return;
                }
                if (row.status === 'lock-behind') {
                    vscode.commands.executeCommand('uv.upgradePackage', [row.name], uri);
                    panel.webview.postMessage({ command: 'upgrading', name: row.name });
                    return;
                }
                const doc = await vscode.workspace.openTextDocument(uri);
                const line = doc.lineAt(row.lineIndex);
                const edit = new vscode.WorkspaceEdit();
                edit.replace(uri, line.range, rewrite(line, row));
                await vscode.workspace.applyEdit(edit);
                await doc.save();
                panel.webview.postMessage({ command: 'upgraded', name: row.name, latest: row.latest });
            } else if (message.command === 'upgradeAll') {
                const edits = rows
                    .filter(r => r.status === 'constraint-excludes' && r.versionSpec)
                    .sort((a, b) => b.lineIndex - a.lineIndex);
                if (edits.length > 0) {
                    const doc = await vscode.workspace.openTextDocument(uri);
                    const edit = new vscode.WorkspaceEdit();
                    for (const row of edits) {
                        const line = doc.lineAt(row.lineIndex);
                        edit.replace(uri, line.range, rewrite(line, row));
                    }
                    await vscode.workspace.applyEdit(edit);
                    await doc.save();
                }
                const locked = rows.filter(r => r.status === 'lock-behind').map(r => r.name);
                if (locked.length > 0) {
                    vscode.commands.executeCommand('uv.upgradePackage', locked, uri);
                }
                panel.webview.postMessage({ command: 'allUpgraded', edited: edits.map(r => r.name), locked });
            }
        }, undefined, context.subscriptions);
    });

    // Runs regardless of uv.security.enabled so the feature can be tried once
    // without turning on background checks.
    const checkSecurityCmd = vscode.commands.registerCommand('uv.checkSecurity', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !isSupportedDocument(editor.document)) {
            vscode.window.showWarningMessage(OPEN_A_FILE);
            return;
        }

        const document = editor.document;
        if (reportParseError(document)) {
            return;
        }
        const findings = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Checking dependencies against the OSV advisory database...' },
            () => updateSecurityDiagnostics(document, true)
        );

        if (findings === null) {
            vscode.window.showErrorMessage('Could not reach the OSV advisory database. See the UV PyPI output channel.');
            return;
        }
        if (findings.length === 0) {
            const unresolved = unresolvedNames(getParsedDocument(document).deps, await loadLock(document));
            vscode.window.showInformationMessage(unresolved.length === 0
                ? 'No known advisories affect the declared dependencies.'
                : `No advisories found for the dependencies that have an exact version. ${unresolved.length} ${unresolved.length === 1 ? 'has' : 'have'} none (no lock entry or == pin): ${unresolved.slice(0, 5).join(', ')}${unresolved.length > 5 ? '…' : ''}.`);
            return;
        }

        const counts = new Map<Severity, number>();
        for (const finding of findings) {
            counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
        }
        const summary = (['CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'] as Severity[])
            .filter(s => counts.has(s))
            .map(s => `${counts.get(s)} ${s.toLowerCase()}`)
            .join(', ');

        const choice = await vscode.window.showWarningMessage(
            `${findings.length} advisor${findings.length === 1 ? 'y' : 'ies'} found (${summary}).`,
            'Show Problems'
        );
        if (choice === 'Show Problems') {
            vscode.commands.executeCommand('workbench.actions.view.problems');
        }
    });

    // Invoked from the dependency code-action menu. Checks one package rather
    // than the whole file, so it stays cheap enough to offer unconditionally.
    const checkPackageSecurityCmd = vscode.commands.registerCommand('uv.checkPackageSecurity', async (uri: vscode.Uri, packageName: string) => {
        const document = await vscode.workspace.openTextDocument(uri);
        const parsed = getParsedDocument(document);
        const normalized = normalizePackageName(packageName);
        const deps = parsed.deps.filter(d => normalizePackageName(d.packageName) === normalized);
        if (deps.length === 0) {
            return;
        }

        const lock = await loadLock(document);
        const { includeRangeFindings } = securityConfig();

        let found: Finding[];
        try {
            found = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: `Checking ${packageName} for advisories...` },
                () => auditDependencies(deps, lock, osvClient)
            );
        } catch (e: any) {
            outputChannel.appendLine(`[security] ${packageName}: ${e.message}`);
            vscode.window.showErrorMessage(`Could not reach the OSV advisory database. See the UV PyPI output channel.`);
            return;
        }

        const visible = found.filter(f => includeRangeFindings || f.confidence === 'exact');

        // Replace only this package's findings; leave the rest of the document's
        // results in place so a single check never wipes the others.
        const key = document.uri.toString();
        const others = (securityFindings.get(key) ?? []).filter(f => normalizePackageName(f.packageName) !== normalized);
        const merged = [...others, ...visible];
        securityFindings.set(key, merged);
        renderSecurityDiagnostics(document, merged);
        outputChannel.appendLine(`[security] ${packageName}: ${visible.length} finding(s)`);

        if (visible.length > 0) {
            const worst = SEVERITY_ORDER.find(s => visible.some(f => f.severity === s)) ?? 'UNKNOWN';
            const choice = await vscode.window.showWarningMessage(
                `${packageName}: ${visible.length} advisor${visible.length === 1 ? 'y' : 'ies'} (worst: ${worst.toLowerCase()}).`,
                'Show Problems'
            );
            if (choice === 'Show Problems') {
                vscode.commands.executeCommand('workbench.actions.view.problems');
            }
            return;
        }

        // "Nothing found" means different things depending on whether the
        // version could be resolved — say which, rather than implying safety.
        const resolved = resolveVersion(deps[0], lock);
        if (resolved) {
            vscode.window.showInformationMessage(`No known advisories affect ${packageName} ${resolved}.`);
        } else if (found.length > 0) {
            vscode.window.showInformationMessage(
                `${packageName} has no exact version to check (no uv.lock entry or == pin). ${found.length} advisor${found.length === 1 ? 'y is' : 'ies are'} permitted by its declared range — enable uv.security.includeRangeFindings to see them.`
            );
        } else {
            vscode.window.showInformationMessage(`No known advisories for ${packageName}.`);
        }
    });

    const convertToUvCmd = vscode.commands.registerCommand('uv.convertToUv', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !isRequirementsTxtDocument(editor.document)) {
            vscode.window.showWarningMessage('Open a requirements.txt file first.');
            return;
        }

        const document = editor.document;
        const reqUri = document.uri;
        const folder = vscode.workspace.getWorkspaceFolder(reqUri);
        if (!folder) {
            vscode.window.showWarningMessage('requirements.txt must be inside an open workspace folder.');
            return;
        }

        const pyprojectUri = vscode.Uri.joinPath(folder.uri, 'pyproject.toml');
        let hasPyproject = false;
        try {
            await vscode.workspace.fs.stat(pyprojectUri);
            hasPyproject = true;
        } catch {
            hasPyproject = false;
        }

        const relative = (fsPath: string) => path.relative(folder.uri.fsPath, fsPath) || path.basename(fsPath);
        const reqRel = relative(reqUri.fsPath);
        const choices = convertChoices(classifyRequirementsFile(reqUri.fsPath));

        // Only a dev-group import needs to know what the file includes: those
        // packages belong in the project's dependencies, not in the dev group.
        // uv reads included files from disk, so they are read from disk here too.
        let included: IncludedRequirements = { mainIncludes: [], inheritedPackages: [] };
        if (choices.some(c => c.target === 'dev')) {
            included = await collectMainIncludes(reqUri.fsPath, document.getText(), async (fsPath) => {
                try {
                    return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath))).toString('utf8');
                } catch {
                    return undefined;
                }
            });
        }
        const mainIncludes = included.mainIncludes.map(relative);
        const commands = {
            main: convertCommands({ hasPyproject, requirementsPath: reqRel, target: 'main' }),
            dev: convertCommands({
                hasPyproject,
                requirementsPath: reqRel,
                target: 'dev',
                mainIncludes,
                inheritedPackages: included.inheritedPackages,
            }),
        };

        const prompt = convertPrompt({
            folderName: folder.name,
            requirementsPath: reqRel,
            choices,
            commands,
            mainIncludes,
            unsaved: document.isDirty,
        });
        const picked = await vscode.window.showInformationMessage(
            prompt.message,
            { modal: true, detail: prompt.detail },
            ...choices.map(c => c.label),
        );
        const choice = choices.find(c => c.label === picked);
        if (!choice) {
            return;
        }

        // uv reads the file from disk. Save first, so it imports what is on
        // screen — which is also what the commands above were worked out from.
        if (document.isDirty && !(await document.save())) {
            vscode.window.showWarningMessage(`${reqRel} could not be saved, so nothing was run.`);
            return;
        }

        let terminal = vscode.window.terminals.find(t => t.name === 'uv');
        if (!terminal || terminal.exitStatus !== undefined) {
            terminal = vscode.window.createTerminal({ name: 'uv', cwd: folder.uri.fsPath });
        }
        terminal.show();
        for (const command of commands[choice.target]) {
            terminal.sendText(command);
        }
    });

    // Ctrl/Cmd+click on a dependency's name opens its PyPI page — in
    // pyproject.toml, requirements files, script metadata and uv.lock.
    const linkProvider = vscode.languages.registerDocumentLinkProvider(
        [...(supportedSelector as vscode.DocumentFilter[]), { pattern: '**/*.lock' }],
        {
            provideDocumentLinks(document) {
                // Only uv's own lock layout yields names here; other tools'
                // .lock files yield none.
                if (document.fileName.endsWith('.lock')) {
                    return lockPackageNames(document.getText()).map(span => {
                        const link = new vscode.DocumentLink(
                            new vscode.Range(span.line, span.start, span.line, span.end),
                            vscode.Uri.parse(pypiProjectUrl(span.name)),
                        );
                        link.tooltip = `${span.name} on PyPI`;
                        return link;
                    });
                }
                if (!isSupportedDocument(document)) {
                    return [];
                }
                const parsed = getParsedDocument(document);
                if (parsed.defaultIndex) {
                    return [];
                }
                return parsed.deps
                    .filter(dep => !dep.source)
                    .map(dep => {
                        const link = new vscode.DocumentLink(
                            new vscode.Range(dep.line, dep.contentStart, dep.line, dep.contentStart + dep.packageName.length),
                            vscode.Uri.parse(pypiProjectUrl(dep.packageName)),
                        );
                        link.tooltip = `${dep.packageName} on PyPI`;
                        return link;
                    });
            },
        },
    );

    // Agent-mode tools: they read through the same analysis the dashboard
    // uses and change the project through uv, after the user confirms.
    const tools = registerTools({
        async resolveDocument(filePath) {
            if (filePath) {
                const candidates = path.isAbsolute(filePath)
                    ? [vscode.Uri.file(filePath)]
                    : (vscode.workspace.workspaceFolders ?? []).map(f => vscode.Uri.joinPath(f.uri, filePath));
                for (const candidate of candidates) {
                    try {
                        const document = await vscode.workspace.openTextDocument(candidate);
                        return isSupportedDocument(document) ? document : undefined;
                    } catch {
                        // not there
                    }
                }
                return undefined;
            }
            const active = vscode.window.activeTextEditor?.document;
            if (active && isSupportedDocument(active)) {
                return active;
            }
            const all = await vscode.workspace.findFiles('**/pyproject.toml', '**/{node_modules,.venv,venv,.tox,site-packages}/**', 50);
            all.sort((a, b) => a.fsPath.split(path.sep).length - b.fsPath.split(path.sep).length || a.fsPath.localeCompare(b.fsPath));
            return all[0] ? vscode.workspace.openTextDocument(all[0]) : undefined;
        },
        isScript: isScriptDocument,
        isPyproject: isPyprojectTomlDocument,
        async report(document): Promise<ReportRow[]> {
            return (await analyse(document)).map(r => ({
                name: r.name,
                section: r.section ?? '',
                declared: r.declared,
                locked: r.locked,
                latest: r.latest,
                status: r.status,
                ...(r.note ? { note: r.note } : {}),
            }));
        },
        async audit(document) {
            const findings = await updateSecurityDiagnostics(document, true);
            return findings && { findings, unresolved: unresolvedNames(getParsedDocument(document).deps, await loadLock(document)) };
        },
        parseError: document => getParsedDocument(document).error?.message,
        save: saveFirst,
        sections: document => getParsedDocument(document).deps.map(d => ({ name: d.packageName, section: d.section })),
        async runUv(args, cwd, token) {
            const uv = await findUv();
            if (!uv) {
                return { ok: false, output: 'uv was not found on this machine. The user can install it with the "UV: Install uv" command.' };
            }
            const result = await runUv(uv, [...args, '--no-progress'], cwd, { allowDownloads: true, timeoutMs: 600_000, token });
            return { ok: result.code === 0, output: [result.stdout, result.stderr].filter(Boolean).join('\n') };
        },
    });

    context.subscriptions.push(linkProvider, ...tools, uvSyncWithCmd, uvActivateCmd, uvAddDevCmd, uvRemoveCmd, uvSearchCmd, uvInitCmd, uvLockCmd, uvUpgradeAllCmd, uvVenvCmd, uvCacheCmd, uvPythonInstallCmd, uvPythonPinCmd, uvxCmd, uvToolInstallCmd, runScriptCmd, addScriptDepCmd, lockScriptCmd, scriptInterpreterCmd, uvInstallCmd);
    context.subscriptions.push(uvSyncCmd, uvAddCmd, uvRunCmd, pypiHoverProvider, pypiCodeActionProvider, lockCodeActionProvider, securityCodeActionProvider, versionBumpProvider, upgradePackageCmd, upgradeVersionCmd, selectVersionCmd, selectPythonVersionCmd, showDependenciesCmd, checkSecurityCmd, checkPackageSecurityCmd, convertToUvCmd);
}

const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];

export interface DepRow {
    name: string;
    // The parser's section label, e.g. project.dependencies.
    section?: string;
    // The specifier as declared, "" for any version.
    declared: string;
    // The version uv.lock holds, "" when there is no lock entry.
    locked: string;
    // PyPI's latest, "" when not fetched.
    latest: string;
    // For the in-file rewrite: a single constraint's operator and version.
    versionSpec: string;
    currentVersion: string;
    lineIndex: number;
    lineText: string;
    status: 'current' | 'lock-behind' | 'constraint-excludes' | 'unchecked' | 'error';
    // Why it was not checked: the source kind, "own index" or "unversioned".
    note?: string;
}

export function getDependencyHtml(
    rows: DepRow[],
    loading: boolean,
    findings: Finding[],
    securityEnabled: boolean
): string {
    const behind = rows.filter(r => r.status === 'lock-behind' || (r.status === 'constraint-excludes' && r.versionSpec));
    const hasOutdated = behind.length > 0;

    const findingsByPackage = new Map<string, Finding[]>();
    for (const finding of findings) {
        const key = normalizePackageName(finding.packageName);
        const list = findingsByPackage.get(key) ?? [];
        list.push(finding);
        findingsByPackage.set(key, list);
    }

    const securityCell = (name: string): string => {
        if (!securityEnabled) {
            return '<span class="muted">&ndash;</span>';
        }
        const found = findingsByPackage.get(normalizePackageName(name)) ?? [];
        if (found.length === 0) {
            return '<span class="ok">&#x2714;</span>';
        }
        const worst = SEVERITY_ORDER.find(s => found.some(f => f.severity === s)) ?? 'UNKNOWN';
        const links = found
            .map(f => {
                const label = f.aliases.find(a => a.startsWith('CVE-')) ?? f.id;
                const fix = f.recommendedFix ? ` &rarr; ${escapeHtml(f.recommendedFix)}` : '';
                return `<a href="https://osv.dev/vulnerability/${escapeHtml(f.id)}" title="${escapeHtml(f.summary)}">${escapeHtml(label)}</a>${fix}`;
            })
            .join('<br>');
        return `<span class="sev sev-${worst.toLowerCase()}">${worst}</span><div class="advisories">${links}</div>`;
    };

    const statusCell = (row: DepRow): string => {
        switch (row.status) {
            case 'error':
                return '<span class="error">&#x26A0; fetch error</span>';
            case 'unchecked':
                return `<span class="muted" title="Not checked against PyPI">${escapeHtml(row.note ?? 'not checked')}</span>`;
            case 'current':
                return '<span class="ok">&#x2714;</span>';
            case 'lock-behind':
                return `<button class="upgrade-btn" data-name="${escapeHtml(row.name)}" title="${escapeHtml(upgradeCommand([row.name]))}">Upgrade lock</button>`;
            case 'constraint-excludes':
                return row.versionSpec
                    ? `<button class="upgrade-btn" data-name="${escapeHtml(row.name)}" title="Rewrite the version in the file">Upgrade</button>`
                    : '<span class="muted" title="Several constraints: edit them by hand">constraint excludes it</span>';
        }
    };

    const tableRows = rows.map(row => {
        const vulnerable = securityEnabled && (findingsByPackage.get(normalizePackageName(row.name))?.length ?? 0) > 0;
        const rowClass = [
            row.status === 'error' ? 'row-error' : row.status === 'lock-behind' || row.status === 'constraint-excludes' ? 'row-outdated' : '',
            vulnerable ? 'row-vulnerable' : '',
        ].filter(Boolean).join(' ');
        const declaredClass = row.status === 'constraint-excludes' ? 'version behind' : 'version';
        const lockedClass = row.status === 'lock-behind' ? 'version behind' : 'version';

        return `<tr id="row-${escapeHtml(row.name)}" class="${rowClass}">
            <td class="name"><a href="https://pypi.org/project/${escapeHtml(row.name)}/">${escapeHtml(row.name)}</a></td>
            <td class="${declaredClass}">${escapeHtml(row.declared || 'any')}</td>
            <td class="${lockedClass}">${row.locked ? escapeHtml(row.locked) : '<span class="muted">&ndash;</span>'}</td>
            <td class="version latest">${row.latest ? escapeHtml(row.latest) : '<span class="muted">&ndash;</span>'}</td>
            <td class="security">${securityCell(row.name)}</td>
            <td class="status">${statusCell(row)}</td>
        </tr>`;
    }).join('\n');

    const counts = {
        current: rows.filter(r => r.status === 'current').length,
        behind: rows.filter(r => r.status === 'lock-behind' || r.status === 'constraint-excludes').length,
        unchecked: rows.filter(r => r.status === 'unchecked').length,
        errors: rows.filter(r => r.status === 'error').length,
    };
    const summary = [
        `${rows.length} dependencies`,
        `${counts.current} up to date`,
        `${counts.behind} behind`,
        counts.unchecked ? `${counts.unchecked} not checked against PyPI` : '',
        counts.errors ? `${counts.errors} errors` : '',
    ].filter(Boolean);

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
    body {
        font-family: var(--vscode-font-family);
        color: var(--vscode-foreground);
        background: var(--vscode-editor-background);
        padding: 16px;
    }
    h1 { font-size: 1.4em; margin-bottom: 4px; }
    .subtitle { color: var(--vscode-descriptionForeground); margin-bottom: 16px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 6px 12px; border-bottom: 1px solid var(--vscode-widget-border); }
    th { color: var(--vscode-descriptionForeground); font-weight: 600; font-size: 0.85em; text-transform: uppercase; }
    .name a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .name a:hover { text-decoration: underline; }
    .version { font-family: var(--vscode-editor-font-family); }
    .ok { color: var(--vscode-testing-iconPassed); font-size: 1.2em; }
    .error { color: var(--vscode-testing-iconErrored); font-size: 0.85em; }
    .behind { color: var(--vscode-editorWarning-foreground); }
    .upgrade-btn, .upgrade-all-btn {
        background: var(--vscode-button-background);
        color: var(--vscode-button-foreground);
        border: none;
        padding: 3px 10px;
        border-radius: 2px;
        cursor: pointer;
        font-size: 0.85em;
    }
    .upgrade-btn:hover, .upgrade-all-btn:hover {
        background: var(--vscode-button-hoverBackground);
    }
    .upgrade-all-btn { margin-bottom: 16px; padding: 5px 14px; font-size: 0.9em; }
    .loading { text-align: center; padding: 40px; color: var(--vscode-descriptionForeground); }
    .summary { margin-bottom: 12px; font-size: 0.9em; color: var(--vscode-descriptionForeground); }
    .muted { color: var(--vscode-descriptionForeground); }
    .sev {
        font-size: 0.7em;
        font-weight: 700;
        letter-spacing: 0.04em;
        padding: 2px 6px;
        border-radius: 3px;
        border: 1px solid currentColor;
    }
    .sev-critical, .sev-high { color: var(--vscode-errorForeground); }
    .sev-moderate { color: var(--vscode-editorWarning-foreground); }
    .sev-low, .sev-unknown { color: var(--vscode-descriptionForeground); }
    .advisories { margin-top: 4px; font-size: 0.8em; line-height: 1.5; }
    .advisories a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .advisories a:hover { text-decoration: underline; }
    .row-vulnerable .name a { font-weight: 600; }
    .security-note { margin-bottom: 12px; font-size: 0.85em; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
    <h1>Dependencies</h1>
    ${loading ? '<div class="loading">Fetching dependency info from PyPI...</div>' : `
    <p class="summary">${summary.join(' &mdash; ')}</p>
    ${securityEnabled
        ? `<p class="security-note">${findings.length === 0 ? 'No known advisories affect these dependencies.' : `${findings.length} advisor${findings.length === 1 ? 'y' : 'ies'} from the OSV database.`}</p>`
        : '<p class="security-note">Security checking is off. Enable <code>uv.security.enabled</code> to check dependencies against the OSV advisory database.</p>'}
    ${hasOutdated ? '<button class="upgrade-all-btn" id="upgradeAllBtn" title="Rewrites pins and constraints that exclude the latest version, and runs uv sync --upgrade-package for the rest">Upgrade All</button>' : ''}
    <table>
        <thead><tr><th>Package</th><th>Declared</th><th>Locked</th><th>Latest</th><th>Security</th><th>Status</th></tr></thead>
        <tbody>${tableRows}</tbody>
    </table>
    <script>
        const vscode = acquireVsCodeApi();

        const markDone = (row, latest) => {
            row.className = '';
            row.querySelectorAll('.behind').forEach(cell => cell.classList.remove('behind'));
            if (latest) {
                row.querySelector('.version:nth-child(2)').textContent = latest;
            }
            row.querySelector('.status').innerHTML = '<span class="ok">&#x2714;</span>';
        };
        const markRunning = (row) => {
            row.querySelector('.status').innerHTML = '<span class="muted">running in the terminal…</span>';
        };

        document.querySelectorAll('.upgrade-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                btn.disabled = true;
                btn.textContent = 'Upgrading...';
                vscode.postMessage({ command: 'upgrade', name: btn.dataset.name });
            });
        });

        const upgradeAllBtn = document.getElementById('upgradeAllBtn');
        if (upgradeAllBtn) {
            upgradeAllBtn.addEventListener('click', () => {
                upgradeAllBtn.disabled = true;
                upgradeAllBtn.textContent = 'Upgrading all...';
                document.querySelectorAll('.upgrade-btn').forEach(btn => {
                    btn.disabled = true;
                    btn.textContent = 'Upgrading...';
                });
                vscode.postMessage({ command: 'upgradeAll' });
            });
        }

        window.addEventListener('message', event => {
            const msg = event.data;
            if (msg.command === 'upgraded') {
                const row = document.getElementById('row-' + msg.name);
                if (row) { markDone(row, msg.latest); }
            } else if (msg.command === 'upgrading') {
                const row = document.getElementById('row-' + msg.name);
                if (row) { markRunning(row); }
            } else if (msg.command === 'allUpgraded') {
                for (const name of msg.edited) {
                    const row = document.getElementById('row-' + name);
                    if (row) { markDone(row, row.querySelector('.latest').textContent); }
                }
                for (const name of msg.locked) {
                    const row = document.getElementById('row-' + name);
                    if (row) { markRunning(row); }
                }
                if (upgradeAllBtn) { upgradeAllBtn.remove(); }
            }
        });
    </script>`}
</body>
</html>`;
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function deactivate() { }
