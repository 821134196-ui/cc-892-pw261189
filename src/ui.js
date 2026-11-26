/** Controller: wires the Cluster, the scenario runner and the DOM. */

import { Cluster, NODES } from './simulator.js';
import { ScenarioRunner, DEMO_KEY, DEMO_NODE, SECOND_KEY } from './scenario.js';
import {
  renderKPIs,
  renderNodes,
  renderMatrix,
  renderReadout,
  renderGC,
  renderScenario,
  renderLog,
  renderKeyOptions,
  renderNodeOptions,
  resetLogState,
  toast,
} from './render.js';
import { fmtClock } from './dom.js';

const SPEEDS = { 0: 0, 1: 250, 4: 62.5 };

const state = {
  speed: 1,
  paused: false,
  selectedKey: DEMO_KEY,
  pinnedNode: DEMO_NODE,
  read: null,
  ticker: null,
  toastKey: null,
};

const cluster = new Cluster({ retentionMs: 20000 });
const runner = new ScenarioRunner();

/* ---------- render loop ---------- */

function render() {
  const snap = cluster.snapshot();
  renderKPIs(snap);
  renderNodes(snap, handlers);
  renderMatrix(snap, handlers, { selectedKey: state.selectedKey, pinnedNode: state.pinnedNode });
  renderGC(snap);
  renderScenario(snap, runner);
  renderLog(snap);
  renderKeyOptions(snap, state.selectedKey);
  renderNodeOptions(state.pinnedNode);
  renderReadout(currentRead(snap), { key: state.selectedKey, pinnedNode: state.pinnedNode });
  renderClock(snap);
  renderSpeedButtons();
}

/** Show the last read only if it still belongs to the selected key. */
function currentRead(snap) {
  if (!snap.lastRead) return null;
  if (snap.lastRead.key !== state.selectedKey) return null;
  if (snap.lastRead.mode === 'single' && snap.lastRead.node !== state.pinnedNode) return null;
  return snap.lastRead;
}

function renderClock(snap) {
  const value = document.getElementById('clock-value');
  value.textContent = fmtClock(snap.now);
  const clock = document.getElementById('clock');
  clock.classList.toggle('paused', state.speed === 0 || state.paused);
  clock.title = state.speed === 0 ? '静止：仅手动推进' : state.paused ? '已暂停' : '每 250ms 走 1 秒模拟时间';
}

function renderSpeedButtons() {
  for (const btn of document.querySelectorAll('[data-speed]')) {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.speed) === state.speed));
  }
  const pause = document.getElementById('btn-pause');
  pause.textContent = state.paused ? '继续' : '暂停';
  pause.setAttribute('aria-pressed', String(state.paused));
}

/* ---------- clock ---------- */

function startTicker() {
  stopTicker();
  if (state.speed === 0 || state.paused) return;
  const interval = SPEEDS[state.speed];
  state.ticker = setInterval(() => {
    cluster.tick(1000);
    renderTimeDependent();
  }, interval);
}

/** A clock tick only changes time-derived views. Re-rendering the whole page
 *  once a second would steal keyboard focus from the matrix and log. */
function renderTimeDependent() {
  const snap = cluster.snapshot();
  renderClock(snap);
  renderKPIs(snap);
  renderGC(snap);
  renderScenario(snap, runner);
}

function stopTicker() {
  if (state.ticker) clearInterval(state.ticker);
  state.ticker = null;
}

/* ---------- handlers ---------- */

const handlers = {
  onToggleNode(id) {
    const before = cluster.nodes[id].status;
    cluster.setNodeStatus(id, before === 'online' ? 'offline' : 'online');
    if (before === 'online') {
      toast(`${id} 已离线`, '它的副本停止收发，开始落后。回去时用“让节点归队”恢复，但归队不会自动补齐数据。', 'warn');
    } else {
      const behind = cluster.nodeStats(id).behind;
      toast(`${id} 已归队`, behind ? `副本仍落后 ${behind} 处，需要反熵修复。` : '副本没有落后。', behind ? 'warn' : '');
    }
    render();
  },

  onSelectKey(key) {
    state.selectedKey = key;
    document.getElementById('read-key').value = key;
    const input = document.getElementById('ops-key');
    if (input) input.value = key;
    const current = cluster.read(key, { quiet: true });
    if (current.winner?.kind === 'live') {
      const valueInput = document.getElementById('ops-value');
      if (valueInput) valueInput.value = current.winner.value;
    }
    render();
  },
};

/* ---------- operations ---------- */

function opsKey() {
  const input = document.getElementById('ops-key');
  return input.value.trim();
}

function requireKey() {
  const key = opsKey();
  if (!key) {
    toast('需要键名', '先输入一个键，例如 inventory:7003。', 'warn');
    return null;
  }
  state.selectedKey = key;
  return key;
}

function doPut() {
  const key = requireKey();
  if (!key) return;
  const valueInput = document.getElementById('ops-value');
  const value = valueInput.value.trim();
  if (!value) {
    toast('需要值', '写入需要非空的值。', 'warn');
    return;
  }
  const result = cluster.write(key, value);
  const offline = result.skipped;
  if (offline.length) {
    toast(`写入 v${result.version} 落到 ${result.written.length}/3 副本`, `${offline.join('、')} 离线未收到，归队后是“缺项”。`, 'warn');
  }
  render();
}

/** Ask in-page instead of window.confirm: blocking dialogs freeze the whole
 *  demo and can't be styled or read by the rest of the page. */
function askConfirm(text, onYes) {
  const bar = document.getElementById('confirm-bar');
  const label = document.getElementById('confirm-text');
  const yes = document.getElementById('confirm-yes');
  const no = document.getElementById('confirm-no');
  label.textContent = text;
  bar.hidden = false;

  const close = () => {
    bar.hidden = true;
    yes.removeEventListener('click', accept);
    no.removeEventListener('click', close);
  };
  const accept = () => {
    close();
    onYes();
  };
  yes.addEventListener('click', accept);
  no.addEventListener('click', close);
  yes.focus();
}

function doDelete() {
  const key = requireKey();
  if (!key) return;
  const before = cluster.read(key, { quiet: true });
  const hasVisibleValue = before.verdict === 'live' || before.verdict === 'deleted';
  if (!hasVisibleValue) {
    askConfirm(
      `${key} 当前没有可见的存活值（${before.verdict === 'collected' ? '墓碑已回收' : '查无此键'}）。仍要写入一个新墓碑吗？`,
      () => performDelete(key),
    );
    return;
  }
  performDelete(key);
}

function performDelete(key) {
  const result = cluster.remove(key);
  if (result.skipped.length) {
    toast(
      `墓碑 v${result.version} 只到 ${result.written.length}/3 副本`,
      `${result.skipped.join('、')} 未收到删除，仍持有旧值。这个墓碑会一直被扣住，直到它们确认。`,
      'crit',
    );
  } else {
    toast('删除已提交', `墓碑 v${result.version} 写入了全部副本。`, '');
  }
  render();
}

function doReadAll() {
  const key = requireKey();
  if (!key) return;
  state.read = cluster.read(key);
  render();
}

function doReadOne() {
  const key = requireKey();
  if (!key) return;
  const node = document.getElementById('read-node').value;
  state.pinnedNode = node;
  state.read = cluster.readFrom(key, node);
  render();
}

function doRepairKey() {
  const key = requireKey();
  if (!key) return;
  const report = cluster.reconcile(key);
  if (report.actions.length) {
    toast('反熵修复完成', report.actions.map((a) => `${a.node}：${a.detail}`).join('；'), '');
  } else {
    toast('无需修复', '可达副本已经一致。', '');
  }
  render();
}

function doRepairAll() {
  const report = cluster.reconcile(null);
  const offline = report.skipped.length;
  if (report.actions.length) {
    toast(
      `反熵修复完成：${report.actions.length} 处`,
      report.actions.slice(0, 4).map((a) => `${a.node}@${a.key}：${a.detail}`).join('；') + (report.actions.length > 4 ? '…' : ''),
      '',
    );
  } else {
    toast('无需修复', offline ? `可达副本已经一致；${offline} 处因离线跳过。` : '可达副本已经一致。', '');
  }
  render();
}

function doSweep() {
  const before = cluster.planGC();
  const result = cluster.sweep();
  if (result.collected.length) {
    toast(
      `已回收 ${result.collected.length} 个墓碑`,
      result.collected.map((c) => `${c.key} v${c.version}`).join('、'),
      '',
    );
  } else if (result.blocked.length) {
    toast(
      '回收被拒绝',
      result.blocked.map((b) => `${b.key} v${b.version}：${b.reason}`).join('；'),
      'warn',
    );
  } else {
    toast('没有需要处理的墓碑', '当前集群没有墓碑。', '');
  }
  render();
}

function doSweepUnsafe() {
  const plan = cluster.planGC().filter((g) => g.ageMs >= cluster.retentionMs);
  const bad = plan.filter((g) => !g.acked);
  if (!plan.length) {
    toast('没有超过保留期的墓碑', '反例回收只按时间，这里没有可回收的对象。', '');
    return;
  }
  if (bad.length) {
    askConfirm(
      `反例操作：${bad.map((b) => `${b.key} v${b.version}`).join('、')} 仍有副本未确认。按时间强行回收后，那些副本归队时会复活已删除的值。仍要继续吗？`,
      () => performUnsafeSweep(bad.length),
    );
    return;
  }
  performUnsafeSweep(0);
}

function performUnsafeSweep(unackedCount) {
  const result = cluster.sweepUnsafe();
  toast(
    `反例：已按时间回收 ${result.collected.length} 个墓碑`,
    unackedCount ? '注意：这些墓碑有副本未确认，归队后可能读到旧值。' : '所有被回收的墓碑恰好都已确认。',
    unackedCount ? 'crit' : '',
  );
  render();
}

function doScenarioReset({ announce = false } = {}) {
  cluster.reset();
  runner.reset();
  state.read = null;
  state.speed = 0;
  state.paused = false;
  state.selectedKey = DEMO_KEY;
  state.pinnedNode = DEMO_NODE;
  document.getElementById('read-key').value = DEMO_KEY;
  document.getElementById('read-node').value = DEMO_NODE;
  const opsKeyInput = document.getElementById('ops-key');
  if (opsKeyInput) opsKeyInput.value = DEMO_KEY;
  const valueInput = document.getElementById('ops-value');
  if (valueInput) valueInput.value = '37 件';
  startTicker();
  resetLogState();
  if (announce) toast('已回到基线', '模拟时钟切到“静止”；点“开始场景演示”逐步推进。', '');
}

/** Topbar button: always start a fresh scenario from the baseline. */
function doScenarioStart() {
  doScenarioReset();
  runner.start();
  const step = runner.runNext(cluster);
  if (step) {
    state.pinnedNode = step.result.focusNode ?? state.pinnedNode;
    if (step.result.focusKey) state.selectedKey = step.result.focusKey;
    toast(`第 1 步 · ${step.step.title}`, step.result.text, '');
  }
  render();
}

function doNextScenario() {
  if (!runner.active) {
    // Start from a known baseline and freeze the clock: the scenario steps
    // advance simulated time explicitly, so "premature GC" is always
    // premature no matter how slowly the presenter clicks.
    doScenarioReset();
    runner.start();
    toast('场景已从基线开始', '模拟时钟已切到“静止”；第 6 步会自己把时间推进到保留期之后。', '');
  }
  const step = runner.runNext(cluster);
  if (!step) {
    toast('演示已完成', '点“从头演示”可以从基线再走一遍。', '');
    render();
    return;
  }
  if (step.result.focusNode) state.pinnedNode = step.result.focusNode;
  if (step.result.focusKey) state.selectedKey = step.result.focusKey;
  document.getElementById('read-node').value = state.pinnedNode;
  document.getElementById('read-key').value = state.selectedKey;
  const opsKeyInput = document.getElementById('ops-key');
  if (opsKeyInput) opsKeyInput.value = state.selectedKey;

  // Follow the scenario's implied view: the delete/reclaim steps read the
  // whole replica set, the rejoin step is pinned to the returning node.
  if (step.step.id === 'read-all' || step.step.id === 'collect') {
    state.read = cluster.read(state.selectedKey, { quiet: true });
  } else if (step.step.id === 'rejoin') {
    state.read = cluster.readFrom(state.selectedKey, state.pinnedNode, { quiet: true });
  }

  toast(`第 ${step.index} 步 · ${step.step.title}`, step.result.text, step.result.tone === 'crit' ? 'crit' : step.result.tone === 'warn' ? 'warn' : '');
  render();
}

function doScenarioRestart() {
  doScenarioReset({ announce: true });
  render();
}

function doReset() {
  cluster.reset();
  runner.reset();
  state.read = null;
  state.selectedKey = DEMO_KEY;
  state.pinnedNode = DEMO_NODE;
  resetLogState();
  const opsKeyInput = document.getElementById('ops-key');
  if (opsKeyInput) opsKeyInput.value = DEMO_KEY;
  const valueInput = document.getElementById('ops-value');
  if (valueInput) valueInput.value = '37 件';
  document.getElementById('read-key').value = DEMO_KEY;
  document.getElementById('read-node').value = DEMO_NODE;
  toast('集群已重置', '五个节点在线，基线数据恢复。', '');
  render();
}

/* ---------- wiring ---------- */

function bind() {
  document.getElementById('btn-put').addEventListener('click', doPut);
  document.getElementById('btn-delete').addEventListener('click', doDelete);
  document.getElementById('btn-read-all').addEventListener('click', doReadAll);
  document.getElementById('btn-read-one').addEventListener('click', doReadOne);
  document.getElementById('btn-repair-key').addEventListener('click', doRepairKey);
  document.getElementById('btn-repair-all').addEventListener('click', doRepairAll);
  document.getElementById('btn-sweep').addEventListener('click', doSweep);
  document.getElementById('btn-sweep-unsafe').addEventListener('click', doSweepUnsafe);
  document.getElementById('btn-scenario').addEventListener('click', doScenarioStart);
  document.getElementById('btn-scenario-next').addEventListener('click', doNextScenario);
  document.getElementById('btn-scenario-restart').addEventListener('click', doScenarioRestart);
  document.getElementById('btn-reset').addEventListener('click', doReset);
  document.getElementById('btn-tick').addEventListener('click', () => {
    cluster.advance(5000);
    render();
  });
  document.getElementById('btn-pause').addEventListener('click', () => {
    state.paused = !state.paused;
    startTicker();
    render();
  });
  document.getElementById('btn-clear-log').addEventListener('click', () => {
    cluster.events.length = 0;
    resetLogState();
    render();
  });

  const fill = document.getElementById('btn-fill-value');
  if (fill) {
    fill.addEventListener('click', () => {
      const key = requireKey();
      if (!key) return;
      const view = cluster.read(key, { quiet: true });
      if (view.winner?.kind === 'live') {
        document.getElementById('ops-value').value = view.winner.value;
      } else {
        toast('没有可取的存活值', `当前读取判定为 ${view.verdict}。`, 'warn');
      }
    });
  }

  for (const btn of document.querySelectorAll('[data-speed]')) {
    btn.addEventListener('click', () => {
      state.speed = Number(btn.dataset.speed);
      if (state.speed > 0) state.paused = false;
      startTicker();
      render();
    });
  }

  document.getElementById('read-key').addEventListener('change', (e) => {
    state.selectedKey = e.target.value;
    const opsKeyInput = document.getElementById('ops-key');
    if (opsKeyInput) opsKeyInput.value = state.selectedKey;
    render();
  });
  document.getElementById('read-node').addEventListener('change', (e) => {
    state.pinnedNode = e.target.value;
    render();
  });

  document.getElementById('ops-key').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPut();
  });
  document.getElementById('ops-value').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPut();
  });

  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (e.key === 'n' || e.key === 'N') doNextScenario();
  });
}

bind();
startTicker();
render();

// Expose a small API for the smoke test / console poking.
window.__console = {
  cluster,
  runner,
  render,
  state,
  doNextScenario,
  doScenarioStart,
  doScenarioReset,
  doSweep,
  doSweepUnsafe,
  doReadAll,
  doReadOne,
  doReset,
  toast,
};
