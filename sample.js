// The same line selection drives the reader, time marker and delta column.
(() => {
  const { lanes, bins, span } = traceSample;
  const root = document.querySelector('.sample');
  const get = selector => root.querySelector(selector);
  const chart = get('#chart');
  const scroll = get('.trace-scroll');
  const search = get('input');
  let lane, selected, pinned, matches;
  let ranked = false, raw = false;

  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }

  function pressed(button, value) {
    button.setAttribute('aria-pressed', String(value));
  }

  function drawChart() {
    const order = ranked ? [...lanes].sort((a,b) => b.elapsed - a.elapsed) : lanes;
    const axis = el('div', null, 'lane axis');
    const scale = el('span', null, 'scale');
    const limit = ranked ? order[0].elapsed : span;
    for (let i = 0; i <= 4; i++) scale.append(el('span', (i * limit / 4e6).toFixed(2) + ' s'));
    axis.append(el('span', 'SQL ID'), scale, el('span', 'Elapsed'));
    chart.replaceChildren(axis);
    for (const item of order) {
      const row = el('button', null, 'lane');
      row.title = item.sql;
      row.dataset.sql = item.sqlId;
      const track = el('span', null, 'track');
      for (const [start, end] of ranked ? [[0, item.elapsed]] : item.blocks) {
        const bar = el('i');
        bar.style.left = 100 * start / limit + '%';
        bar.style.width = 100 * (end - start) / limit + '%';
        track.append(bar);
      }
      row.append(el('span', item.sqlId), track, el('span', item.duration));
      row.onclick = () => choose(item);
      chart.append(row);
    }
    if (!ranked) {
      const strip = el('div', null, 'lane strip');
      const plot = el('span');
      for (const bin of bins) {
        const column = el('span');
        for (const [role, percent] of Object.entries(bin)) {
          const piece = el('i');
          piece.style.height = percent + '%';
          piece.style.background = 'var(--c-' + role + ', var(--c-other))';
          column.append(piece);
        }
        plot.append(column);
      }
      strip.append(el('span', 'Waits'), plot, el('span', '6.459 s'));
      const key = el('div', null, 'wait-key');
      for (const [role, label] of Object.entries(traceSample.waitTotals)) {
        const item = el('span', label);
        item.style.setProperty('--swatch', 'var(--c-' + role + ')');
        key.append(item);
      }
      chart.append(strip, key);
    }
    for (const button of root.querySelectorAll('[data-view]')) {
      pressed(button, (button.dataset.view === 'rank') === ranked);
    }
    markLane();
  }

  function markLane() {
    for (const button of root.querySelectorAll('[data-sql], [data-jump]')) {
      pressed(button, (button.dataset.sql || button.dataset.jump) === lane.sqlId);
    }
    chart.classList.toggle('has-time', !ranked && selected.time != null);
    if (selected.time != null) chart.style.setProperty('--at', 100 * selected.time / span + '%');
  }

  function choose(item) {
    lane = item;
    selected = item.lines.find(line => line.n === item.focus);
    pinned = null;
    search.value = '';
    get('#statement').textContent = item.sqlId + ' · ' + item.executions +
      (item.executions === 1 ? ' execution' : ' executions') + ' · CPU ' + item.cpu;
    get('#query').textContent = item.sql;
    scroll.scrollLeft = 0;
    filter();
  }

  function filter() {
    const term = search.value.trim().toLowerCase();
    matches = lane.lines.filter(line =>
      [line.n, line.raw, line.detail, line.op, line.clock].join(' ').toLowerCase().includes(term));
    if (term && matches.length) selected = matches[0];
    render();
  }

  function delta(line) {
    if (!pinned) return line.gap;
    if (line.time == null) return '';
    const us = line.time - pinned.time;
    return (us > 0 ? '+' : '') + us.toLocaleString('en-US') + ' µs';
  }

  function render() {
    markLane();
    const pin = get('#pin');
    pin.disabled = !pinned && selected.time == null;
    pressed(pin, !!pinned);
    pin.textContent = pinned ? 'Unpin ' + pinned.n : 'Pin Δ';
    get('#matches').textContent = matches.length + (search.value.trim() ? ' matches' : ' sampled lines');
    for (const button of root.querySelectorAll('[data-step]')) button.disabled = !matches.length;
    const header = el('tr');
    const fields = raw ? ['Line', 'Raw trace'] : ['Δ · time', 'Line', 'Duration', 'Operation', 'Detail', 'Clock'];
    for (const name of fields) header.append(el('th', name));
    get('thead').replaceChildren(header);
    const body = get('tbody');
    body.replaceChildren();
    scroll.classList.toggle('formatted', !raw);
    let previous;
    for (const line of lane.lines) {
      if (previous && line.n !== previous + 1) {
        const gap = el('tr', null, 'omitted');
        const cell = el('td', (line.n - previous - 1).toLocaleString('en-US') + ' lines omitted');
        cell.colSpan = fields.length;
        gap.append(cell);
        body.append(gap);
      }
      previous = line.n;
      const row = el('tr');
      row.dataset.line = line.n;
      if (line === selected) row.setAttribute('aria-current', 'true');
      if (search.value.trim() && matches.includes(line)) row.classList.add('match');
      const number = el('td');
      const button = el('button', line.n);
      button.setAttribute('aria-label', 'Select line ' + line.n);
      number.append(button);
      row.onclick = event => {
        if (event.target !== button && !window.getSelection().isCollapsed) return;
        selected = line;
        render();
        if (event.target === button) get('tr[aria-current] button').focus({preventScroll:true});
      };
      if (raw) {
        row.append(number, el('td', line.raw));
      } else {
        const duration = el('td', line.duration, 'duration');
        duration.style.setProperty('--size', 100 * Math.log1p(line.us || 0) / Math.log1p(span) + '%');
        row.style.setProperty('--role', 'var(--c-' + line.role + ', var(--c-other))');
        row.append(el('td', delta(line)), number, duration, el('td', line.op),
          el('td', line.detail, 'detail'), el('td', line.clock));
      }
      body.append(row);
    }
    get('#selection').textContent = 'Line ' + selected.n + ' · ' + selected.raw;
    const active = get('tr[aria-current]');
    const offset = active.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    if (offset < 30 || offset + active.offsetHeight > scroll.clientHeight) {
      scroll.scrollTop += offset - scroll.clientHeight / 2;
    }
  }

  function step(direction) {
    if (!matches.length) return;
    const i = matches.indexOf(selected);
    const start = i < 0 && direction < 0 ? 0 : i;
    selected = matches[(start + direction + matches.length) % matches.length];
    render();
  }
  search.oninput = filter;
  search.onkeydown = event => {
    if (event.key === 'Enter') step(event.shiftKey ? -1 : 1);
  };
  get('#pin').onclick = () => {
    pinned = pinned ? null : selected;
    render();
  };
  for (const button of root.querySelectorAll('[data-step]')) button.onclick = () => step(Number(button.dataset.step));
  for (const button of root.querySelectorAll('[data-jump]')) {
    button.onclick = () => choose(lanes.find(item => item.sqlId === button.dataset.jump));
  }
  for (const button of root.querySelectorAll('[data-view]')) {
    button.onclick = () => {
      ranked = button.dataset.view === 'rank';
      drawChart();
    };
  }
  for (const button of root.querySelectorAll('[data-format]')) {
    button.onclick = () => {
      raw = button.dataset.format === 'raw';
      for (const other of root.querySelectorAll('[data-format]')) pressed(other, other === button);
      scroll.scrollLeft = 0;
      render();
    };
  }
  root.hidden = false;
  choose(lanes.find(item => item.sqlId === '52nzchs09dgn1'));
  drawChart();
})();
