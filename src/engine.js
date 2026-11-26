/**
 * KV replication + tombstone simulator — pure engine helpers.
 *
 * Model
 * -----
 * Five storage nodes sit on a fixed ring. Every key is placed on three
 * consecutive replicas (`replicasFor`). A mutation becomes a versioned record:
 *
 *   { version, kind: 'live' | 'tombstone', value, at, origin }
 *
 * A node holds at most one record per key. Higher version wins; on a tie the
 * tombstone wins, so a delete that raced a put can never be undone by ordering
 * luck. `null` means "this replica has no record at all" — it is *not* evidence
 * of deletion and must never be read as one.
 *
 * Tombstone safety
 * ----------------
 * Reclamation has two independent gates:
 *   1. safety   — every replica of the key holds a record at or above the
 *                 delete's version (the delete reached everyone);
 *   2. policy   — the tombstone is older than the retention window.
 * Age is deliberately absent from `tombstoneCollectable`. It can never
 * substitute for acknowledgement: doing so would drop the only record that
 * tells a returning replica "this key was deleted", resurrecting it.
 */

export const NODES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

export const REPLICATION_FACTOR = 3;

/** Stable 32-bit FNV-1a. Placement is deterministic across reloads. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const SLOT = Math.floor(0x100000000 / NODES.length);

/** Ordered replica set for a key: its hash bucket plus the next two nodes. */
export function replicasFor(key) {
  const bucket = Math.floor(fnv1a(`key:${key}`) / SLOT) % NODES.length;
  return Array.from({ length: REPLICATION_FACTOR }, (_, i) => NODES[(bucket + i) % NODES.length]);
}

/** Strict version ordering, tombstone-wins on ties. */
export function supersedes(a, b) {
  if (!a) return false;
  if (!b) return true;
  if (a.version !== b.version) return a.version > b.version;
  return a.kind === 'tombstone' && b.kind !== 'tombstone';
}

/** Newest record in a set; `null` entries are ignored, never treated as deletes. */
export function newest(records) {
  let best = null;
  for (const r of records) {
    if (r && supersedes(r, best)) best = r;
  }
  return best;
}

export function sameRecord(a, b) {
  if (!a || !b) return a === b;
  return a.version === b.version && a.kind === b.kind && a.value === b.value;
}

/**
 * Safety predicate for a tombstone, with no clock input.
 *
 * `recordsByNode` maps every replica id to its current record (or null).
 */
export function tombstoneCollectable(tombstone, replicaIds, recordsByNode) {
  if (!tombstone || tombstone.kind !== 'tombstone') return false;
  return replicaIds.every((id) => {
    const rec = recordsByNode[id];
    return Boolean(rec) && rec.version >= tombstone.version;
  });
}

/**
 * Every tombstone group in the cluster, with the evidence behind its status.
 * One row per (key, delete version).
 */
export function gcCandidates(state) {
  const out = [];
  const seen = new Set();
  for (const key of Object.keys(state.records)) {
    const replicaIds = state.keys[key]?.replicas ?? replicasFor(key);
    const row = state.records[key];
    for (const id of replicaIds) {
      const rec = row[id];
      if (!rec || rec.kind !== 'tombstone') continue;
      const tag = `${key}@${rec.version}`;
      if (seen.has(tag)) continue;
      seen.add(tag);

      const holders = replicaIds.filter((r) => {
        const other = row[r];
        return Boolean(other) && other.version >= rec.version;
      });
      const missing = replicaIds.filter((r) => !holders.includes(r));
      const missingOffline = missing.filter((r) => state.nodes[r].status === 'offline');
      const acked = missing.length === 0;
      // Age is measured from the oldest copy of this delete version, so a
      // repair that copies the tombstone cannot reset the retention clock.
      const oldest = Math.min(...replicaIds.map((r) => row[r]).filter((r) => r?.kind === 'tombstone' && r.version === rec.version).map((r) => r.at));
      const ageMs = Math.max(0, state.now - oldest);
      const retentionOk = ageMs >= state.retentionMs;

      out.push({
        key,
        node: id,
        version: rec.version,
        replicaIds,
        holders,
        missing,
        missingOffline,
        acked,
        ageMs,
        retentionOk,
        collectable: acked && retentionOk,
        reason: describeGc(missing, missingOffline, ageMs, state.retentionMs),
      });
    }
  }
  return out;
}

function describeGc(missing, missingOffline, ageMs, retentionMs) {
  const ageSec = (ageMs / 1000).toFixed(0);
  const leftSec = Math.max(0, ((retentionMs - ageMs) / 1000)).toFixed(0);
  if (missing.length === 0) {
    return ageMs >= retentionMs
      ? '全部副本已确认，且已过保留期 → 可回收'
      : `全部副本已确认，但仅 ${ageSec}s，未满保留期 ${(retentionMs / 1000).toFixed(0)}s（还差 ${leftSec}s）`;
  }
  const offline = missingOffline.length ? `（${missingOffline.join('、')} 离线）` : '';
  const tail = ageMs >= retentionMs
    ? `已过保留期 ${ageSec}s，但时间不能替代副本确认`
    : `且未满保留期`;
  return `尚未同步到 ${missing.join('、')}${offline}，${tail}`;
}

/** KPI values. Everything is derived; no counters that can drift. */
export function summarize(state) {
  const keys = Object.keys(state.records);
  let liveKeys = 0;
  let tombstoned = 0;
  let divergent = 0;
  let unreachableReplicas = 0;
  let replicasBehind = 0;
  let inconsistentKeys = 0;

  for (const key of keys) {
    const replicaIds = state.keys[key]?.replicas ?? replicasFor(key);
    const row = state.records[key];
    const recs = replicaIds.map((id) => row[id]);
    const reachable = replicaIds.filter((id) => state.nodes[id].status === 'online');
    const top = newest(reachable.map((id) => row[id]));
    const collected = state.keys[key]?.collected;
    if (top?.kind === 'tombstone') tombstoned += 1;
    else if (top) liveKeys += 1;
    // A collected key is still deleted; without this it would silently vanish
    // from both counts once its last tombstone copy was removed.
    else if (collected?.safe) tombstoned += 1;

    const present = recs.filter(Boolean);
    const signatures = new Set(present.map((r) => `${r.version}:${r.kind}`));
    // A key with no records anywhere has been fully collected (or was never
    // written) — that is consistent, not divergent. One or two absent copies
    // while others exist is divergence.
    if (present.length > 0 && (signatures.size > 1 || present.length < replicaIds.length)) {
      divergent += 1;
    }

    if (top) {
      let behind = 0;
      for (const id of replicaIds) {
        const rec = row[id];
        if (!rec || !sameRecord(rec, top)) behind += 1;
      }
      if (behind > 0) {
        inconsistentKeys += 1;
        replicasBehind += behind;
      }
    }
    unreachableReplicas += replicaIds.length - reachable.length;
  }

  const gc = gcCandidates(state);
  return {
    keys: keys.length,
    liveKeys,
    tombstoned,
    divergent,
    inconsistentKeys,
    replicasBehind,
    unreachableReplicas,
    tombstonesHeld: gc.length,
    pendingTombstones: gc.filter((g) => !g.collectable).length,
    collectableTombstones: gc.filter((g) => g.collectable).length,
    offlineNodes: NODES.filter((id) => state.nodes[id].status === 'offline').length,
  };
}
