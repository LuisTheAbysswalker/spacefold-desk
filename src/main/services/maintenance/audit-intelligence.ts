import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MaintenanceItem } from '../../../shared/maintenance-types';
import type { SyncedFindingCandidate } from './store';

export interface AuditCommitLike {
  readonly sha: string;
  readonly subject: string;
  readonly files: readonly string[];
}

export interface RepoManifestExcerpt {
  readonly path: string;
  readonly summary: string;
}

export interface TrackedAuditHistory {
  readonly active: readonly MaintenanceItem[];
  readonly recentlyDone: readonly MaintenanceItem[];
  readonly recentlyIgnored: readonly MaintenanceItem[];
}

export interface VerifiedAiFindingsResult {
  readonly accepted: SyncedFindingCandidate[];
  readonly droppedFabricatedFilesCount: number;
  readonly deduplicatedCount: number;
}

const NOISE_DIR_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-electron',
  'dist-renderer',
  'dist-app',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  'vendor',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'pods',
]);

const BINARY_OR_ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|icns|svg|bmp|tiff|psd|mp3|mp4|wav|ogg|mov|avi|webm|woff2?|ttf|otf|eot|pdf|zip|tar|gz|bz2|xz|7z|dmg|apk|aab|ipa|aar|jar|war|class|so|dylib|dll|exe|bin|o|a|pyc|wasm|sqlite3?|db|map|min\.js|min\.css)$/i;

const LOCKFILE_BASENAME_RE =
  /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|pubspec\.lock|go\.sum|Podfile\.lock|flake\.lock)$/i;

const TEST_OR_FIXTURE_RE =
  /(?:^|\/)(?:__tests__|__mocks__|fixtures|testdata|test-data|snapshots)(?:\/|$)|\.(?:test|spec|stories)\.[^./]+$|_test\.[^./]+$/i;

const SENSITIVE_FILENAME_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|.*\.(?:pem|key|p12|pfx|jks|keystore)|.*(?:secret|credential|password|token).*)$/i;

const PEER_CONTAINER_NAMES = new Set([
  'adapters',
  'connectors',
  'providers',
  'drivers',
  'tools',
  'plugins',
  'channels',
  'services',
  'features',
  'modules',
  'handlers',
  'integrations',
  'engines',
  'workers',
  'packages',
  'apps',
  'commands',
  'routes',
  'controllers',
  'agents',
  'skills',
  'clients',
  'backends',
  'sources',
  'sinks',
  'collectors',
  'runners',
]);

const MAX_ARCH_SUMMARY_CHARS = 14_000;
const MAX_REPRESENTATIVE_FILES = 280;
const MAX_MANIFEST_EXCERPTS = 6;
const MAX_MANIFEST_TOTAL_CHARS = 3_600;

const DEDUP_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'over',
  'under',
  'when',
  'while',
  'where',
  'add',
  'fix',
  'update',
  'improve',
  'support',
  'enhance',
  'enable',
  'allow',
  'make',
  'use',
  'using',
  'check',
  'handle',
  'avoid',
  'ensure',
  'missing',
  'lack',
  'needs',
  'should',
  'new',
  'more',
  'better',
  'code',
  'file',
  'files',
  'module',
  'service',
  'feature',
  'bug',
  'issue',
  'error',
  'api',
  'data',
  'list',
  'item',
  'items',
]);

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

function isNoisePath(normPath: string): boolean {
  if (normPath.length === 0) return true;
  const parts = normPath.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (NOISE_DIR_SEGMENTS.has(parts[i]!.toLowerCase())) {
      return true;
    }
  }
  const base = parts[parts.length - 1] ?? '';
  if (LOCKFILE_BASENAME_RE.test(base)) return true;
  if (BINARY_OR_ASSET_EXT_RE.test(base)) return true;
  return false;
}

function directoryBucket(normPath: string, maxDepth: number): string {
  const parts = normPath.split('/');
  if (parts.length <= 1) return '(root)';
  const dirParts = parts.slice(0, -1);
  return dirParts.slice(0, Math.min(dirParts.length, maxDepth)).join('/');
}

function fileStem(basename: string): string {
  return basename.replace(/\.[^.]+$/, '');
}

/**
 * Builds a project-agnostic architectural overview of ANY repository from its tracked file list
 * and optional manifest excerpts:
 * - Subsystem directory counts (avoiding alphabetical starvation on large monorepos)
 * - Peer / sibling module family map (highlighting asymmetric capability depth across adapters/tools)
 * - Tech stack & installed SDK manifest summary
 * - Stratified representative source files across every subsystem
 */
export function buildRepoArchitectureContext(
  allTrackedFiles: readonly string[],
  manifestExcerpts: readonly RepoManifestExcerpt[] = [],
): string {
  const normalized = allTrackedFiles
    .map(normalizePath)
    .filter((p) => p.length > 0);
  const sourceFiles = normalized.filter((p) => !isNoisePath(p));
  if (sourceFiles.length === 0) {
    return '';
  }

  const sections: string[] = [];

  // 1. Subsystem directory map (depth up to 3, prioritizing non-test source density)
  const dirCounts = new Map<string, { total: number; core: number }>();
  for (const file of sourceFiles) {
    const parts = file.split('/');
    const depth =
      parts.length >= 4 && /^(?:src|packages|apps|services|libs|internal|cmd|crates|plugins)$/i.test(parts[0]!)
        ? 3
        : 2;
    const bucket = directoryBucket(file, depth);
    const cur = dirCounts.get(bucket) ?? { total: 0, core: 0 };
    cur.total += 1;
    if (!TEST_OR_FIXTURE_RE.test(file)) {
      cur.core += 1;
    }
    dirCounts.set(bucket, cur);
  }

  const topDirs = Array.from(dirCounts.entries())
    .sort((a, b) => b[1].core - a[1].core || b[1].total - a[1].total || a[0].localeCompare(b[0]))
    .slice(0, 42);

  if (topDirs.length > 0) {
    sections.push(
      `[Subsystems & Module Map (${sourceFiles.length} source files / ${normalized.length} tracked)]\n` +
        topDirs
          .map(([dir, counts]) => {
            const testNote =
              counts.total > counts.core ? ` (${counts.core} src, ${counts.total - counts.core} test)` : ` (${counts.total} files)`;
            return `- ${dir}${testNote}`;
          })
          .join('\n'),
    );
  }

  // 2. Peer / sibling module families (capability parity radar)
  const parentChildDirs = new Map<string, Map<string, number>>();
  const containerPeerFiles = new Map<string, Set<string>>();

  for (const file of sourceFiles) {
    if (TEST_OR_FIXTURE_RE.test(file)) continue;
    const parts = file.split('/');
    // Record directory->child-directory peer relationships at depth 0..2
    for (let d = 0; d < Math.min(parts.length - 2, 3); d += 1) {
      const parentDir = parts.slice(0, d + 1).join('/');
      const childDir = parts[d + 1]!;
      let childMap = parentChildDirs.get(parentDir);
      if (!childMap) {
        childMap = new Map<string, number>();
        parentChildDirs.set(parentDir, childMap);
      }
      childMap.set(childDir, (childMap.get(childDir) ?? 0) + 1);
    }
    // Also detect flat peer files inside named modular containers (e.g. src/connectors/*.ts)
    if (parts.length >= 2) {
      const parentName = parts[parts.length - 2]!.toLowerCase();
      if (PEER_CONTAINER_NAMES.has(parentName)) {
        const parentDir = parts.slice(0, -1).join('/');
        const stem = fileStem(parts[parts.length - 1]!);
        if (stem && !/^(?:index|mod|lib|types|constants|utils|helpers|common|base|shared)$/i.test(stem)) {
          let set = containerPeerFiles.get(parentDir);
          if (!set) {
            set = new Set<string>();
            containerPeerFiles.set(parentDir, set);
          }
          set.add(stem);
        }
      }
    }
  }

  const familyLines: Array<{ readonly score: number; readonly line: string }> = [];
  for (const [parentDir, childMap] of parentChildDirs.entries()) {
    if (childMap.size < 2 || childMap.size > 30) continue;
    const lastSeg = parentDir.split('/').pop()?.toLowerCase() ?? '';
    const isModularContainer = PEER_CONTAINER_NAMES.has(lastSeg);
    const totalFiles = Array.from(childMap.values()).reduce((sum, n) => sum + n, 0);
    if (!isModularContainer && (childMap.size < 3 || totalFiles < 6)) continue;
    const sortedChildren = Array.from(childMap.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 14)
      .map(([name, count]) => `${name}(${count})`)
      .join(', ');
    const more = childMap.size > 14 ? `, +${childMap.size - 14} more` : '';
    const score = (isModularContainer ? 100 : 0) + Math.min(50, childMap.size * 5) + Math.min(40, totalFiles);
    familyLines.push({ score, line: `- ${parentDir}/ -> ${sortedChildren}${more}` });
  }

  for (const [parentDir, stems] of containerPeerFiles.entries()) {
    if (stems.size < 2) continue;
    // Skip if already listed via subdirectory peers
    if (parentChildDirs.get(parentDir)?.size && (parentChildDirs.get(parentDir)?.size ?? 0) >= 2) {
      continue;
    }
    const sortedStems = Array.from(stems).sort().slice(0, 16).join(', ');
    const more = stems.size > 16 ? `, +${stems.size - 16} more` : '';
    familyLines.push({
      score: 85 + Math.min(30, stems.size * 3),
      line: `- ${parentDir}/* -> ${sortedStems}${more}`,
    });
  }

  if (familyLines.length > 0) {
    familyLines.sort((a, b) => b.score - a.score || a.line.localeCompare(b.line));
    sections.push(
      '[Peer / Sibling Module Families (compare sibling depth for parity & enhancement gaps)]\n' +
        familyLines
          .slice(0, 16)
          .map((f) => f.line)
          .join('\n'),
    );
  }

  // 3. Tech stack & installed SDK manifests
  if (manifestExcerpts.length > 0) {
    const manifestBlocks: string[] = [];
    let budget = MAX_MANIFEST_TOTAL_CHARS;
    for (const excerpt of manifestExcerpts.slice(0, MAX_MANIFEST_EXCERPTS)) {
      const cleaned = excerpt.summary.trim();
      if (!cleaned) continue;
      const block = `### ${excerpt.path}\n${cleaned}`;
      if (block.length > budget && manifestBlocks.length > 0) break;
      manifestBlocks.push(block.slice(0, budget));
      budget -= Math.min(budget, block.length + 2);
      if (budget <= 120) break;
    }
    if (manifestBlocks.length > 0) {
      sections.push(`[Tech Stack & Installed SDK Manifests]\n${manifestBlocks.join('\n')}`);
    }
  }

  // 4. Stratified representative source file sampling (core source first, round-robin across buckets)
  const coreByBucket = new Map<string, string[]>();
  for (const file of sourceFiles) {
    if (TEST_OR_FIXTURE_RE.test(file)) continue;
    const bucket = directoryBucket(file, 2);
    let arr = coreByBucket.get(bucket);
    if (!arr) {
      arr = [];
      coreByBucket.set(bucket, arr);
    }
    arr.push(file);
  }
  const bucketQueues = Array.from(coreByBucket.entries())
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([, files]) => files.sort());

  const sampled: string[] = [];
  let round = 0;
  while (sampled.length < MAX_REPRESENTATIVE_FILES) {
    let addedInRound = false;
    for (const queue of bucketQueues) {
      if (round < queue.length) {
        sampled.push(queue[round]!);
        addedInRound = true;
        if (sampled.length >= MAX_REPRESENTATIVE_FILES) break;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }

  if (sampled.length > 0) {
    sections.push(
      `[Representative Source Files (${sampled.length} stratified across ${bucketQueues.length} modules)]\n` +
        sampled.join('\n'),
    );
  }

  return sections.join('\n\n').slice(0, MAX_ARCH_SUMMARY_CHARS);
}

function summarizePackageJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const lines: string[] = [];
    if (typeof parsed['name'] === 'string' && parsed['name'].trim()) {
      lines.push(`name: ${parsed['name'].trim()}`);
    }
    if (typeof parsed['description'] === 'string' && parsed['description'].trim()) {
      lines.push(`description: ${parsed['description'].trim().slice(0, 180)}`);
    }
    const deps =
      typeof parsed['dependencies'] === 'object' && parsed['dependencies'] !== null
        ? Object.keys(parsed['dependencies'] as Record<string, unknown>).sort()
        : [];
    const devDeps =
      typeof parsed['devDependencies'] === 'object' && parsed['devDependencies'] !== null
        ? Object.keys(parsed['devDependencies'] as Record<string, unknown>).sort()
        : [];
    if (deps.length > 0) {
      lines.push(`dependencies (${deps.length}): ${deps.slice(0, 45).join(', ')}`);
    }
    if (devDeps.length > 0) {
      lines.push(`devDependencies (${devDeps.length}): ${devDeps.slice(0, 20).join(', ')}`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

function summarizeTextManifest(raw: string, maxLines: number, maxChars: number): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .slice(0, maxLines);
  return lines.join('\n').slice(0, maxChars);
}

/**
 * Safely reads compact metadata from standard repository manifests (package.json, go.mod,
 * Cargo.toml, pyproject.toml, pubspec.yaml, README.md) without ever reading `.env` or secret files.
 */
export async function readLocalRepoManifestExcerpts(
  repoPath: string,
  allTrackedFiles: readonly string[],
): Promise<RepoManifestExcerpt[]> {
  const normalized = allTrackedFiles.map(normalizePath).filter((p) => !SENSITIVE_FILENAME_RE.test(p));
  const candidates: Array<{ readonly path: string; readonly priority: number; readonly kind: 'pkg' | 'manifest' | 'readme' }> = [];

  for (const rel of normalized) {
    const depth = rel.split('/').length - 1;
    const base = rel.split('/').pop() ?? '';
    const lower = base.toLowerCase();
    if (depth === 0 && lower === 'readme.md') {
      candidates.push({ path: rel, priority: 1, kind: 'readme' });
    } else if (depth <= 2 && lower === 'package.json') {
      candidates.push({ path: rel, priority: depth === 0 ? 2 : 5 + depth, kind: 'pkg' });
    } else if (
      depth <= 1 &&
      (lower === 'go.mod' ||
        lower === 'cargo.toml' ||
        lower === 'pyproject.toml' ||
        lower === 'pubspec.yaml')
    ) {
      candidates.push({ path: rel, priority: 3 + depth, kind: 'manifest' });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));
  const out: RepoManifestExcerpt[] = [];
  for (const cand of candidates.slice(0, MAX_MANIFEST_EXCERPTS)) {
    try {
      const fullPath = join(repoPath, cand.path);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) {
        continue;
      }
      const content = await readFile(fullPath, 'utf8');
      const summary =
        cand.kind === 'pkg'
          ? summarizePackageJson(content)
          : cand.kind === 'readme'
            ? summarizeTextManifest(content, 20, 700)
            : summarizeTextManifest(content, 30, 750);
      if (summary.trim().length > 0) {
        out.push({ path: cand.path, summary });
      }
    } catch {
      // Ignore unreadable or missing local workspace file
    }
  }
  return out;
}

/**
 * Summarizes recent commit momentum & hotspot directories so deep audits understand
 * what capabilities were recently built and where adjacent high-ROI enhancements live.
 */
export function buildRecentEvolutionSummary(commits: readonly AuditCommitLike[]): string {
  if (commits.length === 0) return '';

  const recent = commits.slice(0, 40);
  const hotspotCounts = new Map<string, number>();
  for (const commit of recent) {
    const dirsInCommit = new Set<string>();
    for (const rawFile of commit.files) {
      const norm = normalizePath(rawFile);
      if (isNoisePath(norm)) continue;
      dirsInCommit.add(directoryBucket(norm, 3));
    }
    for (const dir of dirsInCommit) {
      hotspotCounts.set(dir, (hotspotCounts.get(dir) ?? 0) + 1);
    }
  }

  const topHotspots = Array.from(hotspotCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10);

  const parts: string[] = [];
  if (topHotspots.length > 0) {
    parts.push(
      '[Active Hotspots in Recent Commits]\n' +
        topHotspots.map(([dir, count]) => `- ${dir} (${count} commits)`).join('\n'),
    );
  }

  parts.push(
    `[Recent Non-Merge Commits (${recent.length})]\n` +
      recent
        .slice(0, 35)
        .map((c) => {
          const filesStr = c.files.slice(0, 4).join(', ');
          const extra = c.files.length > 4 ? `, +${c.files.length - 4}` : '';
          return `- ${c.sha.slice(0, 8)} ${c.subject}${filesStr ? ` [${filesStr}${extra}]` : ''}`;
        })
        .join('\n'),
  );

  return parts.join('\n\n').slice(0, 6_000);
}

/**
 * Formats active, recently completed (`done`), and dismissed (`ignored`) items for the AI:
 * - Active items prevent duplicates
 * - Completed items calibrate quality/granularity and prevent re-proposing shipped upgrades
 * - Ignored items teach the AI what directions the user explicitly declined
 */
export function buildTrackedHistorySummary(history: TrackedAuditHistory): string {
  const formatLine = (item: MaintenanceItem): string => {
    const filesHint =
      item.files.length > 0
        ? ` [${item.files.slice(0, 3).join(', ')}${item.files.length > 3 ? ', …' : ''}]`
        : '';
    return `- [${item.priority}|${item.category}] ${item.title}${filesHint}`;
  };

  const parts: string[] = [];
  if (history.active.length > 0) {
    parts.push(
      `[Already Tracked Open Items (${history.active.length}) — DO NOT duplicate]\n` +
        history.active.slice(0, 55).map(formatLine).join('\n'),
    );
  }
  if (history.recentlyDone.length > 0) {
    parts.push(
      `[Recently Shipped / Completed Items (${history.recentlyDone.length}) — DO NOT re-propose; use as quality & depth calibration]\n` +
        history.recentlyDone.slice(0, 25).map(formatLine).join('\n'),
    );
  }
  if (history.recentlyIgnored.length > 0) {
    parts.push(
      `[Explicitly Ignored / Declined Items (${history.recentlyIgnored.length}) — DO NOT re-propose or submit close variants]\n` +
        history.recentlyIgnored.slice(0, 25).map(formatLine).join('\n'),
    );
  }
  return parts.join('\n\n').slice(0, 7_000);
}

const CJK_GENERIC_VERBS_RE =
  /(?:新增|增加|接入|支持|补齐|补充|优化|修复|实现|提供|改进|完善|处理|加上|改为|升级|引入|能力|功能|模块|问题)/g;

function extractSemanticTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const latinMatches = text.match(/[$@]?[A-Za-z0-9_.-]{2,}/g) ?? [];
  for (const raw of latinMatches) {
    const cleaned = raw.replace(/^[$@.]+|[$@.]+$/g, '');
    if (cleaned.length < 2) continue;
    const compact = cleaned.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (compact.length >= 3 && !DEDUP_STOP_WORDS.has(compact)) {
      tokens.add(compact);
    }
    // Only split snake_case / kebab-case / dot-separated identifiers (not single words like MongoDB)
    if (/[_.-]/.test(cleaned)) {
      const splitParts = cleaned
        .toLowerCase()
        .split(/[_.-]+/)
        .filter((p) => p.length >= 3 && !DEDUP_STOP_WORDS.has(p));
      for (const part of splitParts) {
        tokens.add(part);
      }
    }
  }

  const strippedCjkText = text.replace(CJK_GENERIC_VERBS_RE, ' ');
  const cjkRuns = strippedCjkText.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 4) {
      tokens.add(run);
    } else {
      for (let i = 0; i <= run.length - 3; i += 1) {
        tokens.add(run.slice(i, i + 3));
      }
    }
  }
  return tokens;
}

function normalizedExactTitle(title: string): string {
  return title.trim().toLowerCase().replace(/[\s\p{P}]+/gu, '');
}

function sharesFileOrSameDir(aFiles: readonly string[], bFiles: readonly string[]): boolean {
  if (aFiles.length === 0 || bFiles.length === 0) return false;
  const normB = bFiles.map(normalizePath).filter((p) => p.length > 0);
  for (const rawA of aFiles) {
    const normA = normalizePath(rawA);
    if (!normA) continue;
    for (const fb of normB) {
      if (normA === fb || normA.endsWith(`/${fb}`) || fb.endsWith(`/${normA}`)) {
        return true;
      }
    }
  }
  return false;
}

export function isSemanticDuplicate(
  candTitle: string,
  candFiles: readonly string[],
  refTitle: string,
  refFiles: readonly string[],
): boolean {
  const exactA = normalizedExactTitle(candTitle);
  const exactB = normalizedExactTitle(refTitle);
  if (exactA.length >= 4 && exactA === exactB) {
    return true;
  }

  const tokensA = extractSemanticTokens(candTitle);
  const tokensB = extractSemanticTokens(refTitle);
  if (tokensA.size === 0 || tokensB.size === 0) {
    return false;
  }

  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) shared += 1;
  }
  if (shared < 2) return false;

  const overlapRatio = shared / Math.min(tokensA.size, tokensB.size);
  const jaccard = shared / (tokensA.size + tokensB.size - shared);
  if (overlapRatio >= 0.72 || jaccard >= 0.55) {
    return true;
  }
  if (sharesFileOrSameDir(candFiles, refFiles) && (overlapRatio >= 0.55 || jaccard >= 0.42)) {
    return true;
  }
  return false;
}

/**
 * Post-AI quality gate:
 * 1. Verifies AI-cited `files` against real tracked repository files/directories (when `repoFiles`
 *    is populated), stripping hallucinated paths and dropping findings whose cited paths are 100% fabricated.
 * 2. Semantically deduplicates findings against all existing items (active + done + ignored)
 *    and within the same AI response batch.
 */
export function verifyAndDeduplicateAiFindings(params: {
  readonly findings: readonly SyncedFindingCandidate[];
  readonly repoFiles: readonly string[];
  readonly existingItems: readonly Pick<MaintenanceItem, 'title' | 'files'>[];
}): VerifiedAiFindingsResult {
  const realFiles = new Set<string>();
  const realDirs = new Set<string>();
  for (const raw of params.repoFiles) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    realFiles.add(norm);
    const parts = norm.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      realDirs.add(parts.slice(0, i).join('/'));
    }
  }
  const verifyPaths = realFiles.size > 0;

  const accepted: SyncedFindingCandidate[] = [];
  let droppedFabricatedFilesCount = 0;
  let deduplicatedCount = 0;

  for (const finding of params.findings) {
    const normalizedInputFiles = finding.files
      .map((f) => normalizePath(f).replace(/\/+$/, ''))
      .filter((f) => f.length > 0);

    let verifiedFiles = normalizedInputFiles;
    if (verifyPaths && normalizedInputFiles.length > 0) {
      verifiedFiles = normalizedInputFiles.filter((f) => realFiles.has(f) || realDirs.has(f));
      if (verifiedFiles.length === 0) {
        droppedFabricatedFilesCount += 1;
        continue;
      }
    }

    const duplicateOfExisting = params.existingItems.some((item) =>
      isSemanticDuplicate(finding.title, verifiedFiles, item.title, item.files),
    );
    if (duplicateOfExisting) {
      deduplicatedCount += 1;
      continue;
    }

    const duplicateInBatch = accepted.some((prev) =>
      isSemanticDuplicate(finding.title, verifiedFiles, prev.title, prev.files),
    );
    if (duplicateInBatch) {
      deduplicatedCount += 1;
      continue;
    }

    accepted.push({
      ...finding,
      files: verifiedFiles,
    });
  }

  return {
    accepted,
    droppedFabricatedFilesCount,
    deduplicatedCount,
  };
}
