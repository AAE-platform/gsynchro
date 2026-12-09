import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { loadConfig, parseConfig, renderConfigYaml } from '../src/config.js';
import { DEFAULT_EXTENSIONS } from '../src/constants.js';
import { addMarkdownIdentity, identityFromContent } from '../src/identity.js';
import { clockTime, createLogger, withTimestamp } from '../src/output.js';
import { ensureConfigGitIgnore } from '../src/status.js';
import {
  directoryMayContainConfiguredItem,
  folderOrPatternToItem,
  isAllowedRelativePath,
  isPathInside,
} from '../src/paths.js';

const id = '22222222-2222-2222-2222-222222222222';
const at = new Date('2026-01-01T00:00:00.000Z');

describe('paths', () => {
  test('folderOrPatternToItem', () => {
    assert.equal(folderOrPatternToItem('docs'), 'docs/**/*.*');
    assert.equal(folderOrPatternToItem('docs/'), 'docs/**/*.*');
    assert.equal(folderOrPatternToItem('.'), '*.*');
    assert.equal(folderOrPatternToItem('README.md'), 'README.md');
    assert.equal(folderOrPatternToItem('tasks/*.md'), 'tasks/*.md');
  });

  test('isAllowedRelativePath', () => {
    const extensions = new Set(['.md', '.txt']);

    assert.ok(isAllowedRelativePath('docs/a.MD', extensions));
    assert.ok(!isAllowedRelativePath('docs/a.ts', extensions));
    assert.ok(!isAllowedRelativePath('GSYNCHRO.md', extensions));
    assert.ok(isAllowedRelativePath('docs/GSYNCHRO.md', extensions));
    assert.ok(!isAllowedRelativePath('.gsynchro/x.md', extensions));
    assert.ok(!isAllowedRelativePath('a/node_modules/x.md', extensions));
  });

  test('isPathInside', () => {
    assert.ok(isPathInside('/a', '/a/b'));
    assert.ok(!isPathInside('/a', '/a'));
    assert.ok(!isPathInside('/a', '/ab'));
    assert.ok(!isPathInside('/a/b', '/a'));
  });

  describe('directoryMayContainConfiguredItem', () => {
    const items = ['*.*', 'docs/**/*.*', 'tasks/*/*.md', 'README.md'];
    const cases: Array<[string, boolean]> = [
      ['', true],
      ['docs', true],
      ['docs/a/b/c', true],
      ['tasks', true],
      ['tasks/todo', true],
      ['tasks/todo/deep', false],
      ['src', false],
      ['README.md', false],
    ];

    for (const [directory, expected] of cases) {
      test(`${directory || '(root)'} → ${expected}`, () => {
        assert.equal(directoryMayContainConfiguredItem(directory, items), expected);
      });
    }
  });
});

describe('Markdown identity footprint', () => {
  test('is prepended when there is no frontmatter', () => {
    const result = addMarkdownIdentity('# Title\n', id, at);

    assert.equal(
      result,
      `<!-- gsynchro:v1 id=${id} registered=2026-01-01T00:00:00.000Z -->\n# Title\n`,
    );
    assert.equal(identityFromContent(result), id);
  });

  test('goes after YAML frontmatter', () => {
    const result = addMarkdownIdentity('---\na: 1\n---\nBody\n', id, at);

    assert.ok(result.startsWith('---\na: 1\n---\n<!-- gsynchro:v1'));
    assert.ok(result.endsWith('-->\nBody\n'));
  });

  test('keeps CRLF line endings', () => {
    const result = addMarkdownIdentity('---\r\na: 1\r\n---\r\nBody\r\n', id, at);

    assert.ok(result.startsWith('---\r\na: 1\r\n---\r\n<!-- gsynchro:v1'));
    assert.ok(!/[^\r]\n/.test(result));
  });

  test('unterminated frontmatter is treated as content', () => {
    assert.ok(addMarkdownIdentity('---\nno end\n', id, at).startsWith('<!-- gsynchro:v1'));
  });
});

describe('configuration', () => {
  test('loads shared rules with the machine-local destination', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gsynchro-config-'));
    await mkdir(path.join(root, '.gsynchro'));
    try {
      await writeFile(path.join(root, '.gsynchro', 'gsynchro.yml'), 'items: ["docs/**/*.*"]\n');
      await writeFile(path.join(root, '.gsynchro', 'gsynchro.local.yml'), 'destination: ../drive\n');
      const config = await loadConfig(path.join(root, '.gsynchro', 'gsynchro.yml'), root);
      assert.equal(config.destination, path.resolve(root, '../drive'));
      assert.deepEqual(config.items, ['docs/**/*.*']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test('migrates legacy shared destination to local configuration', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gsynchro-config-'));
    await mkdir(path.join(root, '.gsynchro'));
    try {
      await writeFile(path.join(root, '.gsynchro', 'gsynchro.yml'), 'destination: ../drive\nitems: ["docs/**/*.*"]\n');
      const config = await loadConfig(path.join(root, '.gsynchro', 'gsynchro.yml'), root);
      assert.equal(config.destination, path.resolve(root, '../drive'));
      assert.equal((await readFile(path.join(root, '.gsynchro', 'gsynchro.local.yml'), 'utf8')).includes('../drive'), true);
      assert.equal((await readFile(path.join(root, '.gsynchro', 'gsynchro.yml'), 'utf8')).includes('destination:'), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test('applies defaults and resolves the destination against the repository', () => {
    const config = parseConfig('destination: ../drive\nitems: ["docs/**/*.*"]\n', '/work/repo');

    assert.deepEqual(config, {
      destination: '/work/drive',
      debounce: 3,
      maxFileSizeMiB: 10,
      maxDepth: 5,
      items: ['docs/**/*.*'],
      extensions: DEFAULT_EXTENSIONS,
    });
  });

  test('normalizes extensions', () => {
    const config = parseConfig('destination: /d\nitems: ["*.*"]\nextensions: ["MD", ".Txt"]\n', '/r');

    assert.deepEqual(config.extensions, ['.md', '.txt']);
  });

  const invalid: Array<[string, string]> = [
    ['empty items', 'destination: /d\nitems: []'],
    ['negative debounce', 'destination: /d\nitems: ["*.*"]\ndebounce: -1'],
    ['NaN debounce', 'destination: /d\nitems: ["*.*"]\ndebounce: .nan'],
    ['zero max file size', 'destination: /d\nitems: ["*.*"]\nmaxFileSizeMiB: 0'],
    ['negative max file size', 'destination: /d\nitems: ["*.*"]\nmaxFileSizeMiB: -1'],
    ...[-1, 1.5, '"2"', '.inf', '.nan', 'null', 'true'].map((value): [string, string] => [
      `invalid maxDepth ${value}`, `items: ["**/*.*"]\nmaxDepth: ${value}`,
    ]),
    ['bad extension', 'destination: /d\nitems: ["*.*"]\nextensions: [".tar.gz"]'],
    ['empty file', ''],
  ];

  for (const [name, yaml] of invalid) {
    test(`rejects ${name}`, () => {
      assert.throws(() => parseConfig(yaml, '/r'), /gsynchro\.yml/);
    });
  }

  test('shared YAML omits the machine-specific destination', () => {
    const config = {
      destination: '/mnt/drive/project',
      debounce: 5,
      maxFileSizeMiB: 25,
      maxDepth: 2,
      items: ['docs/**/*.*', 'tasks/"quoted".md'],
      extensions: ['.md', '.pdf'],
    };

    assert.equal(renderConfigYaml(config).includes('destination:'), false);
    assert.deepEqual(parseConfig(renderConfigYaml(config), '/r').items, config.items);
    assert.equal(parseConfig(renderConfigYaml(config), '/r').maxDepth, 2);
  });

  test('accepts zero directory depth', () => {
    assert.equal(parseConfig('items: ["**/*.*"]\nmaxDepth: 0', '/r').maxDepth, 0);
  });
});

describe('managed gitignore', () => {
  test('restores edited rules and logs the repair', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gsynchro-gitignore-'));
    const directory = path.join(root, '.gsynchro');
    await mkdir(directory);
    const gitignore = path.join(directory, '.gitignore');
    await writeFile(gitignore, 'user-rule\n');
    const lines: string[] = [];
    const log = createLogger({ out: (line) => lines.push(line), err: (line) => lines.push(line) }, false);
    try {
      await ensureConfigGitIgnore(root, log);
      assert.match(await readFile(gitignore, 'utf8'), /gsynchro\.local\.yml/);
      assert.ok(!lines.join('\n').includes('user-rule'));
      assert.match(lines.join('\n'), /restoring managed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('console output', () => {
  const date = new Date(2026, 0, 2, 3, 4, 5, 6);

  test('clockTime is HH:MM:ss.fff', () => {
    assert.equal(clockTime(date), '03:04:05.006');
  });

  test('every non-empty line gets the time, blank lines stay blank', () => {
    assert.equal(
      withTimestamp('\nfirst\n  second', date),
      '\n03:04:05.006 first\n03:04:05.006   second',
    );
  });

  test('the logger stamps info, warnings, errors and enabled debug lines', () => {
    const out: string[] = [];
    const err: string[] = [];
    const log = createLogger({ out: (l) => out.push(l), err: (l) => err.push(l) }, true);

    log.info('a');
    log.warn('b');
    log.error('c');
    log.debug('d', { x: 1 });

    const stamped = /^\d{2}:\d{2}:\d{2}\.\d{3} /;
    assert.ok([...out, ...err].every((line) => stamped.test(line)));
    assert.equal(err.length, 2);
    assert.match(out[1]!, /\[debug\] d \{ x: 1 \}$/);
  });

  test('debug lines are dropped unless enabled', () => {
    const out: string[] = [];
    createLogger({ out: (l) => out.push(l), err: () => {} }, false).debug('x');
    assert.deepEqual(out, []);
  });

  test('progress updates the same terminal line and is cleared before logging', () => {
    const output: string[] = [];
    const log = createLogger({
      out: (line) => output.push(`out:${line}`),
      err: () => {},
      write: (text) => output.push(`write:${text}`),
    }, false);

    log.progress('   scanning [repo] notes.txt');
    log.progress('   scanning [repo] tasks/todo.md');
    log.info('done');

    assert.deepEqual(output.slice(0, 2), [
      'write:\r\x1b[2K   scanning [repo] notes.txt',
      'write:\r\x1b[2K   scanning [repo] tasks/todo.md',
    ]);
    assert.match(output[2]!, /^write:\r\x1b\[2K\r$/);
    assert.match(output[3]!, /^out:\d{2}:\d{2}:\d{2}\.\d{3} done$/);
  });
});
