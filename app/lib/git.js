// MacKit · Git 命令统一出口（供自更新等模块调用）

import * as exec from './exec.js';

const TIMEOUT_MS = 30_000;

/** 执行一条 git 命令（失败不抛错，回落 `{ code:-1, … }`）。 */
export function run(args, opts = {}) {
  return exec.runSafe('git', args, { timeoutMs: TIMEOUT_MS, ...opts });
}
