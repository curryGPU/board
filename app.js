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
    return {
      repo: raw.slice(0, idx).trim(),
      path: raw.slice(idx + 1).trim() || "main:board.config.json",
    };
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
    const mapped = aliases[raw] || raw;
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
    const mapped = aliases[raw] || raw;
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
    let resp;
    try {
      resp = await fn(GRAPHQL_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables: variables || {} }),
      });
    } catch (e) {
      const err = new Error(`网络请求失败（请检查网络连接或浏览器插件是否拦截 api.github.com）：${e.message || e}`);
      err.code = "NETWORK_ERROR";
      throw err;
    }

    const headerLimit = {
      remaining: resp.headers && resp.headers.get ? Number(resp.headers.get("X-RateLimit-Remaining")) : NaN,
      limit: resp.headers && resp.headers.get ? Number(resp.headers.get("X-RateLimit-Limit")) : NaN,
      scopes: resp.headers && resp.headers.get ? resp.headers.get("X-OAuth-Scopes") || "" : "",
    };

    if (resp.status === 401) {
      const err = new Error("Token 无效或已过期（HTTP 401），请检查后重新粘贴。");
      err.code = "INVALID_TOKEN";
      throw err;
    }
    if (resp.status === 403) {
      const txt = await resp.text().catch(() => "");
      const err = new Error(`GitHub 拒绝访问（HTTP 403）：${txt.slice(0, 180) || "可能触发速率限制或 Token 权限不足"}`);
      err.code = "FORBIDDEN";
      throw err;
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      const err = new Error(`GitHub GraphQL 请求失败（HTTP ${resp.status}）：${txt.slice(0, 180)}`);
      err.code = "HTTP_ERROR";
      throw err;
    }

    const json = await resp.json();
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
        Authorization: `bearer ${token}`,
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

    const aliases = {};
    for (const [k, v] of Object.entries(cfg.aliases || {})) aliases[String(k)] = String(v);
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
    const cleanToken = String(token || "").trim();
    const targetOrg = String(org || DEFAULT_CONFIG.org).trim();
    const cfgRepo = String(configRepo || "").trim();
    const cfgExpr = String(configPath || "main:board.config.json").trim();
    if (!cleanToken) throw new Error("请先填入 GitHub Personal Access Token");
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
        const msg =
          (payload.errors && payload.errors[0] && payload.errors[0].message) ||
          `无法访问组织 "${targetOrg}"，请确认你是成员且 Token 已勾选 repo 和 read:org`;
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
    const aliases = {};
    for (const [k, v] of Object.entries(cfg.aliases || {})) aliases[String(k)] = String(v);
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
    board.config_loaded = configLoaded;
    board.config_source = configLoaded ? `${targetOrg}/${cfgRepo}:${cfgExpr}` : "";
    board.config_repo = cfgRepo;
    board.config_branch = branchPart || "main";
    board.tasks_dir = (cfg.tasks && cfg.tasks.dir) || "tasks";
    board.rate_limit = lastRateLimit;
    return board;
  }

  // Export core engine for Node.js tests
  const exported = {
    DEFAULT_CONFIG,
    BOOT_CONFIG_QUERY,
    REPOS_GRAPHQL_QUERY,
    PROJECTS_GRAPHQL_QUERY,
    parseConfigSpec,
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

  // ---------- Browser UI Controller (Calm 4-Tab Redesign) ----------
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

  const VALID_TABS = new Set(["people", "tasks", "queue", "repos"]);
  function initialTabFromHash() {
    const h = String(window.location.hash || "").replace(/^#/, "");
    return VALID_TABS.has(h) ? h : "people";
  }

  function readQueryDefaults() {
    const sp = new URLSearchParams(window.location.search || "");
    return {
      org: sp.get("org") || DEFAULT_CONFIG.org,
      configSpec: sp.get("config") !== null ? sp.get("config") : `${DEFAULT_CONFIG.config_repo}:${DEFAULT_CONFIG.config_path}`,
    };
  }

  function loadSettings() {
    const q = readQueryDefaults();
    const defaults = {
      org: q.org,
      configSpec: q.configSpec,
      token: "",
      sessionOnly: false,
      autoRefresh: true,
    };
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY) || window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      return Object.assign({}, defaults, JSON.parse(raw));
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
    loading: false,
    pendingDeferredRefresh: false,
    lastRefreshOkAt: 0,
    lastError: "",
    expandedHotspot: "",
    track: "",
    person: "",
    query: "",
    taskFilter: "active",
    showTaskForm: false,
    taskBusy: "",
    highlightTaskId: "",
    projectStatus: "__active__",
    issueMode: "unassigned",
    issueRepo: "",
    issueExpand: false,
  };

  function syncThemeLabel() {
    const cur = document.documentElement.dataset.theme;
    const isDark =
      cur === "dark" ||
      (!cur && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    $("theme-btn").textContent = isDark ? "浅色" : "深色";
  }

  function initTheme() {
    try {
      const saved = window.localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
    } catch (_) {}
    syncThemeLabel();
    $("theme-btn").onclick = () => {
      const cur = document.documentElement.dataset.theme;
      const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      const next = cur ? (cur === "dark" ? "light" : "dark") : sysDark ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch (_) {}
      syncThemeLabel();
    };
  }

  function showToast(msg, isErr) {
    const el = $("toast");
    el.textContent = msg;
    el.className = "toast" + (isErr ? " err" : "");
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => {
      el.hidden = true;
    }, 4500);
  }

  function updateHeaderSummary() {
    const d = state.data;
    if (!d) return;
    $("page-title").textContent = d.title || `${d.org} 协同看板`;
    document.title = d.title || `${d.org} 协同看板`;
    const sub = $("sub");
    sub.textContent = `${d.summary.people_count} 人活跃 · ${d.summary.repo_active} 仓有动态 · ${ago(d.generated_at)}更新`;
    const rl = d.rate_limit;
    const bits = [
      d.viewer_login ? `当前登录：@${d.viewer_login}` : "",
      d.config_loaded ? `配置：${d.config_source}` : "通用分组模式",
      rl && Number.isFinite(rl.remaining) ? `GraphQL 剩余：${rl.remaining}/${rl.limit}` : "",
      state.settings.autoRefresh ? "每 5 分钟自动刷新（后台暂停）" : "自动刷新已关闭",
      state.lastError ? `上次刷新失败：${state.lastError}` : "",
    ].filter(Boolean);
    sub.title = bits.join(" · ");
  }

  function showAuthView(errorMsg) {
    $("auth-sec").hidden = false;
    $("board-root").hidden = true;
    $("tab-bar").hidden = true;
    $("refresh-btn").hidden = true;
    $("settings-btn").hidden = true;
    $("page-title").textContent = "内部协同看板";
    $("sub").textContent = "纯前端直连 GitHub API · 公开页面零私有数据";
    $("sub").title = "";

    $("in-org").value = state.settings.org || DEFAULT_CONFIG.org;
    $("in-config").value = state.settings.configSpec !== undefined ? state.settings.configSpec : `${DEFAULT_CONFIG.config_repo}:${DEFAULT_CONFIG.config_path}`;
    $("in-token").value = state.settings.token || "";
    $("in-session").checked = Boolean(state.settings.sessionOnly);
    $("in-autorefresh").checked = Boolean(state.settings.autoRefresh);

    const errBox = $("auth-err");
    if (errorMsg) {
      errBox.textContent = errorMsg;
      errBox.hidden = false;
    } else {
      errBox.hidden = true;
      errBox.textContent = "";
    }

    const meta = $("settings-meta");
    if (state.data) {
      const rl = state.data.rate_limit;
      const items = [
        state.data.viewer_login ? `身份：@${esc(state.data.viewer_login)}` : "",
        state.data.config_loaded ? `私有配置：已加载` : `私有配置：未加载`,
        rl && Number.isFinite(rl.remaining) ? `API 剩余：${rl.remaining}/${rl.limit}` : "",
        state.data.generated_at ? `上次拉取：${ago(state.data.generated_at)}` : "",
      ].filter(Boolean);
      meta.innerHTML = items.map((x) => `<span>${x}</span>`).join("");
      meta.hidden = !items.length;
    } else {
      meta.hidden = true;
    }
    $("back-to-board-btn").hidden = !state.data;
  }

  function showBoardView() {
    $("auth-sec").hidden = true;
    $("board-root").hidden = false;
    $("tab-bar").hidden = false;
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
    return `<button type="button" class="who-link${active ? " active" : ""}" data-person="${esc(login)}" title="按 ${esc(login)} 筛选">${esc(login)}</button>`;
  };
  const matchQuery = (haystack) => {
    const q = state.query.trim().toLowerCase();
    return !q || String(haystack || "").toLowerCase().includes(q);
  };
  const matchPerson = (login) => !state.person || String(login || "").toLowerCase() === state.person.toLowerCase();

  function buildPersonWorkstreams(person) {
    const rows = [];
    const seenRepo = new Set();

    // 1. Claimed in-progress shared tasks
    (person.tasks || []).forEach((t) => {
      const repoLabel = (t.repos || []).join(", ") || "跨仓";
      (t.repos || []).forEach((r) => seenRepo.add(r));
      rows.push({
        kind: "task",
        kindLabel: "任务",
        kindCls: "acc",
        repo: repoLabel,
        text: `${t.id} ${t.subject}`,
        url: "",
        at: t.updated_at,
        ts: t.updated_ts || 0,
      });
    });

    // 2. Open PRs grouped per repo (if > 3 in one repo, cap to 2 + overflow link)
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
        rows.push({
          kind: "pr",
          kindLabel: pr.is_draft ? "草稿" : "PR",
          kindCls: pr.is_draft ? "muted" : "acc",
          repo,
          text: `#${pr.number} ${pr.title}`,
          url: pr.url,
          at: pr.updated_at,
          ts: pr.updated_ts || 0,
        });
      }
      if (list.length > 3) {
        rows.push({
          kind: "pr-more",
          kindLabel: "PR",
          kindCls: "acc",
          repo,
          text: `另有 ${list.length - 2} 个待合 PR`,
          jumpTab: "queue",
          jumpPerson: person.login,
          at: list[2].updated_at,
          ts: (list[2].updated_ts || 0) - 0.1,
        });
      }
    }

    // 3. Waiting merge trains rolled up 1 line per repo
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
      const top = list[0];
      rows.push({
        kind: "train",
        kindLabel: `${list.length} 列车`,
        kindCls: "warn",
        repo,
        text: top.headline || top.branch,
        url: top.url,
        at: top.updated_at,
        ts: top.updated_ts || 0,
      });
    }

    // 4. Assigned open issues (1 line each if any)
    (person.assigned_issues || []).forEach((iss) => {
      seenRepo.add(iss.repo);
      rows.push({
        kind: "issue",
        kindLabel: "Issue",
        kindCls: "muted",
        repo: iss.repo,
        text: `#${iss.number} ${iss.title}`,
        url: iss.url,
        at: iss.updated_at,
        ts: iss.updated_ts || 0,
      });
    });

    // 5. Recent direct main / release (1 line per repo; skip repos already shown unless it has a release tag)
    (person.recent_main || []).forEach((rm) => {
      if (seenRepo.has(rm.repo) && !rm.latest_release_tag) return;
      seenRepo.add(rm.repo);
      rows.push({
        kind: rm.latest_release_tag ? "release" : "main",
        kindLabel: rm.latest_release_tag ? rm.latest_release_tag : `${rm.commits_7d} 提交`,
        kindCls: rm.latest_release_tag ? "acc" : "muted",
        repo: rm.repo,
        text: rm.latest_headline || "主干推进",
        url: rm.latest_release_url || rm.latest_url || rm.repo_url,
        at: rm.latest_at,
        ts: rm.latest_ts || 0,
      });
    });

    rows.sort((a, b) => {
      const rank = { task: 0, pr: 1, "pr-more": 1, train: 2, issue: 3, release: 4, main: 5 };
      const ra = rank[a.kind] ?? 9;
      const rb = rank[b.kind] ?? 9;
      return ra - rb || (b.ts || 0) - (a.ts || 0);
    });
    return rows;
  }

  // ---------- Tab 1: 谁在推进 ----------

  function renderPeopleTab(d) {
    // 1. Slim collision strip: ONLY true multi-author overlaps (author_count >= 2)
    const collisions = (d.hotspots || []).filter((h) => {
      if (h.author_count < 2) return false;
      if (state.person && !(h.participants || []).some((p) => matchPerson(p.login))) return false;
      return matchQuery(`${h.repo} ${(h.participants || []).map((p) => p.login).join(" ")}`);
    });
    const strip = $("collision-strip");
    if (!collisions.length) {
      strip.hidden = true;
      strip.innerHTML = "";
    } else {
      strip.hidden = false;
      const activeHot = collisions.find((h) => h.repo === state.expandedHotspot);
      const chips = collisions
        .map((h) => `<button type="button" class="c-chip${activeHot && activeHot.repo === h.repo ? " on" : ""}" data-hotspot="${esc(h.repo)}">${esc(h.repo)}<span>${h.author_count}人</span></button>`)
        .join("");
      let detail = "";
      if (activeHot) {
        const rows = (activeHot.participants || [])
          .map((p) => {
            const summary = (p.items || [])
              .slice(0, 2)
              .map((it) => `${extLink(it.url, esc(it.label), "mono", it.title)}${it.title ? ` <span class="dim">${esc(it.title)}</span>` : ""}`)
              .join(" · ");
            const extra = p.total_items > 2 ? ` <span class="dim">等 ${p.total_items} 项</span>` : "";
            return `<tr><td class="nowrap"><b>${whoBtn(p.login)}</b></td><td>${summary}${extra}</td><td class="n dim">${ago(p.items && p.items[0] ? p.items[0].at : "")}</td></tr>`;
          })
          .join("");
        detail = `<div class="collision-detail scroll"><table class="t"><tbody>${rows}</tbody></table></div>`;
      }
      strip.innerHTML = `<div class="collision-strip"><div class="collision-head"><span class="lbl">多人并行改动（${d.hotspot_hours}h）</span>${chips}<span class="dim" style="font-size:12px;margin-left:auto">${activeHot ? "再次点击收起" : "点击仓名展开"}</span></div>${detail}</div>`;
    }

    // 2. Calm person cards
    const list = (d.people || []).filter((p) => {
      if (!matchPerson(p.login)) return false;
      const hay = [
        p.login,
        ...(p.repos || []),
        ...(p.tasks || []).map((t) => `${t.id} ${t.subject}`),
        ...(p.prs || []).map((x) => `${x.repo} #${x.number} ${x.title}`),
        ...(p.trains || []).map((x) => `${x.branch} ${x.headline}`),
        ...(p.recent_main || []).map((x) => `${x.repo} ${x.latest_headline}`),
      ].join(" ");
      return matchQuery(hay);
    });
    if (!list.length) {
      $("people-body").innerHTML = '<div class="empty">当前筛选条件下没有活跃成员。</div>';
      return;
    }

    const cards = list.map((p) => {
      const c = p.counts || {};
      const subBits = [
        c.tasks ? `${c.tasks} 任务` : "",
        c.prs ? `${c.prs} PR` : "",
        c.trains ? `${c.trains} 列车` : "",
        c.assigned_issues ? `${c.assigned_issues} Issue` : "",
        p.repos && p.repos.length ? `${p.repos.length} 仓活跃` : "",
      ].filter(Boolean).join(" · ");

      const workstreams = buildPersonWorkstreams(p);
      const headRows = workstreams.slice(0, 5);
      const tailRows = workstreams.slice(5);
      const branches = p.branches || [];

      const renderWs = (ws) => {
        const inner = ws.jumpTab
          ? `<button type="button" class="ws-more-link" data-jump-tab="${esc(ws.jumpTab)}" data-jump-person="${esc(ws.jumpPerson || "")}">${esc(ws.text)}</button>`
          : ws.url
          ? extLink(ws.url, esc(ws.text), "", ws.text)
          : `<span class="ws-txt" title="${esc(ws.text)}">${esc(ws.text)}</span>`;
        return `<li class="ws-row"><span class="ws-repo" title="${esc(ws.repo)}">${esc(ws.repo)}</span><div class="ws-main"><span class="ws-kind ${ws.kindCls}">${esc(ws.kindLabel)}</span>${inner}</div><span class="ws-age">${ago(ws.at)}</span></li>`;
      };

      const foldParts = [];
      if (tailRows.length) foldParts.push(`另有 ${tailRows.length} 项动态`);
      if (branches.length) foldParts.push(`${branches.length} 个开发分支`);
      const foldHtml = foldParts.length
        ? `<details class="fold" data-k="p-${esc(p.login)}"><summary>${esc(foldParts.join("、"))}</summary>
            ${tailRows.length ? `<ul class="ws-list" style="margin-top:6px">${tailRows.map(renderWs).join("")}</ul>` : ""}
            ${branches.length ? `<ul class="branch-list">${branches.slice(0, 20).map((b) => `<li><span class="mono dim">${esc(b.repo)}</span>${extLink(b.url, esc(b.name + (b.collapsed_count ? ` (+${b.collapsed_count})` : "")), "mono", b.headline)}</li>`).join("")}${branches.length > 20 ? `<li class="dim">其余 ${branches.length - 20} 个分支已省略</li>` : ""}</ul>` : ""}
          </details>`
        : "";

      return `<div class="card person-card">
        <h3>${whoBtn(p.login)}<span class="age">${ago(p.last_active_at)}</span></h3>
        <div class="person-sub">${esc(subBits || "近期活跃")}</div>
        ${headRows.length ? `<ul class="ws-list">${headRows.map(renderWs).join("")}</ul>` : '<p class="dim" style="margin:0;font-size:12.5px">暂无主线动态</p>'}
        ${foldHtml}
      </div>`;
    });
    $("people-body").innerHTML = `<div class="wall">${cards.join("")}</div>`;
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
      const t = byId.get(id);
      const deps = ((t && t.blocked_by) || []).filter((b) => byId.has(b));
      const d = deps.length ? 1 + Math.max(...deps.map((b) => getDepth(b, seen))) : 0;
      depth.set(id, d);
      return d;
    };
    tasks.forEach((t) => getDepth(t.id, new Set()));
    const layers = [];
    tasks.forEach((t) => {
      const l = depth.get(t.id) || 0;
      if (!layers[l]) layers[l] = [];
      layers[l].push(t);
    });
    const nodeW = 196, nodeH = 48, gapX = 56, gapY = 18, pad = 16;
    const maxRows = Math.max(1, ...layers.map((l) => (l || []).length));
    const width = pad * 2 + layers.length * nodeW + Math.max(0, layers.length - 1) * gapX;
    const height = pad * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;
    const pos = new Map();
    layers.forEach((layer, li) => {
      const arr = layer || [];
      const colH = arr.length * nodeH + Math.max(0, arr.length - 1) * gapY;
      const startY = pad + (height - pad * 2 - colH) / 2;
      arr.forEach((t, ri) => pos.set(t.id, { x: pad + li * (nodeW + gapX), y: startY + ri * (nodeH + gapY) }));
    });
    const edges = [];
    tasks.forEach((t) => {
      const dst = pos.get(t.id);
      (t.blocked_by || []).forEach((bid) => {
        const src = pos.get(bid);
        if (!src || !dst) return;
        const bt = byId.get(bid);
        const done = bt && (bt.effective_status === "completed" || bt.effective_status === "cancelled");
        const x1 = src.x + nodeW, y1 = src.y + nodeH / 2, x2 = dst.x, y2 = dst.y + nodeH / 2;
        const mx = (x1 + x2) / 2;
        edges.push(`<path class="w${done ? " ref" : ""}" d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" marker-end="url(#dag-arr)"/>`);
      });
    });
    const statusLabel = { ready: "可认领", in_progress: "推进中", blocked: "被阻塞", completed: "已完成", cancelled: "已取消" };
    const nodes = tasks.map((t) => {
      const p = pos.get(t.id);
      const cls = t.effective_status === "completed" ? "box ref" : t.effective_status === "in_progress" ? "box hl" : t.effective_status === "blocked" ? "box off" : "box";
      const title = t.subject.length > 15 ? t.subject.slice(0, 14) + "…" : t.subject;
      return `<g class="dag-node" data-dag-id="${esc(t.id)}" transform="translate(${p.x},${p.y})"><rect class="${cls}" width="${nodeW}" height="${nodeH}" rx="6"/><text class="t" x="10" y="19" style="font-size:12px">${esc(t.id)} · ${esc(statusLabel[t.effective_status] || t.effective_status)}</text><text class="s" x="10" y="37">${esc(title)}</text></g>`;
    });
    return `<div class="card dag-wrap"><svg class="dg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><marker id="dag-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--accent)"/></marker></defs>${edges.join("")}${nodes.join("")}</svg></div>`;
  }

  async function mutateTask(taskId, action) {
    const d = state.data;
    if (!d || !d.config_repo || !state.settings.token) {
      showToast("未配置私有任务仓，无法写入", true);
      return;
    }
    const existing = ((d.task_board && d.task_board.tasks) || []).find((x) => x.id === taskId);
    if (!existing) return;
    const now = isoUtc(Date.now() / 1000);
    const me = d.viewer_login || "unknown";
    const taskJson = {
      id: existing.id,
      subject: existing.subject,
      description: existing.description || "",
      status: existing.status,
      owner: existing.owner || "",
      priority: existing.priority || "",
      repos: existing.repos || [],
      blocked_by: existing.blocked_by || [],
      refs: existing.raw_refs || [],
      notes: existing.notes || "",
      created_by: existing.created_by || me,
      created_at: existing.created_at || now,
      updated_at: now,
    };
    let msg = `task(${taskId}): update ${existing.subject}`;
    if (action === "claim") {
      taskJson.status = "in_progress";
      taskJson.owner = me;
      msg = `task(${taskId}): claim @${me}`;
    } else if (action === "release") {
      taskJson.status = "pending";
      taskJson.owner = "";
      msg = `task(${taskId}): release`;
    } else if (action === "done") {
      taskJson.status = "completed";
      msg = `task(${taskId}): done ${existing.subject}`;
    }
    state.taskBusy = taskId;
    renderTasksTab(d);
    bindDynamicEvents();
    try {
      await writeTaskFile({
        token: state.settings.token,
        org: d.org,
        repo: d.config_repo,
        branch: d.config_branch || "main",
        dir: d.tasks_dir || "tasks",
        task: taskJson,
        sha: existing.sha || "",
        message: msg,
      });
      showToast(`已更新 ${taskId}`, false);
      await refreshBoard(false);
    } catch (e) {
      showToast(String(e.message || e), true);
    } finally {
      state.taskBusy = "";
      if (state.data) {
        renderTasksTab(state.data);
        bindDynamicEvents();
      }
    }
  }

  async function submitNewTask(ev) {
    ev.preventDefault();
    const d = state.data;
    if (!d || !d.config_repo) {
      showToast("需先配置私有配置仓才能新建任务", true);
      return;
    }
    const subject = $("tf-subject").value.trim();
    if (!subject) return;
    const repos = $("tf-repos").value.split(",").map((s) => s.trim()).filter(Boolean);
    const priority = $("tf-priority").value.trim();
    const blockedBy = $("tf-blockers").value.split(",").map((s) => s.trim()).filter(Boolean);
    const rawRefs = $("tf-refs").value.split(",").map((s) => s.trim()).filter(Boolean);
    const refs = [];
    for (const r of rawRefs) {
      const parsed = parseTaskRefStr(r);
      if (!parsed) {
        showToast(`无法解析关联项 "${r}"（例：pr:repo#12）`, true);
        return;
      }
      refs.push(parsed);
    }
    const tid = nextTaskId((d.task_board && d.task_board.tasks) || []);
    const now = isoUtc(Date.now() / 1000);
    const me = d.viewer_login || "unknown";
    const taskJson = {
      id: tid,
      subject,
      description: $("tf-desc").value.trim(),
      status: "pending",
      owner: "",
      priority,
      repos,
      blocked_by: blockedBy,
      refs,
      notes: "",
      created_by: me,
      created_at: now,
      updated_at: now,
    };
    const btn = $("tf-submit");
    btn.disabled = true;
    btn.textContent = "提交中…";
    try {
      await writeTaskFile({
        token: state.settings.token,
        org: d.org,
        repo: d.config_repo,
        branch: d.config_branch || "main",
        dir: d.tasks_dir || "tasks",
        task: taskJson,
        sha: "",
        message: `task(${tid}): create ${subject}`,
      });
      state.showTaskForm = false;
      showToast(`已创建 ${tid}`, false);
      await refreshBoard(false);
    } catch (e) {
      showToast(String(e.message || e), true);
    } finally {
      btn.disabled = false;
      btn.textContent = "创建任务";
    }
  }

  function renderTasksTab(d) {
    const tb = d.task_board || { status: "empty", counts: {}, tasks: [] };
    const canWrite = Boolean(d.config_repo);
    const c = tb.counts || {};
    const activeCount = (c.ready || 0) + (c.in_progress || 0) + (c.blocked || 0);

    const formHtml = state.showTaskForm
      ? `<form class="card task-form" id="task-create-form">
          <div class="tf-grid">
            <label>任务标题 *<input id="tf-subject" type="text" placeholder="简明描述跨仓目标" required></label>
            <label>涉及仓库（逗号分隔）<input id="tf-repos" type="text" placeholder="repo-a,repo-b"></label>
            <label>优先级<select id="tf-priority"><option value="">无</option><option value="P0">P0</option><option value="P1">P1</option><option value="P2">P2</option></select></label>
            <label>前置依赖（逗号分隔）<input id="tf-blockers" type="text" placeholder="T-001"></label>
            <label>关联 PR / Issue<input id="tf-refs" type="text" placeholder="pr:repo#12,issue:repo#5"></label>
            <label>补充说明<input id="tf-desc" type="text" placeholder="验收标准或风险（可选）"></label>
          </div>
          <div class="tf-acts">
            <button type="submit" class="btn primary" id="tf-submit">创建任务</button>
            <button type="button" class="btn" id="tf-cancel">取消</button>
            <span class="dim" style="font-size:11.5px">将写入私有配置仓 <code>${esc(d.tasks_dir || "tasks")}/T-NNN.json</code></span>
          </div>
        </form>`
      : "";

    if (tb.status === "empty" || tb.status === "disabled") {
      $("task-filters").innerHTML = canWrite
        ? `<div class="seg-pills"><span class="dim" style="font-size:13px">暂无登记的跨仓任务</span></div><div class="r"><button type="button" class="btn primary" id="toggle-task-form">${state.showTaskForm ? "收起表单" : "+ 新建跨仓任务"}</button></div>`
        : `<span class="dim" style="font-size:13px">暂无跨仓任务</span>`;
      $("tasks-body").innerHTML = formHtml + `<div class="empty">只为「跨仓 / 有前后依赖 / 容易撞车」的任务建卡，单仓小修不必登记。支持 CLI（<code>bin/curry-task</code>）或直接点击右上角按钮创建。</div>`;
    } else {
      $("task-filters").innerHTML = `<div class="seg-pills">${[
        ["active", "未完成", activeCount, ""],
        ["ready", "可认领", c.ready || 0, ""],
        ["in_progress", "推进中", c.in_progress || 0, ""],
        ["blocked", "被阻塞", c.blocked || 0, "warn"],
      ].map(([k, lbl, cnt, cls]) => `<button type="button" class="pill ${cls}${state.taskFilter === k ? " on" : ""}" data-task-filter="${k}">${lbl}<span class="cnt">${cnt}</span></button>`).join("")}</div>` +
        (canWrite ? `<div class="r"><button type="button" class="btn primary" id="toggle-task-form">${state.showTaskForm ? "收起表单" : "+ 新建任务"}</button></div>` : "");

      const allTasks = tb.tasks || [];
      const matches = (t) => {
        if (state.person && !matchPerson(t.owner)) return false;
        return matchQuery(`${t.id} ${t.subject} ${t.owner} ${(t.repos || []).join(" ")} ${(t.refs || []).map((r) => r.label).join(" ")}`);
      };
      const filtered = allTasks.filter((t) => {
        if (!matches(t)) return false;
        if (state.taskFilter === "active") return t.effective_status !== "completed" && t.effective_status !== "cancelled";
        return t.effective_status === state.taskFilter;
      });
      const doneMatches = state.taskFilter === "active" ? allTasks.filter((t) => (t.effective_status === "completed" || t.effective_status === "cancelled") && matches(t)) : [];
      const stTxt = {
        ready: '<span class="acc-txt">可认领</span>',
        in_progress: '<span class="acc-txt">推进中</span>',
        blocked: '<span class="warn-txt">被阻塞</span>',
        completed: '<span class="dim">已完成</span>',
        cancelled: '<span class="dim">已取消</span>',
      };
      const renderRow = (t) => {
        const refLinks = (t.refs || []).map((r) => extLink(r.url, esc(r.label), "inline-link mono", r.title)).join("");
        const depTxt = [
          (t.unmet_blockers || []).length ? `<span class="warn-txt">等 ${esc(t.unmet_blockers.join(","))}</span>` : "",
          (t.blocks || []).length ? `<span class="dim">解锁 ${esc(t.blocks.join(","))}</span>` : "",
        ].filter(Boolean).join(" · ");
        let actHtml = '<span class="dim">-</span>';
        if (canWrite) {
          const dis = state.taskBusy === t.id ? " disabled" : "";
          if (t.effective_status === "ready") actHtml = `<button type="button" class="btn sm"${dis} data-task-act="claim" data-task-id="${esc(t.id)}">认领</button>`;
          else if (t.effective_status === "in_progress") actHtml = `<button type="button" class="btn sm primary"${dis} data-task-act="done" data-task-id="${esc(t.id)}">完成</button> <button type="button" class="btn sm"${dis} data-task-act="release" data-task-id="${esc(t.id)}">释放</button>`;
        }
        return `<tr data-task-row="${esc(t.id)}"${state.highlightTaskId === t.id ? ' class="hl-task"' : ""}>
          <td class="mono nowrap">${esc(t.id)}</td>
          <td class="nowrap">${stTxt[t.effective_status] || esc(t.effective_status)}${t.priority ? ` <span class="dim mono">${esc(t.priority)}</span>` : ""}</td>
          <td class="title-cell"><b>${esc(t.subject)}</b>${refLinks ? `<span class="subline">${refLinks}</span>` : ""}</td>
          <td class="mono nowrap dim">${(t.repos || []).map(esc).join(", ") || "-"}</td>
          <td class="nowrap">${t.owner ? whoBtn(t.owner) : '<span class="dim">-</span>'}</td>
          <td class="nowrap" style="font-size:12px">${depTxt || '<span class="dim">-</span>'}</td>
          <td class="nowrap">${actHtml}</td>
          <td class="n dim">${ago(t.updated_at)}</td>
        </tr>`;
      };
      const head = '<thead><tr><th>ID</th><th>状态</th><th>任务</th><th>仓库</th><th>负责人</th><th>依赖</th><th>操作</th><th class="n">更新</th></tr></thead>';
      const dag = buildDagSvg(allTasks.filter(matches));
      const tbl = filtered.length ? `<div class="card scroll"><table class="t">${head}<tbody>${filtered.map(renderRow).join("")}</tbody></table></div>` : '<div class="empty">当前筛选条件下没有匹配任务。</div>';
      const doneFold = doneMatches.length ? `<details class="fold-hint" data-k="tasks-done"><summary>已完成 / 已取消（${doneMatches.length} 项）</summary><div class="card scroll" style="margin-top:8px"><table class="t">${head}<tbody>${doneMatches.map(renderRow).join("")}</tbody></table></div></details>` : "";
      $("tasks-body").innerHTML = formHtml + dag + tbl + doneFold;
    }

    // Org Projects v2: full table ONLY when ok & non-empty; otherwise 1-line collapsed note
    const pb = d.project_board;
    const pw = $("projects-wrap");
    if (!pb || pb.status === "disabled") {
      pw.innerHTML = "";
      return;
    }
    if (pb.status !== "ok") {
      pw.innerHTML = `<details class="fold-hint" data-k="proj-note"><summary>GitHub Org Projects（${pb.status === "empty" ? "暂无开放项目" : pb.status === "missing_scope" ? "未授权 read:project" : "拉取异常"}）</summary><p>${esc(pb.message || "组织下暂无开放的 GitHub Project。")}</p></details>`;
      return;
    }
    const items = (pb.items || []).filter((it) => {
      if (state.person && !(it.assignees || []).some(matchPerson)) return false;
      if (state.projectStatus === "__active__") return !it.is_done;
      if (state.projectStatus === "__blocked__") return it.is_blocked && !it.is_done;
      return it.status === state.projectStatus;
    });
    const head = '<thead><tr><th>状态</th><th>标题</th><th>仓库</th><th>负责人</th><th class="n">更新</th></tr></thead>';
    const rows = items.map((it) => `<tr>
      <td class="nowrap"><span class="${it.is_blocked && !it.is_done ? "warn-txt" : it.is_done ? "dim" : "acc-txt"}">${esc(it.status)}</span>${it.priority ? ` <span class="dim mono">${esc(it.priority)}</span>` : ""}</td>
      <td class="title-cell">${extLink(it.url, esc(it.title))}</td>
      <td class="mono nowrap dim">${it.repo ? `${esc(it.repo)}${it.number != null ? "#" + it.number : ""}` : "-"}</td>
      <td class="nowrap">${(it.assignees || []).length ? it.assignees.map(whoBtn).join("、") : '<span class="dim">-</span>'}</td>
      <td class="n dim">${ago(it.updated_at)}</td>
    </tr>`).join("");
    pw.innerHTML = `<div class="card scroll"><h3>GitHub Org Projects <small>${(pb.projects || []).map((p) => extLink(p.url, esc(p.title), "inline-link")).join("")}</small></h3>${items.length ? `<table class="t">${head}<tbody>${rows}</tbody></table>` : '<div class="dim" style="font-size:13px">暂无匹配项</div>'}</div>`;
  }

  // ---------- Tab 3: PR & Issue ----------

  function renderQueueTab(d) {
    // 1. Open PRs
    const prs = (d.prs || []).filter((pr) => matchPerson(pr.author) && matchQuery(`${pr.repo} #${pr.number} ${pr.title} ${pr.author} ${pr.head_ref}`));
    $("prs-body").innerHTML = `<div class="card scroll"><h3>待合 PR <small>${prs.length} 个</small></h3>${
      prs.length
        ? `<table class="t"><thead><tr><th>仓库</th><th>PR</th><th>作者</th><th>状态</th><th class="n">更新</th></tr></thead><tbody>${prs.map((pr) => {
            const sub = [pr.head_ref, pr.additions || pr.deletions ? `+${pr.additions}/-${pr.deletions}` : ""].filter(Boolean).join(" · ");
            const marks = [
              pr.is_draft ? '<span class="mark muted">草稿</span>' : "",
              pr.project_status ? `<span class="mark ${pr.project_blocked ? "warn" : "acc"}">${esc(pr.project_status)}</span>` : "",
              ...(pr.task_ids || []).map((id) => `<span class="mark acc mono">${esc(id)}</span>`),
            ].filter(Boolean).join("");
            const ci = pr.ci_state === "SUCCESS" ? "CI 通过" : pr.ci_state === "FAILURE" || pr.ci_state === "ERROR" ? '<span class="warn-txt">CI 失败</span>' : pr.ci_state === "PENDING" ? '<span class="acc-txt">运行中</span>' : '<span class="dim">-</span>';
            return `<tr>
              <td class="repo-cell">${extLink(pr.repo_url, esc(pr.repo))}</td>
              <td class="title-cell">${extLink(pr.url, `#${pr.number} ${esc(pr.title)}`)}${marks}<span class="subline mono">${esc(sub)}</span></td>
              <td class="nowrap">${whoBtn(pr.author)}</td>
              <td class="nowrap" style="font-size:12px">${ci}</td>
              <td class="n dim">${ago(pr.updated_at)}</td>
            </tr>`;
          }).join("")}</tbody></table>`
        : '<div class="dim" style="font-size:13px">当前没有待合 PR。</div>'
    }</div>`;

    // 2. Waiting merge trains (only shown when non-empty)
    const trains = (d.trains || []).filter((tr) => matchPerson(tr.author) && matchQuery(`${tr.branch} ${tr.repos.join(" ")} ${tr.author} ${tr.headline}`));
    $("trains-body").innerHTML = trains.length
      ? `<div class="card scroll"><h3>合并列车队列 <small>${trains.length} 条 train/* 等待合入</small></h3><table class="t"><thead><tr><th>分支</th><th>仓库</th><th>作者</th><th>最新提交</th><th class="n">更新</th></tr></thead><tbody>${trains.map((tr) => `<tr>
          <td class="nowrap">${extLink(tr.url, esc(tr.branch), "mono")}${tr.cross_repo ? `<span class="mark warn">跨 ${tr.repos.length} 仓</span>` : ""}</td>
          <td class="mono nowrap dim">${tr.repos.map(esc).join(", ")}</td>
          <td class="nowrap">${whoBtn(tr.author)}</td>
          <td class="title-cell">${esc(tr.headline)}</td>
          <td class="n dim">${ago(tr.updated_at)}</td>
        </tr>`).join("")}</tbody></table></div>`
      : "";

    // 3. Open Issues pool (clean segmented toggle + repo dropdown!)
    const is = d.issues_summary || { total: 0, assigned: 0, unassigned: 0, by_repo: [] };
    const filtered = (d.issues || []).filter((iss) => {
      if (state.issueRepo && iss.repo !== state.issueRepo) return false;
      if (state.issueMode === "unassigned" && iss.assignees.length > 0) return false;
      if (state.issueMode === "assigned" && iss.assignees.length === 0) return false;
      if (state.person && !(matchPerson(iss.author) || (iss.assignees || []).some(matchPerson))) return false;
      return matchQuery(`${iss.repo} #${iss.number} ${iss.title} ${iss.author} ${(iss.assignees || []).join(" ")}`);
    });
    const shown = filtered.slice(0, state.issueExpand ? filtered.length : 15);
    const repoOpts = ['<option value="">全部仓库</option>']
      .concat((is.by_repo || []).map((r) => `<option value="${esc(r.repo)}"${state.issueRepo === r.repo ? " selected" : ""}>${esc(r.repo)} (${r.total})</option>`))
      .join("");
    const modePills = [
      ["unassigned", "未认领", is.unassigned, "warn"],
      ["assigned", "已认领", is.assigned, ""],
      ["all", "全部", is.total, ""],
    ].map(([k, lbl, cnt, cls]) => `<button type="button" class="pill ${cls}${state.issueMode === k ? " on" : ""}" data-issue-mode="${k}">${lbl}<span class="cnt">${cnt}</span></button>`).join("");
    const moreBtn = filtered.length > 15 ? `<div style="margin-top:10px"><button type="button" class="btn" id="toggle-issues">${state.issueExpand ? "收起到前 15 条" : `显示全部 ${filtered.length} 条`}</button></div>` : "";
    $("issues-wrap").innerHTML = `<div class="card scroll">
      <h3>开放 Issue <small>${filtered.length} 条匹配</small></h3>
      <div class="subbar"><div class="seg-pills">${modePills}</div><div class="r"><select class="sel" id="issue-repo-sel" aria-label="按仓库筛选 Issue">${repoOpts}</select></div></div>
      ${shown.length ? `<table class="t"><thead><tr><th>仓库</th><th>Issue</th><th>认领人</th><th>提出人</th><th class="n">更新</th></tr></thead><tbody>${shown.map((iss) => `<tr>
        <td class="repo-cell">${extLink(iss.repo_url, esc(iss.repo))}</td>
        <td class="title-cell">${extLink(iss.url, `#${iss.number} ${esc(iss.title)}`)}${iss.project_status ? `<span class="mark ${iss.project_blocked ? "warn" : "acc"}">${esc(iss.project_status)}</span>` : ""}${(iss.task_ids || []).map((id) => `<span class="mark acc mono">${esc(id)}</span>`).join("")}</td>
        <td class="nowrap">${iss.assignees.length ? iss.assignees.map(whoBtn).join("、") : '<span class="warn-txt" style="font-size:12px">未认领</span>'}</td>
        <td class="nowrap dim">${whoBtn(iss.author)}</td>
        <td class="n dim">${ago(iss.updated_at)}</td>
      </tr>`).join("")}</tbody></table>${moreBtn}` : '<div class="dim" style="font-size:13px">当前筛选条件下没有开放 Issue。</div>'}
    </div>`;
  }

  // ---------- Tab 4: 仓库总览 ----------

  function renderReposTab(d) {
    $("track-pills").innerHTML = `<div class="seg-pills">${[
      `<button type="button" class="pill${state.track === "" ? " on" : ""}" data-track="">全部<span class="cnt">${d.summary.repo_total}</span></button>`,
    ].concat((d.tracks || []).map((t) => `<button type="button" class="pill${state.track === t.id ? " on" : ""}" data-track="${esc(t.id)}">${esc(t.name)}<span class="cnt">${t.count}</span></button>`)).join("")}</div>`;

    const filtered = (d.repos || []).filter((r) => {
      if (state.track && r.track !== state.track) return false;
      if (state.person && !(r.authors_7d || []).some(matchPerson)) return false;
      const lc = r.latest_commit || {};
      return matchQuery(`${r.name} ${r.description} ${lc.headline || ""} ${(r.authors_7d || []).join(" ")}`);
    });
    const active = filtered.filter((r) => !r.is_quiet);
    const quiet = filtered.filter((r) => r.is_quiet);
    const byTrack = new Map();
    active.forEach((r) => {
      if (!byTrack.has(r.track)) byTrack.set(r.track, []);
      byTrack.get(r.track).push(r);
    });

    const repoRow = (r) => {
      const marks = [
        r.is_shared ? '<span class="mark warn">公共</span>' : "",
        !r.is_private ? '<span class="mark muted">公开</span>' : "",
      ].filter(Boolean).join("");
      const authList = r.authors_72h && r.authors_72h.length ? r.authors_72h : r.authors_7d || [];
      const authHtml = authList.length ? authList.slice(0, 4).map(whoBtn).join("、") + (authList.length > 4 ? ` <span class="dim">+${authList.length - 4}</span>` : "") : '<span class="dim">-</span>';
      const wip = [
        r.open_pr_count ? `<span class="acc-txt">${r.open_pr_count} PR</span>` : "",
        r.train_count ? `<span class="warn-txt">${r.train_count} 列车</span>` : "",
        r.open_issue_count ? `<span class="dim">${r.open_issue_count} Issue</span>` : "",
      ].filter(Boolean).join(" · ");
      let latest = '<span class="dim">暂无提交</span>';
      if (r.latest_commit && r.latest_commit.headline) {
        const rel = r.latest_release ? `<span class="acc-txt mono">${esc(r.latest_release.tag)}</span> · ` : "";
        latest = `${rel}${extLink(r.latest_commit.url, esc(r.latest_commit.headline))}<span class="subline">${esc(r.latest_commit.author)} · ${ago(r.latest_commit.committed_at)}</span>`;
      } else if (r.latest_release) {
        latest = extLink(r.latest_release.url, esc(r.latest_release.tag), "mono");
      }
      return `<tr>
        <td class="repo-cell">${extLink(r.url, esc(r.name))}${marks}</td>
        <td>${authHtml}</td>
        <td class="nowrap" style="font-size:12.5px">${wip || '<span class="dim">-</span>'}</td>
        <td class="title-cell">${latest}</td>
      </tr>`;
    };

    const groupsHtml = (d.tracks || [])
      .filter((t) => byTrack.has(t.id) && byTrack.get(t.id).length)
      .map((t) => `<div class="card scroll repo-group"><h3>${esc(t.name)} <small>${byTrack.get(t.id).length} 仓</small></h3><table class="t"><thead><tr><th>仓库</th><th>活跃人</th><th>在途</th><th>最新进展</th></tr></thead><tbody>${byTrack.get(t.id).map(repoRow).join("")}</tbody></table></div>`)
      .join("");
    const quietHtml = quiet.length
      ? `<details class="fold-hint" data-k="repos-quiet"><summary>静默仓库（${quiet.length} 个，近 ${d.quiet_days} 天无推送且无 PR / 列车）</summary><div class="card scroll" style="margin-top:8px"><table class="t"><thead><tr><th>仓库</th><th>方向</th><th class="n">Issue</th><th>最新推送</th></tr></thead><tbody>${quiet.map((r) => `<tr><td class="repo-cell">${extLink(r.url, esc(r.name))}${!r.is_private ? '<span class="mark muted">公开</span>' : ""}</td><td class="dim nowrap">${esc(r.track_name)}</td><td class="n mono">${r.open_issue_count}</td><td class="dim">${r.pushed_at ? ago(r.pushed_at) : "空仓库"}</td></tr>`).join("")}</tbody></table></div></details>`
      : "";
    $("repos-body").innerHTML = (groupsHtml || '<div class="empty">当前筛选条件下没有活跃仓库。</div>') + quietHtml;
  }

  function bindDynamicEvents() {
    document.querySelectorAll("[data-hotspot]").forEach((btn) => {
      btn.onclick = () => {
        const repo = btn.dataset.hotspot;
        state.expandedHotspot = state.expandedHotspot === repo ? "" : repo;
        renderPeopleTab(state.data);
        bindDynamicEvents();
      };
    });
    document.querySelectorAll("[data-person]").forEach((btn) => {
      btn.onclick = () => {
        const who = btn.dataset.person;
        state.person = state.person.toLowerCase() === who.toLowerCase() ? "" : who;
        render();
      };
    });
    document.querySelectorAll("[data-jump-tab]").forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.jumpPerson) state.person = btn.dataset.jumpPerson;
        switchTab(btn.dataset.jumpTab, true);
        render();
      };
    });
    document.querySelectorAll("[data-task-filter]").forEach((btn) => {
      btn.onclick = () => { state.taskFilter = btn.dataset.taskFilter; renderTasksTab(state.data); bindDynamicEvents(); };
    });
    document.querySelectorAll("[data-task-act]").forEach((btn) => {
      btn.onclick = () => mutateTask(btn.dataset.taskId, btn.dataset.taskAct);
    });
    document.querySelectorAll("[data-dag-id]").forEach((node) => {
      node.onclick = () => {
        const tid = node.dataset.dagId;
        state.highlightTaskId = state.highlightTaskId === tid ? "" : tid;
        renderTasksTab(state.data);
        bindDynamicEvents();
        const row = document.querySelector(`[data-task-row="${CSS.escape(tid)}"]`);
        if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
      };
    });
    const tToggle = $("toggle-task-form");
    if (tToggle) tToggle.onclick = () => { state.showTaskForm = !state.showTaskForm; renderTasksTab(state.data); bindDynamicEvents(); };
    const tCancel = $("tf-cancel");
    if (tCancel) tCancel.onclick = () => { state.showTaskForm = false; renderTasksTab(state.data); bindDynamicEvents(); };
    const tForm = $("task-create-form");
    if (tForm) tForm.addEventListener("submit", submitNewTask);

    document.querySelectorAll("[data-issue-mode]").forEach((btn) => {
      btn.onclick = () => { state.issueMode = btn.dataset.issueMode; state.issueExpand = false; renderQueueTab(state.data); bindDynamicEvents(); };
    });
    const sel = $("issue-repo-sel");
    if (sel) sel.onchange = () => { state.issueRepo = sel.value; state.issueExpand = false; renderQueueTab(state.data); bindDynamicEvents(); };
    const tb = $("toggle-issues");
    if (tb) tb.onclick = () => { state.issueExpand = !state.issueExpand; renderQueueTab(state.data); bindDynamicEvents(); };
    document.querySelectorAll("[data-track]").forEach((btn) => {
      btn.onclick = () => { state.track = btn.dataset.track; renderReposTab(state.data); bindDynamicEvents(); };
    });
  }

  function render() {
    const d = state.data;
    if (!d) return;
    const openDetails = new Set([...document.querySelectorAll("details[open][data-k]")].map((el) => el.dataset.k));
    updateHeaderSummary();

    const s = d.summary;
    const activeTasks = (s.task_ready || 0) + (s.task_in_progress || 0) + (s.task_blocked || 0);
    $("cnt-people").textContent = String(s.people_count || 0);
    $("cnt-tasks").textContent = activeTasks > 0 ? String(activeTasks) : "";
    $("cnt-queue").textContent = `${s.open_pr_count || 0}·${s.open_issue_count || 0}`;
    $("cnt-repos").textContent = `${s.repo_active}/${s.repo_total}`;

    if (state.person) {
      $("who-wrap").hidden = false;
      $("who-wrap").innerHTML = `<span class="who-chip">${esc(state.person)} <button type="button" id="clear-who" aria-label="清除人物筛选">×</button></span>`;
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

  async function refreshBoard(isManual) {
    if (state.loading) return;
    if (!state.settings.token) {
      showAuthView("");
      return;
    }
    state.loading = true;
    state.lastError = "";
    const btn = $("refresh-btn");
    const submitBtn = $("auth-submit");
    btn.disabled = true;
    btn.textContent = "拉取中…";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "连接中…";
    }
    const t0 = Date.now();
    const { repo: cfgRepo, path: cfgPath } = parseConfigSpec(state.settings.configSpec);

    try {
      const board = await collectOrgBoard({
        token: state.settings.token,
        org: state.settings.org,
        configRepo: cfgRepo,
        configPath: cfgPath,
        onProgress: (msg) => {
          $("auth-progress").textContent = msg;
          $("auth-progress").hidden = false;
        },
      });
      state.data = board;
      state.lastRefreshOkAt = Date.now();
      state.pendingDeferredRefresh = false;
      state.lastError = "";
      showBoardView();
      render();
      if (isManual) showToast(`已更新（${((Date.now() - t0) / 1000).toFixed(1)}s）`, false);
    } catch (e) {
      state.lastError = String(e.message || e);
      if (!state.data || e.code === "INVALID_TOKEN") showAuthView(state.lastError);
      else showToast("刷新失败：" + state.lastError, true);
    } finally {
      state.loading = false;
      $("auth-progress").hidden = true;
      btn.disabled = false;
      btn.textContent = "↻ 刷新";
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "连接并加载看板";
      }
      updateHeaderSummary();
    }
  }

  function boot() {
    initTheme();
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.onclick = () => switchTab(btn.dataset.tab, true);
    });
    window.addEventListener("hashchange", () => {
      if (state.data) switchTab(initialTabFromHash(), false);
    });

    $("auth-form").addEventListener("submit", (e) => {
      e.preventDefault();
      state.settings = {
        org: $("in-org").value.trim() || DEFAULT_CONFIG.org,
        configSpec: $("in-config").value.trim(),
        token: $("in-token").value.trim(),
        sessionOnly: $("in-session").checked,
        autoRefresh: $("in-autorefresh").checked,
      };
      if (!state.settings.token) {
        showAuthView("请粘贴你的 GitHub Personal Access Token。");
        return;
      }
      saveSettings(state.settings);
      refreshBoard(true);
    });

    $("auth-clear-btn").onclick = () => {
      clearSettings();
      state.settings = Object.assign(loadSettings(), { token: "" });
      state.data = null;
      showAuthView("");
      showToast("已退出并清除 Token", false);
    };
    $("back-to-board-btn").onclick = () => {
      if (state.data) showBoardView();
    };
    $("settings-btn").onclick = () => showAuthView("");
    $("refresh-btn").onclick = () => refreshBoard(true);

    let searchTimer = null;
    $("search").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      const val = e.target.value;
      searchTimer = setTimeout(() => {
        state.query = val;
        render();
      }, 100);
    });

    setInterval(() => {
      if (!state.data || !state.settings.autoRefresh || !state.settings.token) return;
      if (document.hidden) {
        state.pendingDeferredRefresh = true;
        return;
      }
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
