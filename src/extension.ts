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

function isSupportedDocument(document: vscode.TextDocument): boolean {
    return isPyprojectTomlDocument(document) || isRequirementsTxtDocument(document);
}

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
    ];

    const runInTerminal = (commandName: string, commandText: string) => {
        let terminal = vscode.window.terminals.find(t => t.name === 'uv');
        if (!terminal) {
            terminal = vscode.window.createTerminal('uv');
        }
        terminal.show();
        terminal.sendText(commandText);
    };

    const uvSyncCmd = vscode.commands.registerCommand('uv.sync', () => {
        runInTerminal('uv sync', 'uv sync');
        vscode.window.showInformationMessage('Running uv sync...');
    });

    const uvAddCmd = vscode.commands.registerCommand('uv.add', async () => {
        const packageName = await vscode.window.showInputBox({
            prompt: 'Enter the package name to add (e.g., requests, fastapi)',
            placeHolder: 'Package name...'
        });

        if (packageName) {
            runInTerminal('uv add', `uv add ${packageName}`);
            vscode.window.showInformationMessage(`Adding package: ${packageName}`);
        }
    });

    const uvRunCmd = vscode.commands.registerCommand('uv.run', async () => {
        const commandToRun = await vscode.window.showInputBox({
            prompt: 'Enter the command or script to run (e.g., python main.py, pytest)',
            placeHolder: 'Command to run...'
        });

        if (commandToRun) {
            runInTerminal('uv run', `uv run ${commandToRun}`);
            vscode.window.showInformationMessage(`Running: uv run ${commandToRun}`);
        }
    });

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
        if (!isPyprojectTomlDocument(document)) {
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
    // undefined: not looked for yet; null: not found anywhere.
    let uvExecutable: string | null | undefined;

    function lockCheckEnabled(): boolean {
        return vscode.workspace.getConfiguration('uv').get<boolean>('lockCheck', true);
    }

    function runUv(executable: string, args: string[], cwd?: string): Promise<{ code: number | string | null; stderr: string }> {
        return new Promise(resolve => {
            execFile(executable, args, {
                cwd,
                timeout: 60_000,
                env: { ...process.env, UV_PYTHON_DOWNLOADS: 'never', NO_COLOR: '1' },
            }, (error, _stdout, stderr) => {
                const code = error ? ((error as NodeJS.ErrnoException).code ?? null) : 0;
                resolve({ code, stderr: String(stderr ?? '') });
            });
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
        uvExecutable = null;
        outputChannel.appendLine('[lock] uv not found; set uv.executable to its path to check uv.lock on save');
        return null;
    }

    function renderLockDiagnostic(document: vscode.TextDocument, verdict: LockCheck) {
        if (verdict !== 'stale') {
            lockCollection.delete(document.uri);
            return;
        }
        let line = 0;
        for (let i = 0; i < document.lineCount; i++) {
            if (document.lineAt(i).text.trim() === '[project]') {
                line = i;
                break;
            }
        }
        const diagnostic = new vscode.Diagnostic(
            document.lineAt(line).range,
            'uv.lock is out of date with pyproject.toml. Run uv sync (or uv lock) to bring it up to date.',
            vscode.DiagnosticSeverity.Warning
        );
        diagnostic.source = 'uv-lock';
        diagnostic.code = 'stale';
        lockCollection.set(document.uri, [diagnostic]);
    }

    async function runLockCheck(document: vscode.TextDocument): Promise<LockCheck> {
        if (!isPyprojectTomlDocument(document) || document.uri.scheme !== 'file' || !lockCheckEnabled()) {
            return 'unavailable';
        }
        const uv = await findUv();
        if (!uv) {
            return 'unavailable';
        }
        const { code, stderr } = await runUv(uv, ['lock', '--check', '--no-progress'], path.dirname(document.fileName));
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
        renderLockDiagnostic(document, verdict);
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
        const parsed = isPyprojectTomlDocument(document)
            ? parseDocument(text)
            : parseRequirements(text);
        parsedDocCache.set(key, { version: document.version, parsed });
        if (parsed.error) {
            outputChannel.appendLine(`[parser] parse error: ${parsed.error.message}`);
        }
        return parsed;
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

        diagnosticCollection.set(document.uri, diagnostics);
    }

    function triggerUpdateDiagnostics(document: vscode.TextDocument) {
        if (!isSupportedDocument(document)) {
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
        }
        triggerUpdateDiagnostics(activeDoc);
        triggerSecurityCheck(activeDoc);
        refreshActiveDocContext(activeDoc);
    }

    // uv sync and uv lock rewrite uv.lock: the locked versions, the lock's
    // currency and the advisories of every open pyproject.toml follow it.
    const lockWatcher = vscode.workspace.createFileSystemWatcher('**/uv.lock');
    let lockWatcherTimeout: NodeJS.Timeout | undefined;
    const onLockChanged = () => {
        if (lockWatcherTimeout) {
            clearTimeout(lockWatcherTimeout);
        }
        lockWatcherTimeout = setTimeout(() => {
            for (const document of vscode.workspace.textDocuments) {
                if (!isPyprojectTomlDocument(document)) {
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
            if (editor) {
                triggerUpdateDiagnostics(editor.document);
                triggerSecurityCheck(editor.document);
            }
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            triggerUpdateDiagnostics(event.document);
        }),
        vscode.workspace.onDidOpenTextDocument(document => {
            if (!isPyprojectTomlDocument(document)) {
                return;
            }
            lastSavedSnapshot.set(document.uri.toString(), buildSnapshot(getParsedDocument(document)));
            runLockCheck(document);
        }),
        vscode.workspace.onDidSaveTextDocument(async document => {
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

            if (prompt) {
                const selection = await vscode.window.showInformationMessage(prompt, 'Run uv sync', 'Later');
                if (selection === 'Run uv sync') {
                    runInTerminal('uv sync', 'uv sync');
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
                        if (isPyprojectTomlDocument(document)) {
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
            markdown.isTrusted = true;
            markdown.supportThemeIcons = true;
            markdown.appendMarkdown(`**${dep.packageName}**`);

            const lock = await loadLock(document);
            const reason = uncheckedReason(dep, parsed.defaultIndex, lock);
            if (reason === 'source') {
                markdown.appendMarkdown(` — ${sourceLabel(dep)}\n\nNot checked against PyPI: uv takes it from \`[tool.uv.sources]\`.`);
            } else if (reason === 'index') {
                markdown.appendMarkdown(`\n\nNot checked against PyPI: this project's default index is \`${parsed.defaultIndex}\`.`);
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
                            arguments: [[dep.packageName]]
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
        pyprojectSelector,
        {
            provideCodeActions(document, range, context) {
                const stale = context.diagnostics.filter(d => d.source === 'uv-lock');
                if (stale.length === 0) {
                    return [];
                }
                const sync = new vscode.CodeAction('Run uv sync', vscode.CodeActionKind.QuickFix);
                sync.command = { command: 'uv.sync', title: 'Run uv sync' };
                sync.diagnostics = stale;
                sync.isPreferred = true;
                return [sync];
            }
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    );

    const upgradePackageCmd = vscode.commands.registerCommand('uv.upgradePackage', (packageNames: string[]) => {
        if (!Array.isArray(packageNames) || packageNames.length === 0) {
            return;
        }
        const command = upgradeCommand(packageNames);
        runInTerminal(command, command);
        vscode.window.showInformationMessage(`Running ${command}...`);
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

    const versionBumpProvider = vscode.languages.registerCodeActionsProvider(
        pyprojectSelector,
        {
            async provideCodeActions(document, range) {
                if (!isPyprojectTomlDocument(document)) {
                    return [];
                }

                const lineIndex = range.start.line;
                const lineText = document.lineAt(lineIndex).text;

                let inProject = false;
                for (let i = lineIndex; i >= 0; i--) {
                    const t = document.lineAt(i).text.trim();
                    if (t.startsWith('[')) {
                        inProject = t === '[project]';
                        break;
                    }
                }
                if (!inProject) {
                    return [];
                }

                const actions: vscode.CodeAction[] = [];
                const fullLineRange = document.lineAt(lineIndex).range;

                const versionMatch = lineText.match(VERSION_LINE_REGEX);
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

                const pyMatch = lineText.match(PYTHON_VERSION_REGEX);
                if (pyMatch) {
                    const prefix = pyMatch[1];
                    const suffix = pyMatch[5];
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

    const showDependenciesCmd = vscode.commands.registerCommand('uv.showDependencies', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !isSupportedDocument(editor.document)) {
            vscode.window.showWarningMessage('Open a pyproject.toml or requirements.txt file first.');
            return;
        }

        const document = editor.document;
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

        const lock = await loadLock(document);
        const rows: DepRow[] = await Promise.all(parsed.deps.map(async (dep: DepLocation): Promise<DepRow> => {
            const resolution = resolutionOf(dep, lock);
            const base: DepRow = {
                name: dep.packageName,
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
                    vscode.commands.executeCommand('uv.upgradePackage', [row.name]);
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
                    vscode.commands.executeCommand('uv.upgradePackage', locked);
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
            vscode.window.showWarningMessage('Open a pyproject.toml or requirements.txt file first.');
            return;
        }

        const document = editor.document;
        const findings = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Checking dependencies against the OSV advisory database...' },
            () => updateSecurityDiagnostics(document, true)
        );

        if (findings === null) {
            vscode.window.showErrorMessage('Could not reach the OSV advisory database. See the UV PyPI output channel.');
            return;
        }
        if (findings.length === 0) {
            vscode.window.showInformationMessage('No known advisories affect the declared dependencies.');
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

    context.subscriptions.push(uvSyncCmd, uvAddCmd, uvRunCmd, pypiHoverProvider, pypiCodeActionProvider, lockCodeActionProvider, securityCodeActionProvider, versionBumpProvider, upgradePackageCmd, upgradeVersionCmd, selectVersionCmd, selectPythonVersionCmd, showDependenciesCmd, checkSecurityCmd, checkPackageSecurityCmd, convertToUvCmd);
}

const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];

export interface DepRow {
    name: string;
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
