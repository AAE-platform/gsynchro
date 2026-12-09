import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

import {
  CONFIG_MIRROR_MARKER,
  DEFAULT_DEBOUNCE_SECONDS,
  DEFAULT_EXTENSIONS,
  DEFAULT_MAX_FILE_SIZE_MIB,
  DEFAULT_MAX_DEPTH,
} from './constants.js';
import {
  isPathInside,
  isValidExtension,
  normalizeExtension,
  normalizeRelative,
} from './paths.js';
import type { Config, Logger } from './types.js';
import { configPath, localConfigPath } from './layout.js';

/**
 * Parses and validates a configuration. A relative `destination` is
 * resolved against `baseDirectory` (the repository root).
 */
export function parseConfig(raw: string, baseDirectory: string): Config {
  const parsed = (YAML.parse(raw) ?? {}) as Partial<Config>;

  if (parsed.destination !== undefined && (typeof parsed.destination !== 'string' || !parsed.destination.trim())) {
    throw new Error('gsynchro.yml: "destination" must be a non-empty path');
  }

  if (
    !Array.isArray(parsed.items) ||
    parsed.items.length === 0 ||
    parsed.items.some(
      (item) => typeof item !== 'string',
    )
  ) {
    throw new Error(
      'gsynchro.yml: "items" must be a non-empty string array',
    );
  }

  if (
    parsed.debounce !== undefined &&
    (
      typeof parsed.debounce !== 'number' ||
      !Number.isFinite(parsed.debounce) ||
      parsed.debounce < 0
    )
  ) {
    throw new Error(
      'gsynchro.yml: "debounce" must be >= 0',
    );
  }

  if (
    parsed.maxFileSizeMiB !== undefined &&
    (
      typeof parsed.maxFileSizeMiB !== 'number' ||
      !Number.isFinite(parsed.maxFileSizeMiB) ||
      parsed.maxFileSizeMiB <= 0
    )
  ) {
    throw new Error(
      'gsynchro.yml: "maxFileSizeMiB" must be > 0',
    );
  }

  if (
    parsed.extensions !== undefined &&
    (
      !Array.isArray(parsed.extensions) ||
      parsed.extensions.length === 0 ||
      parsed.extensions.some(
        (item) => typeof item !== 'string' || !item.trim(),
      )
    )
  ) {
    throw new Error(
      'gsynchro.yml: "extensions" must be a non-empty string array',
    );
  }

  const extensions = (
    parsed.extensions ?? DEFAULT_EXTENSIONS
  ).map(normalizeExtension);

  if (
    parsed.maxDepth !== undefined &&
    (
      typeof parsed.maxDepth !== 'number' ||
      !Number.isSafeInteger(parsed.maxDepth) ||
      parsed.maxDepth < 0
    )
  ) {
    throw new Error('gsynchro.yml: "maxDepth" must be an integer >= 0');
  }

  const invalidExtension = extensions.find(
    (extension) => !isValidExtension(extension),
  );

  if (invalidExtension) {
    throw new Error(
      `gsynchro.yml: invalid "extensions" entry "${invalidExtension}" ` +
      '(expected a dot followed by letters/digits, e.g. ".md")',
    );
  }

  return {
    destination: path.resolve(baseDirectory, parsed.destination ?? '.'),
    debounce: parsed.debounce ?? DEFAULT_DEBOUNCE_SECONDS,
    maxFileSizeMiB: parsed.maxFileSizeMiB ?? DEFAULT_MAX_FILE_SIZE_MIB,
    maxDepth: parsed.maxDepth ?? DEFAULT_MAX_DEPTH,
    items: parsed.items.map(normalizeRelative),
    extensions,
  };
}

export async function loadConfig(
  _configFile: string,
  baseDirectory: string,
  log?: Logger,
): Promise<Config> {
  const sharedRaw = await readFile(configPath(baseDirectory), 'utf8');
  const shared = YAML.parse(sharedRaw) as Record<string, unknown>;
  let local: Record<string, unknown>;
  try {
    local = YAML.parse(await readFile(localConfigPath(baseDirectory), 'utf8')) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (typeof shared.destination !== 'string' || !shared.destination.trim()) {
      throw new Error('gsynchro.local.yml: "destination" is required');
    }
    const legacyDestination = shared.destination;
    await writeFile(localConfigPath(baseDirectory), renderLocalConfigYaml(legacyDestination), 'utf8');
    delete shared.destination;
    await writeFile(configPath(baseDirectory), YAML.stringify(shared), 'utf8');
    log?.warn('[gsynchro] migrated destination from gsynchro.yml to gsynchro.local.yml');
    local = { destination: legacyDestination };
  }
  if (shared.destination !== undefined) {
    log?.warn('[gsynchro] destination in gsynchro.yml is ignored; use gsynchro.local.yml');
  }
  if (typeof local.destination !== 'string' || !local.destination.trim()) {
    throw new Error('gsynchro.local.yml: "destination" is required');
  }
  return parseConfig(YAML.stringify({ ...shared, destination: local.destination }), baseDirectory);
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function renderConfigYaml(cfg: Config): string {
  const itemsYaml = cfg.items
    .map((item) => `  - ${yamlString(item)}`)
    .join('\n');

  const extensionsYaml = cfg.extensions
    .map((extension) => `  - ${yamlString(extension)}`)
    .join('\n');

  return (
    '# Shared project configuration for gsynchro.\n' +
    '# Commit this file so every machine uses the same synchronization rules.\n' +
    '# Set the local destination separately in .gsynchro/gsynchro.local.yml;\n' +
    '# destination values here are legacy and will be migrated or ignored.\n' +
    '\n' +
    '# Seconds of inactivity before reconciling filesystem changes.\n' +
    `debounce: ${cfg.debounce}\n` +
    '\n' +
    '# Maximum size of a synchronized file, in MiB.\n' +
    `maxFileSizeMiB: ${cfg.maxFileSizeMiB}\n` +
    '\n' +
    '# Maximum directory depth from either root (0 = root files only).\n' +
    `maxDepth: ${cfg.maxDepth}\n` +
    '\n' +
    '# File extensions eligible for synchronization (case-insensitive).\n' +
    'extensions:\n' +
    `${extensionsYaml}\n` +
    '\n' +
    '# Glob patterns relative to the project root. Combine with "extensions"\n' +
    '# above, e.g. "docs/**/*.*" to pick up every eligible extension under docs/.\n' +
    'items:\n' +
    `${itemsYaml}\n`
  );
}

export function renderLocalConfigYaml(destination: string): string {
  return '# Machine-specific gsynchro configuration; this file is ignored by Git.\n' +
    '# Set destination to the existing local folder or mount point used on this machine.\n' +
    '# Do not share or commit this path; it can differ between machines.\n' +
    `destination: ${yamlString(destination)}\n`;
}

export type DestinationCheck =
  | { ok: true; resolved: string }
  | { ok: false; error: string };

export async function validateDestinationCandidate(
  repoRoot: string,
  rawValue: string,
): Promise<DestinationCheck> {
  const trimmed = rawValue.trim();

  if (!trimmed) {
    return { ok: false, error: 'Destination path cannot be empty.' };
  }

  const resolved = path.resolve(repoRoot, trimmed);

  if (resolved === repoRoot) {
    return {
      ok: false,
      error: 'Destination cannot be the repository root.',
    };
  }

  if (
    isPathInside(repoRoot, resolved) ||
    isPathInside(resolved, repoRoot)
  ) {
    return {
      ok: false,
      error: 'Repository and destination cannot contain each other.',
    };
  }

  try {
    const info = await stat(resolved);

    if (!info.isDirectory()) {
      return { ok: false, error: `Not a directory: ${resolved}` };
    }
  } catch {
    return {
      ok: false,
      error:
        `Directory does not exist or is not accessible: ${resolved}\n` +
        '  gsynchro does not create the destination automatically — ' +
        'create or mount it first.',
    };
  }

  return { ok: true, resolved };
}

/**
 * Both roots must exist and be separate directories before anything
 * missing from them can be interpreted as a deletion.
 */
export async function validateRoots(
  repoRoot: string,
  driveRoot: string,
): Promise<void> {
  if (driveRoot === repoRoot) {
    throw new Error(
      'Destination cannot be the repository root',
    );
  }

  if (
    isPathInside(repoRoot, driveRoot) ||
    isPathInside(driveRoot, repoRoot)
  ) {
    throw new Error(
      'Repository and destination cannot contain each other',
    );
  }

  /*
   * Deliberately do NOT create the destination here.
   *
   * If Google Drive is unmounted, silently recreating the mount-point
   * as a normal local directory would be dangerous.
   */
  const repoStat = await stat(repoRoot);
  const driveStat = await stat(driveRoot);

  if (!repoStat.isDirectory()) {
    throw new Error(
      `Repository root is not a directory: ${repoRoot}`,
    );
  }

  if (!driveStat.isDirectory()) {
    throw new Error(
      `Destination is not a directory: ${driveRoot}`,
    );
  }
}
