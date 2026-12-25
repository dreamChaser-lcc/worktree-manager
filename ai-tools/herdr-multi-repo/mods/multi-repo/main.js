// Multi-Repo Review Mod for Herdr App
// Auto-discovers sibling Git repositories under a shared workspace folder,
// aggregates uncommitted changes, branch commits, and multi-repo file browsing.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle, Editor, EditorState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, openOverlay, closeOverlay } from "herdr";

const READ = [
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false",
  "-c", "core.quotepath=false",
];
const MAX_REPOS = 12;
const PER_FOLDER = 500;
const TOTAL_TREE = 4000;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const LANG = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js",
  toml: "yaml", jsonc: "json", svelte: "html", vue: "html",
};

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

const rowHeight = (size) => Math.ceil(size * 1.8);
const charWidth = (size) => size * 0.64;
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));
const normPath = (p) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const baseName = (p) => normPath(p).split("/").pop() || p || "";
const parentDir = (p) => {
  const n = normPath(p);
  const idx = n.lastIndexOf("/");
  if (idx <= 0) return null;
  // Avoid returning bare drive root like "D:" without slash
  const parent = n.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) return null;
  return parent;
};
const under = (root, rel) => `${normPath(root)}/${rel}`;
const escapePs = (s) => s.replace(/['‘’‚‛]/g, "$&$&");
const isWindowsLocal = (on) => !on && window()?.platform === "windows" && !settings()?.wsl;

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const locationKey = () => JSON.stringify(location());

function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", targetLine: next, text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, targetLine: Math.max(1, next), text: untab(line.slice(1)) || " " };
    if (kind === "+") { const ln = next++; return { kind, number: ln, targetLine: ln, text: untab(line.slice(1)) || " " }; }
    if (kind === " ") { old++; const ln = next++; return { kind, number: ln, targetLine: ln, text: untab(line.slice(1)) || " " }; }
    return { kind: "", targetLine: Math.max(1, next), text: line };
  });
}

function extractDiffHunks(rows) {
  const hunks = [];
  let cur = null;
  for (let i = 0; i < rows.length; i++) {
    const k = rows[i].kind;
    if (k === "+" || k === "-") {
      if (!cur) {
        cur = { startIdx: i, endIdx: i, hasAdd: k === "+", hasDel: k === "-", line: rows[i].targetLine || 1 };
      } else {
        cur.endIdx = i;
        if (k === "+") cur.hasAdd = true;
        if (k === "-") cur.hasDel = true;
      }
    } else if (cur) {
      cur.kind = cur.hasAdd && cur.hasDel ? "mix" : cur.hasAdd ? "add" : "del";
      hunks.push(cur);
      cur = null;
    }
  }
  if (cur) {
    cur.kind = cur.hasAdd && cur.hasDel ? "mix" : cur.hasAdd ? "add" : "del";
    hunks.push(cur);
  }
  return hunks;
}

function lineRangeInText(text, targetLine) {
  if (!text || !targetLine || targetLine < 1) return null;
  let line = 1, start = 0;
  while (line < targetLine && start < text.length) {
    const nl = text.indexOf("\n", start);
    if (nl < 0) return { start: text.length, end: text.length };
    start = nl + 1;
    line++;
  }
  const endNl = text.indexOf("\n", start);
  const end = endNl < 0 ? text.length : endNl;
  return { start, end };
}

async function listChildGitRepos(dir, on) {
  if (!dir) return [];
  if (isWindowsLocal(on)) {
    const ps = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Directory -ErrorAction SilentlyContinue | Where-Object { -not $_.Name.StartsWith('.') -and (Test-Path -LiteralPath (Join-Path $_.FullName '.git')) } | Select-Object -First ${MAX_REPOS + 1} | ForEach-Object { @{ name=$_.Name; path=$_.FullName } }) | ConvertTo-Json -Compress } '${escapePs(dir)}'`;
    const r = await exec("powershell", ["-NoProfile", "-Command", ps], { on });
    if (r.code !== 0 || !r.stdout.trim()) return [];
    const parsed = JSON.parse(r.stdout.trim());
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.map((item) => ({ name: item.name, root: normPath(item.path) }));
  }
  const script = `n=0; for d in "$1"/*/; do [ -d "$d" ] || continue; d=\${d%/}; name=\${d##*/}; case "$name" in .*) continue;; esac; if [ -e "$d/.git" ]; then printf "%s\\0%s\\0" "$name" "$d"; n=$((n+1)); [ "$n" -gt ${MAX_REPOS} ] && break; fi; done`;
  const r = await exec("sh", ["-c", script, "repos", dir], { on });
  if (r.code !== 0) return [];
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push({ name: fields[i], root: normPath(fields[i + 1]) });
  }
  return out;
}

async function discoverRepos(cwd, on) {
  if (!cwd) return { containerRoot: null, containerName: "", repos: [], multi: false };
  const normCwd = normPath(cwd);
  const topRes = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
  const currentRoot = topRes?.code === 0 ? normPath(topRes.stdout.trim()) : null;

  if (currentRoot) {
    const parent = parentDir(currentRoot);
    if (parent) {
      const siblings = await listChildGitRepos(parent, on).catch(() => []);
      if (siblings.length >= 2 && siblings.length <= MAX_REPOS) {
        const sorted = siblings
          .map((r) => ({ ...r, current: r.root.toLowerCase() === currentRoot.toLowerCase() }))
          .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
        return { containerRoot: parent, containerName: baseName(parent), repos: sorted, multi: true };
      }
    }
    return {
      containerRoot: currentRoot,
      containerName: baseName(currentRoot),
      repos: [{ name: baseName(currentRoot), root: currentRoot, current: true }],
      multi: false,
    };
  }

  // cwd itself is not a git repo; check if it's a multi-repo parent folder
  const children = await listChildGitRepos(normCwd, on).catch(() => []);
  if (children.length >= 1 && children.length <= MAX_REPOS) {
    return {
      containerRoot: normCwd,
      containerName: baseName(normCwd),
      repos: children.map((r) => ({ ...r, current: false })).sort((a, b) => a.name.localeCompare(b.name)),
      multi: children.length > 1,
    };
  }
  return { containerRoot: normCwd, containerName: baseName(normCwd), repos: [], multi: false };
}

async function listDirectory(path, on) {
  if (isWindowsLocal(on)) {
    const ps = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object { $_.Name -ne '.git' -and $_.Name -ne 'node_modules' } | Select-Object -First ${PER_FOLDER + 1} | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '${escapePs(path)}'`;
    const r = await exec("powershell", ["-NoProfile", "-Command", ps], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list folder");
    const parsed = JSON.parse(r.stdout || "[]");
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }
  const script = `n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=\${p##*/}; [ "$name" = .git ] && continue; [ "$name" = node_modules ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt ${PER_FOLDER} ] && break; done; test -d "$1"`;
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

async function scanSingleRepo(repo, on) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: repo.root, on });
  const [branchRes, statusRes, headRes] = await Promise.all([
    git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({ code: 1, stdout: "" })),
    git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
    git(["rev-parse", "--verify", "HEAD"]).catch(() => ({ code: 1 })),
  ]);

  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : "detached";
  const hasHead = headRes.code === 0;
  const rawEntries = statusRes.code === 0 ? statusRes.stdout.split("\0").filter(Boolean).slice(0, 500) : [];
  const tracked = rawEntries.some((e) => !e.startsWith("??"));

  const stats = {};
  if (tracked) {
    const diffResList = hasHead
      ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])]
      : await Promise.all([
          git(["diff", "--cached", "--numstat", "-z", "--no-renames"]),
          git(["diff", "--numstat", "-z", "--no-renames"]),
        ]);
    for (const dr of diffResList) {
      if (dr.code !== 0) continue;
      for (const entry of dr.stdout.split("\0")) {
        const [a, d, ...parts] = entry.split("\t");
        if (!parts.length) continue;
        const p = parts.join("\t");
        const old = stats[p] ?? { add: 0, del: 0 };
        stats[p] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
      }
    }
  }

  const files = [];
  const marks = {};
  for (const entry of rawEntries) {
    const xy = entry.slice(0, 2);
    const p = entry.slice(3);
    const fresh = xy === "??";
    const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
    const status = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
    const st = stats[p] ?? { add: 0, del: 0 };
    files.push({ path: p, status, fresh, ...st });
    marks[p] = status;
  }

  // Detect base branch for commits
  let baseRef = null;
  if (hasHead) {
    for (const candidate of ["origin/master", "origin/main", "master", "main"]) {
      const check = await git(["rev-parse", "--verify", "--quiet", candidate]).catch(() => ({ code: 1 }));
      if (check.code === 0) { baseRef = candidate; break; }
    }
  }

  let commits = [];
  let commitsScope = "recent";
  const fmt = "%H%x1f%h%x1f%s%x1f%an%x1f%ar";
  if (hasHead && baseRef) {
    const aheadRes = await git(["log", `${baseRef}..HEAD`, "-n", "30", `--format=${fmt}`]).catch(() => ({ code: 1, stdout: "" }));
    if (aheadRes.code === 0 && aheadRes.stdout.trim()) {
      commits = parseCommits(aheadRes.stdout);
      commitsScope = `ahead ${baseRef}`;
    }
  }
  if (hasHead && !commits.length) {
    const recentRes = await git(["log", "-n", "10", `--format=${fmt}`]).catch(() => ({ code: 1, stdout: "" }));
    if (recentRes.code === 0 && recentRes.stdout.trim()) {
      commits = parseCommits(recentRes.stdout);
      commitsScope = "recent";
    }
  }

  return {
    ...repo,
    branch,
    hasHead,
    files,
    marks,
    commits,
    commitsScope,
    totalAdd: files.reduce((n, f) => n + f.add, 0),
    totalDel: files.reduce((n, f) => n + f.del, 0),
  };
}

function parseCommits(stdout) {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash, short, subject, author, relTime] = line.split("\x1f");
      return { hash, short, subject: subject || "(no message)", author: author || "", relTime: relTime || "" };
    });
}

async function loadCommitFiles(repoRoot, hash, on) {
  const r = await exec("git", [...READ, "show", "--name-status", "--format=", "--no-renames", hash], { cwd: repoRoot, on });
  if (r.code !== 0) return [];
  const out = [];
  for (const line of r.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const status = parts[0][0] || "M";
    const path = parts.slice(1).join("\t");
    out.push({ status, path });
  }
  return out;
}

async function loadWorktreeDiff(repo, file, on, fullContext = false) {
  if (file.fresh || (!repo.hasHead && file.status === "A")) {
    const text = await readTextFile(under(repo.root, file.path), { on }).catch(() => null);
    if (text === null) return ["Cannot preview this file (binary, too large, or unreadable)"];
    if (text.includes("\0")) return ["Binary file · no text diff"];
    const maxLines = fullContext ? 10000 : 1500;
    const contentLines = text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, maxLines);
    return [`@@ -0,0 +1,${contentLines.length} @@`, ...contentLines.map((l) => `+${l}`)];
  }
  const ctxArg = fullContext ? "-U99999" : "-U3";
  const r = await exec(
    "git",
    [...READ, "diff", ctxArg, ...(repo.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", file.path],
    { cwd: repo.root, on },
  );
  if (r.code !== 0) throw new Error(r.stderr || "git diff failed");
  const all = r.stdout.replace(/\n$/, "").split("\n");
  const first = all.findIndex((l) => l.startsWith("@@"));
  return first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
}

async function loadCommitFileDiff(repoRoot, hash, path, on, fullContext = false) {
  const ctxArg = fullContext ? "-U99999" : "-U3";
  const r = await exec(
    "git",
    [...READ, "show", ctxArg, "--no-ext-diff", "--no-textconv", "--no-color", "--format=", hash, "--", path],
    { cwd: repoRoot, on },
  );
  if (r.code !== 0) throw new Error(r.stderr || "git show failed");
  const all = r.stdout.replace(/\n$/, "").split("\n");
  const first = all.findIndex((l) => l.startsWith("@@"));
  return first < 0 ? ["Binary file or no text diff available"] : all.slice(first);
}

const DISCARD_SIGNAL_KEY = Symbol.for("herdr.multiRepo.discardSignal.v1");

async function discardFileChange({ repoRoot, path, fresh, hasHead, on }) {
  const runGit = async (args) => {
    const r = await exec("git", ["-c", "core.quotepath=false", ...args], { cwd: repoRoot, on });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} failed`).trim());
    return r;
  };
  if (fresh) {
    await runGit(["clean", "-fd", "--", path]);
    return;
  }
  if (!hasHead) {
    await runGit(["rm", "-f", "--", path]);
    return;
  }
  const inHead = await exec("git", [...READ, "cat-file", "-e", `HEAD:${path}`], { cwd: repoRoot, on }).catch(() => ({ code: 1 }));
  await exec("git", ["-c", "core.quotepath=false", "reset", "-q", "HEAD", "--", path], { cwd: repoRoot, on });
  if (inHead.code === 0) {
    await runGit(["checkout", "--", path]);
  } else {
    await runGit(["clean", "-fd", "--", path]);
  }
}

export default class MultiRepo extends View {
  init(_props, cx) {
    const p = props();
    if (p?.confirmDiscard) {
      this.confirmDiscard = p.confirmDiscard;
      this.confirmBusy = false;
      this.confirmError = null;
      this.confirmFocus = cx.focus_handle();
      this.confirmFocus.focus();
      return;
    }
    if (p?.modal && p?.preview) {
      this.modal = true;
      this.modalFocus = cx.focus_handle();
      this.modalFocus.focus();
      this.fullContext = Boolean(p.fullContext);
      this.diffScroll = VirtualListScrollHandle.new();
      this.rulerHeight = 400;
      this.diffViewportW = 900;
      this.scrollX = 0;
      this.xDrag = null;
      this.activeHunk = 0;
      this.fileText = "";
      this.diffRawText = "";
      this.diffSelectMode = false;
      this.diffEditor = null;
      this.selAnchor = -1;
      this.selStart = -1;
      this.selEnd = -1;
      this.lastLeftShift = false;
      this.copyToast = "";
      this.initSearchState(cx);
      this.lastDiscardSeq = globalThis[DISCARD_SIGNAL_KEY]?.seq ?? 0;
      this.preview = p.preview;
      this.previewLoading = false;
      this.previewError = null;
      this.diffData = null;
      this.code = null;
      this.hydratePreview(p.preview, cx);
      cx.timer.every(300, (cx) => this.checkDiscardSignal(cx));
      return;
    }

    this.panelFocus = cx.focus_handle();
    this.mode = "changes"; // "changes" | "files"
    this.fullContext = false;
    this.diffScroll = VirtualListScrollHandle.new();
    this.rulerHeight = 400;
    this.diffViewportW = 360;
    this.scrollX = 0;
    this.xDrag = null;
    this.activeHunk = 0;
    this.fileText = "";
    this.diffRawText = "";
    this.diffSelectMode = false;
    this.diffEditor = null;
    this.selAnchor = -1;
    this.selStart = -1;
    this.selEnd = -1;
    this.lastLeftShift = false;
    this.copyToast = "";
    this.initSearchState(cx);
    this.lastDiscardSeq = globalThis[DISCARD_SIGNAL_KEY]?.seq ?? 0;
    this.containerRoot = null;
    this.containerName = "";
    this.multi = false;
    this.repos = [];
    this.expandedRepos = new Set();
    this.expandedCommits = new Set(); // `${repoRoot}:${hash}`
    this.commitFiles = new Map(); // `${repoRoot}:${hash}` -> [{status, path}]
    this.loadingCommits = new Set();

    // Files tree state
    this.treeFolders = new Set(); // `${repoRoot}::${relPath}` ("" for repo root)
    this.treeEntries = new Map(); // `${repoRoot}::${relPath}` -> [{name, dir}]
    this.treePending = new Set();
    this.repoFileIndex = new Map(); // repoRoot -> [relPath]
    this.filterText = "";
    this.filterInput = InputState.new({ placeholder: "Filter files across all repos..." });
    this.filterInput.on("change", (_e, cx) => {
      this.filterText = this.filterInput.value().trim().toLowerCase();
      if (this.filterText) this.ensureFileIndexes(cx);
      cx.notify();
    });

    // Inline preview state
    this.preview = null; // { kind: "diff"|"file", repoName, repoRoot, path, subtitle, hash?, fresh?, hasHead?, status?, binary?, on }
    this.previewLoading = false;
    this.previewError = null;
    this.diffData = null; // { rows, longest, gutterChars }
    this.code = null;

    this.loading = false;
    this.error = null;
    this.context = null;
    this.refresh(cx, true);
    cx.timer.every(350, (cx) => this.checkDiscardSignal(cx));
    cx.timer.every(1000, (cx) => this.refreshIfDue(cx));
  }

  initSearchState(_cx) {
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchCase = false;
    this.searchMatches = [];
    this.searchMatchSet = new Set();
    this.searchIndex = 0;
    this.searchInput = InputState.new({ placeholder: "搜索当前内容 (Enter 下一个)..." });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      this.recomputeSearch(true, cx);
    });
    this.searchInput.on("submit", (_e, cx) => {
      this.jumpToSearchMatch(this.searchIndex + 1, cx);
    });
  }

  openSearch(cx) {
    if (!this.preview) return;
    this.searchOpen = true;
    this.recomputeSearch(false, null);
    this.searchInput.focus();
    if (cx) cx.notify();
  }

  closeSearch(cx) {
    if (!this.searchOpen && !this.searchQuery) return;
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchMatches = [];
    this.searchMatchSet = new Set();
    this.searchIndex = 0;
    this.searchInput.set_value("");
    if (this.modal) this.modalFocus?.focus();
    else this.panelFocus?.focus();
    if (cx) cx.notify();
  }

  toggleSearch(cx) {
    if (this.searchOpen) this.closeSearch(cx);
    else this.openSearch(cx);
  }

  toggleSearchCase(cx) {
    this.searchCase = !this.searchCase;
    this.recomputeSearch(true, cx);
  }

  recomputeSearch(jumpFirst, cx) {
    const q = this.searchQuery;
    this.searchMatches = [];
    this.searchMatchSet = new Set();
    this.searchIndex = 0;
    if (!q || !this.preview) {
      if (cx) cx.notify();
      return;
    }
    const needle = this.searchCase ? q : q.toLowerCase();
    if (this.preview.kind === "diff" && this.diffSelectMode && this.diffRawText) {
      const hay = this.searchCase ? this.diffRawText : this.diffRawText.toLowerCase();
      let pos = 0;
      while (this.searchMatches.length < 2000) {
        const idx = hay.indexOf(needle, pos);
        if (idx < 0) break;
        this.searchMatches.push({ start: idx, end: idx + q.length });
        pos = idx + Math.max(1, q.length);
      }
      if (jumpFirst && this.searchMatches.length > 0 && this.diffEditor) {
        this.diffEditor.set_selected_range(this.searchMatches[0]);
      }
    } else if (this.preview.kind === "diff" && this.diffData?.rows?.length) {
      const rows = this.diffData.rows;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].kind === "@") continue;
        const hay = this.searchCase ? rows[i].text : rows[i].text.toLowerCase();
        if (hay.includes(needle)) {
          this.searchMatches.push(i);
          this.searchMatchSet.add(i);
        }
      }
      if (jumpFirst && this.searchMatches.length > 0) {
        this.diffScroll?.scroll_to_item(this.searchMatches[0], "center");
      }
    } else if (this.preview.kind === "file" && this.fileText) {
      const hay = this.searchCase ? this.fileText : this.fileText.toLowerCase();
      let pos = 0;
      const maxMatches = 2000;
      while (this.searchMatches.length < maxMatches) {
        const idx = hay.indexOf(needle, pos);
        if (idx < 0) break;
        this.searchMatches.push({ start: idx, end: idx + q.length });
        pos = idx + Math.max(1, q.length);
      }
      if (jumpFirst && this.searchMatches.length > 0 && this.code) {
        this.code.set_selected_range(this.searchMatches[0]);
      }
    }
    if (cx) cx.notify();
  }

  jumpToSearchMatch(index, cx) {
    const total = this.searchMatches.length;
    if (!total) return;
    const nextIdx = ((index % total) + total) % total;
    this.searchIndex = nextIdx;
    const match = this.searchMatches[nextIdx];
    if (this.preview?.kind === "diff" && this.diffSelectMode && this.diffEditor && match) {
      this.diffEditor.set_selected_range(match);
    } else if (this.preview?.kind === "diff") {
      this.diffScroll?.scroll_to_item(match, "center");
    } else if (this.preview?.kind === "file" && this.code && match) {
      this.code.set_selected_range(match);
    }
    if (cx) cx.notify();
  }

  selectDiffRow(rowIdx, cx) {
    if (!Number.isInteger(rowIdx) || rowIdx < 0) return;
    if (this.lastLeftShift && this.selAnchor >= 0) {
      this.selStart = Math.min(this.selAnchor, rowIdx);
      this.selEnd = Math.max(this.selAnchor, rowIdx);
    } else if (this.selStart === rowIdx && this.selEnd === rowIdx) {
      this.selAnchor = -1;
      this.selStart = -1;
      this.selEnd = -1;
    } else {
      this.selAnchor = rowIdx;
      this.selStart = rowIdx;
      this.selEnd = rowIdx;
    }
    if (cx) cx.notify();
  }

  clearDiffSelection(cx) {
    if (this.selStart < 0) return;
    this.selAnchor = -1;
    this.selStart = -1;
    this.selEnd = -1;
    if (cx) cx.notify();
  }

  copySelectedDiffLines(cx) {
    const rows = this.diffData?.rows;
    if (!rows?.length || this.selStart < 0 || this.selEnd < this.selStart) return;
    const picked = [];
    for (let i = this.selStart; i <= Math.min(this.selEnd, rows.length - 1); i++) {
      if (rows[i].kind === "@") continue;
      picked.push(rows[i].text);
    }
    if (!picked.length) return;
    cx.write_to_clipboard(picked.join("\n"));
    this.copyToast = `已复制 ${picked.length} 行`;
    cx.notify();
    const msg = this.copyToast;
    cx.timer.after(1800, (cx) => {
      if (this.copyToast === msg) {
        this.copyToast = "";
        cx.notify();
      }
    });
  }

  buildDiffEditor() {
    this.diffEditor?.release();
    this.diffEditor = null;
    if (!this.diffRawText) return;
    const t = theme();
    this.diffEditor = EditorState.new({
      language: "diff",
      readonly: true,
      value: this.diffRawText,
      syntax: {
        keyword: t.ansi5, string: t.ansi2, comment: t.dim,
        function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6,
      },
    });
  }

  toggleDiffSelectMode(cx) {
    if (this.preview?.kind !== "diff") return;
    this.diffSelectMode = !this.diffSelectMode;
    if (this.diffSelectMode) {
      this.buildDiffEditor();
    } else {
      this.diffEditor?.release();
      this.diffEditor = null;
    }
    if (this.searchQuery) this.recomputeSearch(true, null);
    cx.notify();
  }

  renderSearchBar(t, idPrefix) {
    const count = this.searchMatches.length;
    const countText = !this.searchQuery
      ? ""
      : count > 0
        ? `${this.searchIndex + 1}/${count}`
        : "0 匹配";
    return h_flex()
      .id(`${idPrefix}-search-bar`)
      .h(34)
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.closeSearch(cx);
          cx.stop_propagation();
        } else if (e.key === "enter" && e.modifiers?.shift) {
          this.jumpToSearchMatch(this.searchIndex - 1, cx);
          cx.stop_propagation();
        }
      })
      .child(
        div()
          .id(`${idPrefix}-search-box`)
          .flex_1()
          .min_w(0)
          .h(24)
          .px(8)
          .flex()
          .items_center()
          .rounded(5)
          .border_1()
          .border_color(t.accent)
          .bg(t.background)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.searchInput).h_full().text_size(11.5).text_color(t.foreground)),
      )
      .when(Boolean(countText), (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(count > 0 ? t.muted : t.ansi1).child(countText)),
      )
      .child(
        div()
          .id(`${idPrefix}-search-case`)
          .h(22)
          .px(6)
          .flex_none()
          .flex()
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .bg(this.searchCase ? t.selected : t.raised)
          .text_size(11)
          .font_medium()
          .text_color(this.searchCase ? t.accent : t.muted)
          .hover((s) => s.bg(t.hover))
          .tooltip("区分大小写")
          .on_click((_e, cx) => this.toggleSearchCase(cx))
          .child("Aa"),
      )
      .child(
        div()
          .id(`${idPrefix}-search-prev`)
          .size(22)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .cursor_pointer()
          .bg(t.raised)
          .text_size(11)
          .text_color(count > 0 ? t.foreground : t.dim)
          .hover((s) => s.bg(t.hover))
          .tooltip("上一个 (Shift+Enter)")
          .on_click((_e, cx) => this.jumpToSearchMatch(this.searchIndex - 1, cx))
          .child("↑"),
      )
      .child(
        div()
          .id(`${idPrefix}-search-next`)
          .size(22)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .cursor_pointer()
          .bg(t.raised)
          .text_size(11)
          .text_color(count > 0 ? t.foreground : t.dim)
          .hover((s) => s.bg(t.hover))
          .tooltip("下一个 (Enter)")
          .on_click((_e, cx) => this.jumpToSearchMatch(this.searchIndex + 1, cx))
          .child("↓"),
      )
      .child(
        div()
          .id(`${idPrefix}-search-close`)
          .size(22)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .cursor_pointer()
          .text_size(12)
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("关闭搜索 (Esc)")
          .on_click((_e, cx) => this.closeSearch(cx))
          .child("×"),
      );
  }

  checkDiscardSignal(cx) {
    const sig = globalThis[DISCARD_SIGNAL_KEY];
    if (!sig || sig.seq === this.lastDiscardSeq) return;
    this.lastDiscardSeq = sig.seq;
    const sameFile = this.preview && !this.preview.hash && this.preview.repoRoot === sig.repoRoot && this.preview.path === sig.path;
    if (this.modal) {
      if (sameFile) closeOverlay(props().overlay);
      return;
    }
    if (sameFile) this.closePreview(cx);
    this.refresh(cx, true);
  }

  openDiscardConfirm(target) {
    openOverlay({
      mod: "multi-repo",
      kind: "dialog",
      width: 460,
      height: 220,
      props: { confirmDiscard: target },
    });
  }

  executeConfirmDiscard(cx) {
    if (this.confirmBusy || !this.confirmDiscard) return;
    const target = this.confirmDiscard;
    this.confirmBusy = true;
    this.confirmError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await discardFileChange(target);
        globalThis[DISCARD_SIGNAL_KEY] = { seq: Date.now(), repoRoot: target.repoRoot, path: target.path };
        closeOverlay(props().overlay);
      } catch (e) {
        this.confirmBusy = false;
        this.confirmError = String(e);
        cx.notify();
      }
    });
  }

  renderConfirmDialog(t) {
    const target = this.confirmDiscard;
    const isDelete = Boolean(target.fresh || (!target.hasHead && target.status === "A"));
    const close = () => closeOverlay(props().overlay);
    return v_flex().id("mr-confirm-discard").size_full().min_h(0).overflow_hidden().rounded(10).bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13).track_focus(this.confirmFocus)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && !this.confirmBusy) { close(); cx.stop_propagation(); }
      })
      .child(
        h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
          .child(div().font_semibold().text_size(13).child(isDelete ? "确认删除未跟踪文件" : "确认撤回文件改动"))
          .child(div().flex_1())
          .child(
            div().id("mr-confirm-x").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
              .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => { if (!this.confirmBusy) close(); }).child("×"),
          ),
      )
      .child(
        v_flex().flex_1().min_h(0).p(14).gap(10)
          .child(
            h_flex().gap(6).items_center()
              .child(div().px(6).py(2).flex_none().rounded(4).bg(t.selected).text_size(11).font_medium().child(target.repoName))
              .child(div().flex_1().min_w(0).truncate().font_family(settings().font_family ?? "JetBrains Mono").text_size(12).child(target.path)),
          )
          .child(
            div().text_size(12).text_color(t.muted).child(
              isDelete
                ? "该文件尚未被 Git 跟踪，确认后将直接从磁盘永久删除，操作不可恢复。"
                : "将丢弃该文件的所有未提交改动（包含已暂存部分）并还原至 HEAD，操作不可恢复。",
            ),
          )
          .when(Boolean(this.confirmError), (el) => el.child(div().text_size(11.5).text_color(t.ansi1).truncate().child(this.confirmError))),
      )
      .child(
        h_flex().h(48).flex_none().px(14).gap(8).items_center().justify_end().border_t(1).border_color(t.border).bg(t.chrome)
          .child(
            div().id("mr-confirm-cancel").h(30).px(14).flex().items_center().rounded(6).cursor_pointer()
              .bg(t.raised).text_size(12).text_color(t.foreground).hover((s) => s.bg(t.hover))
              .on_click(() => { if (!this.confirmBusy) close(); }).child("取消"),
          )
          .child(
            div().id("mr-confirm-ok").h(30).px(14).flex().items_center().rounded(6)
              .bg(t.ansi1).text_size(12).font_medium().text_color("#ffffff")
              .when(!this.confirmBusy, (e) => e.cursor_pointer().hover((s) => s.opacity(0.9)))
              .on_click((_e, cx) => this.executeConfirmDiscard(cx))
              .child(this.confirmBusy ? "处理中…" : (isDelete ? "确认删除" : "确认撤回")),
          ),
      );
  }

  hydratePreview(pv, cx) {
    this.code?.release();
    this.code = null;
    this.diffEditor?.release();
    this.diffEditor = null;
    this.diffRawText = "";
    this.diffData = null;
    this.selAnchor = -1;
    this.selStart = -1;
    this.selEnd = -1;
    this.copyToast = "";
    this.previewError = null;
    this.previewLoading = true;
    const target = pv;
    cx.spawn(async (cx) => {
      try {
        if (target.kind === "diff") {
          const full = this.fullContext;
          const lines = target.hash
            ? await loadCommitFileDiff(target.repoRoot, target.hash, target.path, target.on, full)
            : await loadWorktreeDiff(
                { root: target.repoRoot, hasHead: target.hasHead },
                { path: target.path, fresh: target.fresh, status: target.status, binary: target.binary },
                target.on,
                full,
              );
          if (this.preview !== target) return;
          const limit = full ? 10000 : 1500;
          const clipped = lines.slice(0, limit).map((l) => (l.length > 4000 ? l.slice(0, 4000) + "… (truncated)" : l));
          const rows = diffRows(clipped);
          const hunks = extractDiffHunks(rows);
          this.diffRawText = clipped.join("\n");
          this.activeHunk = 0;
          this.scrollX = 0;
          this.xDrag = null;
          this.diffData = {
            rows,
            hunks,
            longest: Math.max(0, ...rows.map((r) => displayColumns(r.text))),
            gutterChars: Math.max(4, String(Math.max(0, ...rows.map((r) => r.number ?? 0))).length),
          };
          if (this.diffSelectMode) {
            this.buildDiffEditor();
          }
          if (this.searchQuery) {
            this.recomputeSearch(true, null);
          } else if (full && hunks.length > 0) {
            this.diffScroll?.scroll_to_item(hunks[0].startIdx, "center");
          } else {
            this.diffScroll?.scroll_to_item(0, "top");
          }
        } else {
          const text = await readTextFile(under(target.repoRoot, target.path), { on: target.on });
          if (this.preview !== target) return;
          if (text === null) {
            this.fileText = "";
            this.previewError = "This file is no longer available";
          } else if (text.includes("\0")) {
            this.fileText = "";
            this.previewError = "Binary file · no text preview";
          } else {
            const t = theme();
            const ext = target.path.includes(".") ? target.path.split(".").pop().toLowerCase() : "txt";
            const value = text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text;
            this.fileText = value;
            this.code = EditorState.new({
              language: LANG[ext] ?? ext,
              readonly: true,
              value,
              syntax: {
                keyword: t.ansi5, string: t.ansi2, comment: t.dim,
                function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6,
              },
            });
            if (this.searchQuery) {
              this.recomputeSearch(true, null);
            } else if (target.line && target.line > 0) {
              const range = lineRangeInText(value, target.line);
              if (range) {
                this.code.set_selected_range(range);
                this.code.focus();
              }
            }
          }
        }
      } catch (e) {
        if (this.preview === target) this.previewError = `Preview failed: ${e}`;
      } finally {
        if (this.preview === target) this.previewLoading = false;
        cx.notify();
      }
    });
  }

  openPreview(pv, cx) {
    this.preview = pv;
    this.hydratePreview(pv, cx);
    cx.notify();
  }

  jumpToSource(line, cx) {
    if (!this.preview) return;
    const fromDiff = this.preview.kind === "diff" ? { ...this.preview } : this.preview.fromDiff ?? null;
    const defaultLine = line || this.diffData?.rows?.find((r) => r.targetLine > 0)?.targetLine || 1;
    this.openPreview(
      {
        kind: "file",
        repoName: this.preview.repoName,
        repoRoot: this.preview.repoRoot,
        path: this.preview.path,
        subtitle: defaultLine > 1 ? `L${defaultLine}` : (this.preview.subtitle ?? ""),
        line: defaultLine,
        on: this.preview.on,
        fromDiff,
      },
      cx,
    );
  }

  backToDiff(cx) {
    if (!this.preview?.fromDiff) return;
    this.openPreview({ ...this.preview.fromDiff }, cx);
  }

  toggleFullContext(cx) {
    this.fullContext = !this.fullContext;
    if (this.preview?.kind === "diff") {
      this.hydratePreview(this.preview, cx);
    }
    cx.notify();
  }

  jumpToHunk(index, cx) {
    const hunks = this.diffData?.hunks ?? [];
    if (!hunks.length) return;
    const targetIdx = ((index % hunks.length) + hunks.length) % hunks.length;
    this.activeHunk = targetIdx;
    this.diffScroll?.scroll_to_item(hunks[targetIdx].startIdx, "center");
    cx.notify();
  }

  closePreview(cx) {
    this.code?.release();
    this.code = null;
    this.diffEditor?.release();
    this.diffEditor = null;
    this.diffSelectMode = false;
    this.diffRawText = "";
    this.fileText = "";
    this.diffData = null;
    this.selAnchor = -1;
    this.selStart = -1;
    this.selEnd = -1;
    this.copyToast = "";
    this.preview = null;
    this.previewError = null;
    this.previewLoading = false;
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchMatches = [];
    this.searchMatchSet = new Set();
    this.searchIndex = 0;
    this.searchInput?.set_value("");
    if (cx) cx.notify();
  }

  openWideModal() {
    if (!this.preview) return;
    openOverlay({
      mod: "multi-repo",
      kind: "dialog",
      width: 960,
      height: 700,
      props: { modal: true, fullContext: this.fullContext, preview: { ...this.preview } },
    });
  }

  current(context) {
    return this.context === context && locationKey() === context.key;
  }

  watchContainer(root, context, cx) {
    if (!root || context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  refreshIfDue(cx) {
    if (this.modal) return;
    const active = window()?.active !== false;
    const context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused) context.dirtyAt = Date.now() + 1;
    if (!active || this.loading) return;
    const now = Date.now();
    if ((context.dirtyAt && now >= context.nextAt) || now >= context.pollAt) {
      this.refresh(cx, false);
    }
  }

  refresh(cx, force = false) {
    if (this.modal) return;
    const { cwd, on } = location();
    const nextKey = locationKey();
    const visiting = nextKey !== this.context?.key;

    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: nextKey, cwd, on, dirtyAt: 0, nextAt: 0, pollAt: 0 };
      this.containerRoot = null;
      this.containerName = "";
      this.multi = false;
      this.repos = [];
      this.expandedRepos = new Set();
      this.expandedCommits = new Set();
      this.commitFiles = new Map();
      this.loadingCommits = new Set();
      this.treeFolders = new Set();
      this.treeEntries = new Map();
      this.treePending = new Set();
      this.repoFileIndex = new Map();
      this.closePreview(null);
      this.error = null;
      this.loading = false;
    }

    const context = this.context;
    if (!cwd) {
      context.pollAt = Date.now() + 10000;
      return;
    }
    if (this.loading && !force) return;
    this.loading = true;
    const started = Date.now();
    context.dirtyAt = 0;
    context.nextAt = started + 1500;
    context.pollAt = started + 12000;

    cx.spawn(async (cx) => {
      try {
        const discovered = await discoverRepos(cwd, on);
        if (!this.current(context)) return;
        this.containerRoot = discovered.containerRoot;
        this.containerName = discovered.containerName;
        this.multi = discovered.multi;
        this.watchContainer(discovered.containerRoot, context, cx);

        const scanned = await Promise.all(discovered.repos.map((r) => scanSingleRepo(r, on)));
        if (!this.current(context)) return;
        this.repos = scanned;
        this.error = null;

        // On first visit to this workspace, expand repos with changes or the current repo (or all if <= 3)
        if (visiting || this.expandedRepos.size === 0) {
          for (const r of scanned) {
            if (scanned.length <= 3 || r.current || r.files.length > 0) {
              this.expandedRepos.add(r.root);
            }
          }
        }
        // Clear cached commit files if commits changed
        const duration = Date.now() - started;
        context.nextAt = Date.now() + Math.max(1200, Math.min(8000, duration * 3));
        context.pollAt = Date.now() + Math.max(12000, duration * 6);
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggleRepo(repoRoot, cx) {
    if (this.expandedRepos.has(repoRoot)) this.expandedRepos.delete(repoRoot);
    else this.expandedRepos.add(repoRoot);
    cx.notify();
  }

  toggleCommit(repo, commit, cx) {
    const k = `${repo.root}:${commit.hash}`;
    if (this.expandedCommits.has(k)) {
      this.expandedCommits.delete(k);
      cx.notify();
      return;
    }
    this.expandedCommits.add(k);
    if (!this.commitFiles.has(k) && !this.loadingCommits.has(k)) {
      const context = this.context;
      this.loadingCommits.add(k);
      cx.spawn(async (cx) => {
        try {
          const files = await loadCommitFiles(repo.root, commit.hash, context.on);
          if (this.current(context)) this.commitFiles.set(k, files);
        } finally {
          if (this.current(context)) this.loadingCommits.delete(k);
          cx.notify();
        }
      });
    }
    cx.notify();
  }

  toggleTreeFolder(repoRoot, relPath, cx) {
    const k = `${repoRoot}::${relPath}`;
    if (this.treeFolders.has(k)) {
      const prefix = relPath ? `${repoRoot}::${relPath}/` : `${repoRoot}::`;
      for (const f of [...this.treeFolders]) {
        if (f === k || f.startsWith(prefix)) this.treeFolders.delete(f);
      }
      cx.notify();
      return;
    }
    this.treeFolders.add(k);
    if (!this.treeEntries.has(k) && !this.treePending.has(k)) {
      const context = this.context;
      this.treePending.add(k);
      const absPath = relPath ? under(repoRoot, relPath) : repoRoot;
      cx.spawn(async (cx) => {
        try {
          const entries = await listDirectory(absPath, context.on);
          if (this.current(context)) this.treeEntries.set(k, entries);
        } catch (e) {
          if (this.current(context)) this.treeEntries.set(k, []);
        } finally {
          if (this.current(context)) this.treePending.delete(k);
          cx.notify();
        }
      });
    }
    cx.notify();
  }

  ensureFileIndexes(cx) {
    const context = this.context;
    if (!context) return;
    for (const repo of this.repos) {
      if (this.repoFileIndex.has(repo.root)) continue;
      this.repoFileIndex.set(repo.root, []); // mark as loading
      cx.spawn(async (cx) => {
        try {
          const r = await exec("git", [...READ, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: repo.root, on: context.on });
          if (this.current(context) && r.code === 0) {
            this.repoFileIndex.set(repo.root, r.stdout.split("\0").filter(Boolean).slice(0, 8000));
          }
        } catch {}
        cx.notify();
      });
    }
  }

  renderDiffBody(t, size) {
    if (this.previewLoading) {
      return div().p(14).text_color(t.dim).child("Loading preview…");
    }
    if (this.previewError) {
      return div().p(14).text_color(t.ansi1).child(this.previewError);
    }
    if (this.preview?.kind === "file") {
      if (!this.code) return div().p(14).text_color(t.dim).child("Loading file…");
      const font = settings();
      return Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0);
    }
    if (this.preview?.kind === "diff" && this.diffSelectMode) {
      if (!this.diffEditor) return div().p(14).text_color(t.dim).child("Loading diff text…");
      const font = settings();
      return Editor.new(this.diffEditor).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0);
    }
    if (!this.diffData) {
      return div().p(14).text_color(t.dim).child("No diff loaded");
    }
    const { rows, hunks = [], longest, gutterChars } = this.diffData;
    const gutterW = Math.ceil(gutterChars * charWidth(size)) + 4;
    const height = rowHeight(size);
    const listId = this.modal ? "mr-modal-diff" : "mr-inline-diff";
    const xId = this.modal ? "mr-modal-diff-x" : "mr-inline-diff-x";

    const activeSearchRow = this.searchMatches.length > 0 ? this.searchMatches[this.searchIndex] : -1;
    const renderRow = ({ kind, number, text }, rowIdx) => {
      if (kind === "@") {
        return div().w_full().px(12).h(height).flex_none().whitespace_nowrap().bg(t.raised).text_color(t.accent).child(text);
      }
      const isAdd = kind === "+";
      const isDel = kind === "-";
      const isSelected = this.selStart >= 0 && rowIdx >= this.selStart && rowIdx <= this.selEnd;
      const isCurMatch = rowIdx === activeSearchRow;
      const isMatch = !isCurMatch && this.searchMatchSet.has(rowIdx);
      return h_flex().w_full().h(height).flex_none().gap(8).items_center()
        .when(isSelected, (e) => e.bg(t.accent + "38").border_l(3).border_color(t.accent))
        .when(!isSelected && isCurMatch, (e) => e.bg(t.ansi3 + "55").border_l(3).border_color(t.ansi3))
        .when(!isSelected && isMatch, (e) => e.bg(t.ansi3 + "28").border_l(3).border_color(isAdd ? t.ansi2 : isDel ? t.ansi1 : t.ansi3))
        .when(!isSelected && !isCurMatch && !isMatch && isAdd, (e) => e.bg(t.ansi2 + "33").border_l(3).border_color(t.ansi2))
        .when(!isSelected && !isCurMatch && !isMatch && isDel, (e) => e.bg(t.ansi1 + "33").border_l(3).border_color(t.ansi1))
        .when(!isSelected && !isCurMatch && !isMatch && !isAdd && !isDel, (e) => e.pl(3))
        .child(
          div().w(gutterW).flex_none().text_right()
            .text_color(isSelected ? t.accent : isCurMatch ? t.ansi3 : isAdd ? t.ansi2 : isDel ? t.ansi1 : t.dim)
            .child(number === undefined ? "" : String(number)),
        )
        .child(
          div().w(12).flex_none().text_center().font_semibold()
            .text_color(isAdd ? t.ansi2 : isDel ? t.ansi1 : t.dim)
            .child(isAdd ? "+" : isDel ? "−" : " "),
        )
        .child(div().flex_1().min_w(0).whitespace_nowrap().child(text));
    };

    const contentW = Math.max(300, Math.ceil(longest * size * 0.72 + gutterW + 90));
    const vpW = Math.max(120, this.diffViewportW || 360);
    const maxScrollX = Math.max(0, contentW - vpW);
    const scrollX = Math.max(0, Math.min(maxScrollX, this.scrollX || 0));
    if (scrollX !== this.scrollX) this.scrollX = scrollX;
    const total = Math.max(1, rows.length);
    const rulerH = Math.max(80, this.rulerHeight || 400);
    const rulerMarks = hunks.map((h, i) => {
      const topPx = Math.floor((h.startIdx / total) * rulerH);
      const rawH = Math.ceil(((h.endIdx - h.startIdx + 1) / total) * rulerH);
      const markH = Math.max(4, Math.min(rulerH - topPx, rawH));
      const color = h.kind === "add" ? t.ansi2 : h.kind === "del" ? t.ansi1 : t.blocked;
      const isCur = i === this.activeHunk;
      return div()
        .id(`${listId}-mark-${i}`)
        .absolute()
        .left(isCur ? 1 : 2)
        .right(isCur ? 1 : 2)
        .top(topPx)
        .h(markH)
        .rounded(2)
        .bg(color)
        .cursor_pointer()
        .tooltip(`改动 #${i + 1} (第 ${h.line} 行)`)
        .on_click((_e, cx) => this.jumpToHunk(i, cx));
    });
    const searchRulerMarks = this.searchMatches.slice(0, 300).map((rowIdx, i) => {
      const topPx = Math.floor((rowIdx / total) * rulerH);
      const isCur = i === this.searchIndex;
      return div()
        .id(`${listId}-smark-${i}`)
        .absolute()
        .left(isCur ? 0 : 4)
        .right(0)
        .top(topPx)
        .h(isCur ? 5 : 3)
        .rounded(1)
        .bg(t.ansi3)
        .cursor_pointer()
        .tooltip(`搜索命中 #${i + 1}`)
        .on_click((_e, cx) => this.jumpToSearchMatch(i, cx));
    });

    const zoom = settings().zoom || 1;
    const setScrollX = (next, cx) => {
      const clamped = Math.max(0, Math.min(maxScrollX, next));
      if (Math.abs(clamped - this.scrollX) < 0.5) return;
      this.scrollX = clamped;
      cx.notify();
    };
    const trackW = Math.max(40, vpW - 8);
    const thumbW = maxScrollX > 0 ? Math.max(36, Math.round((vpW / contentW) * trackW)) : trackW;
    const thumbTravel = Math.max(1, trackW - thumbW);
    const thumbLeft = maxScrollX > 0 ? Math.round((scrollX / maxScrollX) * thumbTravel) : 0;

    return h_flex().flex_1().min_h(0).w_full()
      .on_window_mouse_move((e, cx) => {
        if (!this.xDrag) return;
        const btn = this.xDrag.kind === "middle" ? "middle" : "left";
        if (e.pressed_button !== btn) { this.xDrag = null; return; }
        const dx = (e.position.x - this.xDrag.startX) / zoom;
        if (this.xDrag.kind === "middle") {
          setScrollX(this.xDrag.startScrollX - dx, cx);
        } else {
          setScrollX(this.xDrag.startScrollX + (dx / thumbTravel) * maxScrollX, cx);
        }
      })
      .on_mouse_up("middle", () => { if (this.xDrag?.kind === "middle") this.xDrag = null; })
      .on_mouse_up("left", () => { if (this.xDrag?.kind === "thumb") this.xDrag = null; })
      .child(
        v_flex().flex_1().min_w(0).h_full()
          .child(
            div().id(xId).flex_1().min_h(0).w_full().overflow_hidden().relative()
              .font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
              .on_size_change((sz, cx) => {
                const w = sz.width / zoom;
                if (w > 0 && Math.abs(w - this.diffViewportW) > 2) {
                  this.diffViewportW = w;
                  cx.notify();
                }
              })
              .on_mouse_down("left", (e) => {
                this.lastLeftShift = Boolean(e.modifiers?.shift);
                if (this.modal) this.modalFocus?.focus();
                else this.panelFocus?.focus();
              })
              .on_mouse_down("middle", (e, cx) => {
                if (maxScrollX <= 0) return;
                this.xDrag = { kind: "middle", startX: e.position.x, startScrollX: scrollX };
                cx.stop_propagation();
              })
              .on_scroll_wheel((e, cx) => {
                if (maxScrollX <= 0) return;
                const shift = Boolean(e.modifiers?.shift);
                const dx = e.delta?.x ?? 0;
                const dy = e.delta?.y ?? 0;
                if (shift) {
                  const delta = Math.abs(dx) > 0.5 ? dx : dy;
                  if (Math.abs(delta) > 0.5) {
                    setScrollX(scrollX - delta, cx);
                    cx.stop_propagation();
                  }
                } else if (Math.abs(dx) > 0.5 && Math.abs(dx) > Math.abs(dy)) {
                  setScrollX(scrollX - dx, cx);
                  cx.stop_propagation();
                }
              })
              .child(
                div().absolute().top(0).bottom(0).left(-Math.round(scrollX)).w(Math.max(vpW, contentW))
                  .child(
                    v_virtual_list(
                      listId,
                      rows.length,
                      height,
                      (i) => String(i),
                      (range) => rows.slice(range.start, range.end).map((row, offset) => renderRow(row, range.start + offset)),
                    ).track_scroll(this.diffScroll).on_item_click((key, cx) => this.selectDiffRow(Number(key), cx)).size_full(),
                  ),
              )
              .child(Scrollbar.vertical(listId).viewport_from_layout().absolute().inset_0()),
          )
          .when(maxScrollX > 0, (el) =>
            el.child(
              div().id(`${xId}-track`).h(12).flex_none().w_full().px(4).py(2).bg(t.chrome).border_t(1).border_color(t.border).relative().cursor_pointer()
                .on_mouse_down("left", (e, cx) => {
                  const localX = (e.local_position?.x ?? 0) / zoom - 4;
                  const targetRatio = Math.max(0, Math.min(1, (localX - thumbW / 2) / thumbTravel));
                  const nextX = targetRatio * maxScrollX;
                  setScrollX(nextX, cx);
                  this.xDrag = { kind: "thumb", startX: e.position.x, startScrollX: nextX };
                  cx.stop_propagation();
                })
                .child(
                  div().id(`${xId}-thumb`).absolute().top(2).bottom(2).left(4 + thumbLeft).w(thumbW).rounded(4)
                    .bg(this.xDrag ? t.accent : t.dim).hover((s) => s.bg(t.muted)).cursor_pointer()
                    .on_mouse_down("left", (e, cx) => {
                      this.xDrag = { kind: "thumb", startX: e.position.x, startScrollX: scrollX };
                      cx.stop_propagation();
                    }),
                ),
            ),
          ),
      )
      .when(hunks.length > 0 || searchRulerMarks.length > 0, (el) =>
        el.child(
          div()
            .id(`${listId}-ruler`)
            .w(14)
            .flex_none()
            .h_full()
            .relative()
            .bg(t.chrome)
            .border_l(1)
            .border_color(t.border)
            .on_size_change((sz, cx) => {
              if (sz.height > 0 && Math.abs(sz.height - this.rulerHeight) > 2) {
                this.rulerHeight = sz.height;
                cx.notify();
              }
            })
            .children(rulerMarks)
            .children(searchRulerMarks),
        ),
      );
  }

  renderModal(t) {
    const pv = this.preview;
    const size = settings().font_size;
    const close = () => closeOverlay(props().overlay);
    return v_flex().id("mr-modal").size_full().min_h(0).overflow_hidden().rounded(10).bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13).track_focus(this.modalFocus)
      .on_key_down((e, cx) => {
        if ((e.modifiers?.control || e.modifiers?.platform) && e.key?.toLowerCase() === "f") {
          this.openSearch(cx);
          cx.stop_propagation();
        } else if ((e.modifiers?.control || e.modifiers?.platform) && e.key?.toLowerCase() === "c" && pv.kind === "diff" && !this.diffSelectMode && !this.searchOpen && this.selStart >= 0) {
          this.copySelectedDiffLines(cx);
          cx.stop_propagation();
        } else if (e.key === "escape") {
          if (this.searchOpen) this.closeSearch(cx);
          else if (this.selStart >= 0) this.clearDiffSelection(cx);
          else close();
          cx.stop_propagation();
        }
      })
      .child(
        h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
          .child(div().px(6).py(2).rounded(4).bg(t.selected).text_size(11).font_medium().text_color(t.foreground).child(pv.repoName))
          .child(div().flex_1().min_w(0).truncate().font_medium().child(pv.path))
          .when(Boolean(pv.subtitle), (el) => el.child(div().text_size(11).text_color(t.dim).child(pv.subtitle)))
          .child(
            div().id("mr-modal-search-btn").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
              .bg(this.searchOpen ? t.selected : t.raised).text_size(11).text_color(this.searchOpen ? t.accent : t.foreground)
              .hover((s) => s.bg(t.hover)).tooltip("搜索 (Ctrl+F)")
              .on_click((_e, cx) => this.toggleSearch(cx)).child("搜索"),
          )
          .when(pv.kind === "diff", (el) => {
            const hunkCount = this.diffData?.hunks?.length ?? 0;
            return el
              .when(hunkCount > 0, (e) =>
                e.child(
                  h_flex().gap(2).items_center().flex_none()
                    .child(div().id("mr-modal-prev").size(22).flex().items_center().justify_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).hover((s) => s.bg(t.hover)).tooltip("上一处改动").on_click((_e, cx) => this.jumpToHunk(this.activeHunk - 1, cx)).child("↑"))
                    .child(div().px(4).text_size(10.5).text_color(t.dim).child(`${this.activeHunk + 1}/${hunkCount}`))
                    .child(div().id("mr-modal-next").size(22).flex().items_center().justify_center().rounded(5).cursor_pointer().bg(t.raised).text_size(11).hover((s) => s.bg(t.hover)).tooltip("下一处改动").on_click((_e, cx) => this.jumpToHunk(this.activeHunk + 1, cx)).child("↓")),
                ),
              )
              .when(Boolean(this.copyToast), (e) =>
                e.child(div().px(6).py(2).rounded(4).bg(t.ansi2 + "28").text_size(10.5).text_color(t.ansi2).child(this.copyToast)),
              )
              .when(!this.copyToast && !this.diffSelectMode && this.selStart >= 0, (e) =>
                e.child(
                  div().id("mr-modal-copy-sel").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
                    .bg(t.accent + "28").text_size(11).text_color(t.accent).hover((s) => s.bg(t.accent + "44")).tooltip("复制选中行纯代码 (Ctrl+C)")
                    .on_click((_e, cx) => this.copySelectedDiffLines(cx)).child(`复制 ${this.selEnd - this.selStart + 1} 行`),
                ),
              )
              .child(
                div().id("mr-modal-select-mode").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
                  .bg(this.diffSelectMode ? t.selected : t.raised).text_size(11).text_color(this.diffSelectMode ? t.accent : t.foreground)
                  .hover((s) => s.bg(t.hover)).tooltip("切换只读编辑器自由划词复制")
                  .on_click((_e, cx) => this.toggleDiffSelectMode(cx)).child(this.diffSelectMode ? "划词 ✓" : "划词"),
              )
              .child(
                div().id("mr-modal-full").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
                  .bg(this.fullContext ? t.selected : t.raised).text_size(11).text_color(this.fullContext ? t.accent : t.foreground)
                  .hover((s) => s.bg(t.hover)).tooltip("切换全文对比 / 精简对比")
                  .on_click((_e, cx) => this.toggleFullContext(cx)).child(this.fullContext ? "全文 ✓" : "全文"),
              )
              .child(
                div().id("mr-modal-source").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
                  .bg(t.raised).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip("跳转到源文件")
                  .on_click((_e, cx) => this.jumpToSource(null, cx)).child("源文件"),
              )
              .when(!pv.hash, (e) =>
                e.child(
                  div().id("mr-modal-discard").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
                    .bg(t.ansi1 + "28").text_size(11).text_color(t.ansi1).hover((s) => s.bg(t.ansi1 + "44")).tooltip(pv.fresh ? "删除未跟踪文件" : "撤回未提交改动")
                    .on_click(() => this.openDiscardConfirm({ repoName: pv.repoName, repoRoot: pv.repoRoot, path: pv.path, status: pv.status, fresh: pv.fresh, hasHead: pv.hasHead, on: pv.on }))
                    .child("撤回"),
                ),
              );
          })
          .when(pv.kind === "file" && Boolean(pv.fromDiff), (el) =>
            el.child(
              div().id("mr-modal-diff-back").h(24).px(8).flex_none().flex().items_center().rounded(5).cursor_pointer()
                .bg(t.raised).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip("返回 Diff")
                .on_click((_e, cx) => this.backToDiff(cx)).child("← Diff"),
            ),
          )
          .child(
            div().id("mr-modal-close").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
              .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => close()).child("×"),
          ),
      )
      .when(this.searchOpen, (el) => el.child(this.renderSearchBar(t, "mr-modal")))
      .child(this.renderDiffBody(t, size));
  }

  statusColor(s, t) {
    if (s === "A" || s === "?") return t.ansi2;
    if (s === "D" || s === "U") return t.ansi1;
    return t.blocked;
  }

  renderChangesView(t, cx) {
    if (!this.repos.length) {
      return div().p(12).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Scanning repositories…" : "No Git repositories found"));
    }
    const items = [];
    for (const repo of this.repos) {
      const open = this.expandedRepos.has(repo.root);
      const aheadCount = repo.commitsScope.startsWith("ahead") ? repo.commits.length : 0;
      items.push(
        h_flex().id(`mr-repo-${repo.root}`).h(30).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
          .bg(t.raised).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleRepo(repo.root, cx))
          .child(svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(div().font_semibold().text_size(12.5).truncate().child(repo.name))
          .when(repo.current, (el) => el.child(div().px(4).py(1).rounded(4).bg(t.selected).text_size(9.5).text_color(t.accent).child("cwd")))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(repo.branch))
          .when(repo.files.length > 0, (el) =>
            el.child(div().px(5).py(1).rounded(4).bg(t.blocked + "28").text_size(10).text_color(t.blocked).child(`${repo.files.length}Δ`)),
          )
          .when(aheadCount > 0, (el) =>
            el.child(div().px(5).py(1).rounded(4).bg(t.ansi4 + "28").text_size(10).text_color(t.ansi4).child(`${aheadCount}c`)),
          ),
      );

      if (!open) continue;

      // Section 1: Uncommitted Changes
      items.push(
        h_flex().h(22).flex_none().pl(18).pr(8).gap(6).items_center().text_size(10.5).text_color(t.dim)
          .child(div().font_medium().child("UNCOMMITTED"))
          .child(div().child(repo.files.length ? `(${repo.files.length})` : "(clean)"))
          .when(repo.totalAdd > 0, (el) => el.child(div().text_color(t.ansi2).child(`+${repo.totalAdd}`)))
          .when(repo.totalDel > 0, (el) => el.child(div().text_color(t.ansi1).child(`−${repo.totalDel}`))),
      );

      for (const f of repo.files) {
        const parts = f.path.split("/");
        const name = parts.pop();
        const dirPrefix = parts.length ? parts.join("/") + "/" : "";
        items.push(
          h_flex().id(`mr-chg-${repo.root}-${f.path}`).h(26).flex_none().pl(20).pr(6).gap(4).items_center().rounded(6)
            .hover((s) => s.bg(t.hover))
            .child(
              h_flex().id(`mr-chg-open-${repo.root}-${f.path}`).flex_1().min_w(0).h_full().gap(6).items_center().cursor_pointer()
                .on_click((_e, cx) =>
                  this.openPreview(
                    {
                      kind: "diff",
                      repoName: repo.name,
                      repoRoot: repo.root,
                      path: f.path,
                      subtitle: "uncommitted",
                      fresh: f.fresh,
                      hasHead: repo.hasHead,
                      status: f.status,
                      binary: f.binary,
                      on: this.context?.on,
                    },
                    cx,
                  ),
                )
                .child(div().w(12).flex_none().text_size(11).font_medium().text_color(this.statusColor(f.status, t)).child(f.fresh ? "?" : f.status))
                .child(
                  h_flex().flex_1().min_w(0).text_size(12)
                    .when(Boolean(dirPrefix), (el) => el.child(div().text_color(t.dim).truncate().child(dirPrefix)))
                    .child(div().max_w(200).min_w(0).truncate().child(name)),
                )
                .when(f.add > 0, (el) => el.child(div().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`)))
                .when(f.del > 0, (el) => el.child(div().text_size(10.5).text_color(t.ansi1).child(`−${f.del}`))),
            )
            .child(
              div()
                .id(`mr-discard-${repo.root}-${f.path}`)
                .size(20)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(4)
                .cursor_pointer()
                .text_size(12)
                .text_color(t.dim)
                .hover((s) => s.bg(t.ansi1 + "28").text_color(t.ansi1))
                .tooltip(f.fresh ? "删除未跟踪文件" : "撤回文件改动")
                .on_click(() => {
                  this.openDiscardConfirm({
                    repoName: repo.name,
                    repoRoot: repo.root,
                    path: f.path,
                    status: f.status,
                    fresh: f.fresh,
                    hasHead: repo.hasHead,
                    on: this.context?.on,
                  });
                })
                .child("↺"),
            ),
        );
      }

      // Section 2: Commits
      items.push(
        h_flex().h(22).flex_none().pl(18).pr(8).mt(4).gap(6).items_center().text_size(10.5).text_color(t.dim)
          .child(div().font_medium().child("COMMITS"))
          .child(div().child(`(${repo.commitsScope} · ${repo.commits.length})`)),
      );

      for (const c of repo.commits) {
        const ck = `${repo.root}:${c.hash}`;
        const cOpen = this.expandedCommits.has(ck);
        const cFiles = this.commitFiles.get(ck);
        const cLoading = this.loadingCommits.has(ck);

        items.push(
          h_flex().id(`mr-cmt-${ck}`).h(26).flex_none().pl(18).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
            .when(cOpen, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.toggleCommit(repo, c, cx))
            .child(svg(`mods/files/chevron-${cOpen ? "down" : "right"}.svg`).size(10).flex_none().text_color(t.dim))
            .child(div().flex_none().font_family(settings().font_family ?? "JetBrains Mono").text_size(10.5).text_color(t.ansi4).child(c.short))
            .child(div().flex_1().min_w(0).truncate().text_size(12).child(c.subject))
            .child(div().flex_none().text_size(10).text_color(t.dim).child(c.relTime)),
        );

        if (cOpen) {
          if (cLoading && !cFiles) {
            items.push(div().h(22).pl(36).text_size(11).text_color(t.dim).child("Loading files…"));
          } else if (cFiles && cFiles.length === 0) {
            items.push(div().h(22).pl(36).text_size(11).text_color(t.dim).child("No files in commit"));
          } else if (cFiles) {
            for (const cf of cFiles) {
              const parts = cf.path.split("/");
              const name = parts.pop();
              const dirPrefix = parts.length ? parts.join("/") + "/" : "";
              items.push(
                h_flex().id(`mr-cf-${ck}-${cf.path}`).h(24).flex_none().pl(34).pr(8).gap(6).items_center().rounded(5).cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) =>
                    this.openPreview(
                      {
                        kind: "diff",
                        repoName: repo.name,
                        repoRoot: repo.root,
                        path: cf.path,
                        subtitle: `${c.short} · ${c.subject}`,
                        hash: c.hash,
                        on: this.context?.on,
                      },
                      cx,
                    ),
                  )
                  .child(div().w(12).flex_none().text_size(10.5).font_medium().text_color(this.statusColor(cf.status, t)).child(cf.status))
                  .child(
                    h_flex().flex_1().min_w(0).text_size(11.5)
                      .when(Boolean(dirPrefix), (el) => el.child(div().text_color(t.dim).truncate().child(dirPrefix)))
                      .child(div().max_w(190).min_w(0).truncate().child(name)),
                  ),
              );
            }
          }
        }
      }

      items.push(div().h(6).flex_none());
    }

    return div().flex_1().min_h(0).relative()
      .child(v_flex().id("mr-changes-scroll").absolute().inset_0().overflow_y_scroll().p(6).gap(2).children(items))
      .child(Scrollbar.vertical("mr-changes-scroll").absolute().inset_0());
  }

  buildTreeRows(repo, relPrefix, depth, out, t) {
    if (out.length >= TOTAL_TREE || depth > 30) return;
    const k = `${repo.root}::${relPrefix}`;
    const entries = this.treeEntries.get(k);
    if (!entries) {
      if (this.treePending.has(k)) {
        out.push(div().h(24).pl(16 + depth * 14).text_size(11).text_color(t.dim).child("Loading…"));
      }
      return;
    }
    for (const entry of entries) {
      if (out.length >= TOTAL_TREE) break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fk = `${repo.root}::${rel}`;
      const open = this.treeFolders.has(fk);
      const mark = repo.marks[rel];
      out.push(
        h_flex().id(`mr-tree-${fk}`).h(26).flex_none().pl(10 + depth * 14).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) =>
            entry.dir
              ? this.toggleTreeFolder(repo.root, rel, cx)
              : this.openPreview(
                  { kind: "file", repoName: repo.name, repoRoot: repo.root, path: rel, subtitle: repo.branch, on: this.context?.on },
                  cx,
                ),
          )
          .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
          .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(13).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(entry.name))
          .when(Boolean(mark), (el) => el.child(div().text_size(10.5).text_color(this.statusColor(mark, t)).child(mark))),
      );
      if (entry.dir && open) this.buildTreeRows(repo, rel, depth + 1, out, t);
    }
  }

  renderFilesView(t, cx) {
    const q = this.filterText;
    const rows = [];

    if (q) {
      // Search across all indexed repos
      for (const repo of this.repos) {
        const allFiles = this.repoFileIndex.get(repo.root) ?? [];
        const matched = allFiles.filter((p) => p.toLowerCase().includes(q)).slice(0, 60);
        if (!matched.length) continue;
        rows.push(
          h_flex().h(24).flex_none().px(8).gap(6).items_center().bg(t.raised).rounded(5).text_size(11.5).font_semibold()
            .child(div().child(repo.name))
            .child(div().text_color(t.dim).text_size(10.5).child(`(${matched.length})`)),
        );
        for (const p of matched) {
          const parts = p.split("/");
          const name = parts.pop();
          const dirPrefix = parts.length ? parts.join("/") + "/" : "";
          const mark = repo.marks[p];
          rows.push(
            h_flex().id(`mr-find-${repo.root}-${p}`).h(25).flex_none().pl(16).pr(8).gap(6).items_center().rounded(5).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) =>
                this.openPreview(
                  { kind: "file", repoName: repo.name, repoRoot: repo.root, path: p, subtitle: repo.branch, on: this.context?.on },
                  cx,
                ),
              )
              .child(svg("mods/files/file.svg").size(12).flex_none().text_color(t.muted))
              .child(
                h_flex().flex_1().min_w(0).text_size(11.5)
                  .when(Boolean(dirPrefix), (el) => el.child(div().text_color(t.dim).truncate().child(dirPrefix)))
                  .child(div().max_w(200).min_w(0).truncate().child(name)),
              )
              .when(Boolean(mark), (el) => el.child(div().text_size(10.5).text_color(this.statusColor(mark, t)).child(mark))),
          );
        }
      }
      if (!rows.length) {
        rows.push(div().p(10).text_size(12).text_color(t.dim).child("No matching files"));
      }
    } else {
      for (const repo of this.repos) {
        const rootKey = `${repo.root}::`;
        const open = this.treeFolders.has(rootKey);
        rows.push(
          h_flex().id(`mr-root-${repo.root}`).h(28).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
            .bg(t.raised).hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.toggleTreeFolder(repo.root, "", cx))
            .child(svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(svg("mods/files/folder.svg").size(14).flex_none().text_color(t.accent))
            .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(repo.name))
            .when(repo.files.length > 0, (el) =>
              el.child(div().px(5).py(1).rounded(4).bg(t.blocked + "28").text_size(10).text_color(t.blocked).child(`${repo.files.length}`)),
            ),
        );
        if (open) this.buildTreeRows(repo, "", 1, rows, t);
        rows.push(div().h(4).flex_none());
      }
    }

    return v_flex().flex_1().min_h(0)
      .child(
        div().flex_none().px(8).pt(6).pb(4)
          .child(
            div().id("mr-filter-box").h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.chrome).cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.filterInput).h_full().text_size(12).text_color(t.foreground)),
          ),
      )
      .child(
        div().flex_1().min_h(0).relative()
          .child(v_flex().id("mr-files-scroll").absolute().inset_0().overflow_y_scroll().p(6).gap(1).children(rows))
          .child(Scrollbar.vertical("mr-files-scroll").absolute().inset_0()),
      );
  }

  render(cx) {
    const t = theme();
    if (this.confirmDiscard) return this.renderConfirmDialog(t);
    if (this.modal) return this.renderModal(t);

    if (locationKey() !== this.context?.key) this.refresh(cx, true);
    else this.refreshIfDue(cx);

    const size = settings().font_size;
    const bare = props()?.bare === true;
    const totalChanged = this.repos.reduce((n, r) => n + r.files.length, 0);

    const tabBtn = (id, label) => {
      const active = this.mode === id;
      return div().id(`mr-tab-${id}`).h(24).px(8).flex().items_center().rounded(5).cursor_pointer().text_size(11.5)
        .bg(active ? t.selected : t.chrome).text_color(active ? t.foreground : t.muted).when(active, (e) => e.font_medium())
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.mode = id;
          if (this.preview) this.closePreview(cx);
          cx.notify();
        })
        .child(label);
    };

    return v_flex().id("multi-repo").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.panelFocus)
      .on_key_down((e, cx) => {
        if (this.preview && (e.modifiers?.control || e.modifiers?.platform) && e.key?.toLowerCase() === "f") {
          this.openSearch(cx);
          cx.stop_propagation();
        } else if (this.preview?.kind === "diff" && !this.diffSelectMode && !this.searchOpen && this.selStart >= 0 && (e.modifiers?.control || e.modifiers?.platform) && e.key?.toLowerCase() === "c") {
          this.copySelectedDiffLines(cx);
          cx.stop_propagation();
        } else if (e.key === "escape") {
          if (this.searchOpen) { this.closeSearch(cx); cx.stop_propagation(); }
          else if (this.selStart >= 0) { this.clearDiffSelection(cx); cx.stop_propagation(); }
        }
      })
      // Header bar
      .child(
        h_flex().h(36).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
          .child(svg("mods/multi-repo/multi-repo.svg").size(14).flex_none().text_color(t.accent))
          .child(div().font_semibold().text_size(12.5).child("Multi-Repo"))
          .when(this.repos.length > 0, (el) =>
            el.child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.repos.length} repos`)),
          )
          .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(this.containerName))
          .child(
            div().id("mr-refresh").size(24).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh")
              .on_click((_e, cx) => this.refresh(cx, true))
              .child(this.loading ? "…" : "↻"),
          ),
      )
      // Sub-bar: either Preview header OR mode switcher
      .when(Boolean(this.preview), (el) =>
        el.child(
          h_flex().h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border).bg(t.chrome)
            .child(
              div().id("mr-back").h(22).px(6).flex_none().flex().items_center().rounded(5).cursor_pointer()
                .text_size(11.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.closePreview(cx)).child("← 返回"),
            )
            .child(div().px(5).py(1).flex_none().rounded(4).bg(t.selected).text_size(10.5).text_color(t.foreground).child(this.preview.repoName))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(this.preview.path))
            .child(
              div().id("mr-search-btn").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                .bg(this.searchOpen ? t.selected : t.raised).text_size(11).text_color(this.searchOpen ? t.accent : t.foreground)
                .hover((s) => s.bg(t.hover)).tooltip("搜索 (Ctrl+F)")
                .on_click((_e, cx) => this.toggleSearch(cx)).child("搜索"),
            )
            .when(this.preview.kind === "diff", (el) => {
              const hunkCount = this.diffData?.hunks?.length ?? 0;
              return el
                .when(hunkCount > 0, (e) =>
                  e.child(
                    h_flex().gap(2).items_center().flex_none()
                      .child(div().id("mr-prev").size(20).flex().items_center().justify_center().rounded(4).cursor_pointer().bg(t.raised).text_size(10.5).hover((s) => s.bg(t.hover)).tooltip("上一处改动").on_click((_e, cx) => this.jumpToHunk(this.activeHunk - 1, cx)).child("↑"))
                      .child(div().px(2).text_size(10).text_color(t.dim).child(`${this.activeHunk + 1}/${hunkCount}`))
                      .child(div().id("mr-next").size(20).flex().items_center().justify_center().rounded(4).cursor_pointer().bg(t.raised).text_size(10.5).hover((s) => s.bg(t.hover)).tooltip("下一处改动").on_click((_e, cx) => this.jumpToHunk(this.activeHunk + 1, cx)).child("↓")),
                  ),
                )
                .when(Boolean(this.copyToast), (e) =>
                  e.child(div().px(5).py(1).rounded(4).bg(t.ansi2 + "28").text_size(10.5).text_color(t.ansi2).child(this.copyToast)),
                )
                .when(!this.copyToast && !this.diffSelectMode && this.selStart >= 0, (e) =>
                  e.child(
                    div().id("mr-copy-sel").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                      .bg(t.accent + "28").text_size(11).text_color(t.accent).hover((s) => s.bg(t.accent + "44")).tooltip("复制选中行纯代码 (Ctrl+C)")
                      .on_click((_e, cx) => this.copySelectedDiffLines(cx)).child(`复制 ${this.selEnd - this.selStart + 1} 行`),
                  ),
                )
                .child(
                  div().id("mr-select-mode").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                    .bg(this.diffSelectMode ? t.selected : t.raised).text_size(11).text_color(this.diffSelectMode ? t.accent : t.foreground)
                    .hover((s) => s.bg(t.hover)).tooltip("切换只读编辑器自由划词复制")
                    .on_click((_e, cx) => this.toggleDiffSelectMode(cx)).child(this.diffSelectMode ? "划词 ✓" : "划词"),
                )
                .child(
                  div().id("mr-full").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                    .bg(this.fullContext ? t.selected : t.raised).text_size(11).text_color(this.fullContext ? t.accent : t.foreground)
                    .hover((s) => s.bg(t.hover)).tooltip("切换全文对比 / 精简对比")
                    .on_click((_e, cx) => this.toggleFullContext(cx)).child(this.fullContext ? "全文 ✓" : "全文"),
                )
                .child(
                  div().id("mr-source").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                    .bg(t.raised).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip("跳转到源文件")
                    .on_click((_e, cx) => this.jumpToSource(null, cx)).child("源文件"),
                )
                .when(!this.preview.hash, (e) =>
                  e.child(
                    div().id("mr-discard").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                      .bg(t.ansi1 + "28").text_size(11).text_color(t.ansi1).hover((s) => s.bg(t.ansi1 + "44")).tooltip(this.preview.fresh ? "删除未跟踪文件" : "撤回未提交改动")
                      .on_click(() =>
                        this.openDiscardConfirm({
                          repoName: this.preview.repoName,
                          repoRoot: this.preview.repoRoot,
                          path: this.preview.path,
                          status: this.preview.status,
                          fresh: this.preview.fresh,
                          hasHead: this.preview.hasHead,
                          on: this.preview.on,
                        }),
                      )
                      .child("撤回"),
                  ),
                );
            })
            .when(this.preview.kind === "file" && Boolean(this.preview.fromDiff), (el) =>
              el.child(
                div().id("mr-diff-back").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                  .bg(t.raised).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip("返回 Diff")
                  .on_click((_e, cx) => this.backToDiff(cx)).child("← Diff"),
              ),
            )
            .child(
              div().id("mr-wide").h(22).px(7).flex_none().flex().items_center().rounded(5).cursor_pointer()
                .bg(t.raised).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip("Open wide preview")
                .on_click(() => this.openWideModal()).child("↗ 大屏"),
            ),
        ),
      )
      .when(!this.preview, (el) =>
        el.child(
          h_flex().h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border).bg(t.chrome)
            .child(tabBtn("changes", totalChanged ? `Changes & Commits (${totalChanged})` : "Changes & Commits"))
            .child(tabBtn("files", "Files")),
        ),
      )
      // Main body
      .when(Boolean(this.preview) && this.searchOpen, (el) => el.child(this.renderSearchBar(t, "mr-inline")))
      .when(Boolean(this.preview), (el) => el.child(this.renderDiffBody(t, size)))
      .when(!this.preview && this.mode === "changes", (el) => el.child(this.renderChangesView(t, cx)))
      .when(!this.preview && this.mode === "files", (el) => el.child(this.renderFilesView(t, cx)));
  }
}
