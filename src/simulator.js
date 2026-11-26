/**
 * Cluster simulator: deterministic state machine + operations.
 *
 * Wall-clock time is never consulted; the caller advances `now` explicitly so
 * that tests and the guided demo replay identically.
 *
 * Vocabulary used throughout the UI:
 *   缺项 (missing) — the replica holds no record for the key. This is evidence
 *                    of absence, never evidence of deletion.
 *   旧值 (stale)   — the replica holds an older version than the cluster's
 *                    newest reachable record.
 *   tombstone     — a versioned delete marker. It is what stops a stale replica
 *                    from resurrecting a deleted key when it returns.
 */

import {
  NODES,
  gcCandidates,
  newest,
  replicasFor,
  sameRecord,
  summarize,
  supersedes,
} from './engine.js';

const EVENT_LIMIT = 300;

export const STATUS_LABEL = { online: '在线', offline: '离线' };

export class Cluster {
  constructor({ retentionMs = 20000, seed = true, seedData = null } = {}) {
    this.retentionMs = retentionMs;
    this.seedData = seedData;
    this.seedOnReset = seed;
    this.listeners = new Set();
    this.reset();
  }

  reset({ seed = this.seedOnReset } = {}) {
    this.now = 0;
    this.nodes = Object.fromEntries(
      NODES.map((id) => [id, { id, status: 'online', since: 0 }]),
    );
    this.keys = {};
    this.records = {};
    this.events = [];
    this.seq = 0;
    this.lastRead = null;
    this.lastRepair = null;
    this.lastSweep = null;
    this.gcStats = { attempts: 0, blocked: 0, collected: 0 };
    this.unsafeCollections = 0;
    if (seed) this.seedDefaults();
    this.#log('reset', '集群重置', '五个节点全部在线，基线数据已写入 3 副本；墓碑保留期 20s', {
      kind: 'reset',
    });
    this.#emit();
  }

  seedDefaults() {
    const baseline = this.seedData ?? [
      ['inventory:7003', '37 件'],
      ['orders:5512', '已发货'],
      ['profile:u42', '王琳 / 华东区'],
      ['catalog:7003', '蓝釉马克杯'],
      ['session:9f2c', 'token 7c1a'],
    ];
    for (const [key, value] of baseline) {
      const meta = this.ensureKey(key);
      meta.version = 1;
      for (const id of meta.replicas) {
        this.records[key][id] = { version: 1, kind: 'live', value, at: 0, origin: 'seed' };
      }
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit() {
    for (const fn of this.listeners) fn(this);
  }

  #log(kind, title, detail, extra = {}) {
    this.seq += 1;
    const ev = { seq: this.seq, t: this.now, kind, title, detail, ...extra };
    this.events.push(ev);
    if (this.events.length > EVENT_LIMIT) this.events.splice(0, this.events.length - EVENT_LIMIT);
    return ev;
  }

  ensureKey(key) {
    if (!this.keys[key]) {
      this.keys[key] = {
        key,
        version: 0,
        replicas: replicasFor(key),
        createdAt: this.now,
        collected: null,
      };
      this.records[key] = Object.fromEntries(this.keys[key].replicas.map((id) => [id, null]));
    }
    return this.keys[key];
  }

  replicas(key) {
    return this.keys[key]?.replicas ?? replicasFor(key);
  }

  #nextVersion(key) {
    const meta = this.ensureKey(key);
    meta.version += 1;
    // A new mutation makes any previous collection note obsolete.
    meta.collected = null;
    return meta.version;
  }

  setNodeStatus(id, status) {
    const node = this.nodes[id];
    if (!node || node.status === status) return false;
    node.status = status;
    node.since = this.now;
    if (status === 'offline') {
      this.#log(
        'offline',
        `${id} 离线`,
        '该节点的副本停止收发；此后的写入与删除都到不了它，副本开始落后',
        { node: id, kind: 'node' },
      );
    } else {
      this.#log(
        'online',
        `${id} 归队`,
        '节点恢复在线。归队 ≠ 追上：副本仍是离线期间的样子，需反熵修复才能一致',
        { node: id, kind: 'node' },
      );
    }
    this.#emit();
    return true;
  }

  toggleNode(id) {
    this.setNodeStatus(id, this.nodes[id].status === 'online' ? 'offline' : 'online');
  }

  #applyToReplicas(key, version, kind, value) {
    const replicaIds = this.replicas(key);
    const written = [];
    const skipped = [];
    for (const id of replicaIds) {
      if (this.nodes[id].status === 'offline') {
        skipped.push(id);
        continue;
      }
      this.records[key][id] = {
        version,
        kind,
        value: kind === 'live' ? value : null,
        at: this.now,
        origin: 'client',
      };
      written.push(id);
    }
    return { replicaIds, written, skipped };
  }

  write(key, value) {
    const k = String(key ?? '').trim();
    if (!k) throw new Error('键不能为空');
    this.ensureKey(k);
    const version = this.#nextVersion(k);
    const { written, skipped } = this.#applyToReplicas(k, version, 'live', value);
    this.#log(
      'put',
      `写入 ${k} = “${value}”`,
      skipped.length
        ? `v${version} 写入 ${written.length}/3 副本；${skipped.join('、')} 离线未收到 → 归队后是“缺项”`
        : `v${version} 写入全部 3 个副本：${written.join('、')}`,
      { key: k, version, written, skipped, kind: 'put' },
    );
    this.#emit();
    return { key: k, version, written, skipped };
  }

  remove(key) {
    const k = String(key ?? '').trim();
    if (!k) throw new Error('键不能为空');
    this.ensureKey(k);
    const version = this.#nextVersion(k);
    const { written, skipped } = this.#applyToReplicas(k, version, 'tombstone', null);
    this.#log(
      'delete',
      `删除 ${k} → 墓碑 v${version}`,
      skipped.length
        ? `墓碑 v${version} 写入 ${written.length}/3 副本；${skipped.join('、')} 离线未收到，仍保留旧值 —— 这个墓碑现在绝不能回收`
        : `墓碑 v${version} 写入全部 3 个副本：${written.join('、')}`,
      { key: k, version, written, skipped, kind: 'delete' },
    );
    this.#emit();
    return { key: k, version, written, skipped };
  }

  /**
   * Read from every replica. `null` records are "缺项", never inferred deletes.
   *
   * verdict: unavailable | not-found | live | deleted | collected
   */
  read(key, { repair = false, quiet = false } = {}) {
    const k = String(key ?? '').trim();
    if (!k) throw new Error('键不能为空');
    const meta = this.keys[k];
    const replicaIds = meta?.replicas ?? replicasFor(k);

    const responses = replicaIds.map((id) => {
      const node = this.nodes[id];
      const rec = meta ? this.records[k][id] : null;
      if (node.status === 'offline') return { node: id, status: 'offline', rec: null };
      if (!rec) return { node: id, status: 'missing', rec: null };
      return { node: id, status: rec.kind, rec };
    });

    const reachable = responses.filter((r) => r.status !== 'offline');
    const winner = newest(reachable.map((r) => r.rec));
    const collected = meta?.collected?.safe ? meta.collected : null;

    const verdict =
      reachable.length === 0 ? 'unavailable'
      : !winner ? (collected ? 'collected' : 'not-found')
      : winner.kind === 'live' ? 'live'
      : 'deleted';

    const stale = reachable.filter((r) => r.rec && !sameRecord(r.rec, winner)).map((r) => r.node);
    const missing = reachable.filter((r) => !r.rec).map((r) => r.node);
    const unreachable = responses.filter((r) => r.status === 'offline').map((r) => r.node);

    const label = {
      live: `读取成功：“${winner?.value}”（v${winner?.version}）`,
      deleted: `判定为已删除：读到墓碑 v${winner?.version}`,
      collected: `判定为已删除：墓碑 v${collected?.version} 已由全部副本确认后回收`,
      'not-found': '未找到记录：所有可达副本都无此键',
      unavailable: '读取失败：三个副本全部离线',
    }[verdict];

    if (!quiet) {
      const notes = [];
      if (stale.length) notes.push(`${stale.join('、')} 的副本版本更旧`);
      if (missing.length) notes.push(`${missing.join('、')} 缺项（无记录）`);
      if (unreachable.length) notes.push(`${unreachable.join('、')} 离线未参与`);
      this.#log(
        verdict === 'live' ? 'read-ok' : verdict === 'deleted' || verdict === 'collected' ? 'read-deleted' : 'read',
        `读取 ${k}`,
        `${label}${notes.length ? `；${notes.join('；')}` : ''}`,
        { key: k, verdict, kind: 'read' },
      );
    }

    const result = {
      mode: 'all',
      key: k,
      responses,
      winner,
      verdict,
      stale,
      missing,
      unreachable,
      collected,
      repaired: null,
    };

    if (repair) {
      result.repaired = this.reconcile(k, { quiet: true });
      if (!quiet) {
        this.#log(
          'repair',
          `读取修复 ${k}`,
          result.repaired.actions.length
            ? result.repaired.actions.map((a) => `${a.node}：${a.detail}`).join('；')
            : '可达副本已经一致，无需修复',
          { key: k, kind: 'repair' },
        );
      }
    }

    this.lastRead = result;
    this.#emit();
    return result;
  }

  /**
   * Read pinned to one replica — what a client routed to that node sees before
   * any read repair. This is how a stale value (旧值) or a missing record
   * (缺项) becomes visible as two different failure modes.
   */
  readFrom(key, nodeId, { quiet = false } = {}) {
    const k = String(key ?? '').trim();
    const node = this.nodes[nodeId];
    if (!node) throw new Error('未知节点');
    const meta = this.keys[k];
    const rec = meta ? this.records[k][nodeId] : null;
    const status = node.status === 'offline' ? 'offline' : rec ? rec.kind : 'missing';
    const collected = meta?.collected?.safe ? meta.collected : null;

    const clusterWinner = newest(
      this.replicas(k)
        .filter((id) => this.nodes[id].status === 'online')
        .map((id) => this.records[k]?.[id] ?? null),
    );

    const behind = Boolean(
      rec && clusterWinner && !sameRecord(rec, clusterWinner) && !supersedes(rec, clusterWinner),
    );

    const result = {
      mode: 'single',
      key: k,
      node: nodeId,
      rec,
      status,
      winner: clusterWinner,
      behind,
      collected,
      verdict:
        status === 'offline' ? 'unavailable'
        : status === 'missing' ? 'not-found'
        : status === 'live' ? 'live'
        : 'deleted',
      repaired: null,
    };

    if (!quiet) {
      const label = {
        offline: '副本离线，读取失败',
        missing: collected ? '该副本无记录（墓碑已回收）' : '该副本缺项：没有任何记录',
        live: `返回“${rec?.value}”（v${rec?.version}）`,
        tombstone: `返回墓碑 v${rec?.version}`,
      }[status];
      const isStaleRead = status === 'live' && behind;
      const isMissingRead = status === 'missing';
      this.#log(
        isStaleRead ? 'read-stale' : 'read',
        `直读 ${nodeId} · ${k}`,
        `${label}${
          behind
            ? ` —— 该副本落后于集群最新${clusterWinner?.kind === 'tombstone' ? `墓碑 v${clusterWinner.version}` : ` v${clusterWinner?.version}`}（旧值）`
            : isMissingRead && clusterWinner
              ? ` —— 该副本缺项，集群最新为${clusterWinner.kind === 'tombstone' ? `墓碑 v${clusterWinner.version}` : ` v${clusterWinner.version}`}`
              : ''
        }`,
        { key: k, verdict: result.verdict, kind: 'read' },
      );
    }
    this.lastRead = result;
    this.#emit();
    return result;
  }

  /**
   * Anti-entropy for one key or all keys.
   *
   * 缺项 (no record) and 旧值 (older record) are reported separately: the
   * causes differ and so does the diagnosis, even though both resolve by
   * copying the winner.
   */
  reconcile(key = null, { quiet = false } = {}) {
    const keys = key ? [String(key).trim()] : Object.keys(this.records);
    const actions = [];
    const skipped = [];
    const unchanged = [];

    for (const k of keys) {
      const meta = this.keys[k];
      if (!meta) continue;
      const reachable = meta.replicas.filter((id) => this.nodes[id].status === 'online');
      const offline = meta.replicas.filter((id) => this.nodes[id].status === 'offline');
      const winner = newest(reachable.map((id) => this.records[k][id]));
      if (!winner) continue;

      for (const id of reachable) {
        const rec = this.records[k][id];
        if (rec && sameRecord(rec, winner)) {
          unchanged.push({ key: k, node: id });
          continue;
        }
        const before = describeRecord(rec);
        this.records[k][id] = { ...winner, at: this.now, origin: 'repair' };
        actions.push({
          key: k,
          node: id,
          kind: rec ? 'stale-overwritten' : 'missing-filled',
          before,
          after: describeRecord(winner),
          detail: rec
            ? `旧值覆盖：${before} → ${describeRecord(winner)}`
            : `缺项补写：${before} → ${describeRecord(winner)}`,
        });
      }
      for (const id of offline) {
        const rec = this.records[k][id];
        if (rec && !sameRecord(rec, winner)) {
          skipped.push({ key: k, node: id, detail: describeRecord(rec) });
        }
      }
    }

    const report = { key: key ?? null, actions, skipped, unchanged, at: this.now };
    this.lastRepair = report;

    if (!quiet) {
      const title = key ? `反熵修复 ${key}` : '反熵修复（全部键）';
      const bits = [];
      bits.push(
        actions.length
          ? actions.map((a) => `${a.node}@${a.key}：${a.detail}`).join('；')
          : '可达副本已经一致',
      );
      if (skipped.length) bits.push(`离线未修：${skipped.map((s) => `${s.node}@${s.key}`).join('、')}`);
      this.#log(actions.length ? 'repair' : 'repair-noop', title, bits.join('；'), {
        key: key ?? null,
        kind: 'repair',
      });
    }
    this.#emit();
    return report;
  }

  planGC() {
    return gcCandidates({
      records: this.records,
      keys: this.keys,
      nodes: this.nodes,
      now: this.now,
      retentionMs: this.retentionMs,
    });
  }

  /**
   * Collect every tombstone that satisfies both gates: acknowledged by every
   * replica AND past retention. Blocked tombstones are logged with the exact
   * reason, which is what makes an early attempt auditable.
   */
  sweep() {
    const plan = this.planGC();
    const collected = [];
    const blocked = [];
    const seen = new Set();

    for (const cand of plan) {
      const tag = `${cand.key}@${cand.version}`;
      if (seen.has(tag)) continue;
      seen.add(tag);
      if (!cand.collectable) {
        blocked.push(cand);
        continue;
      }
      const removed = this.#collectTombstone(cand.key, cand.version, { safe: true });
      collected.push({ key: cand.key, version: cand.version, nodes: removed });
    }

    this.gcStats.attempts += 1;
    this.gcStats.blocked += blocked.length;
    this.gcStats.collected += collected.length;
    this.lastSweep = { at: this.now, collected, blocked, unsafe: false };

    if (blocked.length) {
      this.#log(
        'gc-blocked',
        `回收拒绝：${blocked.length} 个墓碑继续保留`,
        blocked.map((b) => `${b.key} v${b.version} — ${b.reason}`).join('；'),
        {
          kind: 'gc-blocked',
          blocked: blocked.map((b) => ({
            key: b.key,
            version: b.version,
            missing: b.missing,
            ageMs: b.ageMs,
          })),
        },
      );
    }
    if (collected.length) {
      this.#log(
        'gc',
        `回收 ${collected.length} 个墓碑`,
        collected.map((c) => `${c.key} v${c.version}（${c.nodes.join('、')}）`).join('；'),
        { kind: 'gc', collected },
      );
    }
    if (!blocked.length && !collected.length) {
      this.#log('gc-skip', '回收扫描完成', '当前没有待处理的墓碑', { kind: 'gc-skip' });
    }
    this.#emit();
    return this.lastSweep;
  }

  /**
   * Deliberately unsafe collector used by the 反例 button: it ignores
   * acknowledgements and collects by age alone. Isolated so `sweep`'s safety
   * rule is never weakened.
   */
  sweepUnsafe() {
    const plan = this.planGC();
    const collected = [];
    const seen = new Set();
    for (const cand of plan) {
      const tag = `${cand.key}@${cand.version}`;
      if (seen.has(tag)) continue;
      seen.add(tag);
      if (cand.ageMs < this.retentionMs) continue;
      const removed = this.#collectTombstone(cand.key, cand.version, { safe: false });
      collected.push({ key: cand.key, version: cand.version, nodes: removed });
    }
    if (collected.length) this.unsafeCollections += collected.length;
    this.lastSweep = { at: this.now, collected, blocked: [], unsafe: true };

    if (collected.length) {
      this.#log(
        'gc-unsafe',
        '反例：按时间强行回收',
        `${collected.map((c) => `${c.key} v${c.version}`).join('、')} —— 未确认的副本仍持有旧值，归队后会把它读出来`,
        { kind: 'gc-unsafe', collected },
      );
    } else {
      this.#log('gc-skip', '反例回收无动作', '没有墓碑超过保留期', { kind: 'gc-skip' });
    }
    this.#emit();
    return this.lastSweep;
  }

  #collectTombstone(key, version, { safe }) {
    const removed = [];
    for (const id of this.replicas(key)) {
      const rec = this.records[key][id];
      if (rec && rec.kind === 'tombstone' && rec.version === version) {
        this.records[key][id] = null;
        removed.push(id);
      }
    }
    // Key metadata (and with it the version counter) is kept forever so
    // versions never restart after a tombstone is gone.
    const meta = this.keys[key];
    if (meta) meta.collected = { version, at: this.now, safe, nodes: removed };
    return removed;
  }

  advance(ms) {
    this.now += Math.max(0, Number(ms) || 0);
    this.#emit();
    return this.now;
  }

  tick(ms) {
    return this.advance(ms);
  }

  nodeStats(id) {
    let replicas = 0;
    let live = 0;
    let tombstones = 0;
    let missing = 0;
    let behind = 0;
    for (const [key, meta] of Object.entries(this.keys)) {
      if (!meta.replicas.includes(id)) continue;
      replicas += 1;
      const rec = this.records[key][id];
      if (!rec) missing += 1;
      else if (rec.kind === 'tombstone') tombstones += 1;
      else live += 1;
      // "Behind" means diverging from a record that still exists. A key whose
      // tombstones were all collected has no record anywhere — that is a
      // finished deletion, not three lagging replicas.
      const top = newest(meta.replicas.map((rid) => this.records[key][rid]));
      if (top && (!rec || !sameRecord(rec, top))) behind += 1;
    }
    return { replicas, live, tombstones, missing, behind, status: this.nodes[id].status };
  }

  snapshot() {
    return {
      now: this.now,
      retentionMs: this.retentionMs,
      nodes: this.nodes,
      keys: this.keys,
      records: this.records,
      events: this.events,
      gc: this.planGC(),
      lastRead: this.lastRead,
      lastRepair: this.lastRepair,
      lastSweep: this.lastSweep,
      unsafeCollections: this.unsafeCollections,
      summary: summarize({
        records: this.records,
        keys: this.keys,
        nodes: this.nodes,
        now: this.now,
        retentionMs: this.retentionMs,
      }),
      nodeStats: Object.fromEntries(NODES.map((id) => [id, this.nodeStats(id)])),
    };
  }
}

export function describeRecord(rec) {
  if (!rec) return '缺项';
  return rec.kind === 'tombstone' ? `墓碑 v${rec.version}` : `v${rec.version} “${rec.value}”`;
}

export { NODES, replicasFor, supersedes, newest, sameRecord, summarize };
