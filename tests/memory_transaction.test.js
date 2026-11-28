import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/storage/memory.js';
import { LeaseError, acquireRenewableLock, acquireOrderedLocks } from '../src/utils/lock.js';

test('MemoryStore transaction safety', async (t) => {
  await t.test('1. Successful staged writes commit all operations upon completion', async () => {
    const store = new MemoryStore();
    await store.tryLock('lock:test1', 'worker-1', 10_000);

    const lockObj = { name: 'lock:test1', owner: 'worker-1', fencingToken: 1 };
    const res = await store.runGuarded(lockObj, async (tx) => {
      tx.set('users', 'u1', { name: 'Alice', age: 30 });
      tx.set('projects', 'p1', { title: 'Project 1' });
      tx.merge('users', 'u2', { name: 'Bob' });
      return { status: 'OK' };
    });

    assert.deepEqual(res, { status: 'OK' });
    assert.deepEqual(await store.get('users', 'u1'), { name: 'Alice', age: 30 });
    assert.deepEqual(await store.get('projects', 'p1'), { title: 'Project 1' });
    assert.deepEqual(await store.get('users', 'u2'), { name: 'Bob' });

    // opts.lock on store.set and store.merge uses runGuarded and txStore internally
    await store.set('users', 'u1', { name: 'Alice A.', age: 31 }, { lock: lockObj });
    assert.deepEqual(await store.get('users', 'u1'), { name: 'Alice A.', age: 31 });

    await store.merge('users', 'u1', { city: 'Gotham' }, { lock: lockObj });
    assert.deepEqual(await store.get('users', 'u1'), { name: 'Alice A.', age: 31, city: 'Gotham' });
  });

  await t.test('2. Rollback after callback failure leaves store completely untouched', async () => {
    const store = new MemoryStore();
    await store.set('users', 'u1', { name: 'Alice', balance: 100 });
    await store.tryLock('lock:test2', 'worker-1', 10_000);

    const lockObj = { name: 'lock:test2', owner: 'worker-1', fencingToken: 1 };

    await assert.rejects(
      async () => {
        await store.runGuarded(lockObj, async (tx) => {
          tx.set('users', 'u1', { name: 'Alice', balance: 0 });
          tx.set('transfers', 'tx-1', { amount: 100 });
          tx.delete('users', 'u1');
          throw new Error('Simulated failure during business logic');
        });
      },
      /Simulated failure during business logic/
    );

    // Staged mutations must be completely discarded
    assert.deepEqual(await store.get('users', 'u1'), { name: 'Alice', balance: 100 });
    assert.equal(await store.get('transfers', 'tx-1'), null);
  });

  await t.test('3. Read-your-own-writes reflects staged changes inside transaction', async () => {
    const store = new MemoryStore();
    await store.set('items', 'i1', { name: 'Item 1', cat: 'A', count: 1 });
    await store.set('items', 'i2', { name: 'Item 2', cat: 'B', count: 2 });
    await store.tryLock('lock:test3', 'worker-1', 10_000);

    const lockObj = { name: 'lock:test3', owner: 'worker-1', fencingToken: 1 };

    await store.runGuarded(lockObj, async (tx) => {
      // 1. Initial read
      const i1 = await tx.get('items', 'i1');
      assert.deepEqual(i1, { name: 'Item 1', cat: 'A', count: 1 });

      // 2. Read after merge
      tx.merge('items', 'i1', { count: 10 });
      const i1Merged = await tx.get('items', 'i1');
      assert.deepEqual(i1Merged, { name: 'Item 1', cat: 'A', count: 10 });

      // Ensure mutation of read result does not corrupt staged state
      i1Merged.count = 999;
      assert.equal((await tx.get('items', 'i1')).count, 10);

      // 3. Read after set
      tx.set('items', 'i3', { name: 'Item 3', cat: 'A', count: 3 });
      assert.deepEqual(await tx.get('items', 'i3'), { name: 'Item 3', cat: 'A', count: 3 });

      // 4. Read after delete
      tx.delete('items', 'i2');
      assert.equal(await tx.get('items', 'i2'), null);

      // 5. list overlay
      const list = await tx.list('items');
      assert.equal(list.length, 2);
      const ids = list.map((x) => x.id).sort();
      assert.deepEqual(ids, ['i1', 'i3']);

      // 6. where overlay
      const catA = await tx.where('items', 'cat', 'A');
      assert.equal(catA.length, 2);
      const catB = await tx.where('items', 'cat', 'B');
      assert.equal(catB.length, 0);
    });

    // Verify committed state
    assert.deepEqual(await store.get('items', 'i1'), { name: 'Item 1', cat: 'A', count: 10 });
    assert.equal(await store.get('items', 'i2'), null);
    assert.deepEqual(await store.get('items', 'i3'), { name: 'Item 3', cat: 'A', count: 3 });
  });

  await t.test('4. Lease expiry during awaited callback aborts at commit and discards writes', async () => {
    const store = new MemoryStore();
    await store.tryLock('lock:test4', 'worker-1', 10_000);
    const lockObj = { name: 'lock:test4', owner: 'worker-1', fencingToken: 1 };

    await assert.rejects(
      async () => {
        await store.runGuarded(lockObj, async (tx) => {
          tx.set('audit', 'a1', { leaked: true });
          // Simulate lease expiration during async callback
          const cur = store.locks.get('lock:test4');
          cur.expiresAt = Date.now() - 1000;
        });
      },
      (err) => {
        assert(err instanceof LeaseError);
        assert(err.message.includes('expired'));
        return true;
      }
    );

    // Staged write was discarded
    assert.equal(await store.get('audit', 'a1'), null);
  });

  await t.test('5. Fencing-token change during awaited callback aborts at commit and discards writes', async () => {
    const store = new MemoryStore();
    await store.tryLock('lock:test5', 'worker-1', 10_000);
    const lockObj = { name: 'lock:test5', owner: 'worker-1', fencingToken: 1 };

    await assert.rejects(
      async () => {
        await store.runGuarded(lockObj, async (tx) => {
          tx.set('audit', 'a2', { leaked: true });
          // Another process renewed or acquired lock and incremented fencing token
          const cur = store.locks.get('lock:test5');
          cur.fencingToken = 2;
        });
      },
      (err) => {
        assert(err instanceof LeaseError);
        assert(err.message.includes('fencing token mismatch'));
        return true;
      }
    );

    // Staged write was discarded
    assert.equal(await store.get('audit', 'a2'), null);
  });

  await t.test('6. Delete, set, and merge ordering handles arbitrary interleavings', async () => {
    const store = new MemoryStore();
    await store.set('docs', 'd1', { a: 1, b: 2 });
    await store.tryLock('lock:test6', 'worker-1', 10_000);
    const lockObj = { name: 'lock:test6', owner: 'worker-1', fencingToken: 1 };

    await store.runGuarded(lockObj, async (tx) => {
      // merge -> delete -> merge -> set -> delete
      tx.merge('docs', 'd1', { b: 20, c: 30 });
      assert.deepEqual(await tx.get('docs', 'd1'), { a: 1, b: 20, c: 30 });

      tx.delete('docs', 'd1');
      assert.equal(await tx.get('docs', 'd1'), null);

      // merge on deleted record starts from empty object
      tx.merge('docs', 'd1', { x: 100 });
      assert.deepEqual(await tx.get('docs', 'd1'), { x: 100 });

      // set overwrites completely
      tx.set('docs', 'd1', { final: true });
      assert.deepEqual(await tx.get('docs', 'd1'), { final: true });

      // merge onto new document
      tx.merge('docs', 'd2', { initialized: true });
      assert.deepEqual(await tx.get('docs', 'd2'), { initialized: true });

      // delete nonexistent doc is safe
      tx.delete('docs', 'd999');
      assert.equal(await tx.get('docs', 'd999'), null);
    });

    assert.deepEqual(await store.get('docs', 'd1'), { final: true });
    assert.deepEqual(await store.get('docs', 'd2'), { initialized: true });
    assert.equal(await store.get('docs', 'd999'), null);
  });

  await t.test('7. Concurrent guarded callbacks and lock boundaries', async () => {
    const store = new MemoryStore();
    await store.set('shared', 'config', { v: 0, by: 'init' });

    await store.tryLock('lock:A', 'worker-A', 10_000);
    await store.tryLock('lock:B', 'worker-B', 10_000);

    const lockA = { name: 'lock:A', owner: 'worker-A', fencingToken: 1 };
    const lockB = { name: 'lock:B', owner: 'worker-B', fencingToken: 1 };

    // With disjoint locks, two transactions can run concurrently.
    // MemoryStore commits atomically at the end of each callback.
    const p1 = store.runGuarded(lockA, async (tx) => {
      const cur = await tx.get('shared', 'config');
      await new Promise((r) => setTimeout(r, 40));
      tx.set('shared', 'config', { v: cur.v + 1, by: 'worker-A' });
      return 'A-done';
    });

    const p2 = (async () => {
      await new Promise((r) => setTimeout(r, 10));
      return store.runGuarded(lockB, async (tx) => {
        const cur = await tx.get('shared', 'config');
        tx.set('shared', 'config', { v: cur.v + 2, by: 'worker-B' });
        return 'B-done';
      });
    })();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, 'A-done');
    assert.equal(r2, 'B-done');

    // Worker B committed first at ~10ms with { v: 2, by: 'worker-B' }.
    // Worker A committed second at ~40ms with { v: 1, by: 'worker-A' }.
    // This demonstrates that transactions using unrelated locks do NOT provide
    // cross-lock serializable isolation: shared document safety strictly relies
    // on operations acquiring matching lock keys (e.g. `pm:<id>`, `member:<id>`).
    const finalConfig = await store.get('shared', 'config');
    assert.deepEqual(finalConfig, { v: 1, by: 'worker-A' });

    // Test with acquireOrderedLocks lease sets
    const leaseSet = await acquireOrderedLocks(store, 'owner-ordered', ['lock:X', 'lock:Y'], { ttlMs: 10_000 });
    assert(leaseSet);

    await store.runGuarded(leaseSet, async (tx) => {
      tx.set('ordered', 'res1', { ok: true });
    });
    assert.deepEqual(await store.get('ordered', 'res1'), { ok: true });

    // Releasing the leaseSet causes subsequent runGuarded to reject
    await leaseSet.release();
    await assert.rejects(
      async () => {
        await store.runGuarded(leaseSet, async (tx) => {
          tx.set('ordered', 'res2', { ok: true });
        });
      },
      (err) => err instanceof LeaseError
    );
    assert.equal(await store.get('ordered', 'res2'), null);
  });
});

