<p align="center">
  <img src="icon.png" width="128" height="128" alt="Practical UV">
</p>

# Practical UV

A VS Code extension for working with Python dependency files. Supports [uv](https://github.com/astral-sh/uv) / PEP 621 `pyproject.toml`, pip's `requirements.txt` and PEP 723 scripts' inline metadata. Provides TOML syntax highlighting (`uv.lock` included), dependency version management via PyPI judged by `uv.lock`, links to PyPI, uv's commands in the palette and the context menu, tools for Copilot's agent mode, known-vulnerability detection via the OSV advisory database, project version bumping, and a one-click move from pip to uv — which is also a command-line tool, [`@wizhut_tech/practical-uv`](https://www.npmjs.com/package/@wizhut_tech/practical-uv), for any terminal.

## Made by Wizhut.tech

Practical UV is built by [Wizhut.tech](https://wizhut.tech): code insights for teams, Mac apps, open-source developer tools and games, plus [Wizhut Research](https://research.wizhut.tech/labs), where experiments are built as products you can use and their measurements are published beside them. Everything is on [one page](https://wizhut.tech/products), and new releases are in [What's new](https://wizhut.tech/whats-new).

**For teams**

| Product | What it does |
|---|---|
| **[.Code](https://code.wizhut.tech)** | Insights for your code and the team behind it. Reads your GitHub, GitLab and Bitbucket history and says in plain words how the work is progressing, how maintainable the code is, who it rests on, and how the code AI writes holds up. Free for 7 days with no card; [plans](https://code.wizhut.tech/pricing) from €100 a month. |

**Mac apps**

| Product | What it does |
|---|---|
| **[EasyHomebrew](https://easyhomebrew.wizhut.tech)** | Supply-chain hygiene for your Mac. Every installed Homebrew package is checked for known vulnerabilities and for tampering, a menu-bar agent watches for new advisories, and a complete native package manager sits underneath. macOS 14+, €10 once, or on Setapp. |
| **[Contain](https://wizhut.tech/contain)** | One window for the windows you already have open. Each one gets a tab, and letting it go puts it back at the exact position, size and screen it came from. macOS 13+, €6 once for one Mac, or on Setapp. |
| **[WizLook](https://wizhut.tech/wizlook)** | Quick Look previews for the files your Mac leaves blank: press Space in the Finder on a Photoshop PSB, an Excalidraw drawing, a Jupyter notebook, a JSON file or source code and see what is inside. macOS 14+, €6 once for one Mac, or on Setapp. |

**Open source**

| Project | What it does |
|---|---|
| **[Practical UV](https://wizhut.tech/practical-uv)** | This extension, and its pip → uv conversion [as a CLI](https://wizhut.tech/practical-uv#from-the-terminal): [`@wizhut_tech/practical-uv`](https://www.npmjs.com/package/@wizhut_tech/practical-uv). |
| **[Kyori](https://wizhut.tech/kyori)** | String distance and similarity for JavaScript: the classic metrics, plus a ranking score built for autocomplete that folds case and accents and survives typos. [`@wizhut_tech/kyori`](https://www.npmjs.com/package/@wizhut_tech/kyori) |
| **[WizJS](https://wizhut.tech/wizjs)** | Python's itertools, functools and collections for JavaScript, plus a fast ordered map, with zero runtime dependencies and without becoming another lodash. [`@wizhut_tech/wizjs`](https://www.npmjs.com/package/@wizhut_tech/wizjs) |
| **[json2jsonl](https://wizhut.tech/json2jsonl)** | Turns one or many JSON files into a single JSON Lines output, so it pipes into whatever comes next. One static binary. |
| **[trimmer](https://wizhut.tech/trimmer)** | Strips the leading and trailing whitespace from whatever it reads: the whole input, or every line on its own. One static binary. |

**Research**

| Experiment | What it asks |
|---|---|
| **[JSSC](https://research.wizhut.tech/labs/jssc)** | Whether compressed JSON can still answer a query without being unpacked. An open draft of the format, with a [reference implementation in Go](https://github.com/wizhut/jssc-go-oss). |
| **[Kyori](https://research.wizhut.tech/labs/kyori)** | How well a string score alone can order an autocomplete list, measured on real searches against the libraries applications already use. |
| **[Promptivo](https://research.wizhut.tech/labs/promptivo)** | Whether an AI prompt's quality can be measured without asking a model to judge it, so the same prompt always gets the same score. [Free to use](https://promptivo.wizhut.tech). |

**[Games](https://gaming.wizhut.tech)**

| Game | What it is |
|---|---|
| **[Whokoban](https://gaming.wizhut.tech/whokoban)** | Sokoban for iPhone with one rule changed: filling every goal unlocks the exit, and Whoko still has to walk out through the warehouse he has just rearranged. |
| **[Whokoban Puzzles](https://gaming.wizhut.tech/whokoban/puzzles)** | Sokoban puzzles set like chess puzzles: park every crate and leave by the door in the fewest pushes there are. Thirty of them, free in your browser. |
| **[Showcase](https://gaming.wizhut.tech/showcase)** | Every game you own on Steam, GOG, Epic Games, PlayStation and Nintendo in one library on your Windows PC or your Mac. Free. |

## Features

### 🔍 Outdated Dependency Detection

Checks your dependencies against PyPI and flags the ones that are behind, judged the way uv resolves them rather than by the number written after the operator:

- **Locked behind.** The constraint admits the latest version, but `uv.lock` holds an older one (`requests>=2.28` locked at 2.31.0 when 2.32.3 is out). The fix is a lock upgrade, not an edit, and the quick fix runs it.
- **Constraint excludes it.** An `==` pin, or a range such as `django>=5,<5.2`, keeps the latest version out. The fix is an edit.
- **Up to date.** A range the lock satisfies at the latest version, or a range with no lock that admits it, is not flagged at all.

`uv.lock` is read from next to `pyproject.toml` or, for a workspace member, from the workspace root. Dependencies that uv takes from `[tool.uv.sources]` — git, a path, a URL, a workspace member or a named index — are not checked against PyPI, and neither is anything in a project whose default index is not PyPI (`[[tool.uv.index]]` with `default = true`). Works in both `pyproject.toml` and `requirements.txt`; in a requirements file there is no lock, so only the constraint rule applies.

![Dependency update](contrib/screenshots/deoendency-update.png)

### 🛡️ Security Advisories (opt-in)

Checks your declared dependencies against the [OSV](https://osv.dev) advisory database — the PyPA Advisory Database and GitHub Security Advisories — and reports known vulnerabilities as diagnostics, with the CVE, its severity, and the version that fixes it.

**This is off by default.** Enable `uv.security.enabled` to turn on background checking, or run **UV: Check Dependencies for Security Advisories** once from the command palette without changing the setting.

Findings appear in four places: as squiggles and Problems-panel entries (with a clickable link to the advisory on osv.dev), in the hover for the package, as a **Upgrade … (fixes CVE-…)** quick fix, and in a Security column in the dependency dashboard. When a package carries several advisories wanting different floors, the quick fix picks the highest version, so one bump clears them all.

#### Checking a single dependency

Press `Cmd+.` / `Ctrl+.` on any dependency and the code-action menu offers **Check `<package>` for security advisories** next to the usual version options — **Re-check** once results already exist. It checks that one package rather than the whole file, so it is available even while `uv.security.enabled` is off, and it leaves findings for the rest of the file untouched.

The result distinguishes *clean* from *unverifiable*. A dependency with no `uv.lock` entry and no `==` pin has no exact version to check against, so instead of reporting "no advisories" it tells you how many its declared range permits and points you at `uv.security.includeRangeFindings`.

#### How versions are resolved

An advisory applies to a *concrete* version, but a dependency is usually declared as a range. Two cases:

- **Exact** — the version comes from `uv.lock` (if it sits next to your `pyproject.toml`) or from an `==` pin. The finding means *you are affected*.
- **Range** — no lockfile and no pin, so the check reports advisories your declared constraint merely *permits*. Accurate but noisy: an open constraint like `requests>=2.0` permits every advisory ever published for that package. These are hidden unless you set `uv.security.includeRangeFindings`.

Only your **top-level** declared dependencies are checked. `uv.lock` is read solely to pin those to exact versions — its transitive tree is never queried, so every finding is fixable by editing the file in front of you. The trade-off is that a vulnerability in a package you did not declare will not be reported.

#### Privacy

Enabling this sends the names and versions of your declared dependencies to `api.osv.dev`. Nothing else leaves your machine, and no request is made while the setting is off unless you run the command explicitly.

### 🐍 Pip / `requirements.txt` Support

The extension auto-detects pip-style files and applies the same outdated-detection, hover, code actions, and dashboard. Recognized files:

- `requirements.txt`
- `requirements-*.txt` and `requirements_*.txt` (e.g. `requirements-dev.txt`)
- Any `*.txt` inside a `requirements/` directory

Comments (`#`), blank lines, pip directives (`-r`, `-e`, `-c`, `--index-url`, …), direct URL specs (`pkg @ https://…`), and PEP 508 environment markers (`; python_version >= "3.8"`) are handled correctly.

### 🚀 Convert pip Project to uv

When a requirements file is the active editor, a **`$(arrow-up) Convert to uv`** action appears in the status bar (and **UV: Convert requirements.txt to uv project** is available in the command palette). Nothing runs until you confirm, and the confirmation lists the exact commands.

They run in the integrated terminal, at the workspace folder root:

- If there is no `pyproject.toml` yet: `uv init --bare`, which creates `pyproject.toml` and nothing else — no sample code, build backend, `README.md`, `.python-version` or git repository.
- Then `uv add -r <requirements file>`, which imports the requirements into the project's dependencies, writes `uv.lock` and installs `.venv`.

**Development requirements go in uv's dev group.** When the file's name marks it as development requirements — `requirements-dev.txt`, `requirements_test.txt`, `requirements/dev.txt`, `requirements/local.txt` and the like (dev, test, lint, docs or local in the name) — the confirmation offers **Dev Group** first, which imports it with `uv add --dev -r`, and **Main Dependencies** as the alternative. A name that says neither, such as `requirements-ml.txt`, gets both choices with Main Dependencies first. `requirements.txt` itself, and runtime files such as `requirements/base.txt`, always go into the project's dependencies.

**A development file that includes `requirements.txt` is split the right way.** Most start with `-r requirements.txt`, and uv follows that line, so a dev-group import alone would copy every runtime package into the dev group too. Instead, Dev Group first imports the included file into the project's dependencies, then the development file into the dev group, then takes the included packages back out of it with `uv remove --dev`. Packages the development file lists itself stay in the dev group, so one click on `requirements-dev.txt` migrates both files.

Your requirements files are read, never changed; unsaved changes to the open one are saved first, so uv imports what you see. `uv init --bare` needs uv 0.5.29 or newer. uv sets `requires-python` from the Python it finds, and the [Python version quick fix](#-python-version-selection-pyprojecttoml-only) changes it.

#### From the command line

The same conversion is on npm as a standalone CLI, for projects you don't open in VS Code or for scripts:

```bash
npx @wizhut_tech/practical-uv convert requirements-dev.txt
```

It prints the same commands, asks once (`--yes` skips the question, `--dry-run` only prints), and runs uv in the current folder. See [cli/README.md](cli/README.md).

### ⚡ Quick Fix: Upgrade to Latest

Click the lightbulb (or press `Cmd+.` / `Ctrl+.`) on a flagged dependency. A dependency whose lock is behind gets **Upgrade … in uv.lock**, which runs `uv sync --upgrade-package <name>` in the terminal and leaves the file alone; a pin or a constraint that excludes the latest version gets an edit that moves it there. The same menu offers a per-dependency security check — see [Security Advisories](#️-security-advisories-opt-in).

### 🔒 Lockfile Check (`pyproject.toml` only)

When a `pyproject.toml` is opened or saved, and whenever `uv.lock` changes, the extension runs `uv lock --check` — uv's own answer to whether the lockfile still matches the project, never writing anything — and warns on the `[project]` line when it does not, with **Run uv sync** as the quick fix. The save-time "Run uv sync now?" prompt follows the same verdict, so it appears exactly when the lock is out of date. Needs `uv` on the PATH or `uv.executable`; `uv.lockCheck` turns it off.

### 📜 PEP 723 Scripts

A Python file with inline script metadata gets the same treatment as a `pyproject.toml`:

```python
# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "requests<3",
#   "rich",
# ]
# ///
```

Outdated warnings (judged against the script's own `run.py.lock` when `uv lock --script` has written one), the hover, quick fixes — the Python version one on `requires-python` included —, the security check and the dependency dashboard all work inside the block. A script with a lock gets the lockfile check too, with **Run uv lock --script** as its fix. From the command palette, or the `uv` submenu on a `.py` file:

| Command | Runs |
|---------|------|
| `UV: Run Script` | `uv run <script>` (`uv run --script <script>` when it has no `.py` extension) |
| `UV: Add Script Dependency (PEP 723)` | `uv add --script <script> <packages>` |
| `UV: Lock Script` | `uv lock --script <script>` |
| `UV: Use Script's Environment as Interpreter` | `uv sync --script`, then `uv python find --script`, and hands the interpreter to the Python extension |

Turn on `uv.scripts.autoSelectInterpreter` to have that happen whenever a script comes to the front — once per script, again when its metadata changes. `uv sync --script` installs the script's dependencies into uv's cache and updates its lock, if it has one.

### 🔗 Links to PyPI

Ctrl/Cmd+click a dependency's name in `pyproject.toml`, a requirements file or a script's metadata — or a package's name in `uv.lock` — to open its PyPI page. Packages uv takes from git, a path or another index get no link. `uv.lock` (and a script's own lock) is highlighted as TOML.

### 🤖 Agent-Mode Tools

In Copilot Chat's agent mode, or any chat that uses VS Code's language-model tools, the extension adds five tools:

| Tool | What it does |
|------|--------------|
| `#uvDependencies` | Every dependency with its declared constraint, the version in `uv.lock`, the latest on PyPI and the verdict. Read-only. |
| `#uvSecurity` | The OSV advisory check, with CVE ids, severities and fixing versions. Asks first unless `uv.security.enabled` is on. |
| `#uvAdd` | `uv add` (or `uv add --script`), to the project, the dev group, a group or an extra. |
| `#uvRemove` | `uv remove`, from every section that declares the package unless told which. |
| `#uvSync` | `uv sync`, optionally with groups, extras, `--no-dev`, `--upgrade-package` or `--upgrade`. |

The three that change the project show the exact `uv` command and wait for your confirmation, then give the agent uv's output.

### 📋 Version Selection

Choose from all available versions on PyPI via a quick pick menu.

### 📦 Project Version Bumping (`pyproject.toml` only)

Place your cursor on the `version = "x.y.z"` line under `[project]` and bump the major, minor, or build version:

- **Bump build** — `0.1.0` → `0.1.1`
- **Bump minor** — `0.1.0` → `0.2.0`
- **Bump major** — `0.1.0` → `1.0.0`

![Version bump](contrib/screenshots/version-bump.png)

### 🐍 Python Version Selection (`pyproject.toml` only)

Place your cursor on the `requires-python` line to quickly switch Python versions. Quick-fix actions show the latest patch release of each major version from 3.10 onwards (e.g., 3.14.3, 3.13.12, …), fetched dynamically from the [endoflife.date](https://endoflife.date/python) API. Choose **"More Python versions…"** to browse all versions from 3.1 onwards.

### 🔧 Hover Information

Hover over a package name in a dependency section to see the constraint as declared, the version `uv.lock` holds (or the pin), the latest on PyPI, and whether the dependency is behind — or, for a `[tool.uv.sources]` dependency, where uv takes it from instead.

### 📊 Dependency Dashboard

Run **UV: Show Dependencies** from the command palette to open an interactive webview panel that lists all your dependencies with:

- **Package name**, the **declared** constraint and the **locked** version from `uv.lock`
- **Latest version** from PyPI
- **Security** — the worst severity affecting the package plus each CVE and its fixing version, or ✅ when clean (shown when `uv.security.enabled` is on)
- **Status** — ✅ if up to date, an **Upgrade lock** button that runs `uv sync --upgrade-package` for a lock that is behind, an **Upgrade** button that edits a pin or constraint that excludes the latest version, or the reason a dependency is not checked against PyPI (`git`, `path`, `workspace`, `index`)

**Upgrade All** edits every pin and single constraint that excludes the latest version, and runs one `uv sync --upgrade-package …` for every dependency whose lock is behind.

### 🖥️ UV Commands

Run `uv` from the command palette (`Cmd+Shift+P`), or from the **uv** submenu when you right-click a `pyproject.toml`, a `.py` file or a folder. A project's commands run in that project's directory:

| Command | Description |
|---------|-------------|
| `UV: Sync` | Run `uv sync` |
| `UV: Sync with Groups or Extras…` | Pick groups and extras the project declares, or `--all-groups`, `--all-extras`, `--no-dev`, `--upgrade` |
| `UV: Activate Virtual Environment` | A terminal in the project with `.venv` activated, for bash, zsh, fish, csh, nu, PowerShell or cmd |
| `UV: Add Dependency…` | `uv add` to the project, the dev group, a group or an extra you pick |
| `UV: Add Dev Dependency` | `uv add --dev` |
| `UV: Remove Dependency…` | Pick from what the file declares; `uv remove` from the section each is in |
| `UV: Lock` | Run `uv lock` |
| `UV: Upgrade All Packages (uv sync --upgrade)` | Move every package to the newest version its constraint allows |
| `UV: Run` | Run a command via `uv run` |
| `UV: Initialize Project` | `uv init --app --no-package`, `--package`, `--lib` or `--bare` |
| `UV: Create Virtual Environment` | Run `uv venv` |
| `UV: Install Python Version` | `uv python install <version>` |
| `UV: Pin Python Version (.python-version)` | `uv python pin <version>` |
| `UV: Run Tool (uvx)` | Run a tool in a throwaway environment |
| `UV: Install Tool (uv tool install)` | Install a tool for every shell |
| `UV: Clean or Prune Cache` | `uv cache prune` or `uv cache clean` |
| `UV: Search PyPI` | Open a package's PyPI page, or PyPI's search |
| `UV: Install uv` | Astral's installer (or Homebrew / winget), after showing the command |
| `UV: Show Dependencies` | Open the dependency dashboard |
| `UV: Check Dependencies for Security Advisories` | Run a one-off OSV check on the active file, regardless of `uv.security.enabled` |
| `UV: Convert requirements.txt to uv project` | Run `uv init --bare` (if needed) and `uv add -r <file>`, or `uv add --dev -r <file>` for development requirements &mdash; only shown when a requirements file is active |

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `uv.lockCheck` | `true` | Run `uv lock --check` when a `pyproject.toml` (or a PEP 723 script with a lock) is opened or saved and when its lock changes, and warn when the lockfile is out of date. Never writes anything. |
| `uv.scripts.autoSelectInterpreter` | `false` | When a PEP 723 script comes to the front, prepare its environment with `uv sync --script` and point the Python extension at it. |
| `uv.executable` | `uv` | The `uv` binary the lockfile check runs. When it is not found, `~/.local/bin/uv`, `~/.cargo/bin/uv`, `/opt/homebrew/bin/uv` and `/usr/local/bin/uv` are tried; terminal commands always use the shell's own `uv`. |
| `uv.security.enabled` | `false` | Check declared dependencies against the OSV advisory database and report known vulnerabilities as diagnostics. Sends dependency names and versions to `api.osv.dev`. |
| `uv.security.includeRangeFindings` | `false` | Also report advisories that a dependency's declared range *permits* but that its resolved version may not have. Requires `uv.security.enabled`. |

## Supported Sources

In `pyproject.toml`, dependencies are parsed using a real TOML parser ([`@iarna/toml`](https://www.npmjs.com/package/@iarna/toml)) — both inline (`dependencies = ['x==1.0', ...]`) and multi-line array styles, with single or double quotes, are handled identically. Recognized sections:

- `[project]` → `dependencies = [...]`
- `[project.optional-dependencies]` → `dev = [...]`, etc.
- `[dependency-groups]` → `dev = [...]`, etc.
- `[tool.uv]` → `dev-dependencies = [...]` (uv's list from before PEP 735)

Each entry is read as a PEP 508 requirement: extras, a single constraint or several (`>=5,<5.2`), and an environment marker after `;`. `[tool.uv.sources]` tells which dependencies uv takes from git, a path, a URL, a workspace member or a named index, and `[[tool.uv.index]]` (or the legacy `tool.uv.index-url`) whether the default index is PyPI at all.

In `requirements.txt` (and the variants listed above), each line is parsed as a PEP 508 requirement.

In a Python file, the first `# /// script` block (PEP 723) is read: its `dependencies` list, and its own `[tool.uv.sources]` and `[[tool.uv.index]]`. Its lock is the script's file name plus `.lock`, beside it (`run.py.lock`).

## Requirements

- VS Code `^1.125.0`
- Internet access for PyPI lookups, and for `api.osv.dev` if security checking is enabled

## Development

```bash
# Install dependencies
npm install

# Compile
npm run compile

# Watch for changes
npm run watch

# Run unit tests (parser, requirements.txt, security audit, uv conversion)
npm test

# Build .vsix for both registries (output in dist/)
npm run package           # vscode + openvsx
npm run package:vscode    # VS Code Marketplace only
npm run package:openvsx   # Open VSX only
```

The two registries require different `(name, publisher)` pairs. Edit [`build/targets.json`](build/targets.json) to change them. The script overrides `package.json` in place during each build and restores it afterwards.

Press `F5` to launch the Extension Development Host for testing.

Tests use the built-in [`node:test`](https://nodejs.org/api/test.html) runner and live in `src/test/`.

## License

MIT
