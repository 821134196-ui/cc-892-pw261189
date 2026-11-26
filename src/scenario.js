/**
 * Guided scenario: offline node → delete → premature GC attempt → rejoin →
 * repair → safe reclamation.
 *
 * Each step runs against the live Cluster and reports what actually happened,
 * so manual interference mid-demo is surfaced instead of hidden.
 */

export const DEMO_KEY = 'inventory:7003';
export const SECOND_KEY = 'cart:8821';
export const DEMO_NODE = 'delta';

const tone = (t, text) => ({ tone: t, text });

export const SCENARIO_STEPS = [
  {
    id: 'baseline',
    title: '建立基线',
    desc: '五个节点在线，inventory:7003 有 3 个副本且内容一致。',
    run(cluster) {
      const read = cluster.read(DEMO_KEY, { quiet: true });
      const replicas = cluster.replicas(DEMO_KEY);
      const allOnline = replicas.every((id) => cluster.nodes[id].status === 'online');
      const ok = read.verdict === 'live' && allOnline;
      return {
        ...tone(
          ok ? 'good' : 'warn',
          ok
            ? `基线就绪：inventory:7003 = “${read.winner.value}”，副本 ${replicas.join('、')} 全部在线且一致（v${read.winner.version}）。`
            : `基线不符合预期（可能已被手动改动）：当前读取结果为 ${read.verdict}。可点“从头演示”重新开始。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'offline',
    title: `${DEMO_NODE} 离线`,
    desc: '断开 inventory:7003 的其中一个副本。它此后的读写都停止，副本开始落后。',
    run(cluster) {
      cluster.setNodeStatus(DEMO_NODE, 'offline');
      const replicas = cluster.replicas(DEMO_KEY);
      return {
        ...tone(
          'warn',
          `${DEMO_NODE} 已离线。它持有 inventory:7003、${SECOND_KEY} 的副本；从现在起，这两处的写入和删除都到不了它。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'delete',
    title: '删除键，并写入一个新键',
    desc: '删除落在可达的 2 个副本上；同一组副本上的新键则完全没有写到失联节点。',
    run(cluster) {
      const before = cluster.read(DEMO_KEY, { quiet: true });
      if (before.verdict === 'not-found' || before.verdict === 'collected') {
        cluster.write(DEMO_KEY, '37 件');
      }
      const del = cluster.remove(DEMO_KEY);
      const put = cluster.write(SECOND_KEY, '2 件 / 待结算');
      const missingSecond = put.skipped.includes(DEMO_NODE);
      return {
        ...tone(
          del.skipped.length ? 'warn' : 'good',
          `墓碑 v${del.version} 写入 ${del.written.length}/3 副本（${del.written.join('、') || '无'}）；${DEMO_NODE} 未收到，仍持有旧值。` +
            `同时写入 ${SECOND_KEY}：${put.written.join('、')} 收到，${missingSecond ? `${DEMO_NODE} 完全没有这条记录，形成“缺项”` : '全部副本收到'}。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'read-all',
    title: '读取全部副本',
    desc: '协调者问三个副本：两个说“已删除”，一个联系不上。读操作按可达副本的墓碑判定删除。',
    run(cluster) {
      const read = cluster.read(DEMO_KEY, { quiet: true });
      const ok = read.verdict === 'deleted' && read.unreachable.includes(DEMO_NODE);
      return {
        ...tone(
          ok ? 'good' : 'warn',
          `${ok ? '读取判定为已删除' : `当前读取判定为 ${read.verdict}`}：可达副本读到墓碑 v${read.winner?.version ?? '—'}；` +
            `${read.unreachable.join('、') || '无'} 离线未参与。注意：离线副本并没有被删除，只是问不到。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'gc-early',
    title: '提前尝试回收（未到保留期）',
    desc: '现在就跑一次回收。即使副本已确认，墓碑也要等满保留期，免得正在路上的读取还没看到删除。',
    run(cluster) {
      const before = cluster.gcStats.attempts;
      const sweep = cluster.sweep();
      const cand = sweep.blocked.find((c) => c.key === DEMO_KEY) ?? sweep.collected.find((c) => c.key === DEMO_KEY);
      const retentionBlocked = sweep.blocked.some((c) => c.key === DEMO_KEY && !c.retentionOk);
      return {
        ...tone(
          retentionBlocked ? 'good' : 'warn',
          retentionBlocked
            ? `回收被拒绝：inventory:7003 的墓碑仅存在 ${Math.round((cand?.ageMs ?? 0) / 1000)}s，未满保留期。策略门未过，墓碑原样保留。`
            : `本次回收的结果与预期不同（${cand ? cand.reason : '没有找到该墓碑'}）。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'gc-late',
    title: '时间到了，再试一次',
    desc: '把模拟时钟推进到保留期之后。年龄这一条满足了，但失联副本仍未确认 —— 回收必须继续拒绝。',
    run(cluster) {
      const need = cluster.retentionMs - (cluster.planGC().find((c) => c.key === DEMO_KEY)?.ageMs ?? 0);
      cluster.advance(Math.max(0, need) + 10000);
      const sweep = cluster.sweep();
      const blocked = sweep.blocked.find((c) => c.key === DEMO_KEY);
      const wrong = sweep.collected.some((c) => c.key === DEMO_KEY);
      return {
        ...tone(
          blocked && !wrong ? 'good' : 'crit',
          wrong
            ? `墓碑被回收了，但 ${DEMO_NODE} 仍未确认 —— 这正是要避免的错误。`
            : `时间已超过保留期。回收仍被拒绝：${blocked?.reason ?? '未找到该墓碑'}。` +
                '年龄只能说明“可以回收了”，不能说明“每个副本都收到删除了”。',
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'rejoin',
    title: `${DEMO_NODE} 归队，直读暴露旧值`,
    desc: '节点恢复在线，但副本不会自动变新。只问这个副本，得到的仍是删除前的值。',
    run(cluster) {
      cluster.setNodeStatus(DEMO_NODE, 'online');
      const pinned = cluster.readFrom(DEMO_KEY, DEMO_NODE, { quiet: true });
      const all = cluster.read(DEMO_KEY, { quiet: true });
      const stale = pinned.verdict === 'live' && pinned.behind;
      return {
        ...tone(
          stale ? 'crit' : 'warn',
          stale
            ? `直读 ${DEMO_NODE} 返回 “${pinned.rec.value}”（v${pinned.rec.version}）—— 旧值，落后于集群最新墓碑 v${all.winner?.version}。` +
                `而问全部副本仍判定为${all.verdict === 'deleted' ? '已删除' : all.verdict}。同一个键，两种答案。`
            : `${DEMO_NODE} 的直读结果与预期不同：${pinned.verdict}。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'repair',
    title: '反熵修复：分辨缺项与旧值',
    desc: '同一个修复流程要分清两种落后：有旧记录的（覆盖）和完全没有记录的（补写）。',
    run(cluster) {
      const repair = cluster.reconcile(DEMO_KEY, { quiet: true });
      const repairSecond = cluster.reconcile(SECOND_KEY, { quiet: true });
      const all = [...repair.actions, ...repairSecond.actions];
      const stale = all.find((a) => a.kind === 'stale-overwritten');
      const missing = all.find((a) => a.kind === 'missing-filled');
      const parts = [];
      if (stale) parts.push(`${stale.node}@${stale.key} 旧值覆盖：${stale.before} → ${stale.after}`);
      if (missing) parts.push(`${missing.node}@${missing.key} 缺项补写：${missing.before} → ${missing.after}`);
      return {
        ...tone(
          stale && missing ? 'good' : all.length ? 'good' : 'warn',
          all.length
            ? `${parts.join('；')}。${stale && missing ? '旧值和缺项都得到了各自的诊断，但修复动作都是写入集群最新版本。' : ''}`
            : '没有需要修复的副本（可能已被手动修复）。',
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
  {
    id: 'collect',
    title: '安全回收，再次读取',
    desc: '确认门和保留期都通过，墓碑才真正删除。此后读取依然是“已删除”，没有任何副本复活旧值。',
    run(cluster) {
      const plan = cluster.planGC().find((c) => c.key === DEMO_KEY);
      const sweep = cluster.sweep();
      const gone = sweep.collected.some((c) => c.key === DEMO_KEY);
      const read = cluster.read(DEMO_KEY, { quiet: true });
      const blocked = sweep.blocked.find((c) => c.key === DEMO_KEY);
      if (!gone) {
        return {
          ...tone(
            'warn',
            `墓碑尚未回收：${blocked?.reason ?? plan?.reason ?? '没有可回收的墓碑'}。请先确认归队副本已修复。`,
          ),
          focusKey: DEMO_KEY,
          focusNode: DEMO_NODE,
        };
      }
      return {
        ...tone(
          read.verdict === 'live' ? 'crit' : 'good',
          read.verdict === 'live'
            ? `墓碑已回收，但读取返回了旧值 “${read.winner.value}” —— 不该发生，说明有副本未被确认。`
            : `墓碑 v${plan.version} 已在全部副本确认后回收；再读 inventory:7003，判定为${read.verdict === 'collected' ? '已删除（墓碑已回收）' : read.verdict}，没有任何副本复活旧值。`,
        ),
        focusKey: DEMO_KEY,
        focusNode: DEMO_NODE,
      };
    },
  },
];

export class ScenarioRunner {
  constructor(steps = SCENARIO_STEPS) {
    this.steps = steps;
    this.reset();
  }

  reset() {
    this.index = 0;
    this.results = {};
    this.active = false;
    this.startedAt = null;
  }

  start() {
    this.reset();
    this.active = true;
    this.startedAt = true;
  }

  get current() {
    return this.active && this.index < this.steps.length ? this.steps[this.index] : null;
  }

  get complete() {
    return this.active && this.index >= this.steps.length;
  }

  runNext(cluster) {
    if (!this.active) this.active = true;
    if (this.index >= this.steps.length) return null;
    const step = this.steps[this.index];
    const result = step.run(cluster);
    this.results[step.id] = result;
    this.index += 1;
    return { step, result, index: this.index };
  }

  statusOf(stepId) {
    const i = this.steps.findIndex((s) => s.id === stepId);
    if (!this.active) return 'idle';
    if (this.results[stepId]) return 'done';
    if (i === this.index) return 'current';
    return 'pending';
  }
}
