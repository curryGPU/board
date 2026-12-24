# curryGPU/board

Zero-data, client-side GitHub organization coordination board hosted on GitHub Pages:

- **Live URL**: https://currygpu.github.io/board/

## Security & Privacy Model

This public repository contains **only an empty static UI shell** (`index.html`, `app.js`, `kit.css`).

- No repository data, commit messages, PRs, Issues, member lists, or internal track configs are stored in this repository or published to GitHub Pages.
- When an organization member opens the page, they paste their own read-only GitHub Personal Access Token (stored strictly in the browser's `localStorage` or `sessionStorage`).
- The browser calls `https://api.github.com/graphql` directly (no proxy server, zero GitHub Actions CI usage).
- Non-members see only the empty connection screen and cannot access any private data.
- Optional grouping/hotspot configuration (`board.config.json`) and Claude-Code-style shared task DAG files (`tasks/T-NNN.json`) are fetched directly from the organization's private config repository using the authenticated member's token.
- Members with write access to the private config repo can also **create, claim, release, and complete** tasks right in the browser (using GitHub Contents API optimistic `sha` locking to prevent overwrites).

## Quick Start for Internal Members

1. Open https://currygpu.github.io/board/.
2. Create a minimal read-only Classic PAT with scopes `repo`, `read:org`, and optionally `read:project` (or click the link directly on the login card).
   - For quick testing with `gh` CLI already authenticated, copy the token from `gh auth token`.
3. Paste the token and click **连接并加载看板**.

Optional URL query parameters:
- `?org=<org-name>` — override the default organization.
- `?config=<repo>:<branch>:<path>` — override the optional private config file expression (leave empty for generic mode).

## License

`kit.css` is reused from [curryGPU/curryFlow](https://github.com/curryGPU/curryFlow) (MIT).
