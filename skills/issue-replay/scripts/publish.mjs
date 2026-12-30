// 只在临时裸仓库内操作。目标仓库、分支与公开文件清单均不可由评论或 CLI 指定。
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from './public-replay.mjs';

export const WEB = 'https://github.com/lilei921/winning-dps-rondo';
export const REVIEWER = 'Rondo Reviewer';
const remote = WEB + '.git';
const ref = 'refs/heads/replay';
const names = ['issue-replay.json', 'replay.md', 'timeline.md'];

export function publish(folder, files, authorize) {
  check(/^projects\/replay\/[a-f0-9]{20}\/[a-f0-9]{20}$/.test(folder) &&
    Object.keys(files).length === names.length && names.every(name => Object.hasOwn(files, name)),
    '发布路径或文件清单异常');

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT|MULTICA)_/i.test(key)));
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never',
    GIT_AUTHOR_NAME: REVIEWER, GIT_COMMITTER_NAME: REVIEWER,
    GIT_AUTHOR_EMAIL: 'issue-replay@users.noreply.github.com', GIT_COMMITTER_EMAIL: 'issue-replay@users.noreply.github.com',
  });
  const cwd = mkdtempSync(join(tmpdir(), 'issue-replay-'));
  function git(args, input) {
    const result = childProcess.spawnSync('git',
      ['-c', 'core.hooksPath=disabled-hooks', '-c', 'http.followRedirects=false', ...args],
      { cwd, env, input, encoding: 'utf8', timeout: 120_000, windowsHide: true });
    check(!result.error && result.status === 0, `Git ${args[0]} 失败，请检查凭据、分支冲突或网络`);
    return result.stdout.trim();
  }
  function tip() {
    const result = git(['ls-remote', '--refs', 'origin', ref]);
    if (!result) return null;
    const [sha, branch, ...extra] = result.split(/\s+/);
    check(!extra.length && branch === ref && /^[0-9a-f]{40}$/.test(sha), '远程分支身份异常');
    return sha;
  }

  try {
    git(['init', '--bare', '--template=']);
    git(['remote', 'add', 'origin', remote]);
    for (const flags of [[], ['--push']]) {
      check(git(['remote', 'get-url', ...flags, '--all', 'origin']) === remote, 'Git 地址被重写，停止发布');
    }
    const parent = tip();
    if (parent) {
      git(['fetch', '--no-tags', '--depth=1', 'origin', ref]);
      check(git(['rev-parse', 'FETCH_HEAD']) === parent, '回放分支已有新提交，请重试');
      git(['read-tree', parent]);
    }
    const paths = new Set();
    for (const name of names) {
      const path = `${folder}/${name}`;
      paths.add(path);
      const blob = git(['hash-object', '-w', '--stdin'], files[name]);
      git(['update-index', '--add', '--cacheinfo', '100644', blob, path]);
    }
    const tree = git(['write-tree']);
    const changed = !parent || git(['rev-parse', parent + '^{tree}']) !== tree;
    if (parent && changed) {
      const changes = git(['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', parent, tree]);
      check(changes.split(/\r?\n/).every(path => paths.has(path)), '发现范围外的文件变化');
    }
    const sha = changed
      ? git(['commit-tree', tree, ...(parent ? ['-p', parent] : [])], 'AI-ANALYSIS docs: 生成脱敏执行回放\n')
      : parent;
    // 即使内容未变，也要在回执前重新核对授权与远程版本。
    authorize();
    check(tip() === parent, '远程版本已变化，请重试');
    if (changed) {
      git(['push', '--no-follow-tags', 'origin', `${sha}:${ref}`]);
      check(tip() === sha, '已推送但无法确认远程分支指向，需复核');
    }
    return { sha, changed };
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
