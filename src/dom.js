/** Tiny DOM helpers — every string goes in as text, never as HTML. */

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'aria') {
      for (const [k, v] of Object.entries(value)) node.setAttribute(`aria-${k}`, String(v));
    } else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const NS = 'http://www.w3.org/2000/svg';

export function svg(paths, { size = 16, fill = 'none', stroke = 'currentColor', width = 1.8 } = {}) {
  const root = document.createElementNS(NS, 'svg');
  root.setAttribute('viewBox', '0 0 24 24');
  root.setAttribute('width', String(size));
  root.setAttribute('height', String(size));
  root.setAttribute('fill', fill);
  root.setAttribute('stroke', stroke);
  root.setAttribute('stroke-width', String(width));
  root.setAttribute('stroke-linecap', 'round');
  root.setAttribute('stroke-linejoin', 'round');
  root.setAttribute('aria-hidden', 'true');
  root.setAttribute('class', 'icon');
  for (const d of [].concat(paths)) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    root.append(p);
  }
  return root;
}

export const ICONS = {
  reset: ['M3 12a9 9 0 1 0 3-6.7', 'M3 4.5V10h5.5'],
  offline: ['M12 3v9', 'M6.5 6.5a8 8 0 0 0-1 11', 'M17.5 6.5a8 8 0 0 1 1 11', 'M3.5 20.5h17'],
  online: ['M20 6 9 17l-5-5'],
  put: ['M12 19V5', 'M5 12l7-7 7 7'],
  delete: ['M4 7h16', 'M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2', 'M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13'],
  read: ['M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z', 'M12 14.4a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8Z'],
  'read-ok': ['M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z', 'M9 12l2 2 4-4'],
  'read-deleted': ['M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z', 'M10 10l4 4', 'M14 10l-4 4'],
  'read-stale': ['M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z', 'M12 8v4l2.5 1.5'],
  repair: ['M14.7 6.3a4.5 4.5 0 0 0 5.9 5.9L11 22H4v-7z', 'M9.5 14.5 4 9'],
  'repair-noop': ['M20 6 9 17l-5-5'],
  gc: ['M4 7h16', 'M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2', 'M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13', 'M10 11v6M14 11v6'],
  'gc-blocked': ['M12 3 2.6 20h18.8z', 'M12 9v5', 'M12 17.2h.01'],
  'gc-unsafe': ['M12 3 2.6 20h18.8z', 'M12 9v5', 'M12 17.2h.01'],
  'gc-skip': ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 8v4M12 15.5h.01'],
  node: ['M6 3h12l3 6-9 12L3 9z'],
  shield: ['M12 3 4.5 6v6c0 4.4 3.2 8.3 7.5 9 4.3-.7 7.5-4.6 7.5-9V6z', 'M9 12l2 2 4-4'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7.5V12l3 1.8'],
  layers: ['M12 3 3 8l9 5 9-5z', 'M3 13l9 5 9-5'],
  link: ['M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1', 'M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1'],
  alert: ['M12 8.5v5', 'M12 16.8h.01', 'M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z'],
};

export function icon(name, size = 16, strokeWidth = 1.8) {
  return svg(ICONS[name] ?? ICONS.node, { size, width: strokeWidth });
}

export function fmtClock(ms) {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtAge(ms) {
  if (ms < 1000) return '0s';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  return rs ? `${m}m${rs}s` : `${m}m`;
}

export function truncate(str, max = 12) {
  const s = String(str ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Replace children without touching identical nodes when possible. */
export function mount(target, ...children) {
  target.replaceChildren(...children.flat().filter(Boolean));
}
