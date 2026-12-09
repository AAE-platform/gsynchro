import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { renderConfigYaml } from '../src/config.js';
import { SyncService } from '../src/service.js';
import type { SyncResult } from '../src/types.js';
import { createFixture, waitFor, type Fixture } from './helpers.js';

let fx: Fixture | undefined;
let service: SyncService | undefined;

afterEach(async () => {
  await service?.stop();
  await fx?.cleanup();
});

for (const maxDepth of [0, 1]) {
  test(`watchers prune directories beyond depth ${maxDepth} and still restore the config mirror`, async (t) => {
    fx = await createFixture(t.fullName, { items: ['**/*.*'], maxDepth, debounce: 0.1 });
    const boundaryFile = maxDepth === 0 ? 'boundary.txt' : 'docs/boundary.txt';
    await fx.write('repo', boundaryFile, 'original');
    await fx.write('repo', 'docs/deep/ignored.txt', 'repo only');
    await fx.write('drive', 'docs/deep/remote.txt', 'drive only');
    const debug: string[] = [];
    fx.ctx.log.debug = (message) => { debug.push(message); };
    service = new SyncService(fx.ctx, { fallbackScanIntervalMs: 0 });
    await service.reconcileNow();
    service.start();
    await waitFor(async () => debug.filter((line) => line.startsWith('READY ')).length === 2);

    /* Inspect real chokidar registrations to verify that traversal is pruned,
     * rather than merely filtering file events after walking the subtree. */
    for (const watcher of service['watchers']) {
      const watched = watcher.getWatched();
      assert.ok(watched['.']);
      assert.equal(Boolean(watched.docs), maxDepth === 1);
      assert.equal(watched['docs/deep'], undefined);
    }

    await fx.write('repo', boundaryFile, 'updated');
    await waitFor(async () => await fx!.read('drive', boundaryFile) === 'updated');
    assert.equal(await fx.exists('drive', 'docs/deep/ignored.txt'), false);
    assert.equal(await fx.exists('repo', 'docs/deep/remote.txt'), false);

    await fx.write('drive', '.gsynchro/gsynchro.yml', 'edited mirror');
    await waitFor(async () => await fx!.read('drive', '.gsynchro/gsynchro.yml') === renderConfigYaml(fx!.ctx.config));
    assert.ok(!fx.output.some((line) => line.startsWith('👀') && line.includes('docs/deep/')));
  });
}

test('fallback scans honor the depth limit without repeatedly queuing excluded tracked files', async (t) => {
  fx = await createFixture(t.fullName, { items: ['**/*.*'], debounce: 0.1 });
  await fx.write('repo', 'docs/deep/note.txt', 'tracked before lowering depth');
  await fx.sync();
  fx.ctx.config.maxDepth = 0;
  const debug: string[] = [];
  fx.ctx.log.debug = (message) => { debug.push(message); };
  const results: SyncResult[] = [];
  service = new SyncService(fx.ctx, {
    fallbackScanIntervalMs: 100,
    onSync: (result) => results.push(result),
  });
  await service.reconcileNow();
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(results.length, 1);
  assert.ok(!debug.some((line) => line.startsWith('FALLBACK ')));
  assert.equal(await fx.read('drive', 'docs/deep/note.txt'), 'tracked before lowering depth');
});

test('the watcher service propagates changes on both sides', async (t) => {
  fx = await createFixture(t.fullName, { debounce: 0.1 });
  const results: SyncResult[] = [];
  service = new SyncService(fx.ctx, {
    fallbackScanIntervalMs: 0,
    onSync: (result) => results.push(result),
  });

  await service.reconcileNow();
  service.start();
  /* Let chokidar finish its initial walk. */
  await new Promise((resolve) => setTimeout(resolve, 500));

  await fx.write('repo', 'docs/from-repo.txt', 'repo');
  await waitFor(() => fx!.exists('drive', 'docs/from-repo.txt'));

  await fx.write('drive', 'docs/from-drive.txt', 'drive');
  await waitFor(() => fx!.exists('repo', 'docs/from-drive.txt'));

  assert.ok(results.every((result) => result.result !== 'failed'));
});

test('stop() waits for the running reconciliation', async (t) => {
  fx = await createFixture(t.fullName);
  await fx.write('repo', 'a.txt', 'a');
  service = new SyncService(fx.ctx, { fallbackScanIntervalMs: 0 });

  const running = service.reconcileNow();
  await service.stop();

  assert.equal((await running).result, 'completed');
  assert.ok(await fx.exists('drive', 'a.txt'));
});

test("gsynchro's own writes are not shown, only confirmed by one more synchronization", async (t) => {
  /*
   * A debounce longer than the watcher's write-settling time (500 ms) plus
   * the destination polling (1 s), as with the 3 s default: all events of
   * a change arrive before the synchronization that applies it.
   */
  fx = await createFixture(t.fullName, { debounce: 2 });
  const results: SyncResult[] = [];
  service = new SyncService(fx.ctx, {
    fallbackScanIntervalMs: 0,
    onSync: (result) => results.push(result),
  });

  await service.reconcileNow();
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 500));

  await fx.write('drive', 'docs/note.md', '# Note\n');
  await waitFor(async () => results.some((result) => result.result === 'completed'), 15_000);
  assert.ok(await fx.exists('repo', 'docs/note.md'));
  const syncsAfterCopy = results.length;

  /* Long enough for any echo to arrive and its synchronization to run. */
  await new Promise((resolve) => setTimeout(resolve, 4500));

  /* The event follows the startup block after a blank line. */
  const eventIndex = fx.output.findIndex((line) => line.startsWith('👀'));
  assert.equal(fx.output[eventIndex - 1], '');
  assert.match(fx.output[eventIndex - 2]!, /^💤/);

  const events = fx.output.filter((line) => line.startsWith('👀'));
  assert.deepEqual(events, ['👀\t[drive] file:docs/note.md ADD']);
  /* The echoes trigger exactly one confirming synchronization. */
  assert.deepEqual(
    results.slice(syncsAfterCopy).map((result) => result.result),
    ['up-to-date'],
  );
});
