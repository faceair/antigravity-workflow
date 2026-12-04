# Third-Party Notices & Upstream Provenance

`plugins/runtime` incorporates and adapts portions of **oh-my-pi** (`@oh-my-pi/pi-coding-agent`, `@oh-my-pi/pi-natives`, and `@oh-my-pi/browser-relay`, https://github.com/can1357/oh-my-pi), distributed under the MIT License.

## Upstream Baseline

| Field | Value |
| :--- | :--- |
| Upstream Repo | `https://github.com/can1357/oh-my-pi` |
| Commit | `1daee4116c708ae4ec8e2e3669de139a9489adb8` |
| Git Describe | `v19.4.1-829-g1daee4116c` (`2026-12-03`) |
| Base Package Versions | `@oh-my-pi/pi-coding-agent` `19.4.1`, `@oh-my-pi/pi-natives` `19.4.1` |

### Local Adaptations in `oh-my-antigravity`

- Packaged as a standalone Antigravity stdio MCP plugin (`runtime_eval`) without requiring the `omp` CLI binary or monorepo checkout.
- Scoped `browser` prelude exclusively to the bundled MV3 Chrome Relay extension (leaving ordinary isolated browsing to Antigravity's built-in `browser` subagent); excluded `dsm`, `lsp`, and `debug` preludes.
- Removed foreground desktop takeover confirmation dialogs (`confirmDesktopControl` auto-grants unless `OMP_COMPUTER_CONTROL_ALLOW=0`) and disabled the global physical `Esc` emergency stop monitor.
- Exposed `cwd()` in the JS `eval` kernel so cells running inside the Bun Worker thread can resolve active workspace paths reliably.

## MIT License (oh-my-pi)

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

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
