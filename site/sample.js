// Without JavaScript, the screenshots remain visible in document order.
document.querySelectorAll('.sample [role="group"]').forEach(group => {
  const buttons = group.querySelectorAll('button');
  const fullSize = group.parentElement.querySelector('.full-size');
  for (const button of buttons) {
    const link = document.getElementById(button.getAttribute('aria-controls'));
    const image = link.querySelector('img');
    // Keep both links in sync when the system appearance changes.
    function sync() {
      if (image.currentSrc) link.href = image.currentSrc;
      if (!link.hidden) {
        fullSize.href = link.href;
        fullSize.setAttribute('aria-label', 'Open full-size screenshot: ' + button.textContent);
      }
    }
    image.addEventListener('load', sync);
    button.addEventListener('click', () => {
      for (const other of buttons) {
        other.setAttribute('aria-pressed', String(other === button));
        document.getElementById(other.getAttribute('aria-controls')).hidden = other !== button;
      }
      sync();
    });
    link.hidden = button.getAttribute('aria-pressed') !== 'true';
    sync();
  }
  group.hidden = fullSize.hidden = false;
});
