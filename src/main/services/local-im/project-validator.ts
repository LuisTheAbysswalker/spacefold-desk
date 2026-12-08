import { access, readFile, realpath, stat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export interface ProjectValidationResult {
  readonly valid: boolean;
  readonly resolvedPath: string;
  readonly hasDistBuild: boolean;
  readonly hasTsxFallback: boolean;
  readonly error: string | null;
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function validateLocalImProjectDir(
  rawPath: string,
  homeDir: string = osHomedir(),
): Promise<ProjectValidationResult> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      resolvedPath: '',
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '尚未选择 local-im-agent 项目目录',
    };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return {
      valid: false,
      resolvedPath: trimmed,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '项目路径包含非法控制字符',
    };
  }

  let candidate = trimmed;
  if (candidate === '~') {
    candidate = homeDir;
  } else if (candidate.startsWith('~/')) {
    candidate = join(homeDir, candidate.slice(2));
  }
  if (!isAbsolute(candidate)) {
    return {
      valid: false,
      resolvedPath: trimmed,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '请输入绝对路径（或以 ~/ 开头的路径）',
    };
  }

  let resolvedDir: string;
  try {
    resolvedDir = await realpath(resolve(candidate));
    const dirStat = await stat(resolvedDir);
    if (!dirStat.isDirectory()) {
      return {
        valid: false,
        resolvedPath: resolvedDir,
        hasDistBuild: false,
        hasTsxFallback: false,
        error: '所选路径不是有效目录',
      };
    }
  } catch {
    return {
      valid: false,
      resolvedPath: trimmed,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '项目目录不存在或无法访问',
    };
  }

  const pkgPath = join(resolvedDir, 'package.json');
  let pkgObj: { name?: unknown; scripts?: Record<string, unknown> };
  try {
    const rawPkg = await readFile(pkgPath, 'utf8');
    const parsed = JSON.parse(rawPkg) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('invalid package.json');
    }
    pkgObj = parsed as { name?: unknown; scripts?: Record<string, unknown> };
  } catch {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '目录下缺少有效的 package.json，请确认选择的是 local-im-agent 项目根目录',
    };
  }

  const distEntry = join(resolvedDir, 'dist', 'index.js');
  const srcEntry = join(resolvedDir, 'src', 'index.ts');
  const tsxCli = join(resolvedDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const nodeModulesDir = join(resolvedDir, 'node_modules');

  const [hasDistBuild, hasSrcEntry, hasTsxCli, hasNodeModules] = await Promise.all([
    fileExists(distEntry),
    fileExists(srcEntry),
    fileExists(tsxCli),
    fileExists(nodeModulesDir),
  ]);

  const pkgName = typeof pkgObj.name === 'string' ? pkgObj.name.trim() : '';
  const hasStartScript =
    typeof pkgObj.scripts?.start === 'string' || typeof pkgObj.scripts?.dev === 'string';
  const looksLikeLocalIm =
    pkgName === 'local-im-agent' || ((hasDistBuild || hasSrcEntry) && hasStartScript);

  if (!looksLikeLocalIm) {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild,
      hasTsxFallback: hasSrcEntry && hasTsxCli,
      error: `目录 "${pkgName || resolvedDir}" 不像 local-im-agent 项目（缺少 dist/index.js 或 start 脚本）`,
    };
  }

  if (!hasNodeModules) {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild,
      hasTsxFallback: false,
      error: '项目尚未安装依赖（缺少 node_modules），请先执行 npm install && npm run build',
    };
  }

  const hasTsxFallback = hasSrcEntry && hasTsxCli;
  if (!hasDistBuild && !hasTsxFallback) {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '未找到 dist/index.js（且缺少 tsx 依赖），请先在项目目录执行 npm run build',
    };
  }

  return {
    valid: true,
    resolvedPath: resolvedDir,
    hasDistBuild,
    hasTsxFallback,
    error: null,
  };
}

export function buildProjectLaunchArgs(validation: ProjectValidationResult): string[] {
  return validation.hasDistBuild
    ? [join(validation.resolvedPath, 'dist', 'index.js')]
    : [
        join(validation.resolvedPath, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        join(validation.resolvedPath, 'src', 'index.ts'),
      ];
}
