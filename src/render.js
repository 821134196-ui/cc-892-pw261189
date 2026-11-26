/** Rendering layer. Reads a Cluster snapshot, writes DOM. */

import { el, icon, fmtClock, fmtAge, mount } from './dom.js';
import { NODES } from './simulator.js';

const TONES = {
  reset: 'mute', node: 'info', put: 'info', delete: 'warn',
  'read-ok': 'good', 'read-deleted': 'warn', 'read-stale': 'crit', read: 'info',
  repair: 'good', 'repair-noop': 'good',
  gc: 'good', 'gc-blocked': 'warn', 'gc-unsafe': 'crit', 'gc-skip': 'mute',
};

const LOG_ICON = {
  reset: 'reset', node: 'node', put: 'put', delete: 'delete',
  'read-ok': 'read-ok', 'read-deleted': 'read-deleted', 'read-stale': 'read-stale', read: 'read',
  repair: 'repair', 'repair-noop': 'repair-noop',
  gc: 'gc', 'gc-blocked': 'gc-blocked', 'gc-unsafe': 'gc-unsafe', 'gc-skip': 'gc-skip',
};

const MAX_EVENTS = 300;

/* ---------- KPI row ---------- */

export function renderKPIs(snapshot) {
  const s = snapshot.summary;
  const tiles = [
    {
      label: '在线节点',
      value: `${NODES.length - s.offlineNodes}`,
      suffix: `/ ${NODES.length}`,
      sub: s.offlineNodes ? `${NODES.filter((id) => snapshot.nodes[id].status === 'offline').join('、')} 离线` : '全部在线',
      tone: s.offlineNodes ? 'warn' : null,
    },
    {
      label: '存活键',
      value: String(s.liveKeys),
      sub: s.tombstoned ? `另有 ${s.tombstoned} 个键处于已删除状态` : '没有已删除的键',
      tone: null,
    },
    {
      label: '副本落后',
      value: String(s.replicasBehind),
      suffix: '处',
      sub: s.inconsistentKeys ? `影响 ${s.inconsistentKeys} 个键 · 需反熵修复` : '没有副本落后',
      tone: s.replicasBehind ? 'warn' : 'good',
    },
    {
      label: '待保留墓碑',
      value: String(s.pendingTombstones),
      sub: s.pendingTombstones ? '不可回收：仍有副本未确认' : '没有受阻的墓碑',
      tone: s.pendingTombstones ? 'warn' : null,
    },
    {
      label: '可回收墓碑',
      value: String(s.collectableTombstones),
      sub: s.collectableTombstones ? '已确认且过保留期' : '当前没有可回收的墓碑',
      tone: s.collectableTombstones ? 'good' : null,
    },
  ];

  const root = document.getElementById('kpis');
  mount(
    root,
    tiles.map((t) =>
      el(
        'div',
        { class: 'kpi', dataset: t.tone ? { tone: t.tone } : {} },
        el('div', { class: 'kpi-label', text: t.label }),
        el(
          'div',
          { class: 'kpi-value' },
          t.value,
          t.suffix ? el('small', { text: t.suffix }) : null,
        ),
        el('div', { class: 'kpi-sub', text: t.sub }),
      ),
    ),
  );
}

/* ---------- nodes ---------- */

export function renderNodes(snapshot, handlers) {
  const root = document.getElementById('nodes');
  const cards = NODES.map((id) => {
    const node = snapshot.nodes[id];
    const stats = snapshot.nodeStats[id];
    const offline = node.status === 'offline';
    const body = [
      el(
        'div',
        { class: 'node-top' },
        el('span', { class: 'node-name' }, el('span', { class: 'dot' }), id),
        el('span', {
          class: `pill ${offline ? 'pill-off' : 'pill-good'}`,
          text: offline ? '离线' : '在线',
        }),
      ),
      el(
        'div',
        { class: 'node-meta' },
        el('span', {}, el('strong', { text: String(stats.replicas) }), ' 个副本'),
        el('span', { text: `落后 ${stats.behind}` }),
      ),
      el(
        'div',
        { class: 'node-meta' },
        el('span', { text: `值 ${stats.live} · 墓碑 ${stats.tombstones}` }),
        el('span', { text: stats.missing ? `缺项 ${stats.missing}` : '无缺项' }),
      ),
      el('button', {
        class: `btn btn-sm node-toggle ${offline ? '' : 'btn-ghost'}`,
        type: 'button',
        text: offline ? '让节点归队' : '断开节点',
        aria: { pressed: offline },
        dataset: { node: id, action: 'toggle' },
        onclick: () => handlers.onToggleNode(id),
      }),
    ];
    return el(
      'div',
      {
        class: 'node',
        dataset: { status: node.status, node: id },
        'aria-label': `${id}，${offline ? '离线' : '在线'}，${stats.replicas} 个副本`,
      },
      body,
    );
  });
  mount(root, cards);
}

/* ---------- matrix ---------- */

export function renderMatrix(snapshot, handlers, { selectedKey, pinnedNode }) {
  const head = document.getElementById('matrix-head');
  mount(
    head,
    el('th', { text: '键 / 版本' }),
    NODES.map((id) => {
      const off = snapshot.nodes[id].status === 'offline';
      return el(
        'th',
        { class: 'node-col', dataset: off ? { off: 'true' } : {} },
        el('span', { text: id }),
        off ? el('span', { class: 'pill pill-off', style: { marginLeft: '5px' }, text: '离线' }) : null,
      );
    }),
  );

  const keys = Object.keys(snapshot.keys).sort((a, b) => {
    if (a === selectedKey) return -1;
    if (b === selectedKey) return 1;
    return a.localeCompare(b);
  });

  const body = document.getElementById('matrix-body');
  if (!keys.length) {
    mount(body, el('tr', {}, el('td', { colspan: NODES.length + 1 }, el('div', { class: 'empty-note', text: '还没有键。在上方输入一个键并写入。' }))));
    return;
  }

  mount(
    body,
    keys.map((key) => {
      const meta = snapshot.keys[key];
      const recs = snapshot.records[key] ?? {};
      const isSelected = key === selectedKey;
      const row = el('tr', {
        dataset: isSelected ? { selected: 'true' } : {},
        style: isSelected ? { background: 'var(--blue-wash)' } : {},
      });
      row.append(
        el(
          'td',
          { class: 'key-cell' },
          key,
          el('small', {
            text:
              meta.collected?.safe && !NODES.some((id) => meta.replicas.includes(id) && recs[id])
                ? `已回收 · 墓碑 v${meta.collected.version}`
                : `最新版本 v${meta.version}`,
          }),
        ),
      );
      for (const id of NODES) {
        const isReplica = meta.replicas.includes(id);
        const nodeOffline = snapshot.nodes[id].status === 'offline';
        if (!isReplica) {
          row.append(el('td', { class: 'node-cell' }, el('span', { class: 'cell-record missing', style: { border: 'none', color: 'var(--line-strong)' }, text: '·' })));
          continue;
        }
        const rec = recs[id];
        if (nodeOffline) {
          row.append(
            el(
              'td',
              { class: 'node-cell' },
              el('span', { class: 'cell-record offline', title: '离线，读不到' },
                rec ? `v${rec.version}` : '离线',
                rec ? el('span', { class: 'cv', text: rec.kind === 'tombstone' ? '墓碑' : rec.value }) : null),
            ),
          );
          continue;
        }
        if (!rec) {
          const collected = meta.collected?.safe;
          row.append(
            el(
              'td',
              { class: 'node-cell' },
              el('span', {
                class: `cell-record ${collected ? 'collected' : 'missing'}`,
                title: collected
                  ? `墓碑 v${meta.collected.version} 已在全部副本确认后回收`
                  : '缺项：该副本没有此键的记录',
              }, collected ? `已回收 v${meta.collected.version}` : '缺项'),
            ),
          );
          continue;
        }
        row.append(
          el(
            'td',
            { class: 'node-cell' },
            el(
              'span',
              {
                class: `cell-record ${rec.kind === 'tombstone' ? 'tombstone' : 'live'}`,
                title: rec.kind === 'tombstone' ? '墓碑：删除标记' : `值：${rec.value}`,
              },
              `v${rec.version}`,
              el('span', { class: 'cv', text: rec.kind === 'tombstone' ? '墓碑' : rec.value }),
            ),
          ),
        );
      }
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', `选中键 ${key}`);
      row.style.cursor = 'pointer';
      row.addEventListener('click', () => handlers.onSelectKey(key));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handlers.onSelectKey(key);
        }
      });
      return row;
    }),
  );
}

/* ---------- readout ---------- */

export function renderReadout(read, { key } = {}) {
  const root = document.getElementById('readout');
  if (!read) {
    mount(
      root,
      el('div', { class: 'note', style: { marginTop: '12px' } },
        el('span', { 'aria-hidden': 'true' }, 'ⓘ'),
        el('span', { text: '读取结果会显示在这里。先选一个键，再点“读全部副本”或“直读所选副本”。' }),
      ),
    );
    return;
  }

  const isSingle = read.mode === 'single';
  const verdictText = {
    live: '读取成功',
    deleted: '已删除',
    collected: '已删除（墓碑已回收）',
    'not-found': '未找到',
    unavailable: '不可用',
    tombstone: '已删除',
  }[read.verdict] ?? read.verdict;

  const responses = isSingle
    ? [{
        node: read.node,
        status: read.status,
        rec: read.rec,
      }]
    : read.responses;

  const rows = responses.map((r) => {
    const offline = r.status === 'offline';
    const isMissing = r.status === 'missing';
    const collectedNoRec = isMissing && read.collected;
    const label =
      offline ? '离线 · 未参与'
      : collectedNoRec ? '无记录（墓碑已回收）'
      : isMissing ? '缺项 · 无记录'
      : r.rec.kind === 'tombstone' ? `墓碑 v${r.rec.version}`
      : `“${r.rec.value}” · v${r.rec.version}`;
    const flags = [];
    if (r.rec && read.winner && r.rec.version < read.winner.version) flags.push('旧值');
    if (isMissing && !collectedNoRec) flags.push('缺项');
    return el(
      'div',
      { class: `resp ${offline ? 'unreachable' : ''}` },
      el('span', { class: 'rnode', text: r.node }),
      el('span', { class: 'rval', text: label }),
      flags.length
        ? el('span', { class: 'rflag pill ' + (flags.includes('旧值') ? 'pill-warn' : 'pill-miss'), text: flags.join(' · ') })
        : collectedNoRec
          ? el('span', { class: 'rflag pill pill-miss', text: '已回收' })
          : offline
            ? el('span', { class: 'rflag pill pill-off', text: '离线' })
            : null,
    );
  });

  const explain = explainVerdict(read);

  mount(
    root,
    el(
      'div',
      { class: 'readout' },
      el(
        'div',
        { class: 'readout-head' },
        icon(isSingle ? 'read' : 'read'),
        el('span', { text: isSingle ? `直读 ${read.node} 的副本` : '全部副本响应' }),
        el('span', { class: 'why', text: `${key} · ${isSingle ? '单副本视图' : '协调者视图'}` }),
      ),
      el(
        'div',
        { class: 'readout-body' },
        el(
          'div',
          { class: `verdict ${read.verdict === 'not-found' ? 'not-found' : read.verdict}` },
          el('span', { class: 'v-icon' }, icon(read.verdict === 'live' ? 'read-ok' : read.verdict === 'unavailable' ? 'alert' : 'read-deleted', 16)),
          el('div', {}, el('strong', { text: verdictText }), ' ', explain),
        ),
        el('div', { class: 'resp-list' }, rows),
      ),
    ),
  );
}

function explainVerdict(read) {
  if (read.mode === 'single') {
    if (read.verdict === 'live' && read.behind) {
      return `该副本返回旧值。集群最新是${read.winner?.kind === 'tombstone' ? `墓碑 v${read.winner.version}` : `v${read.winner?.version}`}，直读不回退、也不自动修复。`;
    }
    if (read.verdict === 'not-found') {
      return read.collected
        ? '该副本无记录：这个键的墓碑已被全部副本确认后回收，所以删除状态保留在键元数据里。'
        : '该副本没有任何记录。这是“缺项”，不是“已删除”：删除必须有墓碑作为证据。';
    }    if (read.verdict === 'live') return '该副本返回的版本与集群最新一致。';
    if (read.verdict === 'deleted') return '该副本持有墓碑，键在此副本上处于删除状态。';
    if (read.verdict === 'unavailable') return '节点离线，直读失败。';
    return '';
  }
  switch (read.verdict) {
    case 'live':
      return `读到的最新版本为 v${read.winner?.version}。${read.stale.length ? `另有 ${read.stale.join('、')} 的副本版本更旧，可用“读取修复”补齐。` : ''}`;
    case 'deleted':
      return `最新记录是墓碑 v${read.winner?.version}，因此判定为已删除。${read.stale.length ? `${read.stale.join('、')} 仍持有旧值，但墓碑版本更高，读取不会回退。` : '所有参与副本都看到了墓碑。'}`;
    case 'collected':
      return `墓碑 v${read.collected?.version} 已在全部副本确认后回收；键已删除的事实记录在键元数据中，所以“无记录”不等于“从未存在”。`;
    case 'not-found':
      return '所有可达副本都返回“无记录”。没有墓碑，也没有值 —— 这是查无此键，不是删除。';
    case 'unavailable':
      return '三个副本全部离线，没有可达副本可以提供答案。';
    default:
      return '';
  }
}

/* ---------- GC panel ---------- */

export function renderGC(snapshot) {
  const root = document.getElementById('gc-list');
  const gc = snapshot.gc;
  if (!gc.length) {
    mount(
      root,
      el('div', { class: 'empty-note', text: '当前没有墓碑。删除一个键会产生带版本的墓碑，并出现在这里。' }),
    );
    return;
  }

  mount(
    root,
    gc.map((g) => {
      const state = g.collectable ? 'ready' : 'blocked';
      const offlineMissing = g.missing.filter((id) => snapshot.nodes[id].status === 'offline');
      const bars = g.replicaIds.map((id) => {
        const ok = g.holders.includes(id);
        return el('span', {
          class: 'gc-bar',
          dataset: { ok: String(ok) },
          title: `${id}：${ok ? '已确认此版本' : '未确认'}`,
        });
      });
      return el(
        'div',
        { class: 'gc-item', dataset: { state } },
        el(
          'div',
          { class: 'gc-top' },
          el('span', { class: 'gc-key', text: g.key }),
          el('span', { class: 'pill pill-tomb', text: `墓碑 v${g.version}` }),
          el('span', { class: g.collectable ? 'pill pill-good' : 'pill pill-warn', text: g.collectable ? '可回收' : '保留' }),
          el('span', { class: 'gc-age', text: `年龄 ${fmtAge(g.ageMs)}` }),
        ),
        el('div', { class: 'gc-bars', 'aria-hidden': 'true' }, bars),
        el(
          'div',
          { class: 'gc-gate' },
          el('span', {}, '副本确认 ', el('b', { class: g.acked ? 'yes' : 'no', text: g.acked ? '✓ 全部 3/3' : `✗ ${g.holders.length}/3` })),
          el('span', {}, '保留期 ', el('b', { class: g.retentionOk ? 'yes' : 'no', text: g.retentionOk ? '✓ 已满' : `✗ 差 ${fmtAge(Math.max(0, snapshot.retentionMs - g.ageMs))}` })),
        ),
        el('div', { class: 'gc-reason', text: g.reason }),
      );
    }),
  );
}

/* ---------- scenario ---------- */

export function renderScenario(snapshot, runner) {
  const root = document.getElementById('scenario-steps');
  const progress = document.getElementById('scenario-progress');
  const next = document.getElementById('btn-scenario-next');

  const complete = runner.active && runner.index >= runner.steps.length;
  progress.textContent = runner.active
    ? complete
      ? '演示完成 · 可“从头演示”再来一遍'
      : `第 ${Math.min(runner.index + 1, runner.steps.length)} / ${runner.steps.length} 步`
    : `共 ${runner.steps.length} 步 · 点“开始场景演示”逐步推进`;
  next.disabled = complete;
  next.textContent = runner.active ? (complete ? '已完成' : '下一步') : '开始场景演示';

  mount(
    root,
    runner.steps.map((step, i) => {
      const state = runner.statusOf(step.id);
      const result = runner.results[step.id];
      return el(
        'div',
        { class: 'step', dataset: { state: state === 'current' ? 'current' : state === 'done' ? 'done' : 'pending' } },
        el('div', { class: 'step-num', text: state === 'done' ? '✓' : String(i + 1) }),
        el(
          'div',
          { class: 'step-main' },
          el('div', { class: 'step-title', text: step.title }),
          el('div', { class: 'step-desc', text: step.desc }),
          result
            ? el('div', { class: `step-result tone-${result.tone}`, text: result.text })
            : null,
        ),
      );
    }),
  );
}

/* ---------- log ---------- */

const logState = { lastSeq: 0 };

export function renderLog(snapshot) {
  const root = document.getElementById('log');
  const events = snapshot.events;

  if (!events.length) {
    mount(root, el('div', { class: 'empty-note', text: '暂无操作记录。' }));
    logState.lastSeq = 0;
    return;
  }

  if (events.length < logState.lastSeq) logState.lastSeq = 0; // reset happened

  const newestSeq = events[events.length - 1].seq;
  const fresh = events.filter((e) => e.seq > logState.lastSeq);
  logState.lastSeq = newestSeq;

  const ordered = [...events].reverse();
  const items = ordered.map((ev) => {
    const toneName = TONES[ev.kind] ?? 'mute';
    const iconName = LOG_ICON[ev.kind] ?? 'node';
    return el(
      'div',
      { class: 'log-item', dataset: { tone: toneName, kind: ev.kind } },
      el('span', { class: 'log-time', text: fmtClock(ev.t) }),
      el('span', { class: 'log-icon' }, icon(iconName, 14)),
      el(
        'div',
        {},
        el('div', { class: 'log-title', text: ev.title }),
        ev.detail ? el('div', { class: 'log-detail', text: ev.detail }) : null,
      ),
    );
  });

  mount(root, items);
  root.scrollTop = 0;

  const clear = document.getElementById('btn-clear-log');
  if (clear) clear.disabled = false;
}

export function resetLogState() {
  logState.lastSeq = 0;
}

/* ---------- selects + datalist ---------- */

export function renderKeyOptions(snapshot, selectedKey) {
  const select = document.getElementById('read-key');
  const keys = Object.keys(snapshot.keys);
  const current = select.value;
  mount(select, keys.map((k) => el('option', { value: k, text: k })));
  const target = selectedKey ?? (keys.includes(current) ? current : keys[0]);
  if (target) select.value = target;

  const datalist = document.getElementById('known-keys');
  mount(datalist, keys.map((k) => el('option', { value: k })));
}

export function renderNodeOptions(selected) {
  const select = document.getElementById('read-node');
  const current = select.value;
  mount(select, NODES.map((id) => el('option', { value: id, text: id })));
  select.value = selected ?? (NODES.includes(current) ? current : NODES[0]);
}

/* ---------- toasts ---------- */

export function toast(title, body, tone = '') {
  const area = document.getElementById('toasts');
  // Keep the most recent two only: a presenter clicking "下一步" quickly
  // shouldn't bury the console under nine stacked toasts.
  while (area.children.length >= 2) area.firstElementChild.remove();
  const node = el(
    'div',
    { class: `toast ${tone}`, role: 'status' },
    el('div', { class: 't-title', text: title }),
    body ? el('div', { class: 't-body', text: body }) : null,
  );
  area.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity 220ms ease';
    setTimeout(() => node.remove(), 240);
  }, tone === 'crit' ? 6500 : 4200);
}
