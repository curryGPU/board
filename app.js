(function (global) {
  "use strict";

  const GRAPHQL_ENDPOINT = "https://api.github.com/graphql";
  const STORAGE_KEY = "curry_board_settings_v1";
  const THEME_KEY = "curry_board_theme_v1";
  const AUTO_REFRESH_MS = 300000;

  const DEFAULT_CONFIG = {
    org: "curryGPU",
    config_repo: "curryBoard",
    config_path: "main:board.config.json",
    title: "协同看板",
    subtitle: "跨仓在途任务、多人交汇热点、PR / 合并列车与开放 Issue 实时聚合",
    window_hours: 168,
    hotspot_hours: 72,
    quiet_days: 14,
    tracks: [],
    shared_repos: [],
    ignore_authors: ["dependabot[bot]", "github-actions[bot]"],
    bot_authors: ["merge train"],
    ignore_branch_prefixes: ["testing/"],
    collapse_branch_regex: "^((?:wip|fix|feat|dev)/[a-zA-Z0-9_.-]+?)[-_](\\d+)(?:[-_].*)?$",
    aliases: {},
    projects: {
      enabled: true,
      numbers: [],
      include_closed: false,
      status_field_names: ["Status", "状态"],
      priority_field_names: ["Priority", "优先级"],
      blocked_keywords: ["blocked", "阻塞", "卡住"],
      done_keywords: ["done", "completed", "已完成", "完成"],
    },
    tasks: {
      enabled: true,
      dir: "tasks",
      branch: "main",
    },
  };

  const BOOT_CONFIG_QUERY = `
query($org: String!, $repo: String!, $expr: String!, $tasksExpr: String!) {
  viewer { login }
  rateLimit { cost remaining limit resetAt }
  repository(owner: $org, name: $repo) {
    object(expression: $expr) {
      ... on Blob { text }
    }
    tasksTree: object(expression: $tasksExpr) {
      ... on Tree {
        entries {
          name
          oid
          type
          object {
            ... on Blob { text }
          }
        }
      }
    }
  }
}
`;

  const REPOS_GRAPHQL_QUERY = `
query($org: String!, $since: GitTimestamp!, $cursor: String) {
  rateLimit { cost remaining limit resetAt }
  organization(login: $org) {
    repositories(first: 25, after: $cursor, orderBy: {field: PUSHED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        description
        url
        isPrivate
        isArchived
        pushedAt
        defaultBranchRef {
          name
          target {
            ... on Commit {
              oid
              committedDate
              messageHeadline
              author { name email user { login } }
              history(first: 30, since: $since) {
                totalCount
                nodes {
                  oid
                  committedDate
                  messageHeadline
                  author { name email user { login } }
                }
              }
            }
          }
        }
        openPRs: pullRequests(states: OPEN, first: 20, orderBy: {field: UPDATED_AT, direction: DESC}) {
          totalCount
          nodes {
            number
            title
            url
            isDraft
            createdAt
            updatedAt
            headRefName
            baseRefName
            additions
            deletions
            reviewDecision
            reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
            author { login }
            labels(first: 6) { nodes { name } }
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup { state }
                }
              }
            }
          }
        }
        recentMergedPRs: pullRequests(states: MERGED, first: 5, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes {
            number
            title
            url
            mergedAt
            headRefName
            author { login }
          }
        }
        openIssues: issues(states: OPEN, first: 30, orderBy: {field: UPDATED_AT, direction: DESC}) {
          totalCount
          nodes {
            number
            title
            url
            createdAt
            updatedAt
            author { login }
            assignees(first: 5) { nodes { login } }
            labels(first: 6) { nodes { name } }
            comments { totalCount }
          }
        }
        recentRefs: refs(refPrefix: "refs/heads/", first: 25, orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) {
          totalCount
          nodes {
            name
            target {
              ... on Commit {
                oid
                committedDate
                messageHeadline
                author { name email user { login } }
              }
            }
          }
        }
        trainRefs: refs(refPrefix: "refs/heads/train/", first: 30) {
          totalCount
          nodes {
            name
            target {
              ... on Commit {
                oid
                committedDate
                messageHeadline
                author { name email user { login } }
              }
            }
          }
        }
        latestRelease {
          tagName
          name
          publishedAt
          url
        }
      }
    }
  }
}
`;

  const PROJECTS_GRAPHQL_QUERY = `
query($org: String!) {
  rateLimit { cost remaining limit resetAt }
  organization(login: $org) {
    projectsV2(first: 10, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number
        title
        url
        closed
        shortDescription
        updatedAt
        items(first: 100) {
          totalCount
          nodes {
            id
            updatedAt
            isArchived
            fieldValues(first: 15) {
              nodes {
                __typename
                ... on ProjectV2ItemFieldSingleSelectValue {
                  name
                  field { ... on ProjectV2SingleSelectField { name } }
                }
                ... on ProjectV2ItemFieldTextValue {
                  text
                  field { ... on ProjectV2Field { name } }
                }
                ... on ProjectV2ItemFieldIterationValue {
                  title
                  startDate
                  duration
                  field { ... on ProjectV2IterationField { name } }
                }
                ... on ProjectV2ItemFieldDateValue {
                  date
                  field { ... on ProjectV2Field { name } }
                }
                ... on ProjectV2ItemFieldNumberValue {
                  number
                  field { ... on ProjectV2Field { name } }
                }
              }
            }
            content {
              __typename
              ... on Issue {
                number
                title
                url
                state
                updatedAt
                repository { name }
                assignees(first: 5) { nodes { login } }
                labels(first: 6) { nodes { name } }
              }
              ... on PullRequest {
                number
                title
                url
                state
                isDraft
                updatedAt
                repository { name }
                assignees(first: 5) { nodes { login } }
                author { login }
                labels(first: 6) { nodes { name } }
              }
              ... on DraftIssue {
                title
                updatedAt
                assignees(first: 5) { nodes { login } }
              }
            }
          }
        }
      }
    }
  }
}
`;

  // ---------- Helpers ----------

  function parseTs(value) {
    if (!value) return null;
    const s = String(value).trim().replace(/([+-]\d\d)(\d\d)$/, "$1:$2");
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? null : ms / 1000;
  }

  function isoUtc(ts) {
    return new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  function quoteRef(name) {
    return String(name || "")
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
  }

  function mergeConfig(base, userCfg) {
    const out = Object.assign({}, base);
    if (userCfg && typeof userCfg === "object") {
      for (const [k, v] of Object.entries(userCfg)) {
        if (k === "projects" && v && typeof v === "object") {
          out.projects = Object.assign({}, base.projects, v);
        } else if (v !== undefined) {
          out[k] = v;
        }
      }
    }
    return out;
  }

  function parseConfigSpec(spec) {
    const raw = String(spec || "").trim();
    if (!raw) return { repo: "", path: "" };
    const idx = raw.indexOf(":");
    if (idx < 0) return { repo: raw, path: "main:board.config.json" };
    let path = raw.slice(idx + 1).trim() || "main:board.config.json";
    if (!path.includes(":")) path = "main:" + path;
    return {
      repo: raw.slice(0, idx).trim(),
      path,
    };
  }

  function sanitizeToken(raw) {
    const s = String(raw || "").trim();
    if (!s) return { token: "", error: "请先填入 GitHub Personal Access Token。" };
    const ghMatch = /(?:github_pat_[A-Za-z0-9_]+|gh[opusr]_[A-Za-z0-9_]+)/.exec(s);
    if (ghMatch) return { token: ghMatch[0], error: "" };
    const stripped = s
      .replace(/^(?:bearer|token)\s+/i, "")
      .replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, "")
      .trim();
    if (!stripped) return { token: "", error: "请先填入 GitHub Personal Access Token。" };
    if (/[^\x21-\x7E]/.test(stripped)) {
      return {
        token: "",
        error: "Token 格式无效（包含空格、换行或非 ASCII 字符）。请只粘贴 ghp_ / gho_ / github_pat_ 开头的 Token 本体。",
      };
    }
    return { token: stripped, error: "" };
  }

  function emptyProjectBoard(status, message) {
    return {
      status,
      message,
      projects: [],
      items: [],
      by_status: [],
      blocked_count: 0,
      draft_count: 0,
    };
  }

  function isInsufficientProjectScope(errors, errText) {
    const text = String(errText || "").toLowerCase();
    if (text.includes("read:project") || text.includes("insufficient_scopes")) return true;
    for (const err of errors || []) {
      if (!err || typeof err !== "object") continue;
      if (String(err.type || "").toUpperCase() === "INSUFFICIENT_SCOPES") return true;
      if (String(err.message || "").toLowerCase().includes("read:project")) return true;
    }
    return false;
  }

  function resolveAuthor(authorObj, aliases, ignoreSet, botSet) {
    if (!authorObj || typeof authorObj !== "object") {
      return { login: "unknown", ignored: false, isBot: false };
    }
    const userLogin = authorObj.user && typeof authorObj.user === "object" ? authorObj.user.login : null;
    const raw = String(userLogin || authorObj.name || authorObj.login || "unknown").trim() || "unknown";
    const mapped = aliases[raw.toLowerCase()] || raw;
    const lower = mapped.toLowerCase();
    const rawLower = raw.toLowerCase();
    return {
      login: mapped,
      ignored: ignoreSet.has(lower) || ignoreSet.has(rawLower),
      isBot: botSet.has(lower) || botSet.has(rawLower) || lower.endsWith("[bot]"),
    };
  }

  function resolveLoginStr(login, aliases, ignoreSet, botSet) {
    const raw = String(login || "unknown").trim() || "unknown";
    const mapped = aliases[raw.toLowerCase()] || raw;
    const lower = mapped.toLowerCase();
    const rawLower = raw.toLowerCase();
    return {
      login: mapped,
      ignored: ignoreSet.has(lower) || ignoreSet.has(rawLower),
      isBot: botSet.has(lower) || botSet.has(rawLower) || lower.endsWith("[bot]"),
    };
  }

  function collapseBranches(branches, pattern) {
    const groups = new Map();
    const out = [];
    for (const br of branches) {
      const m = pattern ? pattern.exec(br.name) : null;
      if (!m) {
        out.push(Object.assign({}, br, { series: null, collapsed_count: 0, collapsed_names: [] }));
        continue;
      }
      const stem = m[1];
      const key = `${br.repo}\0${br.author}\0${stem}`;
      if (!groups.has(key)) groups.set(key, { stem, items: [] });
      groups.get(key).items.push(br);
    }
    for (const { stem, items } of groups.values()) {
      items.sort((a, b) => (b.committed_ts || 0) - (a.committed_ts || 0));
      const newest = Object.assign({}, items[0]);
      const others = items.slice(1);
      newest.series = others.length ? stem : null;
      newest.collapsed_count = others.length;
      newest.collapsed_names = others.map((o) => o.name);
      out.push(newest);
    }
    out.sort((a, b) => (b.committed_ts || 0) - (a.committed_ts || 0));
    return out;
  }

  // ---------- GitHub GraphQL Transport ----------

  async function graphqlFetch(token, query, variables, fetchImpl) {
    const fn = fetchImpl || global.fetch;
    if (typeof fn !== "function") {
      throw new Error("当前环境不支持 fetch()");
    }
    const san = sanitizeToken(token);
    if (!san.token) {
      const err = new Error(san.error);
      err.code = "INVALID_TOKEN";
      throw err;
    }
    let resp;
    try {
      resp = await fn(GRAPHQL_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${san.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables: variables || {} }),
      });
    } catch (e) {
      const emsg = String((e && e.message) || e);
      if (/header|ISO-8859-1/i.test(emsg)) {
        const err = new Error("Token 含有非法字符，请检查是否误复制了多余文本或换行。");
        err.code = "INVALID_TOKEN";
        throw err;
      }
      const err = new Error(`网络请求失败（请检查网络连接或浏览器插件是否拦截 api.github.com）：${emsg}`);
      err.code = "NETWORK_ERROR";
      throw err;
    }

    const remHdr = resp.headers && resp.headers.get ? resp.headers.get("X-RateLimit-Remaining") : null;
    const limHdr = resp.headers && resp.headers.get ? resp.headers.get("X-RateLimit-Limit") : null;
    const headerLimit = {
      remaining: remHdr !== null && remHdr !== "" ? Number(remHdr) : NaN,
      limit: limHdr !== null && limHdr !== "" ? Number(limHdr) : NaN,
      scopes: resp.headers && resp.headers.get ? resp.headers.get("X-OAuth-Scopes") || "" : "",
    };

    if (resp.status === 401) {
      const err = new Error("Token 无效或已过期（HTTP 401）。如使用 gh auth token 临时令牌，请重新获取或改用 Classic PAT。");
      err.code = "INVALID_TOKEN";
      throw err;
    }
    if (resp.status === 403) {
      const txt = await resp.text().catch(() => "");
      let detail = "";
      if (headerLimit.remaining === 0) {
        detail = "GraphQL 请求限额已用尽，请等待重置后再试。";
      } else if (/saml|sso/i.test(txt)) {
        detail = "该 Token 尚未对组织完成 SAML SSO 授权，请在 GitHub Token 设置页点击 Configure SSO 授权。";
      } else if (/resource not accessible|personal access token/i.test(txt)) {
        detail = "Token 权限不足（如使用 Fine-grained PAT，需将 Resource owner 设为目标组织并授予 Contents / Pull requests / Issues 只读权限，或改用 Classic PAT）。";
      } else {
        detail = txt.slice(0, 180) || "可能触发速率限制或 Token 权限不足";
      }
      const err = new Error(`GitHub 拒绝访问（HTTP 403）：${detail}`);
      err.code = "FORBIDDEN";
      throw err;
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      const err = new Error(`GitHub GraphQL 请求失败（HTTP ${resp.status}）：${txt.slice(0, 180)}`);
      err.code = "HTTP_ERROR";
      throw err;
    }

    let json;
    try {
      json = await resp.json();
    } catch (_) {
      const err = new Error("GitHub API 返回非 JSON 响应（请检查代理或网络是否拦截 api.github.com）。");
      err.code = "INVALID_RESPONSE";
      throw err;
    }
    let rateLimit = null;
    if (json && json.data && json.data.rateLimit) {
      rateLimit = Object.assign({}, json.data.rateLimit);
    } else if (!Number.isNaN(headerLimit.remaining) && !Number.isNaN(headerLimit.limit)) {
      rateLimit = { remaining: headerLimit.remaining, limit: headerLimit.limit };
    }
    if (rateLimit && headerLimit.scopes) {
      rateLimit.scopes = headerLimit.scopes;
    }
    return { data: json, rateLimit, headers: headerLimit };
  }

  // ---------- Projects v2 Normalization ----------

  function normalizeProjectBoard(rawProjects, cfg, aliases, ignoreSet, botSet) {
    const org = cfg.org || "curryGPU";
    const pcfg = Object.assign({}, DEFAULT_CONFIG.projects, cfg.projects || {});
    const includeClosed = Boolean(pcfg.include_closed);
    const allowNumbers = new Set((pcfg.numbers || []).map((n) => Number(n)));
    const statusNames = new Set((pcfg.status_field_names || ["Status", "状态"]).map((x) => String(x).toLowerCase()));
    const priorityNames = new Set((pcfg.priority_field_names || ["Priority", "优先级"]).map((x) => String(x).toLowerCase()));
    const blockedKws = (pcfg.blocked_keywords || []).map((x) => String(x).toLowerCase()).filter(Boolean);
    const doneKws = (pcfg.done_keywords || []).map((x) => String(x).toLowerCase()).filter(Boolean);

    const selected = (rawProjects || []).filter((proj) => {
      if (!proj || typeof proj !== "object") return false;
      if (!includeClosed && proj.closed) return false;
      if (allowNumbers.size && !allowNumbers.has(Number(proj.number))) return false;
      return true;
    });

    if (!selected.length) {
      return emptyProjectBoard("empty", `${org} 组织下暂无开放的 GitHub Project`);
    }

    const projectsMeta = [];
    const itemsOut = [];
    const statusCounts = new Map();
    let blockedCount = 0;
    let draftCount = 0;

    for (const proj of selected) {
      const pNum = Number(proj.number || 0);
      const pTitle = String(proj.title || `Project #${pNum}`).trim();
      const pUrl = String(proj.url || `https://github.com/orgs/${org}/projects/${pNum}`);
      const conn = proj.items || {};
      const nodes = conn.nodes || [];
      let keptInProj = 0;

      for (const node of nodes) {
        if (!node || typeof node !== "object" || node.isArchived) continue;
        const content = node.content;
        if (!content || typeof content !== "object") continue;
        const ctype = String(content.__typename || "");
        let kind = "";
        if (ctype === "Issue") kind = "issue";
        else if (ctype === "PullRequest") kind = "pr";
        else if (ctype === "DraftIssue") kind = "draft";
        else continue;

        let statusVal = null;
        let priorityVal = null;
        let iterationVal = null;
        const extraFields = {};

        for (const fv of (node.fieldValues && node.fieldValues.nodes) || []) {
          if (!fv || typeof fv !== "object") continue;
          const fobj = fv.field;
          const fname = fobj && typeof fobj === "object" ? String(fobj.name || "").trim() : "";
          if (!fname) continue;
          const ftype = String(fv.__typename || "");
          let val = null;
          if (ftype === "ProjectV2ItemFieldSingleSelectValue") val = fv.name;
          else if (ftype === "ProjectV2ItemFieldTextValue") val = fv.text;
          else if (ftype === "ProjectV2ItemFieldIterationValue") {
            if (fv.title && iterationVal === null) {
              iterationVal = String(fv.title).trim();
              continue;
            }
          } else if (ftype === "ProjectV2ItemFieldDateValue") val = fv.date;
          else if (ftype === "ProjectV2ItemFieldNumberValue") {
            val = fv.number !== null && fv.number !== undefined ? String(fv.number) : null;
          }
          if (val === null || val === undefined || String(val).trim() === "") continue;
          const valS = String(val).trim();
          const fnameL = fname.toLowerCase();
          if (statusNames.has(fnameL) && statusVal === null) statusVal = valS;
          else if (priorityNames.has(fnameL) && priorityVal === null) priorityVal = valS;
          else if (fnameL !== "title") extraFields[fname] = valS;
        }

        if (!statusVal) statusVal = "未分组";

        const repoName =
          content.repository && typeof content.repository === "object"
            ? String(content.repository.name || "").trim()
            : "";
        const number = content.number !== null && content.number !== undefined ? Number(content.number) : null;
        const title = String(content.title || "").trim() || "(无标题)";
        const url = String(content.url || pUrl);
        const cState = String(content.state || (kind === "draft" ? "DRAFT" : "OPEN")).toUpperCase();
        const isDraftPr = kind === "pr" ? Boolean(content.isDraft) : false;

        const assignees = [];
        for (const an of (content.assignees && content.assignees.nodes) || []) {
          if (an && an.login) {
            const r = resolveLoginStr(an.login, aliases, ignoreSet, botSet);
            if (!r.ignored) assignees.push(r.login);
          }
        }
        const labels = ((content.labels && content.labels.nodes) || [])
          .filter((l) => l && l.name)
          .map((l) => String(l.name));

        const updatedAt = content.updatedAt || node.updatedAt || proj.updatedAt;
        const updatedTs = parseTs(updatedAt) || 0;
        const statusL = statusVal.toLowerCase();
        const labelsL = labels.map((l) => l.toLowerCase());
        const isBlocked =
          blockedKws.some((kw) => statusL.includes(kw)) ||
          blockedKws.some((kw) => labelsL.some((lbl) => lbl.includes(kw)));
        const isDone =
          doneKws.some((kw) => statusL === kw || statusL.includes(kw)) ||
          cState === "CLOSED" ||
          cState === "MERGED";

        if (kind === "draft") draftCount += 1;
        if (isBlocked && !isDone) blockedCount += 1;
        statusCounts.set(statusVal, (statusCounts.get(statusVal) || 0) + 1);
        keptInProj += 1;

        itemsOut.push({
          id: String(node.id || `${pNum}:${kind}:${repoName}:${number}:${title}`),
          project_number: pNum,
          project_title: pTitle,
          project_url: pUrl,
          kind,
          is_draft_pr: isDraftPr,
          repo: repoName,
          number,
          title,
          url,
          state: cState,
          status: statusVal,
          priority: priorityVal,
          iteration: iterationVal,
          assignees,
          labels,
          fields: extraFields,
          is_blocked: isBlocked,
          is_done: isDone,
          updated_at: updatedAt,
          updated_ts: updatedTs,
        });
      }

      projectsMeta.push({
        number: pNum,
        title: pTitle,
        url: pUrl,
        closed: Boolean(proj.closed),
        description: String(proj.shortDescription || "").trim(),
        item_count: keptInProj,
        total_count: Number(conn.totalCount || keptInProj),
        updated_at: proj.updatedAt,
      });
    }

    itemsOut.sort((a, b) => {
      if (a.is_done !== b.is_done) return a.is_done ? 1 : -1;
      if (a.is_blocked !== b.is_blocked) return a.is_blocked ? -1 : 1;
      const pa = String(a.priority || "ZZZ");
      const pb = String(b.priority || "ZZZ");
      if (pa !== pb) return pa.localeCompare(pb);
      return (b.updated_ts || 0) - (a.updated_ts || 0);
    });

    const byStatus = [...statusCounts.entries()]
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));

    return {
      status: "ok",
      message: "",
      projects: projectsMeta,
      items: itemsOut,
      by_status: byStatus,
      blocked_count: blockedCount,
      draft_count: draftCount,
    };
  }

  // ---------- Shared Tasks DAG & GitHub Contents API Write ----------

  const TASK_ID_RE = /^T-(\d{3,})$/;
  const REF_PR_RE = /^(pr|issue):([^#:]+)#(\d+)$/i;
  const REF_TRAIN_RE = /^train:([^:]+):(.+)$/i;

  function utf8ToBase64(str) {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(String(str), "utf8").toString("base64");
    }
    const bytes = new TextEncoder().encode(String(str));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function parseTaskRefStr(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    const m1 = REF_PR_RE.exec(s);
    if (m1) return { kind: m1[1].toLowerCase(), repo: m1[2].trim(), number: Number(m1[3]) };
    const m2 = REF_TRAIN_RE.exec(s);
    if (m2) {
      let br = m2[2].trim();
      if (!br.startsWith("train/")) br = "train/" + br;
      return { kind: "train", repo: m2[1].trim(), branch: br };
    }
    return null;
  }

  function detectTaskCycles(taskMap) {
    const color = new Map();
    const stack = [];
    const inCycle = new Set();
    function dfs(u) {
      color.set(u, 1);
      stack.push(u);
      const t = taskMap.get(u);
      for (const v of (t && t.blocked_by) || []) {
        if (!taskMap.has(v)) continue;
        const c = color.get(v) || 0;
        if (c === 1) {
          const idx = stack.indexOf(v);
          for (let i = idx; i < stack.length; i += 1) inCycle.add(stack[i]);
        } else if (c === 0) {
          dfs(v);
        }
      }
      stack.pop();
      color.set(u, 2);
    }
    for (const tid of [...taskMap.keys()].sort()) {
      if ((color.get(tid) || 0) === 0) dfs(tid);
    }
    return inCycle;
  }

  function nextTaskId(tasks) {
    let mx = 0;
    for (const t of tasks || []) {
      const m = TASK_ID_RE.exec(String(t.id || ""));
      if (m) mx = Math.max(mx, Number(m[1]));
    }
    return `T-${String(mx + 1).padStart(3, "0")}`;
  }

  function normalizeTaskBoard(rawEntries, cfg, prs, issues, trains, repos) {
    const tcfg = Object.assign({}, DEFAULT_CONFIG.tasks, (cfg && cfg.tasks) || {});
    if (tcfg.enabled === false) {
      return {
        status: "disabled",
        counts: { total: 0, ready: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0 },
        has_cycles: false,
        tasks: [],
      };
    }
    const taskMap = new Map();
    const shaMap = new Map();
    for (const ent of rawEntries || []) {
      if (!ent || typeof ent !== "object") continue;
      if (ent.type && ent.type !== "blob") continue;
      const name = String(ent.name || "");
      if (!name.endsWith(".json")) continue;
      const text = ent.object && typeof ent.object.text === "string" ? ent.object.text : "";
      if (!text) continue;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && parsed.id) {
          const tid = String(parsed.id).trim();
          taskMap.set(tid, parsed);
          if (ent.oid) shaMap.set(tid, String(ent.oid));
        }
      } catch (_) {}
    }

    if (!taskMap.size) {
      return {
        status: "empty",
        counts: { total: 0, ready: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0 },
        has_cycles: false,
        tasks: [],
      };
    }

    const cycles = detectTaskCycles(taskMap);
    const blocksMap = new Map();
    for (const tid of taskMap.keys()) blocksMap.set(tid, []);
    for (const [tid, t] of taskMap.entries()) {
      for (const b of t.blocked_by || []) {
        if (blocksMap.has(b) && !blocksMap.get(b).includes(tid)) blocksMap.get(b).push(tid);
      }
    }

    const prMap = new Map((prs || []).map((p) => [`${p.repo}\0${Number(p.number)}`, p]));
    const issMap = new Map((issues || []).map((i) => [`${i.repo}\0${Number(i.number)}`, i]));
    const trainMap = new Map();
    for (const tr of trains || []) {
      for (const e of tr.entries || []) {
        trainMap.set(`${e.repo}\0${e.branch}`, e);
        trainMap.set(`${e.repo}\0${tr.branch}`, e);
      }
    }
    const repoUrlMap = new Map((repos || []).map((r) => [r.name, r.url]));
    const idPat = /\b(T-\d{3,})\b/g;

    const counts = { total: 0, ready: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0 };
    const outTasks = [];

    for (const tid of [...taskMap.keys()].sort()) {
      const t = taskMap.get(tid);
      const blockers = (t.blocked_by || []).map(String);
      const unmet = blockers.filter((b) => {
        const bt = taskMap.get(b);
        return !bt || (bt.status !== "completed" && bt.status !== "cancelled");
      });
      const st = String(t.status || "pending");
      const eff = st === "pending" ? (unmet.length ? "blocked" : "ready") : st;
      counts.total += 1;
      if (Object.prototype.hasOwnProperty.call(counts, eff)) counts[eff] += 1;

      const resolvedRefs = [];
      const seenRefKeys = new Set();
      for (const ref of t.refs || []) {
        if (!ref || typeof ref !== "object") continue;
        const kind = String(ref.kind || "").toLowerCase();
        const repo = String(ref.repo || "");
        const rurl = repoUrlMap.get(repo) || "";
        if (kind === "pr" && ref.number !== undefined && ref.number !== null) {
          const num = Number(ref.number);
          const rk = `pr\0${repo}\0${num}`;
          seenRefKeys.add(rk);
          const live = prMap.get(`${repo}\0${num}`);
          resolvedRefs.push({
            kind: "pr",
            repo,
            number: num,
            label: `${repo}#${num}`,
            title: live ? live.title : "",
            url: live ? live.url : rurl ? `${rurl}/pull/${num}` : "",
            live_state: live ? (live.is_draft ? "draft" : "open") : "closed_or_merged",
          });
        } else if (kind === "issue" && ref.number !== undefined && ref.number !== null) {
          const num = Number(ref.number);
          const rk = `issue\0${repo}\0${num}`;
          seenRefKeys.add(rk);
          const live = issMap.get(`${repo}\0${num}`);
          resolvedRefs.push({
            kind: "issue",
            repo,
            number: num,
            label: `${repo}#${num}`,
            title: live ? live.title : "",
            url: live ? live.url : rurl ? `${rurl}/issues/${num}` : "",
            live_state: live ? "open" : "closed",
          });
        } else if (kind === "train" && ref.branch) {
          const br = String(ref.branch);
          const rk = `train\0${repo}\0${br}`;
          seenRefKeys.add(rk);
          const live = trainMap.get(`${repo}\0${br}`);
          resolvedRefs.push({
            kind: "train",
            repo,
            branch: br,
            label: `${repo}:${br}`,
            title: live ? live.headline || "" : "",
            url: live ? live.url || "" : rurl ? `${rurl}/tree/${quoteRef(br)}` : "",
            live_state: live ? "waiting" : "merged_or_gone",
          });
        }
      }

      for (const pr of prs || []) {
        const hay = `${pr.title || ""} ${pr.head_ref || ""}`;
        idPat.lastIndex = 0;
        let m;
        while ((m = idPat.exec(hay)) !== null) {
          if (m[1] === tid) {
            const rk = `pr\0${pr.repo}\0${Number(pr.number)}`;
            if (!seenRefKeys.has(rk)) {
              seenRefKeys.add(rk);
              resolvedRefs.push({
                kind: "pr",
                repo: pr.repo,
                number: Number(pr.number),
                label: `${pr.repo}#${pr.number}`,
                title: pr.title,
                url: pr.url,
                live_state: pr.is_draft ? "draft" : "open",
                auto_linked: true,
              });
            }
          }
        }
      }

      const updatedAt = t.updated_at || t.created_at || null;
      outTasks.push({
        id: tid,
        raw: t,
        sha: shaMap.get(tid) || "",
        subject: String(t.subject || "").trim(),
        description: String(t.description || "").trim(),
        status: st,
        effective_status: eff,
        owner: String(t.owner || "").trim(),
        priority: String(t.priority || "").trim(),
        repos: (t.repos || []).map(String),
        blocked_by: blockers,
        unmet_blockers: unmet,
        blocks: (blocksMap.get(tid) || []).slice().sort(),
        has_cycle: cycles.has(tid),
        refs: resolvedRefs,
        raw_refs: Array.isArray(t.refs) ? t.refs : [],
        notes: String(t.notes || "").trim(),
        created_by: String(t.created_by || "").trim(),
        created_at: t.created_at || null,
        updated_at: updatedAt,
        updated_ts: parseTs(updatedAt) || 0,
      });
    }

    const rank = { in_progress: 0, ready: 1, blocked: 2, completed: 3, cancelled: 4 };
    outTasks.sort((a, b) => (rank[a.effective_status] ?? 9) - (rank[b.effective_status] ?? 9) || String(a.priority || "ZZZ").localeCompare(String(b.priority || "ZZZ")) || a.id.localeCompare(b.id));
    return {
      status: "ok",
      counts,
      has_cycles: cycles.size > 0,
      tasks: outTasks,
    };
  }

  async function writeTaskFile({ token, org, repo, branch, dir, task, sha, message, fetchImpl }) {
    const fn = fetchImpl || global.fetch;
    if (typeof fn !== "function") throw new Error("当前环境不支持 fetch()");
    const san = sanitizeToken(token);
    if (!san.token) {
      const err = new Error(san.error);
      err.code = "INVALID_TOKEN";
      throw err;
    }
    const cleanDir = String(dir || "tasks").replace(/^\/+|\/+$/g, "");
    const path = `${cleanDir}/${task.id}.json`;
    const url = `https://api.github.com/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/contents/${path}`;
    const body = {
      message: message || `task(${task.id}): update ${task.subject}`,
      content: utf8ToBase64(JSON.stringify(task, null, 2) + "\n"),
      branch: branch || "main",
    };
    if (sha) body.sha = sha;
    const resp = await fn(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${san.token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (resp.status === 409 || resp.status === 422) {
      const err = new Error("任务已被其他成员更新，请刷新后重试。");
      err.code = "CONFLICT";
      throw err;
    }
    if (resp.status === 403 || resp.status === 404) {
      const err = new Error("当前 Token 没有写入私有配置仓的权限（需勾选 repo 并具备写权限）。");
      err.code = "READ_ONLY";
      throw err;
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`写入任务失败（HTTP ${resp.status}）：${txt.slice(0, 180)}`);
    }
    return resp.json();
  }

  // ---------- Aggregation Engine ----------

  function buildBoard(rawRepos, cfg, sourceUsed, nowTs, projectBoard, rawTaskEntries) {
    const pb = projectBoard || emptyProjectBoard("disabled", "未启用 GitHub Project 联动");
    const org = cfg.org || "curryGPU";
    const windowHours = Number(cfg.window_hours || 168);
    const hotspotHours = Number(cfg.hotspot_hours || 72);
    const quietDays = Number(cfg.quiet_days || 14);

    const windowCutoff = nowTs - windowHours * 3600;
    const hotspotCutoff = nowTs - hotspotHours * 3600;
    const quietCutoff = nowTs - quietDays * 86400;

    const aliases = Object.create(null);
    for (const [k, v] of Object.entries(cfg.aliases || {})) aliases[String(k).toLowerCase()] = String(v);
    const ignoreSet = new Set((cfg.ignore_authors || []).map((x) => String(x).toLowerCase()));
    const botSet = new Set((cfg.bot_authors || []).map((x) => String(x).toLowerCase()));
    const sharedSet = new Set(cfg.shared_repos || []);
    const ignorePrefixes = (cfg.ignore_branch_prefixes || []).map(String);

    let collapseRe = null;
    if (cfg.collapse_branch_regex) {
      try {
        collapseRe = new RegExp(cfg.collapse_branch_regex);
      } catch (_) {
        collapseRe = null;
      }
    }

    const tracksCfg = Array.isArray(cfg.tracks) ? cfg.tracks : [];
    const repoToTrack = new Map();
    const trackNames = new Map();
    const trackOrder = new Map();
    tracksCfg.forEach((t, idx) => {
      const tid = String(t.id || `track-${idx}`);
      const tname = String(t.name || tid);
      trackNames.set(tid, tname);
      trackOrder.set(tid, idx);
      for (const rn of t.repos || []) repoToTrack.set(String(rn), [tid, tname]);
    });
    if (!trackNames.has("other")) {
      trackNames.set("other", tracksCfg.length ? "其他仓库" : "全部仓库");
      trackOrder.set("other", tracksCfg.length);
    }

    const allPrs = [];
    const allRawBranches = [];
    const trainGroups = new Map();
    const allIssues = [];
    const repoSummaries = [];
    const repoMainByAuthor = new Map();
    const personData = new Map();

    function ensurePerson(login) {
      if (!personData.has(login)) {
        personData.set(login, {
          login,
          last_active_ts: 0,
          tracks: new Set(),
          repos: new Set(),
          commits_7d: 0,
          prs: [],
          trains: [],
          branches_raw: [],
          assigned_issues: [],
        });
      }
      return personData.get(login);
    }

    for (const repo of rawRepos || []) {
      if (!repo || repo.isArchived) continue;
      const rname = String(repo.name || "");
      if (!rname) continue;
      const rurl = repo.url || `https://github.com/${org}/${rname}`;
      const [tid, tname] = repoToTrack.get(rname) || ["other", trackNames.get("other")];
      const isShared = sharedSet.has(rname);
      const pushedAt = repo.pushedAt || null;
      const pushedTs = parseTs(pushedAt);

      const dbr = repo.defaultBranchRef || null;
      const defaultBranch = (dbr && dbr.name) || "main";
      const target = dbr && dbr.target ? dbr.target : null;
      const defaultOid = target && target.oid ? String(target.oid) : null;

      let latestCommit = null;
      if (target && target.oid) {
        const lcAuth = resolveAuthor(target.author, aliases, ignoreSet, botSet);
        latestCommit = {
          sha: String(target.oid).slice(0, 9),
          headline: String(target.messageHeadline || "").trim(),
          author: lcAuth.login,
          is_bot: lcAuth.isBot,
          committed_at: target.committedDate || null,
          committed_ts: parseTs(target.committedDate),
          url: `${rurl}/commit/${target.oid}`,
        };
      }

      const rel = repo.latestRelease || null;
      let latestRelease = null;
      if (rel && rel.tagName) {
        latestRelease = {
          tag: String(rel.tagName),
          name: String(rel.name || rel.tagName),
          published_at: rel.publishedAt || null,
          published_ts: parseTs(rel.publishedAt),
          url: rel.url || `${rurl}/releases/tag/${quoteRef(rel.tagName)}`,
        };
      }

      // History on default branch
      const hist = (target && target.history) || {};
      const histNodes = hist.nodes || [];
      const commits7d = Number(hist.totalCount || histNodes.length);
      const authors72h = new Set();
      const authors7d = new Set();
      const mainMap = new Map();
      repoMainByAuthor.set(rname, mainMap);

      for (const c of histNodes) {
        if (!c || typeof c !== "object") continue;
        const cts = parseTs(c.committedDate);
        if (cts !== null && cts < windowCutoff) continue;
        const auth = resolveAuthor(c.author, aliases, ignoreSet, botSet);
        if (auth.ignored || auth.isBot) continue;

        authors7d.add(auth.login);
        if (cts === null || cts >= hotspotCutoff) authors72h.add(auth.login);

        const p = ensurePerson(auth.login);
        p.commits_7d += 1;
        p.repos.add(rname);
        p.tracks.add(tid);
        if (cts && cts > p.last_active_ts) p.last_active_ts = cts;

        if (!mainMap.has(auth.login)) {
          const recentRel =
            latestRelease && latestRelease.published_ts && latestRelease.published_ts >= windowCutoff
              ? latestRelease
              : null;
          mainMap.set(auth.login, {
            repo: rname,
            repo_url: rurl,
            track: tid,
            commits_7d: 0,
            latest_headline: String(c.messageHeadline || "").trim(),
            latest_sha: String(c.oid || "").slice(0, 9),
            latest_url: c.oid ? `${rurl}/commit/${c.oid}` : rurl,
            latest_at: c.committedDate || null,
            latest_ts: cts || 0,
            latest_release_tag: recentRel ? recentRel.tag : null,
            latest_release_url: recentRel ? recentRel.url : null,
          });
        }
        const rm = mainMap.get(auth.login);
        rm.commits_7d += 1;
        if (cts && cts > rm.latest_ts) {
          rm.latest_ts = cts;
          rm.latest_at = c.committedDate || null;
          rm.latest_headline = String(c.messageHeadline || "").trim();
          rm.latest_sha = String(c.oid || "").slice(0, 9);
          rm.latest_url = c.oid ? `${rurl}/commit/${c.oid}` : rurl;
        }
      }

      // Open PRs
      const prConn = repo.openPRs || {};
      const prNodes = prConn.nodes || [];
      const openPrTotal = Number(prConn.totalCount || prNodes.length);
      const openPrHeads = new Set();
      const repoPrs = [];

      for (const pr of prNodes) {
        if (!pr || typeof pr !== "object") continue;
        const headRef = String(pr.headRefName || "");
        if (headRef) openPrHeads.add(headRef);
        const auth = resolveLoginStr(pr.author && pr.author.login, aliases, ignoreSet, botSet);
        if (auth.ignored) continue;

        let ciState = null;
        const cNodes = (pr.commits && pr.commits.nodes) || [];
        if (cNodes[0] && cNodes[0].commit && cNodes[0].commit.statusCheckRollup) {
          ciState = cNodes[0].commit.statusCheckRollup.state || null;
        }
        const labels = ((pr.labels && pr.labels.nodes) || [])
          .filter((l) => l && l.name)
          .map((l) => String(l.name));
        const uts = parseTs(pr.updatedAt) || 0;
        const prItem = {
          repo: rname,
          repo_url: rurl,
          track: tid,
          track_name: tname,
          number: Number(pr.number || 0),
          title: String(pr.title || "").trim(),
          url: pr.url || `${rurl}/pull/${pr.number}`,
          author: auth.login,
          is_draft: Boolean(pr.isDraft),
          head_ref: headRef,
          base_ref: String(pr.baseRefName || defaultBranch),
          additions: Number(pr.additions || 0),
          deletions: Number(pr.deletions || 0),
          reviewers: (pr.reviewRequests?.nodes || []).map(r => r?.requestedReviewer?.login).filter(Boolean),
          review_decision: pr.reviewDecision || null,
          ci_state: ciState,
          labels,
          created_at: pr.createdAt || null,
          updated_at: pr.updatedAt || null,
          updated_ts: uts,
        };
        allPrs.push(prItem);
        repoPrs.push(prItem);
        if (!auth.isBot) {
          authors72h.add(auth.login);
          authors7d.add(auth.login);
          const p = ensurePerson(auth.login);
          p.prs.push(prItem);
          p.repos.add(rname);
          p.tracks.add(tid);
          if (uts > p.last_active_ts) p.last_active_ts = uts;
        }
      }

      // Waiting merge train refs
      const trainNodes = (repo.trainRefs && repo.trainRefs.nodes) || [];
      let trainCount = 0;
      const repoTrainEntries = [];
      for (const tr of trainNodes) {
        if (!tr || typeof tr !== "object") continue;
        const suffix = String(tr.name || "").trim();
        if (!suffix) continue;
        const tgt = tr.target || {};
        const oid = String(tgt.oid || "");
        const cdate = tgt.committedDate || null;
        const cts = parseTs(cdate) || 0;
        const headline = String(tgt.messageHeadline || "").trim();
        const auth = resolveAuthor(tgt.author, aliases, ignoreSet, botSet);
        if (auth.ignored) continue;

        const branchFull = `train/${suffix}`;
        const entry = {
          repo: rname,
          repo_url: rurl,
          track: tid,
          branch: branchFull,
          sha: oid.slice(0, 9),
          url: `${rurl}/tree/${quoteRef(branchFull)}`,
          commit_url: oid ? `${rurl}/commit/${oid}` : rurl,
          committed_at: cdate,
          committed_ts: cts,
          headline,
          author: auth.login,
          is_bot: auth.isBot,
        };
        if (!trainGroups.has(suffix)) trainGroups.set(suffix, []);
        trainGroups.get(suffix).push(entry);
        repoTrainEntries.push(entry);
        trainCount += 1;
        if (!auth.isBot) {
          authors72h.add(auth.login);
          authors7d.add(auth.login);
        }
      }

      // Recent non-default, non-train, non-PR branches
      const refsConn = repo.recentRefs || {};
      const refNodes = refsConn.nodes || [];
      const totalBranchCount = Number(refsConn.totalCount || refNodes.length);
      const repoRawBranches = [];
      for (const ref of refNodes) {
        if (!ref || typeof ref !== "object") continue;
        const bname = String(ref.name || "").trim();
        if (!bname || bname === defaultBranch || bname.startsWith("train/")) continue;
        if (ignorePrefixes.some((pfx) => bname.startsWith(pfx))) continue;
        if (openPrHeads.has(bname)) continue;
        const tgt = ref.target || {};
        const oid = String(tgt.oid || "");
        if (defaultOid && oid === defaultOid) continue;
        const cdate = tgt.committedDate || null;
        const cts = parseTs(cdate);
        if (cts === null || cts < windowCutoff) continue;
        const auth = resolveAuthor(tgt.author, aliases, ignoreSet, botSet);
        if (auth.ignored) continue;

        const brItem = {
          repo: rname,
          repo_url: rurl,
          track: tid,
          track_name: tname,
          name: bname,
          url: `${rurl}/tree/${quoteRef(bname)}`,
          sha: oid.slice(0, 9),
          headline: String(tgt.messageHeadline || "").trim(),
          author: auth.login,
          is_bot: auth.isBot,
          committed_at: cdate,
          committed_ts: cts,
        };
        allRawBranches.push(brItem);
        repoRawBranches.push(brItem);
        if (!auth.isBot) {
          authors7d.add(auth.login);
          if (cts >= hotspotCutoff) authors72h.add(auth.login);
          const p = ensurePerson(auth.login);
          p.branches_raw.push(brItem);
          p.repos.add(rname);
          p.tracks.add(tid);
          if (cts > p.last_active_ts) p.last_active_ts = cts;
        }
      }

      // Open issues
      const issConn = repo.openIssues || {};
      const issNodes = issConn.nodes || [];
      const openIssueTotal = Number(issConn.totalCount || issNodes.length);
      let assignedIssueCount = 0;

      for (const iss of issNodes) {
        if (!iss || typeof iss !== "object") continue;
        const auth = resolveLoginStr(iss.author && iss.author.login, aliases, ignoreSet, botSet);
        const assignees = [];
        for (const an of (iss.assignees && iss.assignees.nodes) || []) {
          if (an && an.login) {
            const ar = resolveLoginStr(an.login, aliases, ignoreSet, botSet);
            if (!ar.ignored) assignees.push(ar.login);
          }
        }
        if (assignees.length) assignedIssueCount += 1;
        const labels = ((iss.labels && iss.labels.nodes) || [])
          .filter((l) => l && l.name)
          .map((l) => String(l.name));
        const uts = parseTs(iss.updatedAt) || 0;
        const issItem = {
          repo: rname,
          repo_url: rurl,
          track: tid,
          track_name: tname,
          number: Number(iss.number || 0),
          title: String(iss.title || "").trim(),
          url: iss.url || `${rurl}/issues/${iss.number}`,
          author: auth.login,
          assignees,
          labels,
          comments: Number((iss.comments && iss.comments.totalCount) || 0),
          created_at: iss.createdAt || null,
          updated_at: iss.updatedAt || null,
          updated_ts: uts,
        };
        allIssues.push(issItem);
        for (const aLogin of assignees) {
          const p = ensurePerson(aLogin);
          p.assigned_issues.push(issItem);
          p.repos.add(rname);
          p.tracks.add(tid);
          if (uts > p.last_active_ts) p.last_active_ts = uts;
        }
      }

      const repoCollapsedBranches = collapseBranches(repoRawBranches, collapseRe);
      const isQuiet = (pushedTs === null || pushedTs < quietCutoff) && openPrTotal === 0 && trainCount === 0;

      repoSummaries.push({
        name: rname,
        description: String(repo.description || "").trim(),
        url: rurl,
        is_private: Boolean(repo.isPrivate),
        track: tid,
        track_name: tname,
        is_shared: isShared,
        pushed_at: pushedAt,
        pushed_ts: pushedTs || 0,
        default_branch: defaultBranch,
        commits_7d: commits7d,
        open_pr_count: openPrTotal,
        train_count: trainCount,
        active_branch_count: repoCollapsedBranches.length,
        raw_active_branch_count: repoRawBranches.length,
        total_branch_count: totalBranchCount,
        open_issue_count: openIssueTotal,
        assigned_issue_count: assignedIssueCount,
        authors_72h: [...authors72h].sort(),
        authors_7d: [...authors7d].sort(),
        latest_commit: latestCommit,
        latest_release: latestRelease,
        is_quiet: isQuiet,
        _prs: repoPrs,
        _trains: repoTrainEntries,
        _branches: repoCollapsedBranches,
      });
    }

    // Cross-repo trains
    const trains = [];
    for (const [suffix, entries] of trainGroups.entries()) {
      entries.sort((a, b) => (b.committed_ts || 0) - (a.committed_ts || 0));
      const newest = entries[0];
      const humanEntries = entries.filter((e) => !e.is_bot);
      const lead = humanEntries[0] || newest;
      const reposInTrain = [...new Set(entries.map((e) => e.repo))].sort();
      const tracksInTrain = [...new Set(entries.map((e) => e.track))].sort(
        (a, b) => (trackOrder.get(a) ?? 999) - (trackOrder.get(b) ?? 999)
      );
      const trainItem = {
        branch: `train/${suffix}`,
        suffix,
        repos: reposInTrain,
        tracks: tracksInTrain,
        cross_repo: reposInTrain.length > 1,
        author: lead.author,
        is_bot: Boolean(lead.is_bot),
        updated_at: newest.committed_at,
        updated_ts: newest.committed_ts || 0,
        headline: newest.headline || "",
        url: newest.url || "",
        entries: entries.map((e) => ({
          repo: e.repo,
          repo_url: e.repo_url,
          sha: e.sha,
          url: e.url,
          commit_url: e.commit_url,
          committed_at: e.committed_at,
          committed_ts: e.committed_ts,
          headline: e.headline,
          author: e.author,
        })),
      };
      trains.push(trainItem);
      if (!lead.is_bot) {
        const p = ensurePerson(lead.author);
        p.trains.push(trainItem);
        for (const rn of reposInTrain) p.repos.add(rn);
        for (const tid of tracksInTrain) p.tracks.add(tid);
        if (trainItem.updated_ts > p.last_active_ts) p.last_active_ts = trainItem.updated_ts;
      }
    }

    trains.sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
    allPrs.sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
    const activeBranches = collapseBranches(allRawBranches, collapseRe);

    // Hotspots
    const hotspots = [];
    for (const rs of repoSummaries) {
      const pMap = new Map();
      const addPart = (login, item) => {
        if (!login) return;
        if (!pMap.has(login)) pMap.set(login, []);
        pMap.get(login).push(item);
      };

      for (const pr of rs._prs) {
        if (botSet.has(pr.author.toLowerCase())) continue;
        addPart(pr.author, {
          kind: pr.is_draft ? "draft" : "pr",
          label: `PR #${pr.number}`,
          title: pr.title,
          url: pr.url,
          at: pr.updated_at,
          ts: pr.updated_ts,
        });
      }
      for (const tr of rs._trains) {
        if (tr.is_bot) continue;
        addPart(tr.author, {
          kind: "train",
          label: tr.branch,
          title: tr.headline,
          url: tr.url,
          at: tr.committed_at,
          ts: tr.committed_ts,
        });
      }
      for (const br of rs._branches) {
        if (br.is_bot || (br.committed_ts || 0) < hotspotCutoff) continue;
        addPart(br.author, {
          kind: "branch",
          label: br.collapsed_count ? `${br.name} (+${br.collapsed_count})` : br.name,
          title: br.headline,
          url: br.url,
          at: br.committed_at,
          ts: br.committed_ts,
        });
      }
      const mainMap = repoMainByAuthor.get(rs.name);
      if (mainMap) {
        for (const [author, rm] of mainMap.entries()) {
          if ((rm.latest_ts || 0) < hotspotCutoff) continue;
          addPart(author, {
            kind: "main",
            label: `main (${rm.commits_7d} 提交)`,
            title: rm.latest_headline,
            url: rm.latest_url,
            at: rm.latest_at,
            ts: rm.latest_ts,
          });
        }
      }

      const authorCount = pMap.size;
      const queueCount = rs.open_pr_count + rs.train_count;
      if (authorCount < 2 && !(rs.is_shared && queueCount >= 2)) continue;

      const participants = [];
      let latestTs = 0;
      for (const [login, items] of pMap.entries()) {
        items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        if (items[0] && (items[0].ts || 0) > latestTs) latestTs = items[0].ts;
        participants.push({
          login,
          latest_ts: items[0] ? items[0].ts || 0 : 0,
          total_items: items.length,
          items: items.slice(0, 4),
        });
      }
      participants.sort((a, b) => b.latest_ts - a.latest_ts);

      const reasons = [];
      if (authorCount >= 2) reasons.push(`${hotspotHours}h 内 ${authorCount} 人并行改动`);
      if (rs.open_pr_count) reasons.push(`${rs.open_pr_count} 个待合 PR`);
      if (rs.train_count) reasons.push(`${rs.train_count} 条列车等待`);
      if (rs.is_shared && authorCount < 2) reasons.push("公共契约仓队列堆积");

      hotspots.push({
        repo: rs.name,
        track: rs.track,
        track_name: rs.track_name,
        is_shared: rs.is_shared,
        url: rs.url,
        author_count: authorCount,
        open_pr_count: rs.open_pr_count,
        train_count: rs.train_count,
        active_branch_count: rs.active_branch_count,
        latest_at: latestTs ? isoUtc(latestTs) : rs.pushed_at,
        latest_ts: latestTs,
        reason: reasons.join(" · "),
        participants,
      });
    }

    hotspots.sort(
      (a, b) =>
        b.author_count - a.author_count ||
        b.open_pr_count + b.train_count - (a.open_pr_count + a.train_count) ||
        (b.latest_ts || 0) - (a.latest_ts || 0)
    );

    // Cross-enrich PRs & Issues from Projects v2
    const projLookup = new Map();
    for (const pit of pb.items || []) {
      if ((pit.kind === "issue" || pit.kind === "pr") && pit.repo && pit.number !== null) {
        const key = `${pit.kind}\0${pit.repo}\0${Number(pit.number)}`;
        if (!projLookup.has(key)) projLookup.set(key, pit);
      }
    }
    const attachProj = (item, kind) => {
      const pit = projLookup.get(`${kind}\0${item.repo}\0${Number(item.number)}`);
      if (!pit) return;
      item.project_status = pit.status;
      item.project_priority = pit.priority;
      item.project_iteration = pit.iteration;
      item.project_title = pit.project_title;
      item.project_url = pit.project_url;
      item.project_blocked = Boolean(pit.is_blocked && !pit.is_done);
    };
    for (const pr of allPrs) attachProj(pr, "pr");
    for (const iss of allIssues) attachProj(iss, "issue");

    // People
    const people = [];
    for (const [login, pd] of personData.entries()) {
      if (ignoreSet.has(login.toLowerCase()) || botSet.has(login.toLowerCase())) continue;
      const prs = pd.prs.slice().sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
      const pTrains = pd.trains.slice().sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
      const branches = collapseBranches(pd.branches_raw, collapseRe);
      const assigned = pd.assigned_issues.slice().sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
      const hasNonMain = Boolean(prs.length || pTrains.length || branches.length);

      const recentMain = [];
      for (const [, mainMap] of repoMainByAuthor.entries()) {
        const rm = mainMap.get(login);
        if (!rm) continue;
        if (hasNonMain && (rm.latest_ts || 0) < hotspotCutoff) continue;
        recentMain.push(rm);
      }
      recentMain.sort((a, b) => (b.latest_ts || 0) - (a.latest_ts || 0));
      if (!prs.length && !pTrains.length && !branches.length && !assigned.length && !recentMain.length) continue;

      people.push({
        login,
        last_active_at: pd.last_active_ts ? isoUtc(pd.last_active_ts) : null,
        last_active_ts: pd.last_active_ts,
        tracks: [...pd.tracks].sort((a, b) => (trackOrder.get(a) ?? 999) - (trackOrder.get(b) ?? 999)),
        repos: [...pd.repos].sort(),
        commits_7d: pd.commits_7d,
        counts: {
          prs: prs.length,
          trains: pTrains.length,
          branches: branches.length,
          assigned_issues: assigned.length,
          main_repos: recentMain.length,
        },
        prs,
        trains: pTrains,
        branches,
        assigned_issues: assigned,
        recent_main: recentMain,
      });
    }
    people.sort((a, b) => (b.last_active_ts || 0) - (a.last_active_ts || 0));

    // Issues summary
    allIssues.sort((a, b) => {
      const aa = a.assignees.length ? 0 : 1;
      const bb = b.assignees.length ? 0 : 1;
      return aa - bb || (b.updated_ts || 0) - (a.updated_ts || 0);
    });
    const issRepoCounts = new Map();
    for (const iss of allIssues) {
      if (!issRepoCounts.has(iss.repo)) issRepoCounts.set(iss.repo, { repo: iss.repo, total: 0, assigned: 0 });
      const entry = issRepoCounts.get(iss.repo);
      entry.total += 1;
      if (iss.assignees.length) entry.assigned += 1;
    }
    const issuesByRepo = [...issRepoCounts.values()].sort((a, b) => b.total - a.total || a.repo.localeCompare(b.repo));
    const issuesAssigned = allIssues.filter((i) => i.assignees.length > 0).length;

    const reposOut = repoSummaries
      .map((rs) => {
        const clean = Object.assign({}, rs);
        delete clean._prs;
        delete clean._trains;
        delete clean._branches;
        return clean;
      })
      .sort((a, b) => {
        const qa = a.is_quiet ? 1 : 0;
        const qb = b.is_quiet ? 1 : 0;
        return qa - qb || (b.pushed_ts || 0) - (a.pushed_ts || 0);
      });

    const trackCounts = new Map();
    for (const r of reposOut) trackCounts.set(r.track, (trackCounts.get(r.track) || 0) + 1);
    const tracksOut = [];
    for (const t of tracksCfg) {
      const tid = String(t.id);
      if (trackCounts.get(tid)) tracksOut.push({ id: tid, name: trackNames.get(tid), count: trackCounts.get(tid) });
    }
    if (trackCounts.get("other")) {
      tracksOut.push({ id: "other", name: trackNames.get("other"), count: trackCounts.get("other") });
    }

    // Shared Tasks DAG + cross-enrichment onto PRs, Issues, and People
    const taskBoard = normalizeTaskBoard(rawTaskEntries, cfg, allPrs, allIssues, trains, reposOut);
    const prByKey = new Map(allPrs.map((p) => [`${p.repo}\0${Number(p.number)}`, p]));
    const issByKey = new Map(allIssues.map((i) => [`${i.repo}\0${Number(i.number)}`, i]));
    const personByLogin = new Map(people.map((p) => [p.login, p]));
    for (const t of taskBoard.tasks || []) {
      for (const ref of t.refs || []) {
        if (ref.kind === "pr") {
          const pObj = prByKey.get(`${ref.repo}\0${Number(ref.number)}`);
          if (pObj) {
            if (!pObj.task_ids) pObj.task_ids = [];
            if (!pObj.task_ids.includes(t.id)) pObj.task_ids.push(t.id);
          }
        } else if (ref.kind === "issue") {
          const iObj = issByKey.get(`${ref.repo}\0${Number(ref.number)}`);
          if (iObj) {
            if (!iObj.task_ids) iObj.task_ids = [];
            if (!iObj.task_ids.includes(t.id)) iObj.task_ids.push(t.id);
          }
        }
      }
      if (t.owner && t.effective_status === "in_progress") {
        let pEntry = personByLogin.get(t.owner);
        if (!pEntry) {
          pEntry = {
            login: t.owner,
            last_active_at: t.updated_at,
            last_active_ts: t.updated_ts || 0,
            tracks: [],
            repos: t.repos.slice(),
            commits_7d: 0,
            counts: { prs: 0, trains: 0, branches: 0, assigned_issues: 0, main_repos: 0, tasks: 0 },
            prs: [],
            trains: [],
            branches: [],
            assigned_issues: [],
            recent_main: [],
            tasks: [],
          };
          people.push(pEntry);
          personByLogin.set(t.owner, pEntry);
        }
        if (!pEntry.tasks) pEntry.tasks = [];
        pEntry.tasks.push(t);
        pEntry.counts.tasks = pEntry.tasks.length;
      }
    }
    people.sort((a, b) => (b.last_active_ts || 0) - (a.last_active_ts || 0));

    return {
      schema_version: 1,
      org,
      title: cfg.title || `${org} 协同看板`,
      subtitle: cfg.subtitle || "",
      generated_at: isoUtc(nowTs),
      now: Math.floor(nowTs),
      source: sourceUsed,
      window_hours: windowHours,
      hotspot_hours: hotspotHours,
      quiet_days: quietDays,
      tracks: tracksOut,
      summary: {
        repo_total: reposOut.length,
        repo_active: reposOut.filter((r) => !r.is_quiet).length,
        repo_quiet: reposOut.filter((r) => r.is_quiet).length,
        hotspot_count: hotspots.length,
        people_count: people.length,
        open_pr_count: allPrs.length,
        train_count: trains.length,
        train_cross_repo_count: trains.filter((t) => t.cross_repo).length,
        active_branch_count: activeBranches.length,
        active_branch_raw_count: allRawBranches.length,
        open_issue_count: allIssues.length,
        assigned_issue_count: issuesAssigned,
        unassigned_issue_count: allIssues.length - issuesAssigned,
        project_status: pb.status,
        project_item_count: (pb.items || []).length,
        project_blocked_count: Number(pb.blocked_count || 0),
        project_draft_count: Number(pb.draft_count || 0),
        task_status: taskBoard.status,
        task_total: taskBoard.counts.total,
        task_ready: taskBoard.counts.ready,
        task_in_progress: taskBoard.counts.in_progress,
        task_blocked: taskBoard.counts.blocked,
      },
      task_board: taskBoard,
      project_board: pb,
      hotspots,
      people,
      trains,
      prs: allPrs,
      active_branches: activeBranches,
      issues_summary: {
        total: allIssues.length,
        assigned: issuesAssigned,
        unassigned: allIssues.length - issuesAssigned,
        by_repo: issuesByRepo,
      },
      issues: allIssues,
      repos: reposOut,
    };
  }

  // ---------- 3-Step Live Collector ----------

  async function collectOrgBoard({ token, org, configRepo, configPath, onProgress, fetchImpl }) {
    const progress = typeof onProgress === "function" ? onProgress : () => {};
    const san = sanitizeToken(token);
    const targetOrg = String(org || DEFAULT_CONFIG.org).trim();
    const cfgRepo = String(configRepo || "").trim();
    const cfgExpr = String(configPath || "main:board.config.json").trim();
    if (!san.token) {
      const err = new Error(san.error);
      err.code = "INVALID_TOKEN";
      throw err;
    }
    const cleanToken = san.token;
    if (!targetOrg) throw new Error("请填写 GitHub 组织名");

    let cfg = mergeConfig(DEFAULT_CONFIG, { org: targetOrg });
    let viewerLogin = "";
    let configLoaded = false;
    let lastRateLimit = null;

    // Step 1: Validate token + read optional private config JSON + tasks tree
    let rawTaskEntries = [];
    const branchPart = cfgExpr.includes(":") ? cfgExpr.slice(0, cfgExpr.indexOf(":")) : "main";
    const tasksExpr = `${branchPart || "main"}:tasks`;
    progress("验证身份并读取私有配置与任务…");
    if (cfgRepo) {
      const boot = await graphqlFetch(
        cleanToken,
        BOOT_CONFIG_QUERY,
        { org: targetOrg, repo: cfgRepo, expr: cfgExpr, tasksExpr },
        fetchImpl
      );
      lastRateLimit = boot.rateLimit || lastRateLimit;
      const bootData = boot.data && boot.data.data;
      if (!bootData || !bootData.viewer) {
        const msg =
          (boot.data && boot.data.errors && boot.data.errors[0] && boot.data.errors[0].message) ||
          "无法获取当前 GitHub 用户信息，请检查 Token 权限。";
        throw new Error(msg);
      }
      viewerLogin = String(bootData.viewer.login || "");
      const blobText =
        bootData.repository && bootData.repository.object && typeof bootData.repository.object.text === "string"
          ? bootData.repository.object.text
          : "";
      if (blobText) {
        try {
          const parsed = JSON.parse(blobText);
          cfg = mergeConfig(DEFAULT_CONFIG, Object.assign({}, parsed, { org: targetOrg }));
          configLoaded = true;
        } catch (_) {
          configLoaded = false;
        }
      }
      const tTree = bootData.repository && bootData.repository.tasksTree;
      if (tTree && Array.isArray(tTree.entries)) {
        rawTaskEntries = tTree.entries;
      }
    } else {
      const who = await graphqlFetch(cleanToken, "query { viewer { login } rateLimit { cost remaining limit resetAt } }", {}, fetchImpl);
      lastRateLimit = who.rateLimit || lastRateLimit;
      const whoData = who.data && who.data.data;
      if (!whoData || !whoData.viewer) throw new Error("无法获取当前 GitHub 用户信息");
      viewerLogin = String(whoData.viewer.login || "");
    }

    // Step 2: Paginated repositories fetch
    const nowTs = Date.now() / 1000;
    const sinceIso = isoUtc(nowTs - Number(cfg.window_hours || 168) * 3600);
    const rawRepos = [];
    let cursor = null;

    for (let page = 1; page <= 8; page += 1) {
      progress(`拉取 ${targetOrg} 仓库数据（第 ${page} 页）…`);
      const vars = { org: targetOrg, since: sinceIso };
      if (cursor) vars.cursor = cursor;
      const res = await graphqlFetch(cleanToken, REPOS_GRAPHQL_QUERY, vars, fetchImpl);
      lastRateLimit = res.rateLimit || lastRateLimit;
      const payload = res.data || {};
      const orgNode = payload.data && payload.data.organization;
      if (!orgNode) {
        const rawMsg =
          (payload.errors && payload.errors[0] && payload.errors[0].message) || "";
        let msg;
        if (/resource not accessible|personal access token/i.test(rawMsg)) {
          msg = `Token 无权访问 "${targetOrg}" 仓库数据：如使用 Fine-grained PAT，请将 Resource owner 设为 "${targetOrg}" 并授予 Contents / Pull requests / Issues 只读权限，或改用 Classic PAT（勾选 repo 和 read:org）。原始错误：${rawMsg}`;
        } else if (/saml|sso/i.test(rawMsg)) {
          msg = `该 Token 尚未对 "${targetOrg}" 完成 SAML SSO 授权，请在 GitHub Token 设置页点击 Configure SSO 授权。原始错误：${rawMsg}`;
        } else if (/could not resolve to an organization/i.test(rawMsg)) {
          msg = `无法解析组织 "${targetOrg}"，请确认组织名拼写正确、你是成员，且 Token 已勾选 read:org。原始错误：${rawMsg}`;
        } else {
          msg = rawMsg
            ? `${rawMsg}（请确认你是 "${targetOrg}" 成员且 Token 已勾选 repo 和 read:org）`
            : `无法访问组织 "${targetOrg}"，请确认你是成员且 Token 已勾选 repo 和 read:org`;
        }
        throw new Error(msg);
      }
      const conn = orgNode.repositories || {};
      for (const n of conn.nodes || []) {
        if (n && typeof n === "object") rawRepos.push(n);
      }
      const pageInfo = conn.pageInfo || {};
      if (!pageInfo.hasNextPage || !pageInfo.endCursor) break;
      cursor = pageInfo.endCursor;
    }

    // Step 3: Optional Org Projects v2 fetch
    const aliases = Object.create(null);
    for (const [k, v] of Object.entries(cfg.aliases || {})) aliases[String(k).toLowerCase()] = String(v);
    const ignoreSet = new Set((cfg.ignore_authors || []).map((x) => String(x).toLowerCase()));
    const botSet = new Set((cfg.bot_authors || []).map((x) => String(x).toLowerCase()));

    let projectBoard = emptyProjectBoard("disabled", "已在配置中关闭 GitHub Project 联动");
    if (!cfg.projects || cfg.projects.enabled !== false) {
      progress("拉取 GitHub 项目排期（Projects v2）…");
      try {
        const pr = await graphqlFetch(cleanToken, PROJECTS_GRAPHQL_QUERY, { org: targetOrg }, fetchImpl);
        lastRateLimit = pr.rateLimit || lastRateLimit;
        const payload = pr.data || {};
        const errors = payload.errors || [];
        if (isInsufficientProjectScope(errors, "")) {
          projectBoard = emptyProjectBoard(
            "missing_scope",
            "当前 Token 缺少 read:project 权限；创建或更新 Token 时勾选 read:project 后刷新即可自动接入。"
          );
        } else {
          const orgNode = payload.data && payload.data.organization;
          if (!orgNode) {
            const msg = errors[0] && errors[0].message ? String(errors[0].message).slice(0, 200) : "无法读取 Org Project";
            projectBoard = emptyProjectBoard("error", `拉取 GitHub Project 失败：${msg}`);
          } else {
            const nodes = (orgNode.projectsV2 && orgNode.projectsV2.nodes) || [];
            projectBoard = normalizeProjectBoard(nodes, cfg, aliases, ignoreSet, botSet);
          }
        }
      } catch (e) {
        if (isInsufficientProjectScope([], e.message)) {
          projectBoard = emptyProjectBoard(
            "missing_scope",
            "当前 Token 缺少 read:project 权限；创建或更新 Token 时勾选 read:project 后刷新即可自动接入。"
          );
        } else {
          projectBoard = emptyProjectBoard("error", `拉取 GitHub Project 失败：${String(e.message || e).slice(0, 200)}`);
        }
      }
    }

    const board = buildBoard(rawRepos, cfg, "browser-graphql", nowTs, projectBoard, rawTaskEntries);
    board.viewer_login = viewerLogin;
    board.viewer_alias = aliases[viewerLogin.toLowerCase()] || viewerLogin;
    board.config_loaded = configLoaded;
    board.config_source = configLoaded ? `${targetOrg}/${cfgRepo}:${cfgExpr}` : "";
    board.config_repo = cfgRepo;
    board.config_branch = branchPart || "main";
    board.tasks_dir = (cfg.tasks && cfg.tasks.dir) || "tasks";
    board.rate_limit = lastRateLimit;
    return board;
  }

  // Export core engine for Node.js tests
  function personalInbox(d) {
    if (!d.viewer_login) return [];
    const mine = identityMatcher(d.viewer_login, d.viewer_alias);
    const rows = [];
    for (const t of d.task_board?.tasks || []) {
      if (["completed", "cancelled"].includes(t.effective_status)) continue;
      const helping = Array.isArray(t.raw?.helpers) && t.raw.helpers.some(mine);
      const watching = Array.isArray(t.raw?.watchers) && t.raw.watchers.some(mine);
      if (!mine(t.owner) && !helping && !watching) continue;
      const report = agentReport(t);
      if (report?.attention && mine(t.owner)) {
        rows.push({ rank: 0, label: report.name + " · " + report.label, title: t.id + " " + t.subject, task: t.id });
        continue;
      }
      const waiting = t.unmet_blockers?.length;
      rows.push({ rank: waiting ? 0 : 3, label: waiting ? "等待 " + t.unmet_blockers.join(", ") : mine(t.owner) ? "我的任务" : helping ? "我在协助" : "我关注的",
        title: t.id + " " + t.subject, task: t.id });
    }
    for (const pr of d.prs || []) {
      const reasons = [];
      if (!pr.is_draft && pr.reviewers?.some(mine)) reasons.push("待我评审");
      if (mine(pr.author)) {
        if (["FAILURE", "ERROR"].includes(pr.ci_state)) reasons.push("CI 失败");
        if (pr.review_decision === "CHANGES_REQUESTED") reasons.push("需修改");
      }
      if (reasons.length) rows.push({ rank: 1, group: reasons.includes("待我评审") ? "review" : "fix", label: reasons.join(" · "),
        title: pr.repo + "#" + pr.number + " " + pr.title, url: pr.url });
    }
    for (const issue of d.issues || []) {
      if (issue.assignees?.some(mine)) rows.push({ rank: 2, label: "指派给我",
        title: issue.repo + "#" + issue.number + " " + issue.title, url: issue.url });
    }
    return rows.sort((a, b) => a.rank - b.rank);
  }

  function identityMatcher(me, alias) {
    const names = [me, alias].filter(Boolean).map(x => x.toLowerCase());
    return login => names.includes(String(login || "").toLowerCase());
  }

  function supportUpdate(task, action, me, text = "", alias) {
    const mine = identityMatcher(me, alias);
    const owner = mine(task.owner);
    if (!me || ["completed", "cancelled"].includes(task.status)) return null;
    if (action === "request" && owner && text.trim()) return { help: text.trim(), helpers: [] };
    if (action === "resolve" && owner) return { help: "", helpers: [] };
    if (action !== "watch" && !(action === "assist" && task.help && !owner)) return null;
    const key = action === "watch" ? "watchers" : "helpers";
    const list = Array.isArray(task[key]) ? task[key] : [];
    const others = list.filter(x => !mine(x));
    return { [key]: others.length === list.length ? [...list, me] : others };
  }

  function appendTaskSource(draft, kind, item) {
    const ref = `${kind}:${item.repo}#${item.number}`;
    const append = (csv, value) => {
      const parts = csv.split(",").map(s => s.trim()).filter(Boolean);
      if (!parts.some(p => p.toLowerCase() === value.toLowerCase())) parts.push(value);
      return parts.join(", ");
    };
    return {
      subject: draft.subject.trim() ? draft.subject : item.title,
      repos: append(draft.repos, item.repo),
      refs: append(draft.refs, ref)
    };
  }

  const OVERLAP_QUERY = `query($org: String!, $repo: String!) {
    repository(owner: $org, name: $repo) {
      pullRequests(first: 20, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        nodes {
          number url author { login }
          files(first: 100) { totalCount nodes { path } }
        }
      }
    }
  }`;

  function fileOverlap(connection) {
    if (!connection?.nodes) throw new Error("无法读取 PR 文件列表");
    const paths = new Map();
    let incomplete = connection.totalCount !== connection.nodes.length;
    for (const pr of connection.nodes) {
      if (!pr?.author?.login || !pr.files?.nodes) { incomplete = true; continue; }
      if (pr.files.totalCount !== pr.files.nodes.length) incomplete = true;
      for (const file of pr.files.nodes) {
        if (!file?.path) { incomplete = true; continue; }
        if (!paths.has(file.path)) paths.set(file.path, []);
        paths.get(file.path).push(pr);
      }
    }
    const matches = [...paths].filter(([, prs]) =>
      new Set(prs.map(pr => pr.author.login.toLowerCase())).size > 1);
    return { incomplete, matches };
  }

  function agentReport(t) {
    const a = t.raw?.agent;
    if (t.status !== "in_progress" || !a?.name) return null;
    const labels = { running: "执行中", waiting: "等待输入", review: "待验收", failed: "执行失败", handoff: "交接人工" };
    return { ...a, label: Object.hasOwn(labels, a.state) ? labels[a.state] : "未知状态",
      attention: ["waiting", "review", "failed", "handoff"].includes(a.state) };
  }

  function boardChanges(before, after) {
    if (!before || ["org","viewer_login","config_repo","config_branch"].some(k=>before[k]!==after[k])) return [];
    function snapshots(d) {
      const map = new Map();
      for (const t of d.task_board?.tasks || []) {
        map.set("task/"+t.id, [t.id+" "+t.subject, [t.effective_status,t.owner,t.raw?.help,
          t.raw?.helpers,t.raw?.agent?.state,t.raw?.agent?.message,t.updated_at]]);
      }
      for (const [kind,rows] of [["pr",d.prs],["issue",d.issues]]) {
        for (const x of rows || []) map.set(kind+"/"+x.repo+"/"+x.number,
          [x.repo+"#"+x.number+" "+x.title,[x.ci_state,x.review_decision,x.reviewers,x.assignees,x.updated_at]]);
      }
      return map;
    }
    const old=snapshots(before);
    const changes=[];
    for (const [id,record] of snapshots(after)) {
      if (JSON.stringify(old.get(id))!==JSON.stringify(record)) {
        changes.push({id,title:record[0],label:old.has(id)?"有更新":"新出现"});
      }
    }
    return changes;
  }

  function moveAction(task, target, login, alias) {
    if (!login || !task) return "";
    const mine=identityMatcher(login,alias);
    if (task.effective_status==="ready" && (!task.owner || mine(task.owner)) && !task.unmet_blockers?.length)
      return target==="in_progress" ? "claim" : "";
    if (task.effective_status!=="in_progress" || !mine(task.owner)) return "";
    if (target==="ready") return "release";
    if (task.unmet_blockers?.length) return "";
    if (target==="completed") return "done";
    if (target==="review" && !task.raw?.awaiting_review) return "review";
    if (target==="in_progress" && task.raw?.awaiting_review) return "resume";
    return "";
  }

  const exported = {
    moveAction,
    boardChanges,
    agentReport,
    fileOverlap, OVERLAP_QUERY,
    appendTaskSource,
    supportUpdate,
    personalInbox,
    DEFAULT_CONFIG,
    BOOT_CONFIG_QUERY,
    REPOS_GRAPHQL_QUERY,
    PROJECTS_GRAPHQL_QUERY,
    parseConfigSpec,
    sanitizeToken,
    parseTaskRefStr,
    utf8ToBase64,
    writeTaskFile,
    normalizeTaskBoard,
    graphqlFetch,
    normalizeProjectBoard,
    buildBoard,
    collectOrgBoard,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }

  // ---------- Browser UI Controller (Apple HIG Redesign) ----------
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const safeUrl = (u) => {
    const s = String(u || "").trim();
    return /^https:\/\//.test(s) ? s : "";
  };
  const extLink = (url, text, cls, title) => {
    const safe = safeUrl(url);
    const t = title ? ` title="${esc(title)}"` : "";
    const c = cls ? ` class="${cls}"` : "";
    return safe ? `<a href="${esc(safe)}"${c}${t} target="_blank" rel="noopener noreferrer">${text}</a>` : `<span${c}${t}>${text}</span>`;
  };
  const secsAgo = (t) => {
    if (!t) return Infinity;
    const ms = Date.parse(String(t).replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
    return Number.isNaN(ms) ? Infinity : (Date.now() - ms) / 1000;
  };
  const ago = (t) => {
    const s = secsAgo(t);
    if (!Number.isFinite(s)) return "-";
    if (s < 90) return Math.max(0, Math.round(s)) + " 秒前";
    if (s < 5400) return Math.round(s / 60) + " 分前";
    if (s < 172800) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  };

  const ICON_SUN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"><circle cx="12" cy="12" r="4"></circle><line x1="12" y1="2" x2="12" y2="5"></line><line x1="12" y1="19" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.05" y2="7.05"></line><line x1="16.95" y1="16.95" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="5" y2="12"></line><line x1="19" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.05" y2="16.95"></line><line x1="16.95" y1="7.05" x2="19.07" y2="4.93"></line></svg>';
  const ICON_MOON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';
  const ICON_ALERT = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>';
  const ICON_X = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';

  const AVATAR_PALETTE = [
    ["#007AFF", "rgba(0, 122, 255, 0.14)"],
    ["#5856D6", "rgba(88, 86, 214, 0.14)"],
    ["#34C759", "rgba(52, 199, 89, 0.16)"],
    ["#FF9500", "rgba(255, 149, 0, 0.16)"],
    ["#AF52DE", "rgba(175, 82, 222, 0.14)"],
    ["#00C7BE", "rgba(0, 199, 190, 0.16)"],
  ];
  function avatarHtml(login) {
    const s = String(login || "?").trim();
    let hash = 0;
    for (let i = 0; i < s.length; i += 1) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
    const [fg, bg] = AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
    const parts = s.split(/[\s._-]+/).filter(Boolean);
    const initials = (parts.length >= 2 ? parts[0][0] + parts[1][0] : s.slice(0, 2)).toUpperCase();
    return `<div class="avatar" style="--avatar-ink:${fg};background:${bg}" aria-hidden="true">${esc(initials)}</div>`;
  }

  const VALID_TABS = new Set(["people", "tasks", "queue", "repos"]);
  function initialTabFromHash() {
    const h = location.hash.slice(1).split("?")[0];
    return VALID_TABS.has(h) ? h : "people";
  }

  function readQueryDefaults() {
    const sp = new URLSearchParams(window.location.search || "");
    return {
      org: sp.get("org")?.trim() || DEFAULT_CONFIG.org,
      configSpec: sp.get("config") !== null ? sp.get("config") : `${DEFAULT_CONFIG.config_repo}:${DEFAULT_CONFIG.config_path}`,
    };
  }

  function loadSettings() {
    const q = readQueryDefaults();
    const defaults = { org: q.org, configSpec: q.configSpec, token: "", sessionOnly: false, autoRefresh: true };
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY) || window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      const saved = Object.assign({}, defaults, JSON.parse(raw));
      saved.org = String(saved.org || "").trim() || defaults.org;
      return saved;
    } catch (_) {
      return defaults;
    }
  }

  function saveSettings(s) {
    try {
      const payload = JSON.stringify({
        org: s.org,
        configSpec: s.configSpec,
        token: s.token,
        sessionOnly: Boolean(s.sessionOnly),
        autoRefresh: Boolean(s.autoRefresh),
      });
      if (s.sessionOnly) {
        window.localStorage.removeItem(STORAGE_KEY);
        window.sessionStorage.setItem(STORAGE_KEY, payload);
      } else {
        window.sessionStorage.removeItem(STORAGE_KEY);
        window.localStorage.setItem(STORAGE_KEY, payload);
      }
    } catch (_) {}
  }

  function clearSettings() {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch (_) {}
  }

  const state = {
    settings: loadSettings(),
    data: null,
    tab: initialTabFromHash(),
    queueSub: "prs",
    loading: false,
    pendingDeferredRefresh: false,
    lastRefreshOkAt: 0,
    lastError: "",
    expandedHotspot: "",
    track: "",
    person: "",
    query: "",
    inboxGroup: "",
    taskView: "list",
    taskFilter: "active",
    taskBusy: "",
    highlightTaskId: "",
    issueMode: "unassigned",
    issueRepo: "",
    issueExpand: false,
  };

  function syncThemeIcon() {
    const cur = document.documentElement.dataset.theme;
    const isDark =
      cur === "dark" ||
      (!cur && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    $("theme-btn").innerHTML = isDark ? ICON_SUN : ICON_MOON;
    $("theme-btn").setAttribute("aria-label",isDark?"切换为浅色":"切换为深色");
    $("theme-btn").title = isDark ? "切换为浅色" : "切换为深色";
  }

  function initTheme() {
    try {
      const saved = window.localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
    } catch (_) {}
    syncThemeIcon();
    window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change",syncThemeIcon);
    $("theme-btn").onclick = () => {
      const cur = document.documentElement.dataset.theme;
      const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      const next = cur ? (cur === "dark" ? "light" : "dark") : sysDark ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      try { window.localStorage.setItem(THEME_KEY, next); } catch (_) {}
      syncThemeIcon();
    };
  }

  function showToast(msg, isErr) {
    const el = $("toast");
    el.textContent = msg;
    el.className = "toast" + (isErr ? " err" : "");
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 3800);
  }

  function openModal(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    if (id === "settings-modal") populateSettingsModal();
    if (id === "task-modal") {
      const hint = $("task-modal-hint");
      if (hint && state.data) {
        hint.innerHTML = `将提交至私有配置仓 <code>${esc(state.data.config_repo)}</code> 的 <code>${esc(state.data.tasks_dir || "tasks")}/T-NNN.json</code>。`;
      }
      setTimeout(() => { const f = $("tf-subject"); if (f) f.focus(); }, 40);
    }
  }
  function closeModal(id) {
    const el = $(id);
    if (el) el.hidden = true;
  }

  const layoutOptions={
    density:{comfortable:"舒适",compact:"紧凑"},
    home:{people:"谁在推进",tasks:"跨仓任务",queue:"PR & Issue",repos:"仓库"},
    tasks:{list:"列表",board:"看板",dag:"依赖图"},
    order:{activity:"默认排序",name:"按成员名"},
    quiet:{fold:"折叠",hide:"隐藏"}
  };
  const layoutKey="board.layout.v1";
  function readLayout() {
    let saved;
    try { saved=JSON.parse(localStorage.getItem(layoutKey)); } catch {}
    return Object.fromEntries(Object.entries(layoutOptions).map(([key,choices])=>[
      key, Object.hasOwn(choices,saved?.[key]) ? saved[key] : Object.keys(choices)[0]
    ]));
  }
  let layout=readLayout();
  function populateSettingsModal() {
    $("layout-status").textContent="";
    for (const [key,choices] of Object.entries(layoutOptions)) {
      const select=$("layout-"+key);
      select.replaceChildren(...Object.entries(choices).map(([value,label])=>new Option(label,value)));
      select.value=layout[key];
    }
    $("st-org").value = state.settings.org || DEFAULT_CONFIG.org;
    $("st-config").value = state.settings.configSpec || "";
    $("st-token").value = "";
    $("st-session").checked = Boolean(state.settings.sessionOnly);
    $("st-autorefresh").checked = Boolean(state.settings.autoRefresh);
    $("settings-err").hidden = true;
    const d = state.data;
    if (d) {
      const rl = d.rate_limit;
      const pct = rl && rl.limit ? Math.max(2, Math.min(100, Math.round((rl.remaining / rl.limit) * 100))) : 100;
      $("settings-status-card").innerHTML = `<div class="field-group" style="padding:12px 14px;margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;font-size:12.5px">
          <span><b>@${esc(d.viewer_login || "-")}</b> · <span class="label-2">${d.config_loaded ? "私有配置已加载" : "通用分组模式"}</span></span>
          <span class="mono label-2">${rl && Number.isFinite(rl.remaining) ? `${rl.remaining}/${rl.limit}` : ""}</span>
        </div>
        ${rl && Number.isFinite(rl.remaining) ? `<div class="quota-bar${rl.remaining < 500 ? " low" : ""}"><i style="width:${pct}%"></i></div>` : ""}
        <div class="dim" style="font-size:11.5px;margin-top:6px">上次同步：${ago(d.generated_at)}${state.lastError ? ` · 上次刷新失败：${esc(state.lastError)}` : ""}</div>
      </div>`;
    } else {
      $("settings-status-card").innerHTML = "";
    }
  }

  function showAuthView(errorMsg) {
    notifyChanges(null,null);
    $("wall").close();
    $("commands").close();
    $("drawer").close();
    closeModal("settings-modal");
    closeModal("task-modal");
    $("auth-sec").hidden = false;
    $("board-root").hidden = true;
    $("nav-tabs-wrap").hidden = true;
    $("search-wrap").hidden = true;
    $("refresh-btn").hidden = true;
    $("settings-btn").hidden = true;
    $("who-wrap").hidden = true;
    $("brand-name").textContent = "协同看板";

    $("in-org").value = state.settings.org || DEFAULT_CONFIG.org;
    $("in-config").value = state.settings.configSpec !== undefined ? state.settings.configSpec : `${DEFAULT_CONFIG.config_repo}:${DEFAULT_CONFIG.config_path}`;
    $("in-token").value = state.settings.token || "";
    $("remember-login").checked = !state.settings.sessionOnly;
    $("login-org").textContent = $("in-org").value;
    $("auth-form").hidden = false;
    $("in-autorefresh").checked = Boolean(state.settings.autoRefresh);

    const errBox = $("auth-err");
    if (errorMsg) {
      errBox.textContent = errorMsg;
      errBox.hidden = false;
    } else {
      errBox.hidden = true;
      errBox.textContent = "";
    }
  }

  function showBoardView() {
    $("auth-sec").hidden = true;
    $("board-root").hidden = false;
    $("in-token").value = "";
    $("nav-tabs-wrap").hidden = false;
    $("search-wrap").hidden = false;
    $("refresh-btn").hidden = false;
    $("settings-btn").hidden = false;
  }

  function switchTab(tab, updateHash) {
    state.tab = VALID_TABS.has(tab) ? tab : "people";
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      const on = btn.dataset.tab === state.tab;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    $("panel-people").hidden = state.tab !== "people";
    $("panel-tasks").hidden = state.tab !== "tasks";
    $("panel-queue").hidden = state.tab !== "queue";
    $("panel-repos").hidden = state.tab !== "repos";
    if (updateHash !== false && window.location.hash !== `#${state.tab}`) {
      window.history.replaceState(null, "", `#${state.tab}`);
    }
  }

  const whoBtn = (login) => {
    const active = state.person && state.person.toLowerCase() === String(login).toLowerCase();
    return `<button type="button" class="who-btn${active ? " active" : ""}" data-person="${esc(login)}" title="按 ${esc(login)} 筛选">${esc(login)}</button>`;
  };
  const matchQuery = (hay) => {
    const q = state.query.trim().toLowerCase();
    return !q || String(hay || "").toLowerCase().includes(q);
  };
  const matchPerson = (login) => !state.person || String(login || "").toLowerCase() === state.person.toLowerCase();

  function buildPersonWorkstreams(person) {
    const rows = [];
    const seenRepo = new Set();

    (person.tasks || []).forEach((t) => {
      (t.repos || []).forEach((r) => seenRepo.add(r));
      rows.push({ kind: "task", dot: "blue", metaLabel: t.id, repo: (t.repos || []).join(", ") || "跨仓", text: t.subject, url: "", at: t.updated_at, ts: t.updated_ts || 0 });
    });

    const prsByRepo = new Map();
    (person.prs || []).forEach((pr) => {
      if (!prsByRepo.has(pr.repo)) prsByRepo.set(pr.repo, []);
      prsByRepo.get(pr.repo).push(pr);
    });
    for (const [repo, list] of prsByRepo.entries()) {
      seenRepo.add(repo);
      list.sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
      const take = list.length > 3 ? 2 : list.length;
      for (let i = 0; i < take; i += 1) {
        const pr = list[i];
        rows.push({ kind: "pr", dot: pr.is_draft ? "" : "blue", metaLabel: pr.is_draft ? `草稿 #${pr.number}` : `PR #${pr.number}`, repo, text: pr.title, url: pr.url, at: pr.updated_at, ts: pr.updated_ts || 0 });
      }
      if (list.length > 3) {
        rows.push({ kind: "pr-more", dot: "blue", metaLabel: "全部 PR", repo, text: `另有 ${list.length - 2} 个待合 PR`, jumpTab: "queue", jumpSub: "prs", jumpPerson: person.login, at: list[2].updated_at, ts: (list[2].updated_ts || 0) - 0.1 });
      }
    }

    const trainsByRepo = new Map();
    (person.trains || []).forEach((tr) => {
      (tr.repos || []).forEach((repo) => {
        if (!trainsByRepo.has(repo)) trainsByRepo.set(repo, []);
        trainsByRepo.get(repo).push(tr);
      });
    });
    for (const [repo, list] of trainsByRepo.entries()) {
      seenRepo.add(repo);
      list.sort((a, b) => (b.updated_ts || 0) - (a.updated_ts || 0));
      rows.push({ kind: "train", dot: "orange", metaLabel: `${list.length} 列车`, repo, text: list[0].headline || list[0].branch, url: list[0].url, at: list[0].updated_at, ts: list[0].updated_ts || 0 });
    }

    (person.assigned_issues || []).forEach((iss) => {
      seenRepo.add(iss.repo);
      rows.push({ kind: "issue", dot: "green", metaLabel: `Issue #${iss.number}`, repo: iss.repo, text: iss.title, url: iss.url, at: iss.updated_at, ts: iss.updated_ts || 0 });
    });

    (person.recent_main || []).forEach((rm) => {
      if (seenRepo.has(rm.repo) && !rm.latest_release_tag) return;
      seenRepo.add(rm.repo);
      rows.push({ kind: rm.latest_release_tag ? "release" : "main", dot: rm.latest_release_tag ? "green" : "", metaLabel: rm.latest_release_tag || `${rm.commits_7d} 提交`, repo: rm.repo, text: rm.latest_headline || "主干推进", url: rm.latest_release_url || rm.latest_url || rm.repo_url, at: rm.latest_at, ts: rm.latest_ts || 0 });
    });

    const rank = { task: 0, pr: 1, "pr-more": 1, train: 2, issue: 3, release: 4, main: 5 };
    rows.sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) || (b.ts || 0) - (a.ts || 0));
    return rows;
  }

  // ---------- Tab 1: 谁在推进 ----------

  function renderPeopleTab(d) {
    const inbox = $("inbox");
    const rows = personalInbox(d);
    inbox.hidden = Boolean(state.person || state.query || !d.viewer_login);
    const groups = [["review","待我评审"],["fix","需修复"],["task","相关任务"],["issue","指派给我"]];
    const groupOf = r => r.group || (r.task ? "task" : "issue");
    const selected = state.inboxGroup;
    const filtered = rows.filter(r => !selected || groupOf(r) === selected);
    const row = r => `<div class="list-row padded"><span class="tag-soft ${r.rank === 0 || r.group === "fix" ? "orange" : "blue"}">${esc(r.label)}</span>
      <div class="row-main">${r.task ? `<button class="row-link-btn" data-inbox-task="${esc(r.task)}">${esc(r.title)}</button>` : extLink(r.url, esc(r.title))}</div></div>`;
    inbox.innerHTML = `<div class="inbox-head"><b>与我有关 · ${rows.length}</b><span>仅统计已加载内容</span>
      ${selected ? '<button class="pill-btn sm" data-group="">显示全部</button>' : ""}</div>
      <div class="metrics">${groups.map(([key,label])=>`<button data-group="${key}" aria-pressed="${selected===key}">
        <span>${label}</span><strong>${rows.filter(r=>groupOf(r)===key).length}</strong></button>`).join("")}</div>
      <div class="card">${filtered.slice(0,3).map(row).join("") || '<div class="list-row padded dim">当前没有待处理事项</div>'}
      ${filtered.length > 3 ? `<details class="disclosure standalone" data-k="inbox-${selected}"><summary>再看 ${filtered.length-3} 项</summary>${filtered.slice(3).map(row).join("")}</details>` : ""}</div>`;
    inbox.querySelectorAll("[data-group]").forEach(btn=>btn.onclick=()=>{
      state.inboxGroup = selected === btn.dataset.group ? "" : btn.dataset.group;
      renderPeopleTab(d);
      bindDynamicEvents();
      inbox.querySelector(`[data-group="${btn.dataset.group || selected}"]`)?.focus({preventScroll:true});
    });
    $("people-meta").textContent = `${d.summary.people_count} 人活跃 · ${d.summary.repo_active} 仓有动态 · ${ago(d.generated_at)}更新`;

    const collisions = (d.hotspots || []).filter((h) => h.author_count >= 2 && (!state.person || (h.participants || []).some((p) => matchPerson(p.login))) && matchQuery(`${h.repo} ${(h.participants || []).map((p) => p.login).join(" ")}`));
    const strip = $("collision-strip");
    if (!collisions.length) {
      strip.hidden = true;
      strip.innerHTML = "";
    } else {
      strip.hidden = false;
      const activeHot = collisions.find((h) => h.repo === state.expandedHotspot);
      const chips = collisions.map((h) => `<button type="button" class="b-chip${activeHot && activeHot.repo === h.repo ? " on" : ""}" data-hotspot="${esc(h.repo)}">${esc(h.repo)}<span>${h.author_count}人</span></button>`).join("");
      let detail = "";
      if (activeHot) {
        const rows = (activeHot.participants || []).map((p) => {
          const items = (p.items || []).slice(0, 2).map((it) => `${extLink(it.url, esc(it.label), "mono", it.title)}${it.title ? ` <span class="dim">${esc(it.title)}</span>` : ""}`).join(" · ");
          const more = p.total_items > 2 ? ` <span class="dim">等 ${p.total_items} 项</span>` : "";
          return `<div class="list-row padded">${avatarHtml(p.login)}<div class="row-main"><div class="row-title">${whoBtn(p.login)}</div><div class="row-sub">${items}${more}</div></div><span class="row-end">${ago(p.items && p.items[0] ? p.items[0].at : "")}</span></div>`;
        }).join("");
        detail = `<div class="banner-detail"><div class="list">${rows}</div></div>`;
      }
      strip.innerHTML = `<div class="banner"><div class="banner-row"><span class="banner-icon">${ICON_ALERT}</span><span class="banner-title">多人并行（${d.hotspot_hours}h）</span>${chips}<span class="dim" style="font-size:12px;margin-left:auto">${activeHot ? "点仓名收起" : "点仓名查看"}</span></div>${detail}</div>`;
    }

    const list = (d.people || []).filter((p) => matchPerson(p.login) && matchQuery([p.login, ...(p.repos || []), ...(p.tasks || []).map((t) => `${t.id} ${t.subject}`), ...(p.prs || []).map((x) => `${x.repo} #${x.number} ${x.title}`), ...(p.trains || []).map((x) => `${x.branch} ${x.headline}`), ...(p.recent_main || []).map((x) => `${x.repo} ${x.latest_headline}`)].join(" ")));
    if (!list.length) {
      $("people-body").innerHTML = '<div class="empty"><strong>没有匹配成员</strong>调整搜索词或清除筛选后再试。 <button class="pill-btn sm" data-clear-filters>清除筛选</button></div>';
      return;
    }

    if (layout.order==="name") list.sort((a,b)=>a.login.localeCompare(b.login));
    const cards = list.map((p) => {
      const c = p.counts || {};
      const subBits = [c.tasks ? `${c.tasks} 任务` : "", c.prs ? `${c.prs} PR` : "", c.trains ? `${c.trains} 列车` : "", c.assigned_issues ? `${c.assigned_issues} Issue` : "", p.repos && p.repos.length ? `${p.repos.length} 仓活跃` : ""].filter(Boolean).join(" · ");
      const ws = buildPersonWorkstreams(p);
      const headRows = ws.slice(0, 5);
      const tailRows = ws.slice(5);
      const branches = p.branches || [];

      const renderWs = (w) => {
        const titleHtml = w.jumpTab
          ? `<button type="button" class="row-link-btn" data-jump-tab="${esc(w.jumpTab)}" data-jump-sub="${esc(w.jumpSub || "")}" data-jump-person="${esc(w.jumpPerson || "")}">${esc(w.text)}</button>`
          : w.url ? extLink(w.url, esc(w.text), "", w.text) : esc(w.text);
        return `<li class="list-row"><span class="dot ${w.dot}"></span><span class="repo-chip" title="${esc(w.repo)}">${esc(w.repo)}</span><div class="row-main"><div class="row-title" title="${esc(w.text)}">${titleHtml}</div></div><span class="row-end"><span class="${w.dot === "orange" ? "orange-txt" : w.dot === "blue" ? "blue-txt" : "dim"}" style="font-size:11.5px">${esc(w.metaLabel)}</span><span>${ago(w.at)}</span></span></li>`;
      };

      const fp = [];
      if (tailRows.length) fp.push(`另有 ${tailRows.length} 项动态`);
      if (branches.length) fp.push(`${branches.length} 个开发分支`);
      const foldHtml = fp.length
        ? `<details class="disclosure" data-k="p-${esc(p.login)}"><summary>${esc(fp.join(" · "))}</summary>
            ${tailRows.length ? `<ul class="list" style="margin-top:6px">${tailRows.map(renderWs).join("")}</ul>` : ""}
            ${branches.length ? `<ul class="branch-list">${branches.slice(0, 20).map((b) => `<li><span class="repo-chip">${esc(b.repo)}</span>${extLink(b.url, esc(b.name + (b.collapsed_count ? ` (+${b.collapsed_count})` : "")), "mono", b.headline)}</li>`).join("")}${branches.length > 20 ? `<li class="dim">其余 ${branches.length - 20} 个分支已省略</li>` : ""}</ul>` : ""}
          </details>`
        : "";

      return `<div class="card card-pad">
        <div class="person-head">${avatarHtml(p.login)}<div class="person-info"><div class="person-name">${whoBtn(p.login)}</div><div class="person-sub">${esc(subBits || "近期活跃")}</div></div><span class="person-age">${ago(p.last_active_at)}</span></div>
        ${headRows.length ? `<ul class="list">${headRows.map(renderWs).join("")}</ul>` : '<div class="dim" style="font-size:12.5px">暂无主线动态</div>'}
        ${foldHtml}
        <div class="quick-actions">
          ${detailBtn("person/"+p.login)}
          <button class="pill-btn sm" data-jump-tab="queue" data-jump-sub="prs" data-jump-person="${esc(p.login)}">查看 PR</button>
          <button class="pill-btn sm" data-jump-tab="tasks" data-jump-person="${esc(p.login)}">查看任务</button>
        </div>
      </div>`;
    });
    $("people-body").innerHTML = `<div class="card-grid">${cards.join("")}</div>`;
  }

  // ---------- Tab 2: 跨仓任务 ----------

  function buildDagSvg(tasks) {
    const hasEdge = tasks.some((t) => (t.blocked_by || []).some((b) => tasks.some((x) => x.id === b)));
    if (!hasEdge) return "";
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const depth = new Map();
    const getDepth = (id, seen) => {
      if (depth.has(id)) return depth.get(id);
      if (seen.has(id)) return 0;
      seen.add(id);
      const deps = ((byId.get(id) && byId.get(id).blocked_by) || []).filter((b) => byId.has(b));
      const d = deps.length ? 1 + Math.max(...deps.map((b) => getDepth(b, seen))) : 0;
      depth.set(id, d); return d;
    };
    tasks.forEach((t) => getDepth(t.id, new Set()));
    const layers = [];
    tasks.forEach((t) => { const l = depth.get(t.id) || 0; (layers[l] = layers[l] || []).push(t); });
    const nodeW = 200, nodeH = 52, gapX = 56, gapY = 18, pad = 16;
    const maxRows = Math.max(1, ...layers.map((l) => (l || []).length));
    const width = pad * 2 + layers.length * nodeW + Math.max(0, layers.length - 1) * gapX;
    const height = pad * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;
    const pos = new Map();
    layers.forEach((arr, li) => {
      arr = arr || [];
      const startY = pad + (height - pad * 2 - (arr.length * nodeH + Math.max(0, arr.length - 1) * gapY)) / 2;
      arr.forEach((t, ri) => pos.set(t.id, { x: pad + li * (nodeW + gapX), y: startY + ri * (nodeH + gapY) }));
    });
    const edges = [];
    tasks.forEach((t) => (t.blocked_by || []).forEach((bid) => {
      const src = pos.get(bid), dst = pos.get(t.id); if (!src || !dst) return;
      const done = byId.get(bid) && ["completed", "cancelled"].includes(byId.get(bid).effective_status);
      const x1 = src.x + nodeW, y1 = src.y + nodeH / 2, x2 = dst.x, y2 = dst.y + nodeH / 2, mx = (x1 + x2) / 2;
      edges.push(`<path class="dag-edge${done ? " done" : ""}" d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" marker-end="url(#hig-arr)"/>`);
    }));
    const sl = { ready: "可认领", in_progress: "推进中", blocked: "被阻塞", completed: "已完成", cancelled: "已取消" };
    const nodes = tasks.map((t) => {
      const p = pos.get(t.id);
      const cls = t.effective_status === "completed" ? "done" : t.effective_status === "in_progress" ? "hl" : t.effective_status === "blocked" ? "blocked" : "";
      const txt = t.subject.length > 14 ? t.subject.slice(0, 13) + "…" : t.subject;
      return `<g class="dag-node ${cls}" data-dag-id="${esc(t.id)}" transform="translate(${p.x},${p.y})"><rect width="${nodeW}" height="${nodeH}" rx="10"/><text class="dt" x="12" y="21">${esc(t.id)} · ${esc(sl[t.effective_status] || t.effective_status)}</text><text class="ds" x="12" y="39">${esc(txt)}</text></g>`;
    });
    return `<div class="card dag-card"><svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><marker id="hig-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--blue)"/></marker></defs>${edges.join("")}${nodes.join("")}</svg></div>`;
  }

  async function mutateTask(taskId, action) {
    const d = state.data;
    if (!d || !d.config_repo || !state.settings.token) { showToast("未配置私有任务仓，无法写入", true); return; }
    const existing = ((d.task_board && d.task_board.tasks) || []).find((x) => x.id === taskId);
    if (!existing || state.taskBusy || !d.viewer_login) return;
    if (!existing.raw || !existing.sha) { showToast("任务版本缺失，请刷新后重试", true); return; }
    const now = isoUtc(Date.now() / 1000), me = d.viewer_login || "unknown";
    const taskJson = { ...existing.raw, id: existing.id, updated_at: now };
    let msg = `task(${taskId}): update`;
    const targets = { claim:"in_progress", release:"ready", done:"completed", review:"review", resume:"in_progress" };
    if (targets[action] && moveAction(existing,targets[action],me,d.viewer_alias)!==action) {
      showToast("请检查负责人和未完成的前置任务",true); return;
    }
    if (targets[action]) delete taskJson.awaiting_review;
    if (action === "review" || action === "resume") {
      if (action === "review") taskJson.awaiting_review=true;
      msg = `task(${taskId}): ${action}`;
    }
    else if (action === "claim") { taskJson.status = "in_progress"; taskJson.owner = me; msg = `task(${taskId}): claim @${me}`; }
    else if (action === "release") { taskJson.status = "pending"; taskJson.owner = ""; taskJson.help = ""; taskJson.helpers = []; msg = `task(${taskId}): release`; }
    else if (action === "done") { taskJson.status = "completed"; msg = `task(${taskId}): done`; }
    else {
      const reason = action === "request" ? window.prompt("需要什么帮助？内容会写入共享任务。") : "";
      const patch = supportUpdate(taskJson, action, me, reason || "", d.viewer_alias);
      if (!patch) return;
      Object.assign(taskJson, patch);
      msg = `task(${taskId}): ${action} @${me}`;
    }
    if (action === "done" || action === "release" || action === "claim") delete taskJson.agent;
    state.taskBusy = taskId; renderTasksTab(d); bindDynamicEvents();
    try {
      await writeTaskFile({ token: state.settings.token, org: d.org, repo: d.config_repo, branch: d.config_branch || "main", dir: d.tasks_dir || "tasks", task: taskJson, sha: existing.sha || "", message: msg });
      showToast(`已更新 ${taskId}`, false);
      await refreshBoard(false);
    } catch (e) { showToast(String(e.message || e), true); }
    finally { state.taskBusy = ""; if (state.data) { renderTasksTab(state.data); bindDynamicEvents(); } }
  }

  async function submitNewTask(ev) {
    ev.preventDefault();
    const d = state.data;
    if (!d || !d.config_repo) { showToast("需先配置私有配置仓", true); return; }
    const subject = $("tf-subject").value.trim();
    if (!subject) return;
    const repos = $("tf-repos").value.split(",").map((s) => s.trim()).filter(Boolean);
    const blockedBy = $("tf-blockers").value.split(",").map((s) => s.trim()).filter(Boolean);
    const refs = [];
    for (const r of $("tf-refs").value.split(",").map((s) => s.trim()).filter(Boolean)) {
      const parsed = parseTaskRefStr(r);
      if (!parsed) { showToast(`无法解析引用 "${r}"`, true); return; }
      refs.push(parsed);
    }
    const tid = nextTaskId((d.task_board && d.task_board.tasks) || []);
    const now = isoUtc(Date.now() / 1000), me = d.viewer_login || "unknown";
    const taskJson = { id: tid, subject, description: $("tf-desc").value.trim(), status: "pending", owner: "", priority: $("tf-priority").value.trim(), repos, blocked_by: blockedBy, refs, notes: "", created_by: me, created_at: now, updated_at: now };
    const btn = $("tf-submit"); btn.disabled = true; btn.textContent = "创建中…";
    try {
      await writeTaskFile({ token: state.settings.token, org: d.org, repo: d.config_repo, branch: d.config_branch || "main", dir: d.tasks_dir || "tasks", task: taskJson, sha: "", message: `task(${tid}): create ${subject}` });
      $("task-create-form").reset();
      closeModal("task-modal");
      showToast(`已创建 ${tid}`, false);
      await refreshBoard(false);
    } catch (e) { showToast(String(e.message || e), true); }
    finally { btn.disabled = false; btn.textContent = "创建任务"; }
  }

  function renderTasksTab(d) {
    const tb = d.task_board || { status: "empty", counts: {}, tasks: [] };
    const canWrite = Boolean(d.config_repo);
    $("open-task-modal").hidden = !canWrite;
    const c = tb.counts || {};
    const activeCount = (c.ready || 0) + (c.in_progress || 0) + (c.blocked || 0);

    if (tb.status === "empty" || tb.status === "disabled") {
      $("task-controls").innerHTML = "";
      $("tasks-body").innerHTML = `<div class="empty"><strong>暂无跨仓任务</strong>可从 PR 或 Issue 转为任务，或用 CLI 创建。</div>`;
    } else {
      $("task-controls").innerHTML = `<div class="segmented">${[["active", "未完成", activeCount], ["ready", "可认领", c.ready || 0], ["in_progress", "推进中", c.in_progress || 0], ["blocked", "被阻塞", c.blocked || 0]].map(([k, lbl, cnt]) => `<button type="button" class="seg-btn${state.taskFilter === k ? " on" : ""}" data-task-filter="${k}">${lbl}<span class="cnt">${cnt}</span></button>`).join("")}</div>`;
      const allTasks = tb.tasks || [];
      const matches = (t) => (!state.person || matchPerson(t.owner)) && matchQuery(`${t.id} ${t.subject} ${t.owner} ${(t.repos || []).join(" ")}`);
      const filtered = allTasks.filter((t) => matches(t) && (state.taskFilter === "active" ? !["completed", "cancelled"].includes(t.effective_status) : t.effective_status === state.taskFilter));
      const doneMatches = state.taskFilter === "active" ? allTasks.filter((t) => ["completed", "cancelled"].includes(t.effective_status) && matches(t)) : [];
      const renderRow = (t) => {
        const dot = t.effective_status === "blocked" ? "orange" : t.effective_status === "completed" ? "green" : t.effective_status === "in_progress" ? "blue" : "";
        const stTxt = { ready: "可认领", in_progress: "推进中", blocked: "被阻塞", completed: "已完成", cancelled: "已取消" }[t.effective_status] || t.effective_status;
        const chips = [
          detailBtn("task/"+t.id),
          t.raw?.awaiting_review && t.status==="in_progress" ? '<span class="tag-soft orange">待验收</span>' : "",
          `<span class="mono dim">${esc(t.id)}</span>`,
          t.priority ? `<span class="tag-soft${t.priority === "P0" ? " orange" : " blue"}">${esc(t.priority)}</span>` : "",
          ...(t.repos || []).map((r) => `<span class="repo-chip">${esc(r)}</span>`),
          ...(t.unmet_blockers || []).map((b) => `<span class="tag-soft orange">等 ${esc(b)}</span>`),
          ...(t.refs || []).map((r) => extLink(r.url, esc(r.label), "tag-soft mono", r.title)),
        ].filter(Boolean).join("");
        const me = d.viewer_login || "";
        const mine = identityMatcher(me, d.viewer_alias);
        const owner = mine(t.owner);
        const member = list => Array.isArray(list) && list.some(mine);
        const report = agentReport(t);
        const progress = report ? `<div class="row-sub">
          <span class="tag-soft ${report.attention ? "orange" : "blue"}">${esc(report.name)} · ${esc(report.label)}</span>
          ${report.machine ? `<span class="mono">${esc(report.machine)}</span>` : ""}
          <span>${esc(report.message)}</span>
          ${report.artifact ? extLink(report.artifact, "查看产物") : ""}
          <span class="dim" title="${esc(report.reported_at)}">上次上报 · ${ago(report.reported_at)}</span>
        </div>` : "";
        const helpers = Array.isArray(t.raw?.helpers) ? t.raw.helpers : [];
        const active = !["completed", "cancelled"].includes(t.status);
        const help = active && t.raw?.help ? `<div class="row-sub"><span class="orange-txt">求助 · ${esc(t.raw.help)}</span>
          ${helpers.length ? "协助中 " + helpers.map(esc).join("、") : ""}</div>` : "";
        const actionButton = (action, label) => `<button type="button" class="pill-btn sm" data-task-act="${action}" data-task-id="${esc(t.id)}" ${state.taskBusy ? "disabled" : ""}>${label}</button>`;
        let support = "";
        if (active && canWrite && me) {
          if (owner) support += help ? actionButton("resolve", "结束求助") : actionButton("request", "求助");
          else if (help) support += actionButton("assist", member(helpers) ? "退出协助" : "我来帮忙");
          support += actionButton("watch", member(t.raw?.watchers) ? "取消关注" : "关注");
        }
        let acts = "";
        if (canWrite && state.taskView!=="board") {

          if (moveAction(t,"in_progress",me,d.viewer_alias)==="claim") acts=actionButton("claim","认领");
          if (moveAction(t,"completed",me,d.viewer_alias)) acts+=actionButton("done","完成");
          if (moveAction(t,"ready",me,d.viewer_alias)) acts+=actionButton("release","释放");
        }

        return `<div class="list-row padded${state.highlightTaskId === t.id ? " hl" : ""}" data-task-row="${esc(t.id)}"><span class="dot ${dot}"></span><div class="row-main"><div class="row-title">${esc(t.subject)}</div><div class="row-sub">${chips}</div>${progress}${help}${support ? `<div class="row-sub">${support}</div>` : ""}</div><div class="row-end"><span class="${dot === "orange" ? "orange-txt" : dot === "blue" ? "blue-txt" : "dim"}">${t.owner ? whoBtn(t.owner) : esc(stTxt)}</span>${acts}<span>${ago(t.updated_at)}</span></div></div>`;
      };
      const viewSwitch = `<div class="segmented">${[["list","列表"],["board","看板"],["dag","依赖图"]].map(([k,v])=>
        `<button class="seg-btn${state.taskView===k?" on":""}" data-view="${k}">${v}</button>`).join("")}</div>`;
      $("task-controls").innerHTML = viewSwitch + (state.taskView==="board" ? "" : $("task-controls").innerHTML);
      const graph = state.taskView==="dag" ? buildDagSvg(allTasks.filter(matches)) || '<p class="dim">当前任务之间暂无依赖</p>' : "";
      $("tasks-body").innerHTML = graph
        + (filtered.length ? `<div class="card"><div class="list">${filtered.map(renderRow).join("")}</div></div>` : '<div class="empty">当前筛选条件下没有匹配任务。 <button class="pill-btn sm" data-clear-filters>清除筛选</button></div>')
        + (doneMatches.length ? `<details class="disclosure standalone" data-k="tasks-done"><summary>已完成 / 已取消（${doneMatches.length} 项）</summary><div class="card" style="margin-top:8px"><div class="list">${doneMatches.map(renderRow).join("")}</div></div></details>` : "");

      if (state.taskView==="board") {
        const columns=[["ready","可认领"],["in_progress","推进中"],["review","待验收"],["blocked","被阻塞"],["completed","已完成"]];
        const stage=t=>t.status==="in_progress" && t.raw?.awaiting_review ? "review" : t.effective_status;
        const card=t=>{
          const actions=canWrite ? columns.map(([key])=>moveAction(t,key,d.viewer_login,d.viewer_alias)).filter(Boolean) : [];
          const labels={claim:"认领",done:"完成",release:"释放",review:"提交验收",resume:"继续推进"};
          return `<article class="card" draggable="${!!actions.length && !state.taskBusy}" data-move="${esc(t.id)}">
            ${renderRow(t)}<div class="move-actions">${actions.map(a=>`<button class="pill-btn sm" data-task-id="${esc(t.id)}" data-task-act="${a}" ${state.taskBusy?"disabled":""}>${labels[a]}</button>`).join("")}</div></article>`;
        };
        $("tasks-body").innerHTML=`<div class="lanes">${columns.map(([key,name])=>{
          const rows=allTasks.filter(t=>matches(t) && stage(t)===key);
          return `<section data-lane="${key}"><h3>${name} · ${rows.length}</h3>${rows.map(card).join("")}</section>`;
        }).join("")}</div>`;
      }
    }

    const pb = d.project_board, pw = $("projects-wrap");
    if (!pb || pb.status === "disabled") { pw.innerHTML = ""; return; }
    if (pb.status !== "ok") {
      const label = pb.status === "empty" ? "暂无开放项目" : pb.status === "missing_scope" ? "未授权 read:project" : "拉取异常";
      pw.innerHTML = `<details class="disclosure standalone" data-k="proj-note"><summary>GitHub Org Projects（${label}）</summary><p class="dim" style="font-size:12.5px;margin:6px 0 0 14px">${esc(pb.message || "组织下暂无开放的 GitHub Project。")}</p></details>`;
      return;
    }
    const items = (pb.items || []).filter((it) => !it.is_done && (!state.person || (it.assignees || []).some(matchPerson)));
    pw.innerHTML = `<div class="group-label">GitHub Org Projects <small>${(pb.projects || []).map((p) => extLink(p.url, esc(p.title))).join(" · ")}</small></div><div class="card"><div class="list">${items.length ? items.map((it) => `<div class="list-row padded"><span class="dot ${it.is_blocked ? "orange" : "blue"}"></span><div class="row-main"><div class="row-title">${extLink(it.url, esc(it.title))}</div><div class="row-sub"><span class="tag-soft${it.is_blocked ? " orange" : " blue"}">${esc(it.status)}</span>${it.repo ? `<span class="repo-chip">${esc(it.repo)}${it.number != null ? "#" + it.number : ""}</span>` : ""}</div></div><div class="row-end">${(it.assignees || []).map(whoBtn).join("、") || '<span class="dim">-</span>'}<span>${ago(it.updated_at)}</span></div></div>`).join("") : '<div class="list-row padded dim">暂无未完成项目项</div>'}</div></div>`;
  }

  // ---------- Tab 3: PR & Issue (Single Focused List via Sub-Segmented Control) ----------

  function renderQueueTab(d) {
    const createButton = (kind, item) => d.config_repo && d.task_board?.status !== "disabled"
      ? `<button type="button" class="pill-btn sm" data-create-from="${kind}:${esc(item.repo)}#${item.number}">转为任务</button>` : "";
    const prs = (d.prs || []).filter((pr) => matchPerson(pr.author) && matchQuery(`${pr.repo} #${pr.number} ${pr.title} ${pr.author} ${pr.head_ref}`));
    const trains = (d.trains || []).filter((tr) => matchPerson(tr.author) && matchQuery(`${tr.branch} ${tr.repos.join(" ")} ${tr.author} ${tr.headline}`));
    const is = d.issues_summary || { total: 0, assigned: 0, unassigned: 0, by_repo: [] };
    const allMatchedIssues = (d.issues || []).filter((iss) => (!state.issueRepo || iss.repo === state.issueRepo) && (state.issueMode === "all" || (state.issueMode === "unassigned" ? iss.assignees.length === 0 : iss.assignees.length > 0)) && (!state.person || matchPerson(iss.author) || (iss.assignees || []).some(matchPerson)) && matchQuery(`${iss.repo} #${iss.number} ${iss.title} ${iss.author}`));

    $("queue-meta").textContent = `${d.summary.open_pr_count} 待合 PR · ${d.summary.train_count} 列车 · ${is.unassigned} 未认领 Issue`;

    const subSeg = `<div class="segmented">
      <button type="button" class="seg-btn${state.queueSub === "prs" ? " on" : ""}" data-qsub="prs">待合 PR<span class="cnt">${prs.length}</span></button>
      <button type="button" class="seg-btn${state.queueSub === "trains" ? " on" : ""}" data-qsub="trains">合并列车<span class="cnt">${trains.length}</span></button>
      <button type="button" class="seg-btn${state.queueSub === "issues" ? " on" : ""}" data-qsub="issues">开放 Issue<span class="cnt">${d.summary.open_issue_count}</span></button>
    </div>`;

    let extraControls = "";
    if (state.queueSub === "issues") {
      const repoOpts = ['<option value="">全部仓库</option>'].concat((is.by_repo || []).map((r) => `<option value="${esc(r.repo)}"${state.issueRepo === r.repo ? " selected" : ""}>${esc(r.repo)} (${r.total})</option>`)).join("");
      extraControls = `<div class="filter-pills">
        <button type="button" class="filter-pill warn${state.issueMode === "unassigned" ? " on" : ""}" data-issue-mode="unassigned">未认领<span class="cnt">${is.unassigned}</span></button>
        <button type="button" class="filter-pill${state.issueMode === "assigned" ? " on" : ""}" data-issue-mode="assigned">已认领<span class="cnt">${is.assigned}</span></button>
        <button type="button" class="filter-pill${state.issueMode === "all" ? " on" : ""}" data-issue-mode="all">全部</button>
        <select class="apple-select" id="issue-repo-sel" aria-label="按仓库筛选">${repoOpts}</select>
      </div>`;
    }
    $("queue-controls").innerHTML = subSeg + extraControls;
    const radar = $("radar");
    const repos = (d.repos || []).filter(r => r.open_pr_count > 1 && prs.some(pr => pr.repo === r.name));
    radar.hidden = state.queueSub !== "prs" || !repos.length;
    radar.innerHTML = radar.hidden ? "" : `<details class="disclosure standalone">
      <summary>协作雷达 · 按仓检查多人修改的文件</summary>
      <p class="dim">按最近更新检查该仓最多 20 个开放 PR，每个取前 100 个文件，含未筛选的作者。路径相同不代表合并冲突。</p>
      ${repos.map(r => `<button type="button" class="pill-btn sm" data-scan="${esc(r.name)}">${esc(r.name)}</button>`).join(" ")}
      <div role="status"></div></details>`;
    radar.querySelectorAll("[data-scan]").forEach(btn => {
      btn.onclick = async () => {
        const out = radar.querySelector("[role=status]");
        const repo = btn.dataset.scan;
        const buttons = radar.querySelectorAll("[data-scan]");
        buttons.forEach(b => b.disabled = true);
        out.textContent = "正在检查 " + repo + "…";
        try {
          const res = await graphqlFetch(state.settings.token, OVERLAP_QUERY, {org: d.org, repo});
          if (state.data !== d || !out.isConnected) return;
          const result = fileOverlap(res.data.data?.repository?.pullRequests);
          const partial = result.incomplete || res.data.errors?.length;
          out.innerHTML = `<div class="group-label">${esc(repo)} · ${partial ? "数据不完整 · " : ""}已检测到 ${result.matches.length} 个重叠路径</div>
            ${result.matches.map(([path, list]) => `<div class="list-row padded"><div class="row-main">
              <div class="mono" style="overflow-wrap:anywhere">${esc(path)}</div>
              <div class="row-sub">${list.map(pr => extLink(pr.url, esc(pr.author.login + " #" + pr.number))).join(" · ")}</div>
            </div></div>`).join("")}`;
        } catch (error) {
          out.textContent = "检查失败，请重试 · " + error.message;
        } finally { buttons.forEach(b => b.disabled = false); }
      };
    });

    if (state.queueSub === "prs") {
      $("queue-body").innerHTML = prs.length
        ? `<div class="card"><div class="list">${prs.map((pr) => {
            const sub = [
              `<span class="repo-chip">${esc(pr.repo)}#${pr.number}</span>`,
              pr.head_ref ? `<span class="mono">${esc(pr.head_ref)}</span>` : "",
              pr.additions || pr.deletions ? `<span class="mono">+${pr.additions}/-${pr.deletions}</span>` : "",
              pr.is_draft ? '<span class="tag-soft">草稿</span>' : "",
              pr.project_status ? `<span class="tag-soft${pr.project_blocked ? " orange" : " blue"}">${esc(pr.project_status)}</span>` : "",
              ...(pr.task_ids || []).map((id) => `<span class="tag-soft blue mono">${esc(id)}</span>`),
            ].filter(Boolean).join("");
            const ci = pr.ci_state === "SUCCESS" ? '<span class="green-txt">通过</span>' : pr.ci_state === "FAILURE" || pr.ci_state === "ERROR" ? '<span class="red-txt">失败</span>' : pr.ci_state === "PENDING" ? '<span class="blue-txt">运行中</span>' : "";
            return `<div class="list-row padded"><span class="dot ${pr.is_draft ? "" : "blue"}"></span><div class="row-main"><div class="row-title">${extLink(pr.url, esc(pr.title))}</div><div class="row-sub">${sub}${detailBtn("pr/"+pr.repo+"/"+pr.number)}${createButton("pr", pr)}</div></div><div class="row-end">${ci}${whoBtn(pr.author)}<span>${ago(pr.updated_at)}</span></div></div>`;
          }).join("")}</div></div>`
        : '<div class="empty"><strong>没有待合 PR</strong>当前筛选条件下 PR 队列为空。 <button class="pill-btn sm" data-clear-filters>清除筛选</button></div>';
    } else if (state.queueSub === "trains") {
      $("queue-body").innerHTML = trains.length
        ? `<div class="card"><div class="list">${trains.map((tr) => `<div class="list-row padded"><span class="dot orange"></span><div class="row-main"><div class="row-title">${extLink(tr.url, esc(tr.branch), "mono")}${tr.cross_repo ? ` <span class="tag-soft orange">跨 ${tr.repos.length} 仓</span>` : ""}</div><div class="row-sub">${tr.repos.map((r) => `<span class="repo-chip">${esc(r)}</span>`).join("")}<span>${esc(tr.headline)}</span></div></div><div class="row-end">${whoBtn(tr.author)}<span>${ago(tr.updated_at)}</span></div></div>`).join("")}</div></div>`
        : '<div class="empty"><strong>合并列车队列为空</strong>当前没有等待合入的 <code>train/*</code> 分支。</div>';
    } else {
      const shown = allMatchedIssues.slice(0, state.issueExpand ? allMatchedIssues.length : 15);
      const more = allMatchedIssues.length > 15 ? `<div style="text-align:center;margin-top:12px"><button type="button" class="pill-btn" id="toggle-issues">${state.issueExpand ? "收起到前 15 条" : `展开全部 ${allMatchedIssues.length} 条`}</button></div>` : "";
      $("queue-body").innerHTML = shown.length
        ? `<div class="card"><div class="list">${shown.map((iss) => {
            const sub = [`<span class="repo-chip">${esc(iss.repo)}#${iss.number}</span>`, iss.project_status ? `<span class="tag-soft${iss.project_blocked ? " orange" : " blue"}">${esc(iss.project_status)}</span>` : "", ...(iss.task_ids || []).map((id) => `<span class="tag-soft blue mono">${esc(id)}</span>`), `<span>提出：${esc(iss.author)}</span>`].filter(Boolean).join("");
            const assignee = iss.assignees.length ? iss.assignees.map(whoBtn).join("、") : '<span class="orange-txt">未认领</span>';
            return `<div class="list-row padded"><span class="dot ${iss.assignees.length ? "green" : "orange"}"></span><div class="row-main"><div class="row-title">${extLink(iss.url, esc(iss.title))}</div><div class="row-sub">${sub}${detailBtn("issue/"+iss.repo+"/"+iss.number)}${createButton("issue", iss)}</div></div><div class="row-end">${assignee}<span>${ago(iss.updated_at)}</span></div></div>`;
          }).join("")}</div></div>${more}`
        : '<div class="empty"><strong>没有匹配的开放 Issue</strong> <button class="pill-btn sm" data-clear-filters>清除筛选</button></div>';
    }
  }

  // ---------- Tab 4: 仓库 (Inset Grouped Sections) ----------

  function renderReposTab(d) {
    $("repos-meta").textContent = `${d.summary.repo_active} 活跃 · ${d.summary.repo_quiet} 静默`;
    $("track-pills").innerHTML = `<div class="filter-pills">${[`<button type="button" class="filter-pill${state.track === "" ? " on" : ""}" data-track="">全部<span class="cnt">${d.summary.repo_total}</span></button>`].concat((d.tracks || []).map((t) => `<button type="button" class="filter-pill${state.track === t.id ? " on" : ""}" data-track="${esc(t.id)}">${esc(t.name)}<span class="cnt">${t.count}</span></button>`)).join("")}</div>`;

    const filtered = (d.repos || []).filter((r) => (!state.track || r.track === state.track) && (!state.person || (r.authors_7d || []).some(matchPerson)) && matchQuery(`${r.name} ${r.description} ${(r.latest_commit || {}).headline || ""} ${(r.authors_7d || []).join(" ")}`));
    const active = filtered.filter((r) => !r.is_quiet);
    const quiet = filtered.filter((r) => r.is_quiet);
    const byTrack = new Map();
    active.forEach((r) => { if (!byTrack.has(r.track)) byTrack.set(r.track, []); byTrack.get(r.track).push(r); });

    const repoRow = (r) => {
      const tags = [r.is_shared ? '<span class="tag-soft orange">公共</span>' : "", !r.is_private ? '<span class="tag-soft">公开</span>' : "", r.latest_release ? `<span class="tag-soft green mono">${esc(r.latest_release.tag)}</span>` : ""].filter(Boolean).join(" ");
      const latest = r.latest_commit && r.latest_commit.headline ? `${esc(r.latest_commit.headline)} · ${esc(r.latest_commit.author)}` : "暂无提交";
      const wip = [r.open_pr_count ? `<span class="blue-txt">${r.open_pr_count} PR</span>` : "", r.train_count ? `<span class="orange-txt">${r.train_count} 列车</span>` : "", r.open_issue_count ? `<span>${r.open_issue_count} Issue</span>` : ""].filter(Boolean).join(" · ");
      const auth = (r.authors_72h && r.authors_72h.length ? r.authors_72h : r.authors_7d || []).slice(0, 3).map(whoBtn).join("、");
      return `<div class="list-row padded"><div class="row-main"><div class="row-title" style="display:flex;align-items:center;gap:6px">${extLink(r.url, esc(r.name), "mono", r.description)}${tags}</div><div class="row-sub">${latest}${detailBtn("repo/"+r.name)}</div></div><div class="row-end">${wip || auth || '<span class="dim">-</span>'}<span>${r.latest_commit ? ago(r.latest_commit.committed_at) : ""}</span></div></div>`;
    };

    const groupsHtml = (d.tracks || [])
      .filter((t) => byTrack.has(t.id) && byTrack.get(t.id).length)
      .map((t) => `<div class="group-label">${esc(t.name)} <small>${byTrack.get(t.id).length}</small></div><div class="card"><div class="list">${byTrack.get(t.id).map(repoRow).join("")}</div></div>`)
      .join("");
    const quietHtml = quiet.length && layout.quiet!=="hide"
      ? `<details class="disclosure standalone" data-k="repos-quiet"><summary>静默仓库（${quiet.length} 个，近 ${d.quiet_days} 天无推送）</summary><div class="card" style="margin-top:8px"><div class="list">${quiet.map((r) => `<div class="list-row padded"><div class="row-main"><div class="row-title">${extLink(r.url, esc(r.name), "mono")}</div><div class="row-sub">${esc(r.track_name)}</div></div><div class="row-end"><span>${r.open_issue_count ? r.open_issue_count + " Issue" : ""}</span><span>${r.pushed_at ? ago(r.pushed_at) : "空仓库"}</span></div></div>`).join("")}</div></div></details>`
      : "";
    $("repos-body").innerHTML = (groupsHtml || '<div class="empty"><strong>没有匹配的活跃仓库</strong> <button class="pill-btn sm" data-clear-filters>清除筛选</button></div>') + quietHtml;
  }

  function bindDynamicEvents() {
    document.querySelectorAll("[data-view]").forEach(btn=>btn.onclick=()=>{
      state.taskView=btn.dataset.view; state.taskFilter="active"; render();
    });
    let dragging=null;
    const lanes=document.querySelectorAll("[data-lane]");
    const clear=()=>{dragging=null; lanes.forEach(el=>el.classList.remove("available"));};
    const permission=lane=>moveAction(dragging,lane.dataset.lane,state.data.viewer_login,state.data.viewer_alias);
    document.querySelectorAll("[data-move]").forEach(card=>{
      card.ondragstart=e=>{
        if (e.target!==card) return;
        dragging=state.data.task_board.tasks.find(t=>t.id===card.dataset.move);
        e.dataTransfer.setData("text/plain",card.dataset.move);
        lanes.forEach(el=>el.classList.toggle("available",!!permission(el)));
      };
      card.ondragend=clear;
    });
    lanes.forEach(lane=>{
      lane.ondragover=e=>{ if (dragging) e.preventDefault(); };
      lane.ondrop=e=>{
        if (!dragging) return;
        e.preventDefault();
        const action=permission(lane), task=dragging;
        clear();
        if (!action) { showToast("不能移至此列，请检查依赖和负责人",true); return; }
        mutateTask(task.id,action);
      };
    });
    document.querySelectorAll("[data-create-from]").forEach(btn => {
      btn.onclick = () => {
        if ($("tf-submit").disabled) return;
        const ref = parseTaskRefStr(btn.dataset.createFrom);
        if (!ref) return;
        const items = ref.kind === "pr" ? state.data.prs : state.data.issues;
        const source = items.find(item => item.repo === ref.repo && item.number === ref.number);
        if (!source) return;
        const dirty = ["subject", "repos", "refs", "priority", "blockers", "desc"].some(key => $("tf-" + key).value.trim());
        if (dirty && !window.confirm("将此引用追加到已有任务草稿？取消可保留原草稿。")) return;
        const draft = appendTaskSource({
          subject: $("tf-subject").value, repos: $("tf-repos").value, refs: $("tf-refs").value
        }, ref.kind, source);
        for (const [key, value] of Object.entries(draft)) $("tf-" + key).value = value;
        openModal("task-modal");
        $("tf-subject").focus();
      };
    });
    document.querySelectorAll("[data-inbox-task]").forEach(btn => {
      btn.onclick = () => {
        state.taskFilter = "active";
        state.taskView="list";
        state.highlightTaskId = btn.dataset.inboxTask;
        switchTab("tasks", true);
        render();
        document.querySelector(`[data-task-row="${CSS.escape(state.highlightTaskId)}"]`)?.scrollIntoView({block: "center"});
      };
    });
    document.querySelectorAll("[data-hotspot]").forEach((btn) => { btn.onclick = () => { state.expandedHotspot = state.expandedHotspot === btn.dataset.hotspot ? "" : btn.dataset.hotspot; renderPeopleTab(state.data); bindDynamicEvents(); }; });
    document.querySelectorAll("[data-person]").forEach((btn) => { btn.onclick = () => { state.person = state.person.toLowerCase() === btn.dataset.person.toLowerCase() ? "" : btn.dataset.person; render(); }; });
    document.querySelectorAll("[data-jump-tab]").forEach((btn) => { btn.onclick = () => { if (btn.dataset.jumpPerson) state.person = btn.dataset.jumpPerson; if (btn.dataset.jumpSub) state.queueSub = btn.dataset.jumpSub; switchTab(btn.dataset.jumpTab, true); render(); }; });
    document.querySelectorAll("[data-task-filter]").forEach((btn) => { btn.onclick = () => { state.taskFilter = btn.dataset.taskFilter; renderTasksTab(state.data); bindDynamicEvents(); }; });
    document.querySelectorAll("[data-task-act]").forEach((btn) => { btn.onclick = () => mutateTask(btn.dataset.taskId, btn.dataset.taskAct); });
    document.querySelectorAll("[data-dag-id]").forEach((n) => { n.onclick = () => { state.highlightTaskId = state.highlightTaskId === n.dataset.dagId ? "" : n.dataset.dagId; renderTasksTab(state.data); bindDynamicEvents(); const r = document.querySelector(`[data-task-row="${CSS.escape(n.dataset.dagId)}"]`); if (r) r.scrollIntoView({ behavior: "smooth", block: "center" }); }; });
    document.querySelectorAll("[data-qsub]").forEach((btn) => { btn.onclick = () => { state.queueSub = btn.dataset.qsub; renderQueueTab(state.data); bindDynamicEvents(); }; });
    document.querySelectorAll("[data-issue-mode]").forEach((btn) => { btn.onclick = () => { state.issueMode = btn.dataset.issueMode; state.issueExpand = false; renderQueueTab(state.data); bindDynamicEvents(); }; });
    const sel = $("issue-repo-sel"); if (sel) sel.onchange = () => { state.issueRepo = sel.value; state.issueExpand = false; renderQueueTab(state.data); bindDynamicEvents(); };
    const tb = $("toggle-issues"); if (tb) tb.onclick = () => { state.issueExpand = !state.issueExpand; renderQueueTab(state.data); bindDynamicEvents(); };
    document.querySelectorAll("[data-track]").forEach((btn) => { btn.onclick = () => { state.track = btn.dataset.track; renderReposTab(state.data); bindDynamicEvents(); }; });
  }

  function render() {
    const d = state.data; if (!d) return;
    const openDetails = new Set([...document.querySelectorAll("details[open][data-k]")].map((el) => el.dataset.k));
    $("brand-name").textContent = d.org || "协同看板";
    document.title = d.title || `${d.org} 协同看板`;

    const s = d.summary;
    const activeTasks = (s.task_ready || 0) + (s.task_in_progress || 0) + (s.task_blocked || 0);
    $("cnt-people").textContent = String(s.people_count || 0);
    $("cnt-tasks").textContent = activeTasks > 0 ? String(activeTasks) : "";
    $("cnt-queue").textContent = s.open_pr_count ? String(s.open_pr_count) : "";
    $("cnt-repos").textContent = String(s.repo_active || 0);

    if (state.person) {
      $("who-wrap").hidden = false;
      $("who-wrap").innerHTML = `<span class="who-pill">${esc(state.person)} <button type="button" id="clear-who" aria-label="清除筛选">${ICON_X}</button></span>`;
      $("clear-who").onclick = () => { state.person = ""; render(); };
    } else {
      $("who-wrap").hidden = true;
      $("who-wrap").innerHTML = "";
    }

    switchTab(state.tab, false);
    renderPeopleTab(d);
    renderTasksTab(d);
    renderQueueTab(d);
    renderReposTab(d);
    bindDynamicEvents();

    document.querySelectorAll("details[data-k]").forEach((el) => {
      if (openDetails.has(el.dataset.k)) el.open = true;
    });
  }

  async function refreshBoard(isManual, opts) {
    const options = opts || {};
    if (state.loading) return;
    if (!state.settings.token) { showAuthView(""); return; }
    const san = sanitizeToken(state.settings.token);
    if (!san.token) {
      if (options.rollbackSettings && state.data) {
        state.settings = options.rollbackSettings;
        showToast(san.error, true);
      } else {
        showAuthView(san.error);
      }
      return;
    }
    state.settings.token = san.token;
    state.loading = true;
    const requestSettings=state.settings;
    if (!$("auth-sec").hidden) {
      $("login-org").textContent = state.settings.org;
      $("auth-form").hidden = true;
      $("auth-err").hidden = true;
      $("loading-preview").hidden = false;
    }
    $("board-root").setAttribute("aria-busy","true");
    for (const id of ["wall-refresh","retry","settings-save"]) $(id).disabled=true;
    state.lastError = "";
    const btn = $("refresh-btn");
    btn.disabled = true; btn.classList.add("spin");
    const submitBtn = $("auth-submit");
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "连接中…"; }
    const { repo: cfgRepo, path: cfgPath } = parseConfigSpec(state.settings.configSpec);

    try {
      const board = await collectOrgBoard({
        token: san.token,
        org: state.settings.org,
        configRepo: cfgRepo,
        configPath: cfgPath,
        onProgress: (msg) => {
          const ap = $("auth-progress");
          if (ap && !$("auth-sec").hidden) { ap.textContent = msg; ap.hidden = false; }
        },
      });
      if (requestSettings!==state.settings) return;
      $("stale").hidden=true;
      const previous = state.data;
      const initial = !previous;
      if (initial) {
        state.taskView=layout.tasks;
        if (!location.hash) state.tab=layout.home;
        document.body.dataset.density=layout.density;
      }
      state.data = board;
      state.lastRefreshOkAt = Date.now();
      state.pendingDeferredRefresh = false;
      state.lastError = "";
      saveSettings(state.settings);
      showBoardView();
      render();
      notifyChanges(previous,board);
      if ($("wall").open) renderWall();
      if (initial) linkedDetail();
      else if ($("drawer").open) showDetail(trail.at(-1),false);
      btn.title="上次更新 · "+new Date(state.lastRefreshOkAt).toLocaleTimeString();
    } catch (e) {
      if (requestSettings!==state.settings) return;
      let msg = String((e && e.message) || e);
      if (e instanceof TypeError) {
        msg += "（如刚刚更新过页面，请按 Cmd+Shift+R / Ctrl+Shift+R 强制刷新页面）";
      }
      state.lastError = msg;
      if (options.rollbackSettings && state.data) {
        state.settings = options.rollbackSettings;
        showToast("保存并刷新失败：" + msg, true);
      } else if (!$("auth-sec").hidden || !state.data || (e && e.code === "INVALID_TOKEN")) {
        showAuthView(msg);
      } else {
        if ($("wall").open) renderWall();
        $("stale").hidden=false;
        $("stale-message").textContent="同步失败 · 当前显示 "+new Date(state.lastRefreshOkAt).toLocaleString()+" 的数据";
        $("stale-reason").textContent=msg;
      }
    } finally {
      // refreshBoard is single-flight. Logout and rollback can replace settings,
      // but only this call can release the loading lock.
      state.loading = false;
      $("loading-preview").hidden=true;
      $("board-root").setAttribute("aria-busy","false");
      for (const id of ["wall-refresh","retry","settings-save"]) $(id).disabled=false;
      $("auth-progress").hidden = true;
      btn.disabled = false; btn.classList.remove("spin");
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "登录看板"; }
    }
  }

  function catalog(d) {
    const items = [];
    const add = (id, type, title, lines, url, related) =>
      items.push({id, type, title, lines:lines.filter(Boolean), url, related});
    for (const p of d.people) add("person/"+p.login,"成员",p.login,
      [(p.prs || []).length+" 个 PR", (p.tasks || []).length+" 项任务", "最近活跃 · "+ago(p.last_active_at)],
      "https://github.com/"+encodeURIComponent(p.login), (p.repos || []).map(r=>"repo/"+r));
    for (const t of d.task_board?.tasks || []) add("task/"+t.id,"任务",t.id+" · "+t.subject,
      [t.owner || "未认领", t.description, t.notes, t.raw?.help, t.raw?.agent?.message, t.priority,
       t.unmet_blockers?.length && "等待 "+t.unmet_blockers.join("、")], t.raw?.agent?.artifact,
      ["person/"+t.owner,... (t.repos || []).map(r=>"repo/"+r),... (t.blocked_by || []).map(b=>"task/"+b)]);
    for (const [kind, rows] of [["pr",d.prs],["issue",d.issues]]) {
      for (const x of rows) add(kind+"/"+x.repo+"/"+x.number,kind==="pr"?"PR":"Issue",
        x.repo+" #"+x.number+" · "+x.title,
        ["作者 · "+x.author,x.head_ref && x.head_ref+" → "+x.base_ref,
         x.ci_state && "CI · "+x.ci_state,x.review_decision,
         x.assignees?.length && "负责人 · "+x.assignees.join("、"),x.labels?.join(" · "),
         "更新于 "+ago(x.updated_at)],x.url,
        ["repo/"+x.repo,"person/"+x.author,...(x.task_ids || []).map(id=>"task/"+id)]);
    }
    for (const r of d.repos) add("repo/"+r.name,"仓库",r.name,
      [r.description,r.open_pr_count+" 个 PR · "+r.open_issue_count+" 个 Issue",r.latest_commit?.headline],
      r.url,[]);
    return items;
  }
  const detailBtn = (id, label="详情") =>
    `<button type="button" class="pill-btn sm" data-detail="${esc(id)}">${esc(label)}</button>`;
  const trail = [];
  function showDetail(id, remember=true) {
    const items = catalog(state.data);
    const entry = items.find(x=>x.id===id);
    const drawer = $("drawer");
    if (!entry) { drawer.close(); showToast("当前数据中未找到此项",true); return; }
    if (remember && trail.at(-1)!==id) trail.push(id);
    const related = items.filter(x=>entry.related.includes(x.id) || x.related.includes(id));
    drawer.innerHTML = `<div class="detail-bar">
      <button class="pill-btn" id="detail-back" ${trail.length<2?"disabled":""}>返回</button>
      <span>${entry.type}</span><button class="pill-btn" id="detail-close">关闭</button></div>
      <h2 id="detail-title">${esc(entry.title)}</h2>
      ${entry.lines.map(line=>`<p>${esc(line)}</p>`).join("")}
      <div class="detail-bar">${entry.url?extLink(entry.url,entry.type==="任务"?"查看产物 ↗":"打开 GitHub ↗"):""}
        <button class="pill-btn" id="detail-copy">复制链接</button></div>
      ${related.length?"<h3>相关内容</h3>":""}
      ${related.map(x=>detailBtn(x.id,x.type+" · "+x.title)).join("")}`;
    $("detail-back").onclick = () => { trail.pop(); showDetail(trail.at(-1),false); };
    $("detail-close").onclick = () => drawer.close();
    $("detail-copy").onclick = async e => {
      const url = new URL(location.href);
      url.search = "";
      url.hash = state.tab+"?detail="+encodeURIComponent(id);
      const btn = e.currentTarget;
      try { await navigator.clipboard.writeText(url.href); btn.textContent="已复制"; }
      catch { window.prompt("复制详情链接",url.href); }
    };
    drawer.onkeydown = e => {
      if (!["ArrowDown","ArrowUp"].includes(e.key)) return;
      e.preventDefault();
      const group = items.filter(x=>x.type===entry.type);
      showDetail(group[(group.indexOf(entry)+(e.key==="ArrowDown"?1:-1)+group.length)%group.length].id);
    };
    if (!drawer.open) drawer.showModal();
    drawer.scrollTop=0;
    $("detail-close").focus();
  }
  function linkedDetail() {
    const id = new URLSearchParams(location.hash.split("?")[1] || "").get("detail");
    if (id && state.data) showDetail(id);
  }

  function setupPreview() {
    const tip = document.createElement("div");
    tip.id = "quick-preview";
    tip.hidden = true;
    tip.setAttribute("role","tooltip");
    document.body.append(tip);
    const selector = "[data-detail], [data-person], [data-inbox-task], #queue-body .row-title a, #people-body .row-title a";
    let timer, anchor;
    function hide() {
      clearTimeout(timer);
      tip.hidden = true;
      tip.replaceChildren();
      anchor?.removeAttribute("aria-describedby");
      anchor = null;
    }
    function schedule(e) {
      const el = e.target.closest?.(selector);
      if (!el || el.closest("dialog") || el === anchor || e.pointerType === "touch") return;
      hide();
      anchor = el;
      timer = setTimeout(() => {
        if (!el.isConnected || !state.data || !el.getClientRects().length) return hide();
        const {detail,person,inboxTask} = el.dataset;
        const id = detail || (person ? "person/"+person : inboxTask ? "task/"+inboxTask : "");
        const entry = catalog(state.data).find(x=>id ? x.id===id : el.href && x.url===el.href);
        if (!entry) return hide();
        tip.innerHTML = `<b>${esc(entry.title)}</b><p>${entry.lines.slice(0,3).map(esc).join(" · ")}</p>`;
        tip.hidden=false;
        el.setAttribute("aria-describedby",tip.id);
        const r=el.getBoundingClientRect();
        tip.style.left=Math.max(8,Math.min(innerWidth-tip.offsetWidth-8,r.left))+"px";
        tip.style.top=Math.max(8,r.bottom+tip.offsetHeight+12<innerHeight ? r.bottom+6 : r.top-tip.offsetHeight-6)+"px";
      },350);
    }
    for (const event of ["pointerover","pointermove","focusin"]) document.addEventListener(event,schedule);
    for (const event of ["pointerout","focusout"]) document.addEventListener(event,e=>{
      if (anchor?.contains(e.target) && !anchor.contains(e.relatedTarget)) hide();
    });
    for (const event of ["scroll","resize","keydown","pointerdown","blur"]) window.addEventListener(event,hide,true);
  }

  function renderWall() {
    const d=state.data;
    if (!d) return;
    const s=d.summary;
    const metrics=[["活跃成员",s.people_count],["待合 PR",s.open_pr_count],["未认领 Issue",d.issues_summary?.unassigned],["阻塞任务",s.task_blocked]];
    const tasks=(d.task_board?.tasks || []).filter(t=>!["completed","cancelled"].includes(t.effective_status));
    const prs=[...d.prs].sort((a,b)=>Number(["FAILURE","ERROR"].includes(b.ci_state))-Number(["FAILURE","ERROR"].includes(a.ci_state)));
    const row=(title,meta)=>`<div class="wall-row"><b>${esc(title)}</b><small>${esc(meta)}</small></div>`;
    $("wall-sync").textContent=(state.lastError?"刷新失败 · ":"")+"上次更新 "+new Date(state.lastRefreshOkAt).toLocaleTimeString();
    $("wall-grid").innerHTML=`<div class="metrics">${metrics.map(([label,n])=>`<div class="card">${label}<strong>${esc(n ?? "—")}</strong></div>`).join("")}</div>
      <div class="wall-cols"><section><h2>跨仓任务 · ${tasks.length}</h2>
      ${tasks.map(t=>row(t.id+" · "+t.subject,[t.owner || "未认领",t.unmet_blockers?.length?"等待 "+t.unmet_blockers.join("、"):t.raw?.awaiting_review?"待验收":t.effective_status==="ready"?"可认领":agentReport(t)?.label || "推进中"].join(" · "))).join("") || "暂无未完成任务"}</section>
      <section><h2>开放 PR · ${prs.length}</h2>
      ${prs.map(x=>row(x.title,[x.repo+" #"+x.number,x.author,x.ci_state].filter(Boolean).join(" · "))).join("") || "当前没有开放 PR"}</section></div>`;
  }

  function setupCommands() {
    const dialog = $("commands"), input = $("command-input"), list = $("command-list");
    let selected=0, results=[], recent=[];
    const actions = {
      w:["团队大屏",()=>{ renderWall(); $("wall").showModal(); }],
      n:["新建任务",()=>openModal("task-modal")],
      m:["与我有关",()=>{
        state.person=state.query=state.inboxGroup=$("search").value="";
        switchTab("people",true); render(); window.scrollTo(0,0);
      }],
      r:["刷新看板",()=>$("refresh-btn").click()],
      t:["切换外观",()=>$("theme-btn").click()]
    };
    function choose(i) {
      const hit=results[i];
      if (!hit) return;
      dialog.close();
      if (hit.run) hit.run();
      else {
        recent=[hit.id,...recent.filter(id=>id!==hit.id)].slice(0,6);
        showDetail(hit.id);
      }
    }
    function draw() {
      const query=input.value.trim().toLowerCase().replace(/^[@>]/,"").trim();
      const commands=Object.entries(actions).filter(([key])=>key!=="n" || !$("open-task-modal").hidden)
        .map(([key,[title,run]])=>({type:key.toUpperCase(),title,run}));
      const records=catalog(state.data);
      results=[...commands,...recent.map(id=>records.find(x=>x.id===id)).filter(Boolean),
        ...records.filter(x=>!recent.includes(x.id))]
        .filter(x=>query.split(/\s+/).every(q=>(x.type+" "+x.title).toLowerCase().includes(q))).slice(0,50);
      selected=0;
      list.innerHTML=results.map((x,i)=>`<button type="button" data-result="${i}" class="cmd-row" aria-current="${i===0}">
        <span>${esc(x.title)}</span><small>${recent.includes(x.id)?"最近 · ":""}${esc(x.type)}</small></button>`).join("") || "<p>没有匹配的操作或记录</p>";
      list.scrollTop=0;
    }
    function open() {
      if (!state.data || document.querySelector("dialog[open], .sheet-backdrop:not([hidden])")) return;
      input.value=""; draw(); dialog.showModal(); input.focus();
    }
    $("wall-open").onclick=actions.w[1];
    $("wall-refresh").onclick=()=>refreshBoard(true);
    $("wall-close").onclick=()=>$("wall").close();
    $("command-open").onclick=open;
    input.oninput=draw;
    list.onclick=e=>{
      const btn=e.target.closest("[data-result]");
      if (btn) choose(Number(btn.dataset.result));
    };
    input.onkeydown=e=>{
      if (e.isComposing || !results.length) return;
      if (e.key==="Enter") { e.preventDefault(); choose(selected); }
      if (!["ArrowUp","ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      list.children[selected].setAttribute("aria-current","false");
      selected=(selected+(e.key==="ArrowDown"?1:-1)+results.length)%results.length;
      list.children[selected].setAttribute("aria-current","true");
      list.children[selected].scrollIntoView({block:"nearest"});
    };
    document.addEventListener("keydown",e=>{
      if ($("board-root").hidden || !state.data || e.isComposing || e.repeat || e.altKey || e.shiftKey ||
        document.querySelector("dialog[open], .sheet-backdrop:not([hidden])")) return;
      const key=e.key.toLowerCase();
      if (e.metaKey || e.ctrlKey) {
        if (key==="k") { e.preventDefault(); open(); }
        return;
      }
      if (e.target.closest("input, textarea, select, [contenteditable]") || (key==="n" && $("open-task-modal").hidden)) return;
      if (Object.hasOwn(actions,key)) actions[key][1]();
    });
    $("logout-btn").addEventListener("click",()=>{ recent=[]; results=[]; list.replaceChildren(); });
  }

  let notices=[];
  function notifyChanges(before, after) {
    const btn=$("updates-btn");
    btn.hidden=!after;
    if (!after || !before || before.org!==after.org || before.viewer_login!==after.viewer_login ||
        before.config_repo!==after.config_repo || before.config_branch!==after.config_branch) {
      notices=[];
      $("updates").close();
      $("notice-list").replaceChildren();
    }
    const changes=after ? boardChanges(before,after) : [];
    const now=new Date().toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
    notices=[...changes.map(x=>({...x,now,read:false})),...notices].slice(0,60);
    const unread=notices.filter(x=>!x.read).length;
    btn.dataset.count=unread ? String(unread) : "";
    btn.setAttribute("aria-label","通知 · "+unread+" 条未读");
    function draw() {
      const ids=new Set(catalog(state.data).map(x=>x.id));
      $("notice-list").innerHTML=notices.map((x,i)=>
        `<button class="cmd-row" data-notice="${i}" ${ids.has(x.id)?"":"disabled"}><span>${x.read?"":"● "}${esc(x.title)}</span>
          <small>${x.label} · ${esc(x.now)}</small></button>`).join("") || "<p>本次打开后暂无变化</p>";
    }
    if ($("updates").open) draw();
    btn.onclick=()=>{ draw(); $("updates").showModal(); };
    $("notice-list").onclick=e=>{
      const row=e.target.closest("[data-notice]");
      if (!row) return;
      const item=notices[Number(row.dataset.notice)];
      item.read=true;
      $("updates").close();
      notifyChanges(state.data,state.data);
      showDetail(item.id);
    };
    $("mark-all").onclick=()=>{
      notices.forEach(x=>x.read=true);
      notifyChanges(state.data,state.data);
    };
    if (!changes.length) return;
    const ids=new Set(changes.map(x=>x.id));
    document.querySelectorAll("[data-detail]").forEach(el=>{
      if (ids.has(el.dataset.detail)) el.closest(".list-row")?.classList.add("changed");
    });
  }

  function boot() {
    $("retry").onclick=()=>refreshBoard(true);
    $("board-root").addEventListener("click",e=>{
      if (!e.target.closest("[data-clear-filters]")) return;
      state.query=state.person=state.track=state.issueRepo=$("search").value="";
      state.issueMode="all";
      state.taskFilter="active";
      render();
    });
    $("system-theme").onclick=()=>{
      delete document.documentElement.dataset.theme;
      try { localStorage.removeItem(THEME_KEY); } catch {}
      syncThemeIcon();
      $("layout-status").textContent="外观已跟随系统";
    };
    $("layout-save").onclick=()=>{
      for (const key of Object.keys(layoutOptions)) layout[key]=$("layout-"+key).value;
      document.body.dataset.density=layout.density;
      state.taskView=layout.tasks;
      render();
      try {
        localStorage.setItem(layoutKey,JSON.stringify(layout));
        $("layout-status").textContent="已保存 · 默认首页在无链接参数时生效";
      } catch { $("layout-status").textContent="仅本次打开有效"; }
    };
    setupCommands();
    setupPreview();
    document.addEventListener("click", e => {
      const btn = e.target.closest("[data-detail]");
      if (btn && state.data) showDetail(btn.dataset.detail);
    });
    $("drawer").onclose = () => {
      trail.length = 0;
      if (location.hash.includes("?detail=")) switchTab(state.tab,true);
    };
    initTheme();
    document.querySelectorAll("[data-tab]").forEach((btn) => { btn.onclick = () => switchTab(btn.dataset.tab, true); });
    $("nav-tabs-wrap").addEventListener("keydown", e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      const tabs = [...$("nav-tabs-wrap").querySelectorAll("[data-tab]")];
      const i = tabs.indexOf(e.target);
      if (i < 0) return;
      e.preventDefault();
      const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 :
        (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus();
      tabs[next].click();
    });
    window.addEventListener("hashchange", () => { if (state.data) { switchTab(initialTabFromHash(), false); linkedDetail(); } });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => { btn.onclick = () => closeModal(btn.dataset.closeModal); });
    document.querySelectorAll(".sheet-backdrop").forEach((bd) => { bd.addEventListener("click", (e) => { if (e.target === bd) bd.hidden = true; }); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeModal("settings-modal"); closeModal("task-modal"); } });

    $("open-task-modal").onclick = () => openModal("task-modal");
    $("settings-btn").onclick = () => openModal("settings-modal");
    $("refresh-btn").onclick = () => refreshBoard(true);
    $("task-create-form").addEventListener("submit", submitNewTask);

    $("in-org").oninput = () => {
      $("login-org").textContent = $("in-org").value.trim() || DEFAULT_CONFIG.org;
    };
    $("auth-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const rawTok = $("in-token").value;
      const san = sanitizeToken(rawTok);
      state.settings = {
        org: $("in-org").value.trim() || DEFAULT_CONFIG.org,
        configSpec: $("in-config").value.trim(),
        token: san.token,
        sessionOnly: !$("remember-login").checked,
        autoRefresh: $("in-autorefresh").checked,
      };
      if (!san.token) { showAuthView(san.error); return; }
      $("in-token").value = san.token;
      refreshBoard(true, { persistOnSuccess: true });
    });

    $("settings-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const prevSettings = Object.assign({}, state.settings);
      const rawNext = $("st-token").value.trim();
      const nextTok = rawNext || state.settings.token;
      const san = sanitizeToken(nextTok);
      if (!san.token) {
        const errEl = $("settings-err");
        errEl.textContent = san.error;
        errEl.hidden = false;
        return;
      }
      $("settings-err").hidden = true;
      state.settings = {
        org: $("st-org").value.trim() || DEFAULT_CONFIG.org,
        configSpec: $("st-config").value.trim(),
        token: san.token,
        sessionOnly: $("st-session").checked,
        autoRefresh: $("st-autorefresh").checked,
      };
      closeModal("settings-modal");
      refreshBoard(true, { persistOnSuccess: true, rollbackSettings: prevSettings });
    });

    $("logout-btn").onclick = () => {
      clearSettings();
      state.settings = Object.assign(loadSettings(), { token: "" });
      state.data = null;
      showAuthView("");
      showToast("已退出并清除 Token", false);
    };

    let searchTimer = null;
    $("search").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { state.query = $("search").value; render(); }, 100);
    });

    setInterval(() => {
      if (!state.data || !state.settings.autoRefresh || !state.settings.token) return;
      if (document.hidden) { state.pendingDeferredRefresh = true; return; }
      if (Date.now() - state.lastRefreshOkAt >= AUTO_REFRESH_MS) refreshBoard(false);
    }, 30000);

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.data && state.settings.autoRefresh && state.settings.token) {
        if (state.pendingDeferredRefresh || Date.now() - state.lastRefreshOkAt >= AUTO_REFRESH_MS) refreshBoard(false);
      }
    });

    if (state.settings.token) refreshBoard(false);
    else showAuthView("");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})(typeof window !== "undefined" ? window : globalThis);
