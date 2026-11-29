// MacKit · 自更新（后端模块）

import * as paths from './paths.js';
import * as store from './store.js';
import * as exec from './exec.js';
import * as git from './git.js';

const { ERR, AppError } = exec;

// 非强制查询的**防抖**间隔（30 秒）。
const CHECK_MIN_INTERVAL_MS = 30 * 1000;
const CHECK_CACHE_KEY = 'selfupdate-check';
/** 状态查询里的 fetch 超时 */
const CHECK_FETCH_TIMEOUT_MS = 15_000;
/** 更新动作里的 fetch / pull 超时 */
const UPDATE_FETCH_TIMEOUT_MS = 90_000;
const PULL_TIMEOUT_MS = 120_000;

// 跑一条 git 命令；**非零退出即抛错**。
async function gitOrThrow(run, desc, args, opts) {
  const res = await run('git', args, opts);
  if (res.code !== 0) {
    throw new AppError(ERR.CMD_FAILED, `${desc}失败`, paths.tailLines(res.stderr || res.stdout));
  }
  return res;
}

let checkInflight = null;
/** 上次**尝试**检查的时刻（成功/失败都算；仅进程内）—— 供 30s 防抖使用。 */
let lastAttemptAt = 0;
/** 上次检查结果（含失败），防抖窗口内直接复用它（否则离线时每次进总览都要干等一次超时）。 */
let lastResult = null;

// 在**仓库目录里**跑一条 git 命令。
function repoGit(args, opts = {}) {
  return git.run(args, { cwd: paths.REPO_DIR, ...opts });
}

// 读一个 commit 的摘要信息。
async function readCommit(rev) {
  const res = await repoGit(['log', '-1', '--pretty=format:%h%x1f%s%x1f%ct', rev]);
  if (res.code !== 0) return null;
  const [commit, subject, ts] = res.stdout.split('\x1f');
  if (!commit) return null;
  const secs = Number.parseInt(ts, 10);
  return { commit, subject: subject || '', date: Number.isFinite(secs) ? secs * 1000 : null };
}

/** 当前分支名（detached HEAD 时为 'HEAD'）。 */
async function currentBranch() {
  const res = await repoGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.code === 0 ? (res.stdout.trim() || null) : null;
}

/** 上游 ref（优先 @{u}，其次 origin/<branch>）。 */
async function upstreamRef(branch) {
  const res = await repoGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const up = res.code === 0 ? res.stdout.trim() : '';
  if (up && up !== '@{u}') return up;
  return branch ? `origin/${branch}` : null;
}

// 解析 `git status --porcelain` 的文件路径。
function porcelainPaths(porcelain) {
  return String(porcelain || '')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim().length > 0 && l.length > 3)
    .map((l) => l.slice(3).replace(/^"(.*)"$/, '$1').trim())
    .filter((p) => p.length > 0);
}

// 本地未提交改动 与 本次更新要改的文件 的交集。
async function findConflicts(upstream, porcelain) {
  const changedRes = await repoGit(['diff', '--name-only', `HEAD..${upstream}`]);
  if (changedRes.code !== 0) return [];
  const changed = new Set(paths.lines(changedRes.stdout));
  const seen = new Set();
  const out = [];
  for (const f of porcelainPaths(porcelain)) {
    if (changed.has(f) && !seen.has(f)) { seen.add(f); out.push(f); }
  }
  return out;
}

// 远端比较（fetch + rev-list），结果写磁盘缓存。
async function checkRemote(opts = {}) {
  //   force:true 也复用：那次 fetch 正在/即将拿到最新远端数据，对调用方就是「新鲜」的。
  if (checkInflight) return checkInflight;

  if (opts.force !== true) {
    const cached = store.getCached(CHECK_CACHE_KEY);
    const cachedAt = (cached && cached.value && typeof cached.at === 'number') ? cached.at : 0;
    if (Date.now() - Math.max(cachedAt, lastAttemptAt) < CHECK_MIN_INTERVAL_MS) {
      const value = lastResult || (cached && cached.value) || null;
      if (value) return { value, cached: true };
    }
  }

  lastAttemptAt = Date.now();
  checkInflight = computeRemote().finally(() => { checkInflight = null; });
  return checkInflight;
}

/** 真正执行 fetch + rev-list 的那一轮检查（由 checkRemote 负责缓存与并发去重）。 */
async function computeRemote() {
  const branch = await currentBranch();
  const upstream = await upstreamRef(branch);

  let fetchOk = false;
  let fetchError = null;
  try {
    await gitOrThrow(exec.run, '检查 MacKit 更新', ['fetch', '--prune', 'origin'], {
      cwd: paths.REPO_DIR, timeoutMs: CHECK_FETCH_TIMEOUT_MS,
    });
    fetchOk = true;
  } catch (err) {
    fetchError = (err && (err.detail || err.message)) || String(err);
  }

  let behind = null;
  let ahead = null;
  let latest = null;
  if (fetchOk && upstream) {
    const b = await repoGit(['rev-list', '--count', `HEAD..${upstream}`]);
    const a = await repoGit(['rev-list', '--count', `${upstream}..HEAD`]);
    if (b.code === 0) behind = Number.parseInt(b.stdout.trim(), 10) || 0;
    if (a.code === 0) ahead = Number.parseInt(a.stdout.trim(), 10) || 0;
    if (behind !== null && behind > 0) latest = await readCommit(upstream);
  }

  const value = { upstream, behind, ahead, latest, fetchOk, fetchError, checkedAt: Date.now() };
  lastResult = value; // 供 30s 防抖复用（成功与失败都记）
  if (fetchOk) {
    try { store.setCached(CHECK_CACHE_KEY, value); } catch { /* 缓存写失败不影响本次结果 */ }
  }
  return { value, cached: false };
}

// MacKit 自身的更新状态（总览那颗按钮的数据源）。
export async function queryStatus(opts = {}) {
  const base = {
    managed: false, repo: paths.REPO_DIR, branch: null, remote: null,
    dirty: 0, head: null, upstream: null, behind: null, ahead: null,
    latest: null, fetchOk: false, fetchError: null, checkedAt: null, cached: false,
  };
  // 非 git 检出（ZIP 下载）→ 如实告知，不假装能更新
  if (!paths.exists(paths.GIT_DIR)) return base;

  const branch = await currentBranch();
  const head = await readCommit('HEAD');
  const statusRes = await repoGit(['status', '--porcelain']);
  const dirty = statusRes.code === 0 ? paths.lines(statusRes.stdout).length : 0;
  const remoteRes = await repoGit(['remote', 'get-url', 'origin']);
  const remote = remoteRes.code === 0 ? (remoteRes.stdout.trim() || null) : null;

  const checked = await checkRemote({ force: opts.force === true });
  return {
    ...base,
    managed: true,
    branch,
    remote,
    dirty,
    head,
    ...checked.value,
    cached: checked.cached,
  };
}

// 动作
/** 「检查并更新 MacKit」步骤：fetch → 比较 → pull --ff-only → 提示重启。 */
function updateStep() {
  return {
    id: 'update', title: '检查并更新 MacKit',
    timeoutMs: 300_000,
    run: async (ctx) => {
      if (!paths.exists(paths.GIT_DIR)) {
        throw new AppError(ERR.ENV_MISSING, '当前不是 git 检出，无法自动更新',
          `未找到 ${paths.GIT_DIR}；用 ZIP 下载的副本请到 GitHub 重新下载最新版`);
      }
      const remoteRes = await repoGit(['remote', 'get-url', 'origin']);
      const remote = remoteRes.code === 0 ? remoteRes.stdout.trim() : '';
      if (!remote) {
        throw new AppError(ERR.ENV_MISSING, '未配置 origin 远端，无法自动更新', `仓库：${paths.REPO_DIR}`);
      }
      ctx.log('info', `仓库：${paths.REPO_DIR}`);
      ctx.log('info', `远端：${remote}`);

      const branch = await currentBranch();
      const statusRes = await repoGit(['status', '--porcelain']);
      const dirty = statusRes.code === 0 ? paths.lines(statusRes.stdout).length : 0;
      if (dirty > 0) {
        ctx.log('warn', `本地有 ${dirty} 处未提交改动：更新只用 --ff-only，git 遇到冲突会拒绝，`
          + '不会覆盖、不会 stash、也不会丢弃你的改动');
      }

      const beforeRes = await repoGit(['rev-parse', 'HEAD']);
      const before = beforeRes.stdout.trim();
      ctx.log('info', `当前提交：${before.slice(0, 7) || '未知'}（${branch || 'detached'}）`);

      const onLine = (line, stream) => {
        const t = String(line || '').trim();
        if (t) ctx.log(stream === 'stderr' ? 'warn' : 'info', t);
      };

      ctx.log('info', '执行：git fetch --prune origin');
      await gitOrThrow(ctx.exec.run, '拉取远端信息', ['fetch', '--prune', 'origin'], {
        cwd: paths.REPO_DIR, timeoutMs: UPDATE_FETCH_TIMEOUT_MS, onLine,
      });

      const upstream = await upstreamRef(branch);
      const bRes = await repoGit(['rev-list', '--count', `HEAD..${upstream}`]);
      if (bRes.code !== 0) {
        throw new AppError(ERR.CMD_FAILED, `无法比较本地与 ${upstream}`,
          (bRes.stderr || '').trim() || '远端分支可能不存在');
      }
      const behind = Number.parseInt(bRes.stdout.trim(), 10) || 0;
      const aRes = await repoGit(['rev-list', '--count', `${upstream}..HEAD`]);
      const ahead = aRes.code === 0 ? (Number.parseInt(aRes.stdout.trim(), 10) || 0) : 0;
      if (ahead > 0) ctx.log('warn', `本地有 ${ahead} 个提交未推送；--ff-only 更新在分叉时会失败`);

      if (behind === 0) {
        ctx.log('ok', `已经是最新（${upstream} 没有新提交）`);
        try { store.setCached(CHECK_CACHE_KEY, { upstream, behind: 0, ahead, latest: null, fetchOk: true, fetchError: null, checkedAt: Date.now() }); } catch { /* ignore */ }
        return;
      }
      ctx.log('info', `${upstream} 有 ${behind} 个新提交，开始更新…`);

      // 预检：本地改动命中本次更新要改的文件 → 提前停手（否则 git 也会拒绝，还多打一遍错误）
      const conflicts = await findConflicts(upstream, statusRes.stdout);
      if (conflicts.length > 0) {
        throw new AppError(ERR.CMD_FAILED,
          `本地有 ${conflicts.length} 个文件与本次更新冲突，已停止（未改动任何文件）`,
          `涉及：${conflicts.slice(0, 5).join('、')}${conflicts.length > 5 ? ' 等' : ''}\n`
          + '请先提交或暂存（git stash）后再更新。');
      }

      ctx.log('info', '执行：git pull --ff-only');
      try {
        await gitOrThrow(ctx.exec.run, '更新 MacKit', ['pull', '--ff-only'], {
          cwd: paths.REPO_DIR, timeoutMs: PULL_TIMEOUT_MS, onLine,
        });
      } catch (err) {
        const detail = (err && (err.detail || err.message)) || String(err);
        const conflict = /local changes|would be overwritten|Your local changes|not possible to fast-forward|diverging/i.test(detail);
        throw new AppError(ERR.CMD_FAILED, '更新失败（工作区保持原样，未产生 merge commit）',
          conflict
            ? `${detail}\n提示：本地改动或分叉与本次更新冲突。请先提交 / 暂存（git stash）后重试。`
            : detail);
      }

      const after = (await repoGit(['rev-parse', 'HEAD'])).stdout.trim();
      const head = await readCommit('HEAD');
      if (after && after !== before) {
        ctx.log('ok', `MacKit 已更新：${before.slice(0, 7)} → ${after.slice(0, 7)}${head ? ` · ${head.subject}` : ''}`);
      } else {
        ctx.log('warn', 'git pull 已结束，但 HEAD 没有变化（可能已是最新）');
      }
      try { store.setCached(CHECK_CACHE_KEY, { upstream, behind: 0, ahead: 0, latest: null, fetchOk: true, fetchError: null, checkedAt: Date.now() }); } catch { /* ignore */ }

      ctx.log('warn', '新的后端代码要重启服务才会生效：点右上角「关闭服务」，再重新双击 app/MacKit.command；'
        + '浏览器页面刷新一下即可（前端文件是每次请求现读的）');
    },
  };
}

export default {
  id: 'selfupdate',
  actions: {
    /** 检查并更新 MacKit 本体（fast-forward；不改用户的本地改动） */
    update: {
      title: '更新 MacKit',
      destructive: true,
      steps: () => [updateStep()],
    },
  },
  queries: { status: queryStatus },
};
