import { normalizePackageName } from './names';
import { parsePep508 } from './parser';

// The exact text of the uv commands the palette, the context menus and the
// language-model tools run, kept free of `vscode` so it can be tested. Every
// command either goes to the integrated terminal as one line, or (for the
// tools) to `execFile` as an argument list; `toLine` renders the list for a
// shell and `displayLine` for reading.

// ---------------------------------------------------------------------------
// Quoting
// ---------------------------------------------------------------------------

const BARE = /^[A-Za-z0-9_./:@+=,-]+$/;

// What a double-quoted argument may not hold. `!` starts a history expansion
// in bash, zsh and csh except before `=`, so `requests!=2.31` is fine; the
// curly quotes close a string in PowerShell.
const UNSAFE_IN_QUOTES = /["$`\\\r\n;|&\u201c\u201d\u201e]|!(?!=)/;

// Double quotes are read the same way by bash, zsh, fish, PowerShell and
// cmd.exe for text that carries none of the characters above. The names of
// files, groups and extras come from the repository, not from the user, so
// the check is here, where no caller can leave it out: it throws.
export function quoteArg(value: string): string {
    if (UNSAFE_IN_QUOTES.test(value)) {
        throw new Error(`${JSON.stringify(value)} has a character that is not safe to pass to a shell, so nothing was run.`);
    }
    return BARE.test(value) ? value : `"${value}"`;
}

export function toLine(args: string[]): string {
    return args.map(quoteArg).join(' ');
}

// The same command for a message or a confirmation, never for a shell: it
// refuses nothing, and control characters are shown escaped.
export function displayLine(args: string[]): string {
    return args.map(a => (BARE.test(a) ? a : JSON.stringify(a))).join(' ');
}

const NAME_AT_URL = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9,._ -]*\])?\s*@\s*(\S+)$/;

// A dependency group's or an extra's name, as uv accepts it.
export const GROUP_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

// A requirement the user typed for `uv add`: a PEP 508 name with extras and
// constraints, or `name @ url`. Returns why it is refused, or undefined.
export function checkPackageSpec(spec: string): string | undefined {
    const text = spec.trim();
    if (!text) {
        return 'Enter a package name.';
    }
    if (UNSAFE_IN_QUOTES.test(text)) {
        return `"${text}" has a character a requirement cannot have.`;
    }
    if (NAME_AT_URL.test(text)) {
        return undefined;
    }
    if (!parsePep508(text)) {
        return `"${text}" is not a requirement uv can read (e.g. requests, "django>=5,<6", httpx[http2]).`;
    }
    return undefined;
}

// The bare name of a requirement: `django>=5,<6` → `django`.
export function requirementName(spec: string): string {
    const text = spec.trim();
    return parsePep508(text)?.packageName ?? text.match(NAME_AT_URL)?.[1] ?? text;
}

// Several requirements typed on one line, separated by spaces. A constraint
// list keeps its commas (`django>=5,<6` is one requirement), and spaces around
// an operator are joined back (`django >= 5` too), as is `name @ url`. Quotes
// the user typed out of habit (`"django>=5,<6"`) are dropped: the command line
// quotes what needs it.
export function splitPackageInput(input: string): string[] {
    return input
        .replace(/["']/g, '')
        .trim()
        .replace(/\s*(===|==|!=|>=|<=|~=|>|<|,)\s*/g, '$1')
        .replace(/\s*@\s+|\s+@\s*/g, '@')
        .split(/\s+/)
        .filter(Boolean)
        // Back to the standard spelling of a direct reference.
        .map(spec => spec.replace(/^([^@\s]+)@(?=[A-Za-z][A-Za-z0-9+.-]*:\/\/)/, '$1 @ '));
}

// A file name passed on a terminal line (commands run in the file's own
// directory, so it is never a whole path).
export function checkFileName(value: string): string | undefined {
    return UNSAFE_IN_QUOTES.test(value) || /[<>]/.test(value) ? `The name ${value} has a character this command will not pass to a shell.` : undefined;
}

// ---------------------------------------------------------------------------
// Where a dependency lives, as uv add/remove flags
// ---------------------------------------------------------------------------

export type AddTarget =
    | { kind: 'project' }
    | { kind: 'dev' }
    | { kind: 'group'; name: string }
    | { kind: 'optional'; name: string }
    | { kind: 'script'; path: string };

export function targetFlags(target: AddTarget): string[] {
    switch (target.kind) {
        case 'project':
            return [];
        case 'dev':
            return ['--dev'];
        case 'group':
            return ['--group', target.name];
        case 'optional':
            return ['--optional', target.name];
        case 'script':
            return ['--script', target.path];
    }
}

// The parser's section label → the place `uv remove` takes the package from.
// `dependency-groups.dev` and uv's old `tool.uv.dev-dependencies` are both
// what `--dev` means.
export function targetOfSection(section: string, scriptPath?: string): AddTarget | undefined {
    if (section === 'script.dependencies') {
        return scriptPath ? { kind: 'script', path: scriptPath } : undefined;
    }
    if (section === 'project.dependencies') {
        return { kind: 'project' };
    }
    if (section === 'dependency-groups.dev' || section === 'tool.uv.dev-dependencies') {
        return { kind: 'dev' };
    }
    if (section.startsWith('dependency-groups.')) {
        return { kind: 'group', name: section.slice('dependency-groups.'.length) };
    }
    if (section.startsWith('project.optional-dependencies.')) {
        return { kind: 'optional', name: section.slice('project.optional-dependencies.'.length) };
    }
    return undefined;
}

export function targetLabel(target: AddTarget): string {
    switch (target.kind) {
        case 'project':
            return 'project dependencies';
        case 'dev':
            return 'dev group';
        case 'group':
            return `group "${target.name}"`;
        case 'optional':
            return `extra "${target.name}"`;
        case 'script':
            return 'script metadata';
    }
}

export function addArgs(packages: string[], target: AddTarget): string[] {
    return ['uv', 'add', ...targetFlags(target), ...packages];
}

// `uv remove` takes one place per run, so packages from several places become
// one command each, in the order the places first appear. The spelling of a
// name does not matter: uv normalizes it.
export function removeArgs(removals: { name: string; target: AddTarget }[]): string[][] {
    const byPlace = new Map<string, { target: AddTarget; names: string[] }>();
    for (const { name, target } of removals) {
        const key = JSON.stringify(target);
        const entry = byPlace.get(key) ?? { target, names: [] };
        if (!entry.names.some(n => normalizePackageName(n) === normalizePackageName(name))) {
            entry.names.push(name);
        }
        byPlace.set(key, entry);
    }
    return [...byPlace.values()].map(({ target, names }) => ['uv', 'remove', ...targetFlags(target), ...names]);
}

// What `uv remove` is to take out for `packages` (names, or requirements whose
// name is used): from `place` when the caller named one, else from every
// section that declares the package. Throws for a package declared nowhere.
export function planRemovals(
    packages: string[],
    declared: { name: string; section: string }[],
    place?: AddTarget,
    scriptPath?: string,
): { name: string; target: AddTarget }[] {
    const out: { name: string; target: AddTarget }[] = [];
    for (const spec of packages) {
        const name = requirementName(spec);
        if (place) {
            out.push({ name, target: place });
            continue;
        }
        const targets = declared
            .filter(d => normalizePackageName(d.name) === normalizePackageName(name))
            .map(d => targetOfSection(d.section, scriptPath))
            .filter((t): t is AddTarget => !!t);
        if (targets.length === 0) {
            throw new Error(`${name} is not declared in this file.`);
        }
        out.push(...targets.map(target => ({ name, target })));
    }
    return out;
}

export interface SyncOptions {
    upgradeAll?: boolean;
    upgradePackages?: string[];
    // Dependency groups to install besides the default (dev): `--group`.
    groups?: string[];
    allGroups?: boolean;
    // Extras from [project.optional-dependencies]: `--extra`.
    extras?: string[];
    allExtras?: boolean;
    // Leave the dev group out: `--no-dev`.
    noDev?: boolean;
}

export function syncArgs(options: SyncOptions = {}): string[] {
    const args = ['uv', 'sync'];
    if (options.allGroups) {
        args.push('--all-groups');
    } else {
        for (const group of options.groups ?? []) {
            args.push('--group', group);
        }
    }
    if (options.allExtras) {
        args.push('--all-extras');
    } else {
        for (const extra of options.extras ?? []) {
            args.push('--extra', extra);
        }
    }
    if (options.noDev) {
        args.push('--no-dev');
    }
    if (options.upgradeAll) {
        args.push('--upgrade');
    } else {
        for (const name of options.upgradePackages ?? []) {
            args.push('--upgrade-package', name);
        }
    }
    return args;
}

// The groups and extras a project declares, those with no package of their own
// (empty, or only `include-group`) too. The dev group is uv's default and not
// listed.
export function groupsAndExtras(parsed: { groups?: string[]; extras?: string[] }): { groups: string[]; extras: string[] } {
    return { groups: (parsed.groups ?? []).filter(g => g !== 'dev'), extras: parsed.extras ?? [] };
}

// ---------------------------------------------------------------------------
// Activating a virtual environment
// ---------------------------------------------------------------------------

// Where uv and the other tools put a project's environment, in the order they
// are looked for. `.venv` is uv's.
export const VENV_DIRS = ['.venv', 'venv', '.env', 'env'];

// The line that activates `venv` (a directory name relative to the terminal's
// directory) in the shell VS Code opens. `shell` is `vscode.env.shell`.
export function activateCommand(platform: string, shell: string, venv: string): string {
    const name = shell.toLowerCase().split(/[\\/]/).pop()!.replace(/\.exe$/, '');
    if (platform === 'win32') {
        if (name === 'cmd') {
            return `${venv}\\Scripts\\activate.bat`;
        }
        if (name === 'bash' || name === 'sh' || name === 'zsh') {
            return `source ${venv}/Scripts/activate`;
        }
        return `& ${venv}\\Scripts\\Activate.ps1`;
    }
    switch (name) {
        case 'fish':
            return `source ${venv}/bin/activate.fish`;
        case 'csh':
        case 'tcsh':
            return `source ${venv}/bin/activate.csh`;
        case 'nu':
            return `overlay use ${venv}/bin/activate.nu`;
        case 'pwsh':
        case 'powershell':
            return `& ${venv}/bin/Activate.ps1`;
        default:
            return `source ${venv}/bin/activate`;
    }
}

// `uv run tool` looks for a program of that name; a script without a Python
// extension is run as one only with --script.
export function runScriptArgs(name: string): string[] {
    return /\.pyw?$/i.test(name) ? ['uv', 'run', name] : ['uv', 'run', '--script', name];
}

export type InitKind = 'app' | 'lib' | 'package' | 'bare';

export function initArgs(kind: InitKind): string[] {
    // Since 0.12 a plain `uv init --app` makes a src/ package with a build
    // backend; the plain application (a main.py) needs --no-package.
    return ['uv', 'init', `--${kind}`, ...(kind === 'app' ? ['--no-package'] : [])];
}

// ---------------------------------------------------------------------------
// Installing uv
// ---------------------------------------------------------------------------

export interface InstallOption {
    label: string;
    detail: string;
    command: string;
}

// Astral's own installers first; a package manager where the platform has
// one. The command goes to a terminal the user can see, never run unseen.
export function installOptions(platform: string): InstallOption[] {
    if (platform === 'win32') {
        return [
            {
                label: 'Official installer (PowerShell)',
                detail: 'Astral\'s install script; puts uv in %USERPROFILE%\\.local\\bin',
                command: 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"',
            },
            { label: 'winget', detail: 'Windows Package Manager', command: 'winget install --id=astral-sh.uv -e' },
        ];
    }
    const options: InstallOption[] = [
        {
            label: 'Official installer',
            detail: 'Astral\'s install script; puts uv in ~/.local/bin',
            command: 'curl -LsSf https://astral.sh/uv/install.sh | sh',
        },
    ];
    if (platform === 'darwin') {
        options.push({ label: 'Homebrew', detail: 'brew install uv', command: 'brew install uv' });
    }
    return options;
}

// ---------------------------------------------------------------------------
// uv.lock: the package names worth a link to PyPI
// ---------------------------------------------------------------------------

export interface NameSpan {
    name: string;
    line: number;
    start: number;
    end: number;
}

// The `name = "…"` line of each `[[package]]` that comes from PyPI. uv writes
// the lock in a fixed shape — `name`, `version`, `source` in that order — so a
// line scan finds them without a TOML parse; a package from another index, a
// path, git, or the project itself (virtual, editable) gets no link.
export function lockPackageNames(text: string): NameSpan[] {
    const lines = text.split(/\r?\n/);
    const spans: NameSpan[] = [];
    let pending: NameSpan | undefined;
    let inPackage = false;

    const flush = (pypi: boolean) => {
        if (pending && pypi) {
            spans.push(pending);
        }
        pending = undefined;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*\[/.test(line)) {
            flush(false);
            inPackage = /^\[\[package\]\]\s*$/.test(line);
            continue;
        }
        if (!inPackage) {
            continue;
        }
        const name = line.match(/^name\s*=\s*"([^"]+)"/);
        if (name) {
            const start = line.indexOf('"') + 1;
            pending = { name: name[1], line: i, start, end: start + name[1].length };
            continue;
        }
        const source = line.match(/^source\s*=\s*\{(.*)\}/);
        if (source) {
            const registry = source[1].match(/registry\s*=\s*"([^"]+)"/);
            flush(!!registry && /^https:\/\/(pypi\.org|pypi\.python\.org)\//.test(registry[1]));
        }
    }
    return spans;
}

export function pypiProjectUrl(name: string): string {
    return `https://pypi.org/project/${encodeURIComponent(normalizePackageName(name))}/`;
}

export function pypiSearchUrl(query: string): string {
    return `https://pypi.org/search/?q=${encodeURIComponent(query.trim())}`;
}
