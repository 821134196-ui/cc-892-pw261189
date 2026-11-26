import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  REPLICATION_FACTOR,
  NODES,
  gcCandidates,
  newest,
  replicasFor,
  summarize,
  supersedes,
  tombstoneCollectable,
} from '../src/engine.js';
import { Cluster, describeRecord } from '../src/simulator.js';

const KEY = 'inventory:7003';

function cluster(opts) {
  return new Cluster({ retentionMs: 20000, seed: true, ...opts });
}

test('placement is deterministic and has three distinct replicas', () => {
  for (const key of ['a', 'b', KEY, 'session:9f2c', 'x'.repeat(40)]) {
    const first = replicasFor(key);
    assert.deepEqual(replicasFor(key), first);
    assert.equal(first.length, REPLICATION_FACTOR);
    assert.equal(new Set(first).size, REPLICATION_FACTOR);
    assert.ok(first.every((id) => NODES.includes(id)));
  }
});

test('tombstone wins a tie, higher version wins otherwise', () => {
  const live = { version: 4, kind: 'live', value: 'x' };
  const tomb = { version: 4, kind: 'tombstone' };
  assert.equal(supersedes(tomb, live), true);
  assert.equal(supersedes(live, tomb), false);
  assert.equal(newest([live, tomb]), tomb);
  assert.equal(supersedes({ ...live, version: 5 }, tomb), true);
  assert.equal(newest([null, undefined]), null);
});

test('delete with an offline replica leaves a stale value that must not be resurrected', () => {
  const c = cluster();
  const replicas = replicasFor(KEY);
  assert.deepEqual(replicas, ['delta', 'epsilon', 'alpha']);
  const offline = 'delta';
  c.setNodeStatus(offline, 'offline');

  c.remove(KEY);
  const tombstoneVersion = c.keys[KEY].version;

  // Delete reached the two online replicas and missed the offline one.
  assert.equal(c.records[KEY].epsilon.kind, 'tombstone');
  assert.equal(c.records[KEY].alpha.kind, 'tombstone');
  assert.equal(c.records[KEY][offline].kind, 'live');
  assert.equal(c.records[KEY][offline].version, tombstoneVersion - 1);

  const read = c.read(KEY);
  assert.equal(read.verdict, 'deleted');
  assert.deepEqual(read.unreachable, [offline]);

  // Even after a long wait, the tombstone is not collectable: delta never acked.
  c.advance(10 * 60 * 1000);
  const cand = gcCandidates(c.snapshot()).find((g) => g.key === KEY && g.version === tombstoneVersion);
  assert.ok(cand, 'tombstone should be tracked');
  assert.equal(cand.acked, false);
  assert.equal(cand.retentionOk, true);
  assert.equal(cand.collectable, false);
  assert.deepEqual(cand.missing, [offline]);

  const sweep = c.sweep();
  assert.equal(sweep.collected.length, 0);
  assert.ok(sweep.blocked.some((b) => b.key === KEY && b.version === tombstoneVersion));
  // Tombstone survived the attempt.
  assert.equal(c.records[KEY].epsilon.kind, 'tombstone');
});

test('a naive age-only collector resurrects the key on rejoin (the bug being prevented)', () => {
  const c = cluster();
  const offline = replicasFor(KEY)[0];
  c.setNodeStatus(offline, 'offline');
  c.remove(KEY);
  c.advance(60000);

  c.sweepUnsafe(); // collects by age alone, ignoring the missing ack
  c.setNodeStatus(offline, 'online');

  const read = c.read(KEY);
  assert.equal(read.verdict, 'live', 'the stale copy wins because the tombstone is gone');
  assert.equal(read.winner.value, '37 件');
});

test('after the replica rejoins, reconcile repairs it and only then may the tombstone go', () => {
  const c = cluster();
  const offline = replicasFor(KEY)[0];
  c.setNodeStatus(offline, 'offline');
  c.remove(KEY);
  const version = c.keys[KEY].version;
  c.advance(30000);

  // Rejoin alone does not repair anything.
  c.setNodeStatus(offline, 'online');
  assert.equal(c.records[KEY][offline].kind, 'live');
  assert.equal(c.read(KEY, { quiet: true }).verdict, 'deleted', 'a quorum read still sees the tombstone');

  const pinned = c.readFrom(KEY, offline, { quiet: true });
  assert.equal(pinned.verdict, 'live');
  assert.equal(pinned.behind, true);

  const repair = c.reconcile(KEY, { quiet: true });
  assert.equal(repair.actions.length, 1);
  assert.equal(repair.actions[0].node, offline);
  assert.equal(repair.actions[0].kind, 'stale-overwritten');
  assert.equal(c.records[KEY][offline].kind, 'tombstone');

  const cand = c.planGC().find((g) => g.key === KEY && g.version === version);
  assert.equal(cand.acked, true);
  assert.equal(cand.retentionOk, true);
  assert.equal(cand.collectable, true);

  const sweep = c.sweep();
  assert.equal(sweep.collected.length, 1);
  assert.equal(c.records[KEY].delta, null);
});

test('retention alone blocks an acknowledged tombstone until the window passes', () => {
  const c = cluster({ retentionMs: 15000 });
  c.remove('orders:5512');
  const version = c.keys['orders:5512'].version;
  c.advance(5000);

  let cand = c.planGC().find((g) => g.key === 'orders:5512');
  assert.equal(cand.acked, true);
  assert.equal(cand.retentionOk, false);
  assert.equal(cand.collectable, false);
  c.sweep();
  assert.equal(c.records['orders:5512'].beta?.kind, 'tombstone');

  c.advance(10000);
  cand = c.planGC().find((g) => g.key === 'orders:5512');
  assert.equal(cand.collectable, true);
  c.sweep();
  assert.equal(c.records['orders:5512'].beta ?? null, null);
});

test('missing and stale are distinguished when repairing', () => {
  const c = cluster();
  const [a, b, d] = replicasFor(KEY);
  // Make one replica missing entirely, and another stale.
  c.records[KEY][a] = null;
  c.records[KEY][b] = { version: 0, kind: 'live', value: 'ancient', at: 0, origin: 'seed' };
  const repair = c.reconcile(KEY, { quiet: true });
  const byNode = Object.fromEntries(repair.actions.map((x) => [x.node, x]));
  assert.equal(byNode[a].kind, 'missing-filled');
  assert.equal(byNode[b].kind, 'stale-overwritten');
  assert.equal(byNode[d], undefined);
  assert.equal(c.records[KEY][a].value, '37 件');
});

test('an all-reachable empty key reads not-found, never deleted', () => {
  const c = cluster({ seed: false });
  c.write('ghost:1', 'v');
  for (const id of replicasFor('ghost:1')) c.records['ghost:1'][id] = null;
  assert.equal(c.read('ghost:1', { quiet: true }).verdict, 'not-found');
});

test('a fully-offline replica set reads unavailable', () => {
  const c = cluster();
  for (const id of replicasFor(KEY)) c.setNodeStatus(id, 'offline');
  const read = c.read(KEY, { quiet: true });
  assert.equal(read.verdict, 'unavailable');
});

test('newest ignores null replicas instead of treating them as deletes', () => {
  const c = cluster({ seed: false });
  c.write('k', 'value');
  const replicas = replicasFor('k');
  c.records.k[replicas[0]] = null;
  c.records.k[replicas[1]] = null;
  assert.equal(c.read('k', { quiet: true }).verdict, 'live', 'one surviving copy keeps the value');
});

test('version never restarts after a tombstone is collected', () => {
  const c = cluster({ retentionMs: 0 });
  c.write('counter:1', 'a');
  const v1 = c.keys['counter:1'].version;
  c.remove('counter:1');
  const v2 = c.keys['counter:1'].version;
  c.sweep();
  assert.equal(c.records['counter:1'].alpha ?? null, null);
  c.write('counter:1', 'b');
  const v3 = c.keys['counter:1'].version;
  assert.ok(v3 > v2, `${v3} should exceed ${v2}`);
  assert.ok(v2 > v1);
});

test('sweep with nothing safe to collect is a no-op with a stated reason', () => {
  const c = cluster({ retentionMs: 5000 });
  c.remove('catalog:7003');
  const res = c.sweep();
  assert.equal(res.collected.length, 0);
  assert.equal(res.blocked.length, 1);
  assert.match(res.blocked[0].reason, /保留期/);
});

test('summarize tracks divergence and unreachable replicas', () => {
  const c = cluster();
  const before = summarize(c.snapshot());
  assert.equal(before.divergent, 0);
  assert.equal(before.offlineNodes, 0);
  c.setNodeStatus('delta', 'offline');
  c.remove(KEY);
  const after = summarize(c.snapshot());
  assert.ok(after.divergent >= 1);
  assert.equal(after.offlineNodes, 1);
  assert.ok(after.tombstonesHeld >= 1);
  assert.ok(after.pendingTombstones >= 1);
});

test('describeRecord marks absence and tombstones distinctly', () => {
  assert.equal(describeRecord(null), '缺项');
  assert.equal(describeRecord({ version: 3, kind: 'tombstone' }), '墓碑 v3');
  assert.equal(describeRecord({ version: 2, kind: 'live', value: 'x' }), 'v2 “x”');
});

test('a safely collected key still counts as deleted, and is not reported as lagging replicas', () => {
  const c = cluster({ retentionMs: 0 });
  c.remove(KEY);
  c.sweep();

  const snap = c.snapshot();
  const s = snap.summary;
  assert.equal(s.liveKeys, 4, 'the other four seeded keys remain live');
  assert.equal(s.tombstoned, 1, 'the collected key is still deleted');
  assert.equal(s.replicasBehind, 0, 'nothing exists to be behind');
  assert.equal(s.inconsistentKeys, 0);
  for (const id of NODES) assert.equal(snap.nodeStats[id].behind, 0);
  assert.equal(c.read(KEY, { quiet: true }).verdict, 'collected');
});

test('nodeStats reports a stale replica as behind only while a newer record exists', () => {
  const c = cluster();
  const offline = replicasFor(KEY)[0];
  c.setNodeStatus(offline, 'offline');
  c.remove(KEY);
  c.setNodeStatus(offline, 'online');

  const stats = c.nodeStats(offline);
  assert.equal(stats.behind, 1, 'the rejoined copy holds the old value');
  assert.equal(stats.missing, 0);

  c.reconcile(KEY, { quiet: true });
  assert.equal(c.nodeStats(offline).behind, 0);
});
