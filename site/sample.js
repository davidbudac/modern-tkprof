// Top three waits in testdata/traces/19c/io_waits.trc. Intersect each
// [tim - ela, tim] with 40 ms bins from tim=10804499034, then round
// each bin's total to milliseconds. The final bin ends at 6.459 s.
(function () {
  'use strict';
  const waits = [
    { label: 'Checkpoint', color: 'other', ms: [
      36, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 36, 34, 40,
      40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40,
      40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40,
      40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40,
      40, 40, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ] },
    { label: 'Temp writes', color: 'userio', ms: [
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 16, 39, 39, 38, 39, 39, 39, 39, 39, 39, 39, 39, 38, 39,
      39, 39, 39, 39, 39, 39, 39, 38, 39, 39, 39, 38, 39, 39, 39, 39, 39, 39,
      39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 38, 39, 39, 39, 39,
      39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 39, 28, 0, 0, 0, 0, 0, 0,
      0, 0, 15, 38, 39, 39, 39, 38, 39, 39, 39, 38, 39, 39, 39, 22, 0, 0,
    ] },
    { label: 'Idle', color: 'idle', ms: [
      1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 1, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 35, 35, 36, 36, 35, 35,
      35, 35, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ] }
  ];

  const sample = document.querySelector('.sample');
  const overview = sample.querySelector('#overview .activity');
  const timeline = sample.querySelector('#timeline .activity');

  function plot(series) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 6459 40');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Wait time per 40 ms. Checkpoint waits dominate the first 3 seconds, followed by temporary writes with a brief idle interval.');
    const baseline = Array(162).fill(40);
    for (const wait of series) {
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('fill', 'var(--c-' + wait.color + ')');
      path.setAttribute('d', wait.ms.map((height, i) => {
        baseline[i] -= height;
        return height ? 'M' + i * 40 + ' ' + baseline[i] + 'h36v' + height + 'h-36Z' : '';
      }).join(''));
      svg.append(path);
    }
    return svg;
  }

  const axis = document.createElement('div');
  axis.className = 'axis';
  for (let second = 0; second <= 6; second++) {
    const tick = document.createElement('span');
    tick.textContent = second + ' s';
    axis.append(tick);
  }
  overview.append(plot(waits), axis);
  overview.hidden = false;
  for (const wait of waits) {
    const lane = plot([wait]);
    lane.setAttribute('aria-label', wait.label + ' wait time per 40 ms');
    timeline.append(wait.label, lane);
  }
  timeline.append(axis.cloneNode(true));

  const group = sample.querySelector('[role="group"]');
  const buttons = group.querySelectorAll('button');
  for (const button of buttons) {
    button.addEventListener('click', () => {
      for (const view of buttons) {
        view.setAttribute('aria-pressed', String(view === button));
        document.getElementById(view.getAttribute('aria-controls')).hidden = view !== button;
      }
    });
  }
  group.hidden = false;

  // Keep the original text selectable and link it to the matching table row.
  const reader = sample.querySelector('.trace-reader');
  const raw = [...reader.querySelectorAll('.raw-lines [data-line]')];
  const rows = [...reader.querySelectorAll('tbody tr')];
  const controls = reader.querySelector('.reader-foot div');
  const info = reader.querySelector('#line-info');
  let current;
  function select(index) {
    current = (index + rows.length) % rows.length;
    const source = raw[current];
    const row = rows[current];
    for (const line of reader.querySelectorAll('[data-line]')) {
      line.classList.toggle('selected', line === source || line === row);
    }
    const field = source.querySelector('b').textContent.replace(/^,/, '').replace(/ /g, '');
    const time = (Number(source.textContent.match(/tim=(\d+)/)[1]) - 10804499034) / 1e6;
    overview.style.setProperty('--position', (time / 6.459 * 100) + '%');
    overview.dataset.time = time.toFixed(3) + ' s';
    info.textContent = 'Line ' + source.dataset.line + ' · ' + field + ' → ' +
      row.cells[3].textContent + ' · ' + row.cells[2].textContent;
  }
  reader.querySelector('.reader-panes').addEventListener('click', event => {
    const line = event.target.closest('[data-line]');
    if (line && window.getSelection().isCollapsed) {
      select(raw.findIndex(item => item.dataset.line === line.dataset.line));
    }
  });
  controls.firstElementChild.onclick = () => select(current - 1);
  controls.lastElementChild.onclick = () => select(current + 1);
  // Start narrow screens at the event details. Scroll left for cursor IDs.
  const pane = reader.querySelector('.raw-lines');
  if (pane.clientWidth < 480) {
    pane.scrollLeft = raw[0].querySelector('code').getBoundingClientRect().width /
      raw[0].querySelector('code').textContent.length * 22;
  }
  controls.hidden = false;
  reader.classList.add('interactive');
  select(raw.findIndex(item => item.classList.contains('selected')));
})();
