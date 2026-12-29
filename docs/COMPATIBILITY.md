**English** | [繁體中文](./COMPATIBILITY.zh-TW.md)

# Compatibility and manual test matrix

> Last reviewed: 2026-12-29. The newest real-device records are `v0.0.2` on Windows, `v0.0.17` on
> Linux, the single-provider check on `v0.0.19`, the Meta AI and startup-restore checks on
> `v0.0.23`, the Grok sign-in / sign-out check on `v0.0.24`, the Claude debate check on `v0.0.25`, the startup update check on `v0.0.26`, the five-provider check on `v0.0.31`, and the image and code block check on `v0.0.32`; the versions in between were not
> re-run item by item.
>
> This document records **evidence actually observed**, not guarantees. Provider DOM and sign-in
> flows can change at any time, and every piece of real-device evidence below comes from the
> maintainer's single machine.

## What the states mean

- **Verified** — actually run on the named platform, or covered by targeted automated tests.
- **CI only** — GitHub Actions can build the artifact, but no real-device launch has been reported.
- **Verified through WSLg only** — run in a real Linux desktop session, but that session was WSLg on
  the maintainer's Windows machine. Bare metal has still never been reported.
- **Unverified** — support is not claimed until there is a repeatable manual check.

## Desktop platforms

| Platform | Packaging evidence | Real-device launch | State |
|---|---|---|---|
| Windows x64 | NSIS installer and portable build; both local dev and packaged builds succeed | See the v0.0.2 record below | **Verified** |
| macOS Apple Silicon | CI builds the `.dmg` and mounts it to verify the ad-hoc signature of the embedded `.app` | None | **CI only** |
| Linux x86_64 | CI builds the `.AppImage` with WebKitGTK dependencies | See the v0.0.17 record below | **Verified through WSLg only** |

macOS is ad-hoc signed only — not Developer ID signed and not notarised; the Windows artifacts are
not signed at all. Both are [a frozen release policy](./RELEASE.md), not a to-do.

### v0.0.2 Windows real-device test (2026-08-21)

Environment: Windows 11 Pro `10.0.26200`, WebView2 Runtime `151.0.4129.93`. What was tested is the
**portable build produced by CI**, not a local build and not dev.

| Item | Result |
|---|---|
| Portable zip structure | `ai-consultant.exe` + a `PORTABLE` marker file + `README-portable.txt` |
| Version injection | FileVersion / ProductVersion of both exes are `0.0.2` (the repo pins `0.0.0`; CI injects from the tag) |
| Authenticode signature | `NotSigned`, matching policy |
| Launch | Succeeded, WebView2 loaded normally |
| Sign-in on all four providers | All ready |
| Monospace font setting | Works |
| Question/answer capture on the live page | Works |

Not verified: the NSIS installer was never actually installed; image generation, export, update
check and the other items on the list below were not re-run item by item for this version.

**The portable build does not isolate data.** The `PORTABLE` marker (`portable_marker_exists` in
`src-tauri/src/settings.rs`) is only used to recognise a portable build: the update check installs
in place (download the release's portable zip, overwrite this folder, restart) instead of sending
the user to the installer page, and the debug bundle records this field too. Settings and login
state still go through `app_data_dir()` and are shared with an installed build.
Moving to another computer does not carry the login state along, and it leaves traces on the
original machine.

### v0.0.17 Linux test through WSLg (2026-09-06)

Environment: Ubuntu 24.04.4 LTS on WSL2 (kernel `6.18.35.2-microsoft-standard-WSL2`), displayed
through WSLg. What was tested is an **AppImage built in that checkout**
(`AI Consultant_0.0.0_amd64.AppImage` — a local build carries the repo's `0.0.0`), **not the
`.AppImage` CI attaches to the release**.

| Item | Result |
|---|---|
| Launch | Succeeded; WebKitGTK loaded |
| Window layout | Provider panes sit where the app puts them; before this version they were stacked into horizontal bands and the app UI was left a 78px sliver |
| Input inside a provider | Typing and clicking inside a provider pane work |
| Four providers in parallel | One question answered by four providers, three of them parked |
| Window resize | Provider positions follow the resize |

Not verified: the CI `.AppImage`, bare-metal Linux, sign-in on all four providers, and every item in
the product-behaviour list below that is not named above. The fix is Linux-only; Windows and macOS
keep the code path they already had.

### v0.0.19 provider handoff-completion test (2026-09-17)

This version tightened what counts as the end of a turn: the same current assistant turn, unchanged
full response text, no strong activity signal, and a stable completion marker. **Only the Grok item
was tested against a live account**; the rest were not tested at all.

Environment: Windows 11 Pro `10.0.26200`, running the executable from a local `pnpm build:local`
(stamped `v0.0.19`), **not** the artifact CI attached to the release.

| Item | Result |
|---|---|
| Grok Heavy does not finish early | **Passed** — the opening line does not end the turn; the transcript gets the complete answer |
| A send is refused while ChatGPT is generating | **Not tested** |
| ChatGPT multi-phase output does not finish early | **Not tested** |
| Grok stuck-state recovery that recreates the child webview | **Not tested** (needs a real wedge past the watchdog window) |

Not verified: the three items marked not tested above, the CI artifacts themselves (no released file
was downloaded and run), the same behaviour on macOS and Linux, and every item in the
product-behaviour list below that is not named here.

> This version also fixes a problem only this repository could hit: upstream rewrote the completion
> check to read ChatGPT's turn markup while still gating on a per-provider table, and this
> repository's table carries a Grok entry as well. Without the fix Grok never completes at all. The
> row above is the result after that fix.

### v0.0.27 ChatGPT send confirmation, Claude's new layout, security updates (2026-10-20)

This version ports two fixes from the original project (ChatGPT send confirmation, Claude adapter
v5) and the dependency security updates. **It was not tested on a real device.**

| Item | Result |
|---|---|
| With no user message drawn by ChatGPT, an answer already on screen still confirms the send | **Automated tests only** (the original project's 8 regression and negative cases pass on this engine) |
| An answer in Claude's new (CDS) layout is read, without the user message or status text | **Automated tests only** (3 tests). The original project's new-layout fixture is synthetic |
| Which element is read when the new layout and this project's `[data-testid="assistant-message"]` are both on the page | **Not tested** |
| A real signed-in question and answer on ChatGPT and Claude | **Not tested** |
| Automatic update from the `v0.0.26` portable build to this version | **Not tested** |

### v0.0.28 Answers survive page reloads and late callbacks; only the changed message redraws (2026-11-03)

This version ports #135–#141 from the original project. **It was not tested on a real device.**

| Item | Result |
|---|---|
| A page reload or a late callback from the previous turn does not change the current turn's state | **Automated tests only** (the original project's `pullLifecycle` tests pass here) |
| A new answer redraws only the message that changed | **Automated tests only**. The actual speed-up was **not measured** |
| Exported diagnostic logs hide `apikey` | **Automated tests only** |
| The update confirmation shows both versions and three buttons (Update now / Skip this version / Later) | **Automated tests only** (button mapping, version text, skip matching). Whether the native Windows dialog shows the custom button labels is **not confirmed on a real device**: that needs a release newer than this one |
| In-app update still works with the updater plugin's archive extraction turned off | **Not tested**. This project's update runs NSIS and `Expand-Archive` and never calls the plugin (judged from the code) |
| A real signed-in question and answer on each AI | **Not tested** |

### v0.0.30 macOS: Safari user agent and iframe navigation (2026-11-26)

On macOS, Claude and Meta AI now send a Safari User-Agent (the default WKWebView one has no
`Version/` or `Safari/` tokens; the inferred cause, not verified, is that both sites reject it as an unsupported browser). This includes
the popup that Claude's Google sign-in runs in. Windows and Linux keep their stock user agent.

The app also now uses a vendored copy of wry (`src-tauri/vendor/wry`). On macOS, wry 0.55.1 hands
iframe navigations to the navigation handler as well, while WebView2 hands over only main-frame
navigations. The app's domain allowlist therefore cancelled the iframes `sentinel.openai.com`
(ChatGPT) and `newassets.hcaptcha.com` (Claude) and opened them in the system browser. The
vendored copy allows iframe navigations directly on macOS. Evidence: reading the wry source and the
WebView2 documentation, and the macOS diagnostic file in upstream issue #152
(`nav-blocked sentinel.openai.com`, `newassets.hcaptcha.com`). Not a reproduction on a Mac.

**Neither fix was tested on a real macOS device.** A user reported on 2026-11-26 that these
providers could not sign in; this release waits for their report.

| Item | Result |
|---|---|
| macOS: Claude and Meta AI show a Safari user agent, including Claude's sign-in popup | **Not verified on macOS** (waiting for the user's report). Windows ran automated tests only: the override applies to those two providers on macOS only |
| macOS: iframe navigations are no longer cancelled by the allowlist (ChatGPT sentinel, Claude hCaptcha) | **Not verified on macOS.** CI compiles on macOS and passes `cargo test` and clippy (run 45790920582) |
| Windows and Linux behaviour is unchanged | **Automated tests only** (the user-agent override returns nothing for every provider on those two systems; WebView2 already fires only for the main frame) |

### v0.0.32: Tauri 2.13.1 upgrade (2026-12-24)

Tauri moves from 2.11.5 to 2.13.1, and the vendored wry from 0.55.1 to 0.58.2. The macOS iframe change
is carried over: wry 0.58.2 still hands iframe navigations to the navigation handler. Tauri now places
the AI pages on Linux itself, so the app's own GTK layout code is gone.

**The AppImage runs on native Wayland.** The earlier AppImage forced X11 and shipped its own
`libwayland-client`. This one does neither, so it uses Wayland on a Wayland desktop. To go back to X11,
start it with `GDK_BACKEND=x11`.

Linux environment: Ubuntu 24.04 on WSL2, an AppImage built in that checkout, a new profile with no
account signed in. X11 ran on a virtual screen (Xvnc), Wayland on WSLg.

| Item | Result |
|---|---|
| Linux X11: the AI page fills its pane, also after a window resize and after switching to another AI | **Verified** (1 run) |
| Linux X11: typing inside the ChatGPT page; the settings dialog is not covered by the AI page | **Verified** (1 run) |
| Linux X11: Claude's Cloudflare check passed with nobody clicking | **Verified** (1 run, signed out) |
| Linux Wayland: the window opens and the AI page fills its pane | **Verified** (1 run) |
| Linux Wayland: typing, resizing, switching | **Unverified** |
| Linux with a signed-in account | **Unverified** |
| Windows, development build: all five providers show "Ready", still signed in | **Verified** (1 run) |
| Windows, development build: free mode to all five, stop mid-answer, window resize and divider drag, typing in an AI page after switching back from another program | **Verified** (manual test by the maintainer) |
| macOS | **CI only** |

### v0.0.31 Claude's human check, Meta AI's new page and fixes from the original project (2026-12-24)

Environment: Windows 11 Pro `10.0.26200`, development build (`pnpm tauri dev`), real signed-in accounts
on all five providers.

**Claude's Cloudflare check.** The app used to add its scripts at the very start of every page,
including the check itself, and the check never passed. With those scripts turned off on the same
profile, the check passed and the signed-in home page opened (1 run). Claude now gets the scripts only
after the title confirms its own page.

**Meta AI's redesign.** The new composer has a translated label and no test marker, so the app did not
find it and reported a signed-out page. It is now matched by the structure of its form.

| Item | Result |
|---|---|
| All five providers show "Ready" | **Verified** (development build and locally packaged build, 1 run each) |
| Free mode to all five, answers with formulas and tables | **Verified** (manual test by the maintainer) |
| Stop mid-answer, image-only message, asking inside the ChatGPT page, replay | **Verified** (manual test by the maintainer) |
| Released portable build: starts, all five show "Ready" | **Verified** (1 run unpacked directly, 1 run after the automatic update from `v0.0.30`) |
| The fixed Claude pane meeting a human check again | **Verified on Linux only** (1 run, signed out; see the v0.0.32 Tauri section above). Not seen again on Windows |
| Answers that arrive after a timeout, full storage, a damaged settings file | **Automated tests only** |
| macOS and Linux | **CI only** |

### v0.0.32 Images, code blocks and Grok titles (2026-12-29)

Environment: Windows 11 Pro `10.0.26200`, development build (`pnpm tauri dev`), real signed-in accounts
on all five providers. Results are read from the run records the app saved.

| Item | Result |
|---|---|
| A question with one image: all five read the number in it | **Verified** (1 run) |
| A Python code block inside a list: all five captured with the right indentation and spacing | **Verified** (1 run) |
| Grok answers do not start with the "Grok" title | **Verified** (1 run) |
| Several images at once | **Automated tests only** (Claude); Meta AI and Gemini **not tested** |
| Gemini says why when it does not take an image | **Automated tests only.** The test account had accepted the notice, so it could not be reproduced |
| A ChatGPT writing block in an answer: the next question goes into the composer | **Automated tests only.** The fault was reproduced on the live page before the fix |
| Ported Send/Stop button rules (languages, queue and voice buttons, other forms) | **Automated tests only** |
| macOS and Linux | **CI only** |

### v0.0.26 Startup update check and automatic update (2026-10-13)

This version adds "Check for updates at startup", an in-app update for the installed Windows
version, and "Install updates automatically" for the installed and the portable version. The
maintainer checked it by hand.

Environment: Windows 11 Pro `10.0.26200`. A local build reports `0.0.0` and skips the check, so
both setups had the version temporarily set to `0.0.1`:

- **A development build (`pnpm tauri dev`)** for the notice and the settings page. The newest
  release on GitHub was `v0.0.25` at the time.
- **A locally packed NSIS installer**, installed with `/S` into `%LOCALAPPDATA%\AI Consultant` and
  then updated to the first published `v0.0.26` installer on GitHub.

| Item | Result |
|---|---|
| Ticking "Check for updates at startup" writes it to the settings file | **Passed** (development build) |
| After a restart, the main screen shows the new-version notice | **Passed** (development build, installed) |
| "Open update settings" opens the Updates tab and runs the check | **Passed** (development build, installed) |
| On a development build (neither installed nor portable), "Install updates automatically" is greyed out | **Passed** (development build, code from before the installer lane) |
| On a build that cannot use it, a ticked "Install updates automatically" can still be cleared, then greys out | **Passed** (development build). Every build shares the settings file, so a box ticked on another build shows up this way |
| On an installed copy, "download and update" on the Updates tab | **Passed** (installed). The exe reported `0.0.26` afterwards and reopened. This run found the script waiting until the app closed; fixed |
| Automatic update at startup on an installed copy | **Passed** (installed, after the fix). About 6 seconds from the confirmation to the reopened app; the script exited at once and left no temporary files |
| A silent install is not blocked by the language selector | **Passed** (`/S`). The `/P` passive runs in the two rows above showed no language selector either |
| A portable build downloads and installs at startup | **Passed** (2026-12-24, the released `v0.0.30` portable build updated to `v0.0.31`, 1 run). About 4 seconds after the confirmation the files were replaced and the app reopened; the exe matches the released one |
| Each option turns on only when stored as a literal `true`; each kind of build gets only its own file | **Automated tests only** |
| macOS and Linux | **Not tested** in this version |

### v0.0.25 Claude answers and the debate (2026-10-09)

This version reads Claude's answers from its new page markup and adds a way to take an answer that
arrived late. Checked by hand by the maintainer.

Environment: Windows 11 Pro `10.0.26200`, **the development build (`pnpm tauri dev`)**, not the CI
artifacts attached to the release.

| Item | Result |
|---|---|
| Claude's con step in a debate finishes on its own, then judge and summary run | **Pass** (development build, 2 runs). Before the fix the step waited 10 minutes and failed |
| Claude's captured answer ends at its real last sentence | **Pass** (development build). Before the fix it ended with the timestamp "現在" |
| "Answer is done" in the header while the step waits | **Pass** (development build) |
| "Answer is done" pressed before any text: the run pauses instead of ending | **Pass** (development build) |
| Taking an answer that arrived after the step failed | **Automated tests only.** On the real page only the "no newer answer" branch was seen |
| Claude and Gemini show "Opening…" at startup and keep their debate roles | **Automated tests only** |
| The column split is kept when the window is maximized and restored | **Automated tests only** |
| The window opens centred and fully inside the work area | **Pass** (development build, 1920×1032 work area: margins 312 / 312 / 96 / 97). A screen smaller than the default size: **automated tests only** |
| Ctrl+C stops a running workflow | **Automated tests only** |
| macOS and Linux | **Not tested** for this version |

What the page showed (2026-10-09, from the engine's own probe): no element carried
`.font-claude-response`; the answer was `[data-testid="assistant-message"]` with its text in
`.standard-markdown`, beside `[data-testid="user-message"]`.

### v0.0.24 Grok sign-in and sign-out (2026-10-01)

This version lets Grok finish sign-in and sign-out inside the app, and ports an upstream fix for
ChatGPT's new Chat/Work layout. Checked by hand by the maintainer.

Environment: Windows 11 Pro `10.0.26200`, **an executable built locally with `pnpm build:local`**
from the same code as the release commit (stamped `v0.0.23-1-ga404bc8` with uncommitted changes),
not the CI artifacts attached to the release.

| Item | Result |
|---|---|
| Grok sign-in with a Google account inside the app | **Passed** (local release build). Before the fix it opened an external browser and asked for the account again (observed 2026-10-01, development build) |
| Grok sign-out inside the app | **Passed** (local release build). Before the fix it opened an external browser, signed that browser out, and retried forever with fresh tokens (observed 2026-10-01, development build) |
| ChatGPT long answer finishes under the new Chat/Work layout | **Automated test only** |
| Signed-out Grok detected under the new layout | **Automated test only** |
| macOS and Linux | **Not tested** for this version |

What the fix allows: only the cookie set / clear steps (`/set-cookie`, `/delete-cookie`) on
`auth.x.ai` and `auth.cursor.com`. `auth.x.ai/oauth/authorize` still goes to the system browser on
purpose. That Grok's chain passes through `auth.cursor.com` is an **inference** from a web search
(Grok Bot uses a Cursor account) and from a trace of the blocked URLs; no official page says so.

Known quirk, not investigated: in a development build (`pnpm tauri dev`) the mouse pointer is
invisible over the window; the release build is not affected.

### v0.0.23 Meta AI and startup restore (2026-09-29)

This version adds Meta AI as a fifth provider, adds a substitute provider that takes
over a role whose provider is not ready, gives Consult a third answerer and an anonymous
review, and fixes three startup-restore problems. Checked by hand by the maintainer.

Environment: Windows 11 Pro `10.0.26200`, **executables built locally with `pnpm build:local`**
while the release was being prepared (the last one stamped `v0.0.22-48-ge2bdecb` with uncommitted changes, the same code as `5f96368`), not the CI artifacts
attached to the release.

| Item | Result |
|---|---|
| Meta AI sign-in inside the app | **Passed** |
| Free mode, one long question to ChatGPT, Grok and Meta AI | **Passed** — all three answered in full and the run finished on its own |
| Meta AI in the centre reopens after a restart | **Passed** — failed before the fix; a trace showed the restore skipped it |
| Meta AI stays ticked in "Send to selected AI" after a restart | **Passed** |
| Every open provider is still open after restarts | **Passed** — a trace showed partial `openProviders` writes during startup before the fix and none after; also checked over several graceful restarts |
| Connection cards in one row | **Passed** |
| Collaboration roles Defaults button | **Passed** |
| Choosing the substitute saves at once | **Automated test only** |
| Consult: ChatGPT, Grok and Meta AI answer at once, Claude reviews, Gemini summarises | **Passed** (dev build) |
| Consult: removing and adding back answerers and the summary in "Send to selected AI", and the Defaults button | **Passed** (dev build) |
| Role-mode chips show only the logo and the role | **Passed** (dev build) |
| A ChatGPT fraction captured as "(numerator) / denominator" | **Passed** (dev build) |
| The reviewer refers to the answers by letter only | **Automated test only** |
| The substitute takes over a signed-out role | **Automated test only** — all five were signed in, so it never triggered |
| The third answerer or the summary is skipped when its provider is not ready | **Automated test only** |
| Claude and Gemini answering a question in free mode | **Not tested** — both answered inside Consult |
| Meta AI or the substitute in a role mode other than Consult (debate, coding, roundtable, brainstorm) | **Not tested** |

Rows marked "dev build" were run on the development build started with `pnpm agent:launch`: the same
code as the released commit, but not a packaged executable.

Not verified: the rows marked above, the CI artifacts themselves, and macOS and Linux.

## The agent source-launch lane

| Evidence | Windows | macOS / Linux | State |
|---|---|---|---|
| Manifest / schema and Skill drift tests | 21 `pnpm agent:verify` checks pass locally | The same suite passes on all three CI operating systems | Source contract **verified**; GUI launch counted separately |
| doctor / audit / dry-run JSON | Run locally; dry-run writes no runtime state | The Node contract path passes on all three CI operating systems | Windows **verified**; the rest **CI only** |
| App-level READY wait | `agent:launch --wait` repeatedly obtained a same-run, identity-verified READY marker locally | No real-device report | Windows **verified**; the rest **unverified** |
| Launch/stop race safety | The fail-closed launch mutex was observed being released; stop re-verifies identity before killing and before deleting the same runtime state; foreign / EPERM tests pass | Same code, never exercised | Windows **verified**; the rest **unverified** |
| Recovery from corrupt state | The default stop refuses a malformed state file and keeps it; `--clear-invalid-state` deletes only the state file, after which launch/stop work normally | Never exercised | Windows **verified**; the rest **unverified** |

The agent contract does not claim that CI ever displayed a window. It also does not install host
prerequisites, inventory the operating system, sandbox the checked-out code, upload receipts, or
roll back host changes. See [`AGENT-READY-SOURCE-RELEASE.md`](./AGENT-READY-SOURCE-RELEASE.md).

The v2.0.0 source contract supports Node.js `^22.13.0 || >=24.0.0`, matching the locked pnpm and
lint toolchain. `agent:doctor` blocks an unsupported Node version and stops, rather than treating
an invalid launch as ready.
This requirement only affects source development; users of a packaged build need no Node.js.

## Provider adapters

| Provider | Bundled adapter | Automated coverage | Real-device evidence |
|---|---:|---|---|
| ChatGPT | v9 | Structure, logged-out precedence, completion markers, ProseMirror composer | Signed in and ready on the v0.0.2 packaged build; long question answered in full on v0.0.23 (local build) |
| Claude | v5 | Structure, sign-in page detection, explicit Google SSO scope, current answer markup added in the engine, v5 CDS answer markup | Signed in and ready on the v0.0.2 packaged build; v0.0.25 development build answered a debate step |
| Gemini | v2 | Structure, bounded navigation and blocked state for Google `/sorry` | Signed in and ready on the v0.0.2 packaged build; live-page capture works |
| Grok | v9 | Structure, challenge-first deferred takeover, watchdog recovery, DOM changes refused during a challenge | Signed in and ready on the v0.0.2 packaged build |
| Meta AI | v3 | Structure, narrow seed contract, usable-composer login, gated composer stays logged out | Signed in and answered on v0.0.23 (local build) |

The automated tests verify adapter structure, schema v1 / v2 parsing compatibility, rejection of
typed detectors, logged-out precedence, permitted policies, HTTPS URL parsing and navigation
boundaries. They do **not** sign in to real accounts. A remote adapter update cannot widen the URL
scope built into an installed build.

The app does not bypass sign-in, age, subscription, challenge or any provider-side requirement; a
guided flow that assigned a seat to a provider stays blocked until that provider reports its input
box ready.

Gemini may redirect an embedded session to `https://www.google.com/sorry/index?...`. The current
code allows only Gemini onto the HTTPS `www.google.com/sorry` path family, reports it as blocked
rather than signed in, skips the permission shim there, and defers bridge startup until Google
redirects back to Gemini. Sibling paths, lookalike domains, non-HTTPS URLs and cross-provider use
are all refused. Actually completing a challenge is still awaiting manual verification.

Grok's Cloudflare challenge: a single atomic driver reads the shared Cloudflare / hCaptcha title,
body and marker signals in one pass before it changes provider state or creates a bridge, then
retries unresolved and blocked documents through page-load events and a host watchdog. A known
challenge title contains the Traditional Chinese phrase 安全驗證. An engine that is already running
refuses fill, send and stop during a challenge. Closing an allowlisted Grok sign-in popup preserves
one same-document native reload; owner / epoch gating, invalidation on close, rollback and a
bounded navigation-start lease prevent duplicated or permanently stuck recovery, and nothing is
evaluated against a blocked document along the way. **The app never automates or bypasses a
challenge.**

## Product behaviour

Every "automated evidence" entry below comes from this repo's test suites (`pnpm test` 534 checks,
`pnpm agent:verify` 21 checks, `cargo test` 91 checks, all green on 2026-09-11). "Manual check
before release" is a checklist, not a record of work done — the two real-device sections above are
the record, and they cover only the items they name.

| Area | Automated evidence | Manual check before release |
|---|---|---|
| Free mode | Four-way fan-out tests | Send to every selected provider and confirm each one's final response |
| Dialectic / consultation / coding | Standard flow-graph ordering, prompt chaining, four-provider default assignment, preflight for an unavailable provider, configurable roles, bounded retries, terminal errors | Run one default flow end to end and confirm the role labels and the final summary |
| Reasoned dialectic | Five-round four-seat history, four-provider default coverage, configurable assignment, duplicate-seat preflight | Run it once and confirm that earlier turns in the same session are still reachable |
| Brainstorm | 12 rounds × 4 seats rotating, four-provider defaults, four perspectives, 48-step history chaining, five stage prompts, preflight, localisation, snapshots | Set aside 45–90 minutes; confirm four contributions per round and the final integration |
| Long answers | Thinking, pulled fragments, bulk-ready and done-ready all refresh the 10-minute inactivity window; the ChatGPT completion-marker test covers thinking that runs past 10 minutes and fails closed once it truly stops; a 60-minute hard cap also applies | Run a task that exceeds 10 minutes, then confirm that a genuinely stuck task still terminates |
| Session isolation | Conversation persistence compared against the latest snapshot | Create two sessions and confirm that messages and export provenance do not contaminate each other |
| Continuity of a restored session | Stable response identity and bounded same-session replay | Reopen a session and ask a follow-up; confirm the old context is available and does not leak across sessions |
| Response fidelity | DOM to Markdown: paragraphs, nested lists, links, fenced code, direct and nested tables, image-only fallback, revisions and shortening at completion, delayed render batches, literal replacement patterns inside code | Compare one slowly completing answer containing code and a table; confirm the final DOM matches the transcript |
| Live-page question/answer capture | An emptied input box counts as a send, confirmed by either thinking or a new answer node, manual clean-up not adopted | Type and send in the provider's own input box; confirm both question and answer enter the transcript |
| Transcript scrolling | Near-bottom detection and user scroll intent; scroll-linked provider focus, resize / reflow recalculation, the boundary before the first message, binary search, maximised workspace | Stream a long answer, scroll up, resize the window, maximise and restore; confirm the provider chips and the reading position stay stable |
| Session quota recovery | Eviction on quota only, transient failures preserved, persisted state outcome | Fill the local history close to the quota and confirm that only the oldest session is removed |
| Snapshot / replay | Schema, redaction, version mismatch, replay, app version | Enable local snapshot persistence, then save and replay once |
| Markdown export | Format and provenance | Confirm the UTC time, the app version, the matching latest flow / snapshot and the adapter versions |
| HTML export (v0.0.19) | Same heading and provenance as the `.md`; a terminal's box-drawn table, a markdown table flattened onto one line, and a standalone run of "key: value" lines all become `<table>`; the file is named "date + conversation title" | Export a conversation that contains a table, open it in a browser, and confirm the table is drawn, the marks are right, and the name carries the date and the title |
| Diagrams in an export (v0.0.16) | Per-provider source recovery: ChatGPT and Grok from React props, Gemini from the opening keyword, Claude from the response element; each one drops the block rather than exporting the surrounding chrome when the source cannot be read | Ask all four for a Mermaid diagram and confirm the exported `.md` carries the source, not the provider's own UI labels. Measured against a captured run: 121 of 133 diagrams render, the 12 failures being the models' own syntax errors |
| A file a provider hands you (v0.0.16) | Download acceptance on the provider webviews; a finished download is read back under a 512 KB cap and valid UTF-8 only | Press the provider's own Download and confirm the notice names the saved path; for a text file confirm it is filed in the transcript as "provider - filename" and reaches the exported `.md`. An image or an archive is reported by path alone |
| Adapter hot update | Rust validation, version gating, cache, URL scope | Use a higher-versioned test adapter within the permitted host scope |
| Control-pane security | Capability and CSP configuration | Confirm that "Settings → check for updates" and export still work in the packaged build |

## Manual smoke checklist before a release

1. Install or launch the platform's artifact in a clean environment.
2. Sign in to each provider, preferably with a non-sensitive test account. Use Claude's official
   Google or email flow; do not call it ready before the input box appears. On Windows, close
   Grok's embedded popup after signing in and confirm that the blocked pane reloads itself once and
   turns ready without a manual reload. On macOS, explicitly confirm that Grok leaves the
   Cloudflare verification page before calling the version verified.
3. Confirm prompt insertion, auto-send, the thinking state, text completion and reset on a new
   session.
4. Run one free mode and one serial mode, and cancel one run in progress.
5. Generate an image on a provider that supports it, and confirm the flow completes without relying
   on text-only output.
6. Export Markdown and check the provenance; open a new app session and confirm the histories are
   isolated from each other. Ask for a Mermaid diagram and confirm its source reaches the export;
   press a provider's own Download button and confirm the saved path is reported, and that a text
   file also enters the transcript.
7. Installed build: open settings, check for updates, switch theme and interface language, follow
   the author / sponsor links. Portable build: confirm that "download and update automatically"
   closes the app, replaces the folder and reopens it; on failure the old version must be brought
   back and `update-log.txt` must pop up. `README-portable.txt` must also link to the latest
   GitHub Release. With response language set to Auto, confirm that an English question gets
   English and a Traditional Chinese question gets Traditional Chinese, independently of the
   interface language; then verify a fixed language choice again. Pay particular attention to Grok
   answering the question rather than echoing the internal `<response-language-policy>` block.
8. Export a sanitised debug bundle only on failure; never attach secrets or raw provider page
   content.

## How to report

If you have a real macOS or Linux machine, the most valuable report is: OS/CPU, app version,
installation method, whether it opens the first time, sign-in / auto-send / completion detection
for all four providers, and a debug bundle with no private content. For adapter problems use the
GitHub **Adapter broken** form; for security issues report privately as described in
[`SECURITY.md`](../SECURITY.md).
