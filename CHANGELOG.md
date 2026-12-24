# Changelog

All notable changes to **Practical UV** are documented in this file.

Releases before 0.1.9 predate this file and are not documented here; see the
git history for details.

## [0.3.0]

### Changed

- **Outdated means behind the way uv resolves it, not a different number after
  the operator.** A dependency declared as a range, `requests>=2.28` say, used
  to be marked outdated — as an error — whenever 2.28 was not PyPI's latest,
  which in a uv project is nearly always and says nothing. Now `uv.lock` is
  read, and a dependency is flagged in two cases only: its constraint admits
  the latest version but the lock holds an older one (**locked behind**), or
  its pin or constraint keeps the latest version out (**constraint excludes
  it**). A range the lock satisfies at the latest version, or a range with no
  lock that admits it, is left alone. Both cases are warnings, not errors.

- **The quick fix matches the case.** A lock that is behind gets **Upgrade … in
  uv.lock**, which runs `uv sync --upgrade-package <name>` in the terminal and
  leaves the file as it is; a pin or constraint that excludes the latest
  version gets the edit that moves it there, as before. The dependency
  dashboard does the same: **Declared** and **Locked** columns, an **Upgrade
  lock** button for the first case, **Upgrade** for the second, and **Upgrade
  All** doing both at once.

- **The hover tells the whole story**: the constraint as declared, the locked
  (or pinned) version, the latest on PyPI, and the verdict.

- **The "Run uv sync now?" prompt follows uv's own verdict.** On save the
  extension runs `uv lock --check` and asks only when the lockfile is out of
  date — not whenever a version string changed. Where `uv` cannot be run, the
  old comparison still applies.

### Added

- **`[tool.uv.sources]` is understood.** A dependency uv takes from git, a
  path, a URL, a workspace member or a named index is no longer checked against
  PyPI, where it used to come up as outdated or missing; the hover says where
  it comes from instead. A project whose default index is not PyPI
  (`[[tool.uv.index]]` with `default = true`, or the legacy
  `tool.uv.index-url`) is not checked against PyPI at all.

- **A lockfile check.** When a `pyproject.toml` is opened or saved, and
  whenever `uv.lock` changes, `uv lock --check` runs — it never writes
  anything — and a warning on the `[project]` line says when the lockfile is
  out of date, with **Run uv sync** as its quick fix. `uv.lockCheck` turns it
  off; `uv.executable` names the binary when `uv` is not on VS Code's PATH
  (the usual install locations are tried on their own).

- **Workspace members read the workspace's lock.** A member's `pyproject.toml`
  with no `uv.lock` beside it takes the one next to the root `pyproject.toml`
  that declares `[tool.uv.workspace]`.

- **Dependencies written with several constraints or a marker are read.**
  `django>=5,<5.2` and `tomli>=2.0; python_version < "3.11"` used to be
  skipped by the parser; now they are checked, hovered and audited like any
  other. uv's older `[tool.uv] dev-dependencies` list is read too.

- **PEP 723 scripts.** A Python file with inline script metadata
  (`# /// script` … `# ///`) gets what a `pyproject.toml` gets: outdated
  warnings judged against its own `<script>.py.lock` when there is one, the
  hover, the quick fixes, the security check and the dependency dashboard.
  New commands work on the script in its own directory: **UV: Run Script**
  (`uv run`), **UV: Add Script Dependency** (`uv add --script`), **UV: Lock
  Script** (`uv lock --script`), and **UV: Use Script's Environment as
  Interpreter**, which runs `uv sync --script`, asks `uv python find
  --script` for the interpreter and hands it to the Python extension. With
  `uv.scripts.autoSelectInterpreter` on (it is off by default), that happens
  by itself when a script comes to the front, again when its metadata
  changes, and switching between prepared scripts switches the interpreter.
  A script that has a lock is checked with `uv lock --check --script` like a
  project, with **Run uv lock --script** as the fix and a prompt on save, and
  the **Python version** quick fix works on its `requires-python` line.

- **Links to PyPI.** Ctrl/Cmd+click a dependency's name in `pyproject.toml`,
  a requirements file or a script's metadata, or a package's name in
  `uv.lock`, to open its PyPI page. Packages that do not come from PyPI get no
  link.

- **`uv.lock` is highlighted as TOML**, and so is a script's lock.

- **More of uv from the command palette.** **Add Dependency…** now asks where
  to: the project, the dev group, a group or extra the project already has,
  or a new one. Alongside it are **Add Dev Dependency**, **Remove
  Dependency…** (pick from what the file declares; each goes out of the
  section it is in), **Search PyPI**, **Initialize Project** (`uv init` as an
  app, a packaged app, a library or a bare `pyproject.toml`), **Lock**,
  **Upgrade All Packages** (`uv sync --upgrade`), **Create Virtual
  Environment**, **Clean or Prune Cache**, **Install Python Version**, **Pin
  Python Version**, **Run Tool (uvx)** and **Install Tool**. **Sync with
  Groups or Extras…** picks from the groups and extras the project declares
  (and `--all-groups`, `--all-extras`, `--no-dev`, `--upgrade`), and
  **Activate Virtual Environment** opens a terminal in the project with its
  `.venv` activated for the shell VS Code uses — bash, zsh, fish, csh, nu,
  PowerShell or cmd. Commands for a
  project run in that project's directory, in a `uv` terminal of its own,
  rather than wherever the last terminal happened to be. A requirement typed
  with shell syntax in it is refused before anything reaches a terminal, and
  so is a file, group or extra name that carries some. Adding and removing
  save the file first, since uv edits the one on disk.

- **A `uv` submenu** in the explorer's and the editor's context menus: project
  commands on `pyproject.toml`, script commands on `.py` files, **Initialize
  Project** on folders.

- **Installing uv.** **UV: Install uv** runs Astral's installer (or Homebrew
  on macOS, winget on Windows) in a terminal, after showing the exact
  command. When a project has a `uv.lock` but `uv` cannot be found, the
  extension offers it once — with **Set its path…** and **Don't ask again**
  beside it.

- **Agent-mode tools.** In Copilot Chat's agent mode (or any chat that uses
  VS Code's language-model tools), `#uvDependencies` reports every dependency
  with its declared, locked and latest versions and the verdict,
  `#uvSecurity` runs the OSV check, and `#uvAdd`, `#uvRemove` and `#uvSync`
  (with groups and extras) change the project through uv. The last three show the exact `uv` command
  and wait for your confirmation, then give the agent uv's output. The
  security tool also asks first unless `uv.security.enabled` is on, since it
  sends dependency names and versions to `api.osv.dev`.

### Fixed

- The hover no longer turns text from the file into links that can run editor
  commands.

- Choosing a Python version from the quick fix on a `requires-python` line
  no longer drops a comment after it.

- The internal commands behind the quick fixes (**Upgrade Version**,
  **Select Version to Upgrade To**, **Select Python Version**) no longer show
  up in the command palette, where they did nothing.

## [0.2.2]

### Changed

- **A new icon.** A list of requirements, an arrow and a package — pip to
  uv — in white on teal, the same icon wizhut.tech now uses for Practical
  UV.

- **Updated packages.** The tools the extension is built and packaged with
  are on their latest versions — TypeScript 7, `@vscode/vsce` 4 and the
  current Node.js type definitions — which also clears every known
  vulnerability `npm audit` reported in them. None of them ship inside the
  extension; its one runtime dependency, `@iarna/toml`, was already current.
  It still runs on VS Code 1.125 and later.

- **A smaller download.** The extension's original high-resolution artwork
  is no longer packaged, which takes the download from about 500 KB to
  90 KB.

- The README opens with the icon and a section on Wizhut.tech, now up to
  date with what the company makes.

## [0.2.1]

### Changed

- **Converting a pip project no longer adds files you did not ask for.** When
  there is no `pyproject.toml` yet, **Convert to uv** now runs
  `uv init --bare`, which creates `pyproject.toml` and nothing else. It used
  to run plain `uv init`, which in current uv versions also creates a `src/`
  package with a hello-world entry point, a build backend, `README.md`,
  `.python-version` and a git repository — inside the project you were
  migrating. Needs uv 0.5.29 or newer.

- **Development requirements go into uv's dev group.** Converting a file
  whose name marks it as development requirements — `requirements-dev.txt`,
  `requirements_test.txt`, `requirements/dev.txt`, `requirements/local.txt`
  and the like — now offers **Dev Group** first, which imports it with
  `uv add --dev -r`, and **Main Dependencies** as the alternative. Such files
  used to land in the project's main dependencies. A file whose name says
  neither gets both choices, main first; `requirements.txt` itself is never
  asked about.

- **A development file that includes `requirements.txt` is split the right
  way.** uv follows the `-r requirements.txt` line most development files
  start with, so a dev-group import alone would copy every runtime package
  into the dev group as well. The conversion now imports the included file
  into the project's dependencies first, then takes those packages back out
  of the dev group, which ends up holding only what the development file
  lists itself. One click on `requirements-dev.txt` migrates both files.

- The confirmation now lists the exact commands each choice runs.

### Fixed

- Converting a requirements file with unsaved changes imported the version on
  disk, leaving the edits out. The file is now saved first.

## [0.2.0]

### Added

- **Known-vulnerability detection for your dependencies.** Dependencies are
  checked against the [OSV](https://osv.dev) advisory database — the PyPA
  Advisory Database and GitHub Security Advisories — and reported with the CVE,
  its severity, and the version that fixes it. Findings appear as diagnostics
  in their own `uv-security` collection, so you can filter them apart from the
  outdated-dependency warnings in the Problems panel; in the package hover; as
  an **Upgrade … (fixes CVE-…)** quick fix; and in a new Security column in the
  dependency dashboard. Every finding links out to the advisory.

  **Off by default.** `uv.security.enabled` turns on background checking, and
  **UV: Check Dependencies for Security Advisories** runs a one-off check
  without changing the setting.

- **A per-dependency security check in the code-action menu.** `Cmd+.` on any
  dependency now offers **Check &lt;package&gt; for security advisories**
  alongside the existing version options, and **Re-check …** once results
  exist. It is offered even while `uv.security.enabled` is off, because it
  checks a single package rather than the whole file, and it never wipes
  results already gathered for the rest of the document.

  The outcome is reported precisely rather than reassuringly: "no advisories"
  is distinguished from "no exact version to check", so a dependency that could
  not be resolved says so instead of implying a safety the check did not
  establish.

- **`uv.lock` is read to resolve your dependencies to exact versions.** An
  advisory applies to a concrete version, but dependencies are usually declared
  as ranges. When a lockfile sits next to your `pyproject.toml`, each dependency
  is matched against the version you actually install, so a finding means *you
  are affected* rather than *your constraint permits it*. An `==` pin resolves
  the same way without a lockfile.

  Only your own top-level dependencies are checked, so every finding is fixable
  by editing the file in front of you. A vulnerability in a package you did not
  declare is not reported.

- `uv.security.includeRangeFindings` (default `false`) reports advisories that a
  declared range *permits* when no exact version could be resolved. Accurate but
  noisy — an open constraint like `requests>=2.0` permits every advisory ever
  published for that package — so it is suppressed unless asked for.

- Package names are now normalized, so `Flask`, `typing_extensions` and
  `typing-extensions` match their lockfile and advisory entries. They
  previously would not have.

### Notes

- **Privacy.** With security checking enabled, the names and versions of your
  declared dependencies are sent to `api.osv.dev`. This is why the feature ships
  off by default: it is the first thing in the extension that transmits anything
  about your project to a service other than PyPI. No request is made while the
  setting is off unless you invoke the command explicitly.

- A single CVE is often published to more than one advisory database. Duplicate
  records are collapsed onto the most informative one, so you get one finding
  per vulnerability, carrying a real severity.

- Known gap, unchanged by this release: multi-constraint specifiers such as
  `flask>=2.0,<3` are still skipped by the parser, so those dependencies get no
  outdated check, hover, or security check.

## [0.1.10]

### Fixed

- The README's stated requirement was still `VS Code ^1.85.0`, forty releases
  behind the real one. Corrected to `^1.125.0`.

### Changed

- The README's top-level heading is now **Practical UV**, matching the
  extension's name on both marketplace listings. It was the last place still
  carrying the old "UV VS Code Integration" name.

### Notes

- No code changes — this release exists to ship documentation that never
  reached the registries. The 0.1.9 artifact was packaged moments before this
  changelog was first written, so neither listing has ever shown one, and
  registries do not allow republishing an existing version.

## [0.1.9]

### Fixed

- The "UV PyPI" output panel no longer forces itself open every time VS Code
  starts. It still receives all its logging; it is now reached through the
  Output dropdown.

### Changed

- **Minimum supported VS Code is now 1.125**, raised from 1.118. Installs on
  VS Code 1.118–1.124 will no longer receive updates to this extension.
- Updated build dependencies, clearing 11 advisories (7 high, 4 moderate) in
  the toolchain.

### Notes

- No runtime dependency changes. The extension still ships only
  `@iarna/toml`, which was unaffected by the advisories above.
