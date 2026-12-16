(() => {
  const root = document.documentElement;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Theme: follows the system (set before first paint in index.html) until the visitor
  // clicks the toggle; that choice lasts until the page is reloaded.
  const themeBtn = document.getElementById('theme-toggle');
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let themeChosen = false;
  darkQuery.addEventListener('change', (e) => {
    if (!themeChosen) root.dataset.theme = e.matches ? 'dark' : 'light';
  });
  themeBtn?.addEventListener('click', () => {
    themeChosen = true;
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  });

  // Live notes font switcher
  for (const input of document.querySelectorAll('input[name="demo-font"]')) {
    input.addEventListener('change', () => {
      if (input.checked) root.dataset.noteFont = input.value;
    });
  }

  // Side-talk filter and Show/Hide toggle
  const sideUtt = document.getElementById('side-talk-utt');
  const toggleSideBtn = document.getElementById('toggle-side-talk');
  const filterCheckbox = document.getElementById('filter-side-talk');

  function syncSideTalk() {
    if (!sideUtt || !filterCheckbox || !toggleSideBtn) return;
    if (!filterCheckbox.checked) {
      sideUtt.classList.remove('folded');
      toggleSideBtn.hidden = true;
    } else {
      toggleSideBtn.hidden = false;
      const expanded = toggleSideBtn.getAttribute('aria-expanded') === 'true';
      sideUtt.classList.toggle('folded', !expanded);
      toggleSideBtn.textContent = expanded ? 'Hide' : 'Show';
    }
  }

  toggleSideBtn?.addEventListener('click', () => {
    const next = toggleSideBtn.getAttribute('aria-expanded') !== 'true';
    toggleSideBtn.setAttribute('aria-expanded', String(next));
    syncSideTalk();
  });
  filterCheckbox?.addEventListener('change', syncSideTalk);
  syncSideTalk();

  // Animated lecture & pencil replay
  const paper = document.getElementById('notes-paper');
  const pencil = document.getElementById('demo-pencil');
  const notesBadge = document.getElementById('notes-state-badge');
  const preview = document.getElementById('live-preview');
  const replayBtn = document.getElementById('replay-demo');
  const replayLabel = document.getElementById('replay-label');
  const stepElements = [...document.querySelectorAll('[data-step]')];
  let timers = [];

  function clearTimers() {
    for (const id of timers) clearTimeout(id);
    timers = [];
  }

  function movePencilTo(el) {
    if (!pencil || !paper || !el) return;
    const pRect = paper.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const x = Math.max(12, Math.min(pRect.width - 36, eRect.left - pRect.left + Math.min(eRect.width * 0.55, 160)));
    const y = Math.max(12, eRect.top - pRect.top + 18);
    pencil.classList.add('active');
    pencil.style.transform = `translate(${x}px, ${y}px)`;
  }

  function showAllNow() {
    clearTimers();
    for (const el of stepElements) el.classList.remove('is-hidden');
    preview?.classList.add('committed');
    pencil?.classList.remove('active');
    if (notesBadge) notesBadge.textContent = 'Up to date';
    if (replayLabel) replayLabel.textContent = 'Replay lecture';
  }

  function playDemo() {
    if (reducedMotion) return showAllNow();
    clearTimers();
    for (const el of stepElements) el.classList.add('is-hidden');
    preview?.classList.remove('committed');
    if (notesBadge) notesBadge.textContent = 'Listening…';
    if (replayLabel) replayLabel.textContent = 'Playing…';

    const stages = [
      { step: '0', at: 150, status: 'Writing notes…', target: '.note-card[data-step="0"]' },
      { step: '1', at: 950, status: 'Folding side talk…', target: null },
      { step: '2', at: 1650, status: 'Drawing diagram…', target: '.note-card[data-step="2"]' },
      { step: '3', at: 2650, status: 'Keeping question…', target: '.note-card[data-step="3"]' },
      { step: '4', at: 3650, status: 'Writing announcement…', target: '.note-card[data-step="4"]' },
    ];

    for (const stage of stages) {
      timers.push(
        setTimeout(() => {
          for (const el of stepElements) {
            if (el.dataset.step === stage.step) el.classList.remove('is-hidden');
          }
          if (notesBadge) notesBadge.textContent = stage.status;
          if (stage.target) movePencilTo(document.querySelector(stage.target));
        }, stage.at),
      );
    }

    timers.push(
      setTimeout(() => {
        preview?.classList.add('committed');
        pencil?.classList.remove('active');
        if (notesBadge) notesBadge.textContent = 'Up to date';
        if (replayLabel) replayLabel.textContent = 'Replay lecture';
      }, 4650),
    );
  }

  replayBtn?.addEventListener('click', playDemo);

  // Play once when the app frame comes into view. It watches the frame (not the whole
  // section) with threshold 0, so a short viewport can still trigger it. The frame has to
  // be in view with no scrolling for 400 ms, so a nav link that scrolls past it (or lands
  // just after it) doesn't start the replay out of sight. Pressing Replay first cancels
  // the autoplay.
  const appFrame = document.querySelector('.app-frame');
  if (appFrame && 'IntersectionObserver' in window && !reducedMotion) {
    let dwell = null;
    let inView = false;
    const stop = () => {
      clearTimeout(dwell);
      dwell = null;
      obs.disconnect();
      window.removeEventListener('scroll', arm);
    };
    // (Re)start the wait; every scroll event while the frame is in view restarts it.
    function arm() {
      clearTimeout(dwell);
      dwell = inView
        ? setTimeout(() => {
            stop();
            playDemo();
          }, 400)
        : null;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        inView = entries[entries.length - 1].isIntersecting;
        arm();
      },
      { threshold: 0, rootMargin: '0px 0px -30% 0px' },
    );
    obs.observe(appFrame);
    window.addEventListener('scroll', arm, { passive: true });
    replayBtn?.addEventListener('click', stop);
  } else {
    showAllNow();
  }

  // Install OS tabs + auto-detect visitor platform
  const tabs = [...document.querySelectorAll('.install-tab')];
  const panels = [...document.querySelectorAll('.install-panel')];
  function selectOs(os, focus = false) {
    for (const tab of tabs) {
      const active = tab.dataset.os === os;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const panel of panels) panel.classList.toggle('active', panel.dataset.os === os);
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => selectOs(tab.dataset.os));
    // Arrow keys, Home and End move between tabs (WAI-ARIA tabs pattern).
    tab.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(tab);
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      selectOs(tabs[(next + tabs.length) % tabs.length].dataset.os, true);
    });
  }

  const ua = navigator.userAgent || '';
  if (/Linux/i.test(ua) && !/Android/i.test(ua)) selectOs('linux');
  else if (/Windows/i.test(ua)) selectOs('windows');

  // Copy command buttons
  for (const btn of document.querySelectorAll('.copy-btn')) {
    btn.addEventListener('click', async () => {
      const code = document.getElementById(btn.dataset.copy);
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.textContent.trim());
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = 'Copy'), 1500);
      } catch {
        // No clipboard access: select the commands so the visitor can copy them.
        window.getSelection()?.selectAllChildren(code);
        btn.textContent = 'Selected';
        setTimeout(() => (btn.textContent = 'Copy'), 1500);
      }
    });
  }
})();
