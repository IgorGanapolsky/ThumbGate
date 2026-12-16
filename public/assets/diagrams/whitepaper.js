'use strict';

const dialog = document.querySelector('dialog');
document.querySelectorAll('[data-diagram]').forEach(prepareDiagram);

function prepareDiagram(figure) {
  const viewport = figure.querySelector('.viewport');
  const scene = figure.querySelector('.scene');
  const tools = figure.querySelector('.tools');
  const expand = tools.querySelector('[data-action="expand"]');
  const detail = figure.querySelector('[data-detail]');
  const steps = [...scene.querySelectorAll('[data-step]')];
  const contacts = new Map();
  let x = 0, y = 0, zoom = 1, dragged = false, start;

  function select(button) {
    steps.forEach(step => step.setAttribute('aria-pressed', String(step === button)));
    detail.textContent = button.querySelector('.explanation').textContent;
  }

  function render() {
    const clamp = (value, length) => {
      const limit = length * (zoom / 2 + 0.2);
      return Math.max(-limit, Math.min(limit, value));
    };
    x = clamp(x, viewport.clientWidth);
    y = clamp(y, viewport.clientHeight);
    scene.style.transform = 'translate(' + x + 'px, ' + y + 'px) scale(' + zoom + ')';
    tools.querySelector('output').value = Math.round(zoom * 100) + '%';
  }

  function reset() {
    x = y = 0;
    zoom = 1;
    render();
  }

  // Zoom around the gesture midpoint, keeping the point under the fingers fixed.
  function scale(factor, anchorX = 0, anchorY = 0) {
    const next = Math.max(0.6, Math.min(4, zoom * factor));
    x = anchorX + (x - anchorX) * next / zoom;
    y = anchorY + (y - anchorY) * next / zoom;
    zoom = next;
    render();
  }

  function gesture() {
    const [a, b = a] = contacts.values();
    const rect = viewport.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX - rect.left - rect.right) / 2,
      y: (a.clientY + b.clientY - rect.top - rect.bottom) / 2,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    };
  }

  viewport.addEventListener('pointerdown', event => {
    if (event.button !== 0 || contacts.size >= 2) return;
    (event.target.closest('button') || viewport).setPointerCapture(event.pointerId);
    contacts.set(event.pointerId, event);
    start = gesture();
    dragged = contacts.size > 1;
  });
  viewport.addEventListener('pointermove', event => {
    if (!contacts.has(event.pointerId)) return;
    const before = gesture();
    contacts.set(event.pointerId, event);
    const after = gesture();
    if (!dragged && Math.hypot(after.x - start.x, after.y - start.y) < 5) return;
    dragged = true;
    x += after.x - before.x;
    y += after.y - before.y;
    scale(before.distance ? after.distance / before.distance : 1, after.x, after.y);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    viewport.addEventListener(type, event => contacts.delete(event.pointerId));
  }
  viewport.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    scale(Math.exp(-event.deltaY / 250), event.clientX - rect.left - rect.width / 2,
      event.clientY - rect.top - rect.height / 2);
  }, { passive: false });
  viewport.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    switch (event.key) {
      case 'ArrowRight': x += 36; break;
      case 'ArrowLeft': x -= 36; break;
      case 'ArrowDown': y += 36; break;
      case 'ArrowUp': y -= 36; break;
      case '+': case '=': scale(1.25); break;
      case '-': scale(0.8); break;
      case 'Home': case '0': reset(); break;
      default: return;
    }
    event.preventDefault();
    render();
  });

  function toggle() {
    if (dialog.open) return dialog.close();
    const marker = document.createElement('div');
    marker.style.height = figure.offsetHeight + 'px';
    marker.style.margin = getComputedStyle(figure).margin;
    figure.replaceWith(marker);
    dialog.append(figure);
    figure.classList.add('expanded');
    expand.setAttribute('aria-expanded', 'true');
    expand.querySelector('span').textContent = 'Close';
    dialog.setAttribute('aria-labelledby', figure.getAttribute('aria-labelledby'));
    dialog.addEventListener('close', () => {
      marker.replaceWith(figure);
      figure.classList.remove('expanded');
      expand.setAttribute('aria-expanded', 'false');
      expand.querySelector('span').textContent = 'Expand';
      contacts.clear();
      reset();
      expand.focus({ preventScroll: true });
    }, { once: true });
    dialog.showModal();
    dialog.scrollTop = 0;
    viewport.focus({ preventScroll: true });
    reset();
  }

  tools.querySelector('[data-action="zoom-in"]').onclick = () => scale(1.25);
  tools.querySelector('[data-action="zoom-out"]').onclick = () => scale(0.8);
  tools.querySelector('[data-action="reset"]').onclick = reset;
  expand.onclick = toggle;
  steps.forEach(step => {
    step.disabled = false;
    step.onclick = event => { if (!dragged || !event.detail) select(step); };
    step.onfocus = () => {
      if (!step.matches(':focus-visible')) return;
      const box = step.getBoundingClientRect();
      const frame = viewport.getBoundingClientRect();
      if (box.left < frame.left || box.right > frame.right ||
          box.top < frame.top || box.bottom > frame.bottom) reset();
    };
  });
  select(steps[0]);
  figure.querySelector('.fallback').hidden = true;
  tools.hidden = detail.hidden = false;
  figure.classList.add('interactive');
  new ResizeObserver(reset).observe(viewport);
}
