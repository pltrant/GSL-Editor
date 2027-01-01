# Changelog

All notable changes to the GSL Editor extension will be documented in this file.

## [Unreleased]

### Added

- A standalone Dev upload tool, built to `gsl/devUpload/devUpload.bundle.js`
  by `npm run compile`. It uploads `S<number>.gsl` files to `GS4D` and
  compiles them on one login, reads scripts' Dev metadata, lists frozen
  scripts and reports its interface version, printing one JSON line per
  run. Directly before each script is sent it reads `/freeze list csv` on
  the same login and refuses a frozen or locked script with nothing
  written. The `interactive` command is for a person at a terminal: it
  lists each script's Dev metadata with warnings and uploads after one
  typed confirmation. See the README section "Dev Upload Tool". It is not
  an MCP tool and the extension does not use it.
- A standalone roll sessions tool, built to
  `gsl/rollSessions/rollSessions.bundle.js` by `npm run compile`. It logs in
  once on each server it is given and then reads, deploys and rolls in
  scripts, one command per line on stdin and one JSON line per answer. It
  is for a trusted automation that rolls scripts between servers. See the
  README section "Roll Sessions Tool". It is not an MCP tool and the
  extension does not use it.
- Uploading a script (Ctrl+U) now asks first when its git repository (GS or
  DR in the remote's name) is for a different game than the Dev instance you
  are logged in to. Enter does not upload.
- The MCP daemon can log what it does on its game connections. Set
  `GSL_MCP_CALL_LOG_DIR` to a folder, and it writes a line there when it
  starts and ends each task and login, and when a connection closes, with
  the character and the reason. It never logs script text or login keys.
  The README section "MCP Server (External AI Agents)" has the details.

### Changed

- A rollout of a frozen script in GemStone, or by a character without
  scripting access, now stops at once with the game's line. It used to wait
  20 seconds and report the outcome as unknown.
- A game message that arrives inside the `/freeze list csv` output no longer
  makes the read fail. The line is skipped and logged, and the list is read
  once more if its rows do not match the count in its closing line. The read
  fails if they don't match the second time either.
- The MCP server's login-config parse error no longer quotes the JSON
  parser's text, which could echo the account, and its missing
  `GSL_PASSWORD` error no longer names the MCP server.
- Debug logging no longer writes login keys. The MCP daemon's log (with
  `GSL_MCP_DEBUG=1`) and the extension's "GSL Editor (debug)" output now
  show a game connection by its host and port, without its key. The
  extension's output also shows play.net replies, with their keys hidden.
  Keys in older logs stay there until you clear those logs.
- `gsl_compile_check` and `gsl_download_script` now refuse a path with a
  symlink anywhere in it, or one that is not a regular file. Use the real
  path instead. If your download location is reached through a symlink, point
  it at the real directory. On macOS and Linux, root-owned system symlinks,
  such as `/tmp` on macOS, are still allowed unless the server runs as root.
  On Windows, every symlink or junction in the path is refused. On Linux, a
  read is also refused if its folder is swapped for a symlink while the file
  is opened.
- `gsl_compile_check` now refuses text that the script editor would not take
  as sent: a blank line, a line that starts with `~`, a line over 118
  characters, a character that isn't printable ASCII or a tab, or more
  than 39,998 lines. The editor took the lines after a blank one as
  commands. The error gives the line numbers.
- `gsl_download_script` no longer reads git settings for a new file's line
  endings. It uses the OS default until the file exists.
- After three logins in a row that a game server leaves without an answer,
  logins to that server are paused. One login a minute is tried until the
  server answers, and requests in between fail at once with an error that
  says when the next login is possible. The MCP daemon and the extension
  both do this, each counting its own logins.
- `gsl_download_script` now replaces an existing file instead of writing into
  it, so the file's mode isn't kept. On Windows, the download fails if another
  program keeps the file open.
- A character now logs in to a server again 5 seconds after its last
  connection there closed, at the earliest. In the extension, reconnecting
  right after a disconnect can take that much longer, and the game terminal
  says so after a lost connection. In the MCP daemon, waiting requests go to
  another character that is free, and the wait doesn't count against a
  request's time limit.

## [1.21.6] - 2026-10-18

### Changed

- `GSL: Sync Agent Prompts` is now `GSL: Install AGENTS.md and Skills`. It
  asks which folder to install `AGENTS.md` into and which folder to install
  skills into (for example `.claude/skills`), and asks before overwriting
  files you have changed.
- The extension no longer updates `AGENTS.md` and skills on startup. In a
  workspace where you have installed them, or synced them before, it shows a
  notification when updates are available instead. Turn this off with the
  `gsl.notifyAgentFileUpdates` setting.
- The first install in a workspace you synced before may list files the old
  sync wrote, such as `AGENTS.md`, and ask whether to overwrite them. Choose
  `Overwrite` unless you have changed them.

### Removed

- `GSL: Copilot Code Review`.
- Installing Copilot prompts, custom agents, and instructions into
  `.github/gsl-managed`, and adding those folders to the `chat.*` settings.
  You can delete an existing `.github/gsl-managed` folder, and remove its
  entries from the `chat.*Locations` settings in `.vscode/settings.json`.
- The `/setup-gsl-agents` chat prompt. Use
  `GSL: Install AGENTS.md and Skills` instead.

### Fixed

- MCP tools now accept ids passed as numeric strings (such as `"24262"`
  or `"S24262"` for scripts), and report the received parameter names
  when an id is missing.
- MCP `/agent` commands now fail immediately with the script traceback when
  the `/agent` script errors, instead of waiting for the command timeout.
- A game login that stalls now fails after 20 seconds instead of blocking
  every later login until the extension restarts.
- `GSL: Deploy and Rollin Scripts` now checks that each cached game session
  still responds before starting, and signs in again when one has gone
  stale, instead of failing with a disconnect on each stale instance in
  turn.
- `GSL: Deploy and Rollin Scripts` now signs in again when a cached game
  session uses different credentials, instead of asking you to reload the
  extension.
- After you change your login config, the extension now reconnects with the
  new login instead of sending uploads and other commands to the previous
  login's game until the connection drops.
- `GSL: Download Script` and the MCP `gsl_download_script` tool no longer
  always write CRLF line endings. They keep the existing file's line endings,
  or follow the repository's git settings, falling back to `files.eol` or the
  OS default. Downloading again no longer shows line-ending-only changes.
- The MCP `gsl_get_script_ss_metadata` tool now works when your Dev login is
  a DragonRealms instance, and reports a missing script as an error.

### Internal

- Updated `@modelcontextprotocol/sdk`, fast-uri, and proxy-addr dependencies.

## [1.21.5] - 2026-10-03

### Changed

- Renamed `GSL: Diff with Live Server` to `GSL: Compare Active File with Server`.
- File comparisons now warn when you have unsaved changes.

### Fixed

- File comparisons now clearly label your file and the selected server.
- Fixed terminals opening in separate groups when rerunning
  `GSL: Deploy and Rollin Scripts`.
- Deploy and rollin no longer moves keyboard focus to a terminal.

## [1.21.4] - 2026-09-21

### Added

- Added development server to `GSL: Diff with Live Server` command.
- Added `GSL: Deploy and Rollin Scripts` to deploy scripts and verbs, then
  roll them into selected instances in sequence, stopping on failures or
  cancellation and checking script status on Dev after success.
- MCP script download and cross-instance diff tools now accept batches of
  script numbers and return individual results, continuing after failures.

### Internal

- Updated brace-expansion from 5.0.8 to 5.0.12 to address a security vulnerability.

## [1.21.3] - 2026-09-12

### Added

- Added folding markers for GSL regions.
- External MCP agents can use multiple configured characters to run requests in
  parallel.
- Added bounded command timeout diagnostics for MCP operations.

### Fixed

- MCP clients now reconnect after the shared daemon restarts.
- Game prompts received before command responses no longer disrupt MCP
  operations.

### Internal

- Updated csv-parse, fast-uri, Hono, humanfs, ip-address, js-yaml, and qs
  dependencies.

## [1.21.2] - 2026-07-26

### Added

- Added `GSL: Install MCP Server` to install the bundled MCP server at a
  remembered user-selected path.

### Changed

- The external MCP server bundle is no longer copied automatically during
  extension startup. Rerun `GSL: Install MCP Server` after extension updates.

### Fixed

- DR compile checks now use the correct game-specific safety script.
- Fixed `GSL: Diff with Live Server` in DR.

### Internal

- Updated esbuild and transitive Hono, body-parser, and fast-uri dependencies.
- Patched known vulnerabilities in `@hono/node-server`, `brace-expansion`,
  `js-yaml`, and `serialize-javascript`.

## [1.21.1] - 2026-06-11

### Fixed

- Multiline XML tags no longer break syntax highlighting.
- Room data lookups now load the target room's segment before running `/sr`.
- Internal bug fixes / cleanup.

## [1.21.0] - 2026-05-27

### Added

- `Diff with Prime Server` is now `Diff with Live Server` and can compare the active Dev script against Prime, Shattered, Platinum, or Test.
- Bundled `/setup-gsl-agents` chat prompt for bootstrapping agentic development.
- Documented MCP setup for external agents.

### Fixed

- Hardened game login and connection handling.
- Copilot Code Review command now functions properly.
- Fixed `gsl_compile_check` so relative file paths resolve from the configured download directory.
- Improved MCP stability.

## [1.20.1] - 2026-05-23

### Fixed

- Resolve git binary via VS Code's bundled extension instead of assuming git is on PATH. Fixes ENOENT errors for users without git installed or not in PATH.

## [1.20.0] - 2026-05-20

### Added

- MCP Server with 11 tools for external AI agents (Copilot, Claude, etc.):
  - `gsl_download_script` — Download a script to a local file from any instance.
  - `gsl_diff_script_across_instances` — Unified diff between two server instances.
  - `gsl_compile_check` — Compile a local .gsl file and return errors/warnings.
  - `gsl_get_current_author` — Return the configured author identity.
  - `gsl_get_room_data` — Retrieve full room data via `/sr`.
  - `gsl_get_existence_data` — Retrieve full existence data via `/se`.
  - `gsl_get_player_varfields` — Retrieve player varfields/flags via `/svf`.
  - `gsl_slash_agent_command` — Run `/agent` subcommands on the game server.
  - `gsl_get_script_ss_metadata` — Retrieve script metadata via `/ss`.
  - `gsl_get_verb_data` — Retrieve verb metadata via `/sv`.
  - `gsl_get_table_metadata` — Retrieve global table metadata via `/sl`.
- MCP requires env variables `GSL_LOGIN_CONFIG_FILE` and `GSL_PASSWORD`. Former is created on `GSL: User Setup`.
- Internal Extension Development Usage: Added headless CLI game client for non-interactive tool use.

## [1.19.0] - 2026-04-20

### Added

- Added Copilot tool `gsl_get_room_data` to retrieve full room data via `/sr`, including Prime/Dev targeting.
- Added Copilot tool `gsl_get_existence_data` to retrieve full existence data via `/se`, including Prime/Dev targeting.

## [1.18.0] - 2026-03-01

**Important:** To fully benefit from this release, rerun `GSL: User Setup` so your stored Development and Prime configuration is refreshed.

**To effectively use Copilot for reviewing/reading/writing/debugging GSL**, it is recommended to do the following:
- Receive the private deploy key.
- Run the `GSL: Sync Agent Prompts` command.
- Specify the key file location.

### Added

- `User Setup` now stores both Development and Prime server credentials.
- New `Diff with Prime Server` command to compare local scripts against Prime.
- New `Sync Agent Prompts` command to download github copilot instructions/prompts.
- Added Copilot tools to diff/fetch scripts from Prime and to run compiler checks using safety script `S24661`.
- Added Copilot tool `gsl-get-current-author` to retrieve the current configured author for changelog/script metadata generation.

### Fixed

- Download script input no longer closes when VSCode loses focus.

### Internal

- Added Prettier and formatted TypeScript sources.
- Added `.gitattributes` and normalized repository line endings.
- Added `.AGENTS.md`.
- Applied Copilot review cleanup for naming and unused imports.

## [1.17.1] - 2026-01-04

### Fixed

- Download script no longer strips 's' from verb names (e.g., `sit`, `sigh`, `/esp`).

## [1.17.0] - 2025-12-31

### Changed

- Updated extension to bundle javascript files.

## [1.16.0] - 2025-12-31

### Added

- Hover tips for callmatch script numbers now show the script's header comments from the local file.
- Hover tips for callmatch script numbers now show a "Newer in Dev" warning when the script is out of sync between instances.
- Download script input now accepts s-prefixed and .gsl-suffixed script numbers (e.g., `s12345`, `12345.gsl`).
- Download script input now accepts comma or whitespace separated lists for multiple scripts.
- Download script input now shows placeholder examples.

### Fixed

- Script filename format is now validated before upload.
- EditorClient is now properly cleared when login fails.

## [1.15.0] - 2025-11-02

### Added

- Fixed issue where "line-too-long" diagnostic would trigger on non-GSL documents.
- Add "Fix All" support to "Redistribute Lines" as a fix for "line-too-long" diagnostic. Accessible via ctrl+shift+p with selection "Fix All".

## [1.14.1] - 2025-05-05

### Added

- Added extension icon.

## [1.14.0] - 2025-05-05

### Added

- New Code Action: "Collapse Lines". Allows strings that span multiple lines to be collapsed to a single line, allowing for easier copy/paste/editing.
- New Code Action: "Redistribute Lines". Evenly distributes a sequence of lines, respecting max line length. Currently works on multiline strings, as well as lines with consecutive msg commands.
- New Code Action: "Align Comments". Attempts to align comments to columns 64 and 90.
- New Command: "Align Document Comments". Applies the "Align Comments" code action to the entire document.
- New Command: "Format Document Indentation". Autoformats all indentation in the document.
- New Code Diagnostic: "line-too-long". Offers "Redistribute Lines" as a Quick Fix if applicable.

### Fixed

- Clarification in the Download Script/Verb prompt that multiple scripts/verbs may be downloaded, using terminology `script(s)` and `verb(s)`.
- Updated highlight provider to be smarter about blocks, including early stops with `fastpop`/`pop`. If block highlights are not applicable, revert to the default vscode behavior of highlighting all instances of the word in range.

## [1.13.0] - 2025-05-05

No change. Publish error bumped up to 1.14.0.

## [1.12.0] - 2024-05-16

### Added

- Hover tips for callmatch script numbers.
- There is now Status Bar button that monitors if the active script is out of date.
- Added a "Frozen" Status Bar warning to indicate that active script has been marked frozen with `/FREEZE`.
- Add modified time to script upload confirmation.

### Changed

- Game commands are now serialized, which should help avoid a few issues where multiple commands would interfere with each other.
- The "instances out of sync" messaging when downloading a script has been updated to be more concise.

### Fixed

- Fixed syntax highlighting node references for `msg`, `prempt`, and `msgw`.
- Fixed Go to Definition on files with inconsistent line endings.
- Fixed a bug where accounts with greater than 12 characters wouldn't be shown "instances out of sync" message.
- Fixed an issue where the client wouldn't reconnect after a disconnect.
- Fixed a bug that would cause scripts to fail to download.

## [1.11.0] - 2024-04-02

### Added

- Added bytes remaining on script upload confirmation.
- When a script is downloaded, it will now perform a `/SS # CHECKEDIT` and if the script is not in sync across all instances, a warning message is displayed. This feature (`enableScriptSyncChecks`) is enabled by default, but can be disabled in the settings.
- The extension will now validate that a script is not empty before trying to upload it.
- The `editor.suggest.showWords` setting is now disabled by default for GSL files. This should prevent random words from being displayed in autocomplete.

### Fixed

- Restored confirmation of script upload message in Status Bar.
- Fixed an issue where downloaded script wouldn't record modifier information for verb inputs.

## [1.10.1] - 2024-03-06

### Fixed

- Resolved issue with the check against account name for uploads.

## [1.10.0] - 2024-03-06

### Added

- Reimplemented the window dialog to warn you when uploading a script that appears to have been modified on the server since you last downloaded it.
- There is a new setting to turn off automatic downloads of scripts when navigating by clicking on a callmatch.
- Hovering over GSL keywords will now provide information about its definition.

## [1.9.4] - 2023-10-07

### Changed

- Updated to use VSCode's SecretStorage API to store password [previous keytar method was deprecated].

## [1.9.3] - 2023-07-29

### Fixed

- Resolved issue with GSL Vibrant theme prompt when starting the extension.

### Changed

- Updated dependencies.

## [1.9.2] - 2022-03-14

### Fixed

- Corrected issue with formatter.

## [1.9.1] - 2022-03-13

### Added

- Add spellcheck to your code/comments by installing the [Code Spell Checker](https://marketplace.visualstudio.com/items?itemName=streetsidesoftware.code-spell-checker). Follow the link, then click on the green Install button. Next, open your Visual Studio Code Settings by hitting F1, then type in or copy/paste "Preferences: Open Settings (JSON)", and hit enter. In the file, add this line `"cSpell.ignorePaths": []`, then save and close the file.

### Changed

- Updated the formatter to replace smart quotes with normal quotes.

### Fixed

- Better support for downloading new/empty scripts.

## [1.9.0] - 2022-03-03

### Added

- Custom spellcheck configuration file and dictionary for [Code Spell Checker](https://marketplace.visualstudio.com/items?itemName=streetsidesoftware.code-spell-checker).

### Changed

- Rewrote extension to TypeScript.
- EAccess login now uses an encrypted (TLS) connection.

### Fixed

- Various syntax highlighting fixes.
- The status bar will now properly timeout when checking the modification timestamp of a script.

## [1.8.0] - 2022-03-03

-- No change. Accidental publish.

## [1.7.10] - 2020-07-24

### Added

- Support for highlighting system variable string tokens (e.g. $:$THISSCRIPT).
- Missing gsl keywords as keyword.gsl.misc.
- More detail to the callmatch statement to cover some more weird cases.
- Support for msgrgm named modes as keyword.gsl.msgrgm.modes scope.
- Naos In The Sky theme.

### Fixed

- Effects param scopes to be keyword.gsl.effects.param instead of keyword.gsl.param.effects.

## [1.7.6-9] - 2020-07-13

### Changed

- New script heading snippet now uses ISO 8601 date format.

## [1.7.3-5] - 2020-02-14

### Added

- The extension will now check for and prompt users to run the User Setup when their settings are not detected.
- Blank lines are removed when a file is formatted (which automatically happens upon save and script upload).

### Fixed

- Syntax highlighting now recognizes underscores in numbers.

## [1.7.2] - 2019-03-24

### Fixed

- Resolved issue that was causing the new Setup User prompt to appear on every restart of Visual Studio Code.
- Resolved issue that would sometimes cause an upload/download to fail when it first had to connect to the game.

## [1.7.1] - 2019-03-23

### Added

- The first time a user installs the GSL Editor extension, they will be prompted to run the User Setup process.

## [1.7.0] - 2019-03-23

### Changed

- Going forward, the GSL Editor extension will no longer use Visual Studio Code's settings.json file to store your login credentials. Such information, except your password, is now stored in a separate storage object provided by the extension API. More importantly, your password is stored in your operating system's secure keychain (Credential Vault on Windows, Keychain on macOS, etc). For more information see [node-keytar](https://github.com/atom/node-keytar). __All users must run the new User Setup process__ which will prompt you for this information, then store it as noted above. To run the new User Setup, click the GSL button from the Status Bar, then select User Setup.

## [1.6.8] - 2019-02-14

### Fixed

- Resolved issue with reconnecting to the game after the client loses connection, due to to Visual Studio Code's recent update (v1.31) which was updated to use Node.js v10.2.

## [1.6.6-7] - 2018-02-14

No change. Publish error bumped up to 1.6.7.

## [1.6.5] - 2018-12-03

### Changed

- Updated the Status Bar icons for the Download, Upload, and GSL buttons.

## [1.6.4] - 2018-11-22

### Fixed

- Syntax highlighting for comments should now work more consistently.

## [1.6.3] - 2018-11-20

### Changed

- Removed an unnecessary node package.

## [1.6.2] - 2018-11-20

### Changed

- Check Date now returns the results in the Status Bar instead of an information message.
- Refreshed the default themes for VSC, which the custom GSL themes rely on.

### Fixed

- The NP0/NC0 snippets should now no longer show up for auto completion when just typing 'NP0' or 'NC0'.
- Comment syntax highlighting should no longer happen on != condition checks.
- The newline at the end of a script should no longer be removed when saving/formatting the file.

## [1.6.1] - 2018-09-26

### Changed

- A few prompts now close (instead of remaining open) when you click outside of the dialog.
- Failing to provide input for a script download, upload, or a few other prompts now just display an error in the Status Bar instead of an error message.

## [1.6.0] - 2018-09-26

### Added

- GSL button in the Status Bar to list all the available commands for the extension.
- Trailing whitespace is now stripped from scripts when formatted (saved or uploaded).

### Changed

- Removed the Date Check setting to always display in the Status Bar since it's easily found in the GSL option now.

### Fixed

- Fixed snippets for infoitem, kill, and move to include NC0.

## [1.5.1] - 2018-06-15

### Changed

- The Matchmarkers view has been depreciated in favor of the new built-in [Outline view](https://code.visualstudio.com/updates/v1_24#_outline-view), which achieves the same goal, but has more options (follow cursor, sort type, filter, etc). The referenced link has instructions on how to enable it.

## [1.5.0] - 2018-06-11

No change. Publish error bumped up to 1.5.0.

## [1.4.0] - 2018-06-11

### Added

- Scripts are now scanned when saved (which also happens on upload) to remove non-printable characters (usually the result from copy/pasting from a Word document or web browser).
- There is a new 'disableLoginAttempts' setting. When enabled, the editor will no longer try to log you into the game to perform various actions (such as to download/upload scripts) - this also means those actions will silently fail when invoked.

### Changed

- Updated the Matchmarkers view to use the new 'reveal' API (instead of the previous icon) to highlight the current matchmarker the cursor is in.
- The Matchmarkers view is now only be visible while a GSL script file has focus and is hidden for other file types.
- The 'new' snippet (for creating notes and comment history at the top of a script) will now default to today's date for the script modification entry.
- GSL color themes: the Line Number and [Indent Guide](https://code.visualstudio.com/updates/v1_23#_highlighted-indent-guides) relative to the cursor's position will now be displayed in a more prominent color.

### Fixed

- Definitions (for Go To or Peek functionality) are now only valid on callmatch lines that end in a number.
- Corrected remmenuitem snippet (removemenuitem => remmenuitem).

## [1.3.3] - 2018-02-16

### Changed

- Rewrote some of the logic for the document highlighter (when the cursor is on an open/close control keyword, highlighting it and its counterpart). This also fixed a bug when placing the cursor on the closing period of a matchmarker. These changes should mostly be invisible to users.

## [1.3.2] - 2018-02-12

### Fixed

- The logic to auto reconnect on disconnect should now work more consistently.

## [1.3.1] - 2018-02-07

### Fixed

- Corrected a "cannot read property 'map' of undefined" error when starting VSCode while not in a script file.

## [1.3.0] - 2018-01-30

### Added

- Clicking on a conditional (e.g. 'if') or control (e.g. 'loop') keyword will now highlight it and its matching conditional (e.g. 'else') and closing keywords (e.g. '.').

### Changed

- Set highlight similiar matches on selection to disabled by default. (e.g. clicking on 'word' will no longer highlight all other instances of 'word'). You can override this in the settings.

### Fixed

- Matchmarkers view will no longer include comments in the matchmarker name.
- Removed 'while' from the control syntax highlight - that's not a valid keyword for GSL.
- Added 'else_ifnot' to auto indentation rules.

## [1.2.2] - 2018-01-29

### Fixed

- A performance update to lessen the impact of calculating the Matchmarkers view when text changes or the cursor is moved while staying on the same line.

## [1.2.1] - 2018-01-28

### Added

- An arrow will now display in the Matchmarkers view to represent the current matchmarker that the cursor is located in.

## [1.2.0] - 2018-01-27

### Added

- Implemented Go to/Peek Definitions. You can now click on a line with a call(match), then hit F12 or right-click > Go to Definition to automatically open up that script and go to that matchmarker in it. If you have an existing local copy already, it will open it; otherwise will download it from the server. Keep in mind if it opens the local copy, the script could be out of date and not have changes that are implemented on the server. Using Peek Definition allows you to view it in a frame instead of a new tab so you never have to leave your existing script. Give both a try!

### Changed

- The Problems view (which lists compile errors found during an upload) will no longer auto-close when uploading a script and the view is already open.

## [1.1.1] - 2017-10-06

### Added

- New command to manually enable logging for debugging. Defaults to off and does not log any SGE connection data (account, password hash, etc).

## [1.1.0] - 2017-10-05

### Added

- New installations of the extension will now prompt users to apply the GSL Vibrant theme.
- New "Download To Workspace" setting, which when enabled, will download scripts to your currently opened folder.

### Changed

- Compile errors, detected when uploading, are now displayed using the diagnostic API for Visual Studio Code. When an error is found, it will display the Problems view which lists all errors. You can click on each error to go directly to that line. A red squiggly line will also show up under the text for the line with the error, which will persist until you upload again and error is resolved.
- A few minor adjustments to the colors in the GSL Light theme.

### Fixed

- Adjusted game login Status Bar text to only display when connecting.
- Langauge definition update for callmatch pattern.

## [1.0.5] - 2017-09-21

### Added

- Hover over any token (e.g. $P0H = "his/her") to get a description of what it represents!
- Get a listing of all tokens with the new List Tokens command. Available by hitting F1 (to display the Command Palette), type in "gsl", then select List Tokens or use Ctrl+Alt+L.
- Status Bar text when logging into the game.

## [1.0.4] - 2017-09-18

### Added

- There is a new GSL Vibrant theme.
- There is now a configuration settings to specify the file extension to use for downloaded scripts. It defaults to .gsl.
- Enabled TCP socket KeepAlive functionality, which should help in detecting disconnects.

## [1.0.3] - 2017-09-14

### Added

- Upload script check: a timestamp is now stored when you download any script. That timestamp is then referenced against the server before any upload. If they are different, you will be prompted before continuing. This should help ensure you don't upload a version of the script that is now out of date.
- Empty matchmarker is now listed as "" at the top of the Matchmarkers view and symbol list.

### Changed

- Compile errors will now be presented in a pop-up error dialog.

## [1.0.2] - 2017-09-13

### Added

- There is now a Date Check command, thanks to Don/Konacon, that will display the last modified date of a script from the game (e.g. /ss script#) to assist with QC. You can manually invoke the command from the Command Palette (F1, then type in GSL), from the keybinding Ctrl+Alt+C, or you can add a Check Date button to the Status Bar by enabling it under Settings.
- Matchmarkers are now considered symbols (for go to symbol functionality (Ctrl+Shift+O)).

### Changed

- More language definition updates:
 - fixed comments on GATHER and REMOVEVARFIELD lines
 - added MATCH and REPLYADDRESS system string vars
 - added highlighting for RMCALL statements
 - added MSGW to messaging statement definition
 - added better definition for MSG statement
 - added $X#T token
 - fixed negative numbers not highlighting the - sign
- Moved GSL Editor repository to [https://github.com/pltrant/GSL-Editor](https://github.com/pltrant/GSL-Editor).

### Fixed

- You should now able to download new scripts which have no text yet.

## [1.0.1] - 2017-09-10

### Fixed

- If the connection to the game drops, it will now automatically reconnect on the next upload/download.
- Script downloads should work correctly on macOS again.
- Matchmarker color highlighting should now be consistent.

### Changed

- Downloaded scripts will now have a .gsl extension.

## [1.0.0] - 2017-09-06

### Added

- The extension now includes 2 default color themes for GSL, aptly named GSL Light and GSL Dark. __The GSL Dark theme is strongly recommended. To change your color theme, go to File > Preferences > Color Theme (or Ctrl+K Ctrl+T).__ It should be noted that you color customize any element of code. If you don't like the red that is used for `kill`, you can change it to any other color you want.

### Changed

- The language definition file for GSL was significantly updated and now fully supports almost every element of GSL. This mostly comes into play for the color customization noted above.
- Snippets have been updated to provide choices where appropriate. For example, if you're using `checkeffect`, the first placeholder is always a node, so it will display a dropdown listing all valid nodes (NP#, NC#, NO#, NE#, NR#, where # is 0-9). You don't have to scroll through the entire list, you can start to type which option you want and it will narrow down the list for you.

## [0.0.33] - 2017-08-11

### Fixed

- Downloading a script should no longer overwrite the last script downloaded. It will always open in a new tab.

## [0.0.32] - 2017-07-31

### Fixed

- Resolved issue on script upload where numbers in the file path were also being used. It now only cares about the actual file name.

## [0.0.31] - 2017-07-27

### Added

- You can now download multiple scripts at a time. Separate them with a ; or specify a range with a -. e.g. 1;2;3;4;5 or 1-5 or 1;2-4;5

### Changed

- To upload a script, it no longer requires you follow the strict file name format of S#####. It will now just pull out all digits from the file name to parse the script number. e.g. "S12345", "12345.gsl", "S12345 - Test" will all parse to script 12345. Failing that, it will prompt you for the script number.

## [0.0.22-30] - 2017-07-19

### Fixed

- Upload error with scripts that didn't end with a blank line.

## [0.0.20 & 21] - 2017-07-19

### Changed

- The Matchmarkers view will now always be displayed. There appears to be a bug in Microsoft's logic to conditionally display it.

## [0.0.19] - 2017-07-18

### Added

- A new custom Matchmarkers view is now available in the Explorer panel (top icon in the left navigation menu or Ctrl+Shift+E). It will list all matchmarkers found in a script and clicking on one of them will take you to that matchmarker. The previous Matchmarkers button in the bottom Status Bar has been removed.
- Scripts will now automatically be locally saved before every upload.

## [0.0.18] - 2017-07-17

### Changed

- Re-implemented the script upload function so it should be significantly more reliable now.

## [0.0.17] - 2017-07-11

### Added

- Auto indentation of code
- Prompt to display Release Notes on new releases.

### Changed

- Default location of downloaded scripts to avoid losing them on extension updates.

## [0.0.15 & 16] - 2017-07-11

- Updated rolled to 0.0.17.

## [0.0.14] - 2017-07-07

### Added

- Disabled minimap by default.

### Fixed

- value2 tab stop for rem2effect snippet.

## [0.0.13] - 2017-05-27

### Fixed

- Visibility snippets issue.

## [0.0.12] - 2017-05-27

### Added

- Added (ifnot) visibility snippets.

### Fixed

- Downloading verbs while under certain conditions.

## [0.0.11] - 2017-05-17

### Added

- Added Send Game Command option, available by hitting F1, then type in GSL and select the Send Game Command option or use Ctrl+Alt+G. Once prompted, input the command you wish to send to the game.

## [0.0.10] - 2017-05-16

### Added

- Added snippets for almost every GSL syntax commands. Start typing any command and use the intellisense window to finish the code for you!

## [0.0.9] - 2017-05-12

### Changed

- Revised logic for going to a clicked matchmarker line.

## [0.0.8] - 2017-05-12

### Added

- Show Matchmarkers function: click the Matchmarkers button in the status bar to get a list of all matchmarkers in the script, then click on any of them to go to that matchmarker.
- Keybindings to Download (Ctrl+D), Upload (Ctrl+U), and show Matchmarkers (Ctrl+M).

## [0.0.7] - 2017-05-12

No change.

## [0.0.6] - 2017-04-24

### Changed

- Repackaged extension to remove some unnecessary files.

## [0.0.5] - 2017-04-24

### Added

- Snippets for if, ifnot, if/else, if/else_if, if/else_if/else, else, else_if, when, loop, mm (new matchmarker), and new (new script header). Try it out by just typing "if", "else", "when", "loop", "mm", or "new", then hit TAB. You can then TAB through multiple points in the snippet to enter relevant code. Finally, hit ENTER when you're done editing it.

### Changed

- Temporarily disabled intellisense until its formally supported for GSL.

### Fixed

- Changed wordwrap and column ruler to 118 characters.

## [0.0.4] - 2017-04-21

### Changed

- Downloaded files are now locally saved before opened (which gets rid of the unsaved status and prevents 'undo' from removing all text)
- Revised some of the download/upload logic to better handle command flow
- Added some logic to attempt to detect when there is an error during an upload/download and resolve itself

## [0.0.3] - 2017-04-19

### Added

- Added error validation on invalid script names when trying to upload.
- Error message on connection failures.

### Fixed

- Updated connection handling to avoid some issues.
- When downloading, deletes an existing script file if it already exists.

## [0.0.2] - 2017-04-19

### Added

- alwaysEnabled setting (default true): causes the extension to always be loaded instead of just based upon Language detection.
- displayGameChannel setting (default false): automatically opens the Game output channel when the editor is launched.
- downloadPath setting (default null): location where to locally store downloaded scripts.

## [0.0.1] - 2017-04-18

Initial release with syntax highlighting and Download/Upload script functionality.
