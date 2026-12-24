# curryGPU/board

Zero-data, client-side GitHub organization coordination board hosted on GitHub Pages, designed following **Apple Human Interface Guidelines**:

- **Live URL**: https://currygpu.github.io/board/

## Security & Privacy Model

This public repository contains **only an empty static UI shell** (`index.html`, `style.css`, `app.js`).

- No repository data, commit messages, PRs, Issues, member lists, or internal track configs are stored in this repository or published to GitHub Pages.
- Organization members paste their own GitHub Personal Access Token (stored strictly in the browser's `localStorage` or `sessionStorage`).
- The browser calls `https://api.github.com/graphql` directly (zero proxy server, zero GitHub Actions CI usage).
- Non-members see only the empty sign-in card and cannot access any private data.
- Optional grouping configuration (`board.config.json`) and Claude-Code-style shared task DAG files (`tasks/T-NNN.json`) are fetched directly from the organization's private config repository.
- Members with write access to the private config repo can also **create, claim, release, and complete** tasks in the browser via GitHub Contents API optimistic `sha` locking.

## Quick Start for Internal Members

1. Open https://currygpu.github.io/board/.
2. Create a Classic PAT with scopes `repo`, `read:org`, and optionally `read:project` (or copy from `gh auth token`).
3. Paste the token and click **登录看板**. The organization defaults to curryGPU. Use **高级设置** to override it. With **在此浏览器记住我** enabled, the browser restores the saved connection on startup. Uncheck it for a single tab session.

Optional URL query parameters:
- `?org=<org-name>` — override the default organization.
- `?config=<repo>:<branch>:<path>` — override the optional private config file expression.
