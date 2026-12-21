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
})();
