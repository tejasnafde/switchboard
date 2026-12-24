# Third-party notices

Some Switchboard source files contain material taken from other open-source
projects. Each project, its licence, and the files that hold its material are
listed below. Dependencies installed through npm carry their own licence files
and are not listed here.

## T3 Code

- Project: T3 Code
- URL: https://github.com/pingdotgg/t3code
- Licence: MIT
- Copyright: Copyright (c) 2026 T3 Tools Inc.
- Our files:
  - `src/main/projects/favicon-resolver.ts`: the list of favicon paths to probe and their order.
  - `src/main/projects/favicon-html-scan.ts`: the list of HTML and root files to scan for an icon link.
  - `src/renderer/components/chat/ContextWindowMeter.tsx`: the SVG ring geometry of the context meter (24 unit view box, radius 9.75, stroke width 3, dash offset).
  - `src/main/devices/hub.ts`, `src/main/devices/stream-codec.ts`: how the device video helper is started and its streams and input messages are read and written.
  - `src/main/devices/platform.ts`: how Android phones, emulators and iOS simulators are found and named.
  - `src/main/devices/agent-control.ts`, `src/main/mcp/device-tools.ts`, `src/shared/device-panel.ts`: how the control tool is called and which commands an agent may send.

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Agent marks

`src/shared/agent-marks.ts` holds one path per agent, flattened to a single
colour. Each path was taken on 2026-11-07 from the source named below and is
drawn only to name the agent a chat runs on. The marks are the trademarks of
their owners, not ours: we do not change their shape, combine them with the
Switchboard logo, or use them as our app icon or in store artwork. A code
licence grants no trademark right. Tell us and we remove a mark.

| Agent | Mark | Taken from | Path licence |
|---|---|---|---|
| Claude Code | Claude | Simple Icons `icons/claude.svg`, which cites https://claude.ai | CC0-1.0 |
| Codex | OpenAI | Simple Icons `icons/openai.svg`, which cites https://openai.com/brand | CC0-1.0 |
| Antigravity | Google Antigravity (Google's trademark) | `apps/marketing/public/harnesses/antigravity.svg` in https://github.com/pingdotgg/t3code, taken on 2026-12-10: the outline only, its colour fill dropped | MIT |
| Gemini CLI | Google Gemini | Simple Icons `icons/googlegemini.svg`, which cites https://gemini.google.com | CC0-1.0 |
| Mistral Vibe | Mistral AI | Simple Icons `icons/mistralai.svg`, which cites https://chat.mistral.ai | CC0-1.0 |
| GitHub Copilot | GitHub Copilot | Simple Icons `icons/githubcopilot.svg`, which cites https://primer.style/foundations/icons/copilot-24 | CC0-1.0 |
| OpenCode | OpenCode | `packages/identity/mark.svg` in https://github.com/anomalyco/opencode (the ink path only) | MIT |
| Cline | Cline | `assets/branding/logos/cline-icon-dark.svg` in https://github.com/cline/cline | Apache-2.0 |

A local ACP command has no published mark, so it draws its initials instead.

- Simple Icons: https://github.com/simple-icons/simple-icons, version 15.22.0,
  icon paths released under CC0-1.0. Its brand-use notes still apply.
- OpenCode: MIT, Copyright (c) 2025 opencode.
- Cline: Apache License 2.0.
- T3 Code: MIT. The Antigravity mark is not in Simple Icons, so its path
  comes from T3 Code; Google's trademark terms still apply.
