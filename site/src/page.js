// At the end of the body: the language swapped in, its head, the table of contents, the menu, and a
// folded block opened when a link lands in it. The theme's toggle is `skin/theme.js`'s.
(() => {
  // each language's title, description and canonical address, which the build writes beside this
  // script
  const HEADS = JSON.parse(document.getElementById('heads').textContent);
  // the fixed bar, and a little air under it, above a section counted as the current one
  const READING_LINE = 96;

  const root = document.documentElement;
  const page = document.getElementById('page');

  const shown = () => {
    return page.getAttribute('data-lang');
  };

  // ── Language ────────────────────────────────────────────────────────────────

  const headFor = (language) => {
    root.lang = language === 'fr' ? 'fr-CA' : 'en-CA';
    root.setAttribute('data-language', language);
    document.title = HEADS[language].title;
    document
      .querySelector('meta[name="description"]')
      .setAttribute('content', HEADS[language].description);
    // the canonical is written here alone: the bare address is the English page and `?lng=fr` the
    // French one, so a static one in the head would contradict the French page's
    let canonical = document.querySelector('link[rel="canonical"]');
    if (canonical === null) {
      canonical = document.createElement('link');
      canonical.rel = 'canonical';
      document.head.append(canonical);
    }
    canonical.setAttribute('href', HEADS[language].canonical);
  };

  // the page's content and the template's trade places: one language in the document at a time, so
  // each id is one element's
  const swap = (language) => {
    if (shown() === language) {
      return;
    }
    const other = document.getElementById('page-other');
    const stash = document.createElement('template');
    stash.id = 'page-other';
    stash.setAttribute('data-lang', shown());
    stash.content.append(...page.childNodes);
    page.append(other.content);
    other.replaceWith(stash);
    page.setAttribute('data-lang', language);
  };

  // ── Folded blocks ───────────────────────────────────────────────────────────

  const idOf = (hash) => {
    try {
      return decodeURIComponent(hash.slice(1));
    } catch {
      return '';
    }
  };

  // every <details> around the target opened, the target's own included
  const reveal = (id) => {
    const target = id === '' ? null : document.getElementById(id);
    for (let node = target; node !== null; node = node.parentElement) {
      if (node.tagName === 'DETAILS') {
        node.open = true;
      }
    }
    return target;
  };

  // ── Diagrams ────────────────────────────────────────────────────────────────

  // a diagram wider than its box opens on its first node, the leftmost of its top rank: a
  // flowchart's node or a sequence's participant, as Mermaid draws them. Each box is placed once,
  // when it first shows, and never once the reader has scrolled it
  let placed = new WeakSet();

  const place = (box) => {
    if (placed.has(box) || box.clientWidth === 0 || box.scrollWidth <= box.clientWidth) {
      return;
    }
    placed.add(box);
    const nodes = [...box.querySelectorAll('.node, .actor-top')].map((node) => {
      return node.getBoundingClientRect();
    });
    if (box.scrollLeft !== 0 || nodes.length === 0) {
      return;
    }
    // a rank's nodes share their middle, whatever their height
    const middle = (rect) => {
      return rect.top + rect.height / 2;
    };
    const rank = Math.min(...nodes.map(middle));
    let first = null;
    for (const rect of nodes) {
      if (middle(rect) - rank < 1 && (first === null || rect.left < first.left)) {
        first = rect;
      }
    }
    const frame = box.getBoundingClientRect();
    if (first.left < frame.left || first.right > frame.right) {
      box.scrollBy({
        left: (first.left + first.right - frame.left - frame.right) / 2,
        behavior: 'instant',
      });
    }
  };

  // a box inside a closed fold has no width: it is placed when the fold opens and gives it one
  const sizes = new ResizeObserver((entries) => {
    for (const entry of entries) {
      place(entry.target);
    }
  });

  const watch = () => {
    for (const box of page.querySelectorAll('.figure-scroll')) {
      sizes.observe(box);
    }
  };

  // ── Contents ────────────────────────────────────────────────────────────────

  const sections = () => {
    return [...page.querySelectorAll('main section[id]')];
  };

  const current = () => {
    let found = null;
    for (const section of sections()) {
      if (section.getBoundingClientRect().top - READING_LINE <= 0) {
        found = section;
      }
    }
    return found;
  };

  // the section read, marked in the contents and named by the bar's button: its entry's words, or
  // Bead's name above the first section. ! The button's name changes and nothing announces it
  const mark = () => {
    const section = current();
    let named = 'Bead';
    for (const link of page.querySelectorAll('.toc ol a')) {
      if (section !== null && link.getAttribute('href') === `#${section.id}`) {
        link.setAttribute('aria-current', 'location');
        named = link.textContent;
      } else {
        link.removeAttribute('aria-current');
      }
    }
    const reading = page.querySelector('[data-reading]');
    if (reading !== null && reading.textContent !== named) {
      reading.textContent = named;
    }
  };

  let marking = false;
  window.addEventListener(
    'scroll',
    () => {
      if (!marking) {
        marking = true;
        window.requestAnimationFrame(() => {
          marking = false;
          mark();
        });
      }
    },
    { passive: true }
  );

  // ── Menu ────────────────────────────────────────────────────────────────────

  const menu = (open) => {
    const button = page.querySelector('[data-action="menu"]');
    root.toggleAttribute('data-menu-open', open);
    button.setAttribute('aria-expanded', String(open));
  };

  const settle = () => {
    menu(false);
    mark();
  };

  // ── Events ──────────────────────────────────────────────────────────────────

  document.addEventListener('click', (event) => {
    const control = event.target.closest('[data-action]');
    if (control !== null) {
      const action = control.getAttribute('data-action');
      if (action === 'menu') {
        menu(!root.hasAttribute('data-menu-open'));
      } else if (action === 'language') {
        event.preventDefault();
        const next = control.getAttribute('data-lang') ?? (shown() === 'en' ? 'fr' : 'en');
        // the contents' foot offers the page's own language too: chosen, it only closes them
        if (next === shown()) {
          menu(false);
          page.querySelector('[data-action="menu"]').focus();
          return;
        }
        const fromContents = control.closest('.toc') !== null;
        // the section being read stays where it was on the screen
        const reading = current();
        const before = reading === null ? 0 : reading.getBoundingClientRect().top;
        swap(next);
        // the boxes shown again lost their scroll as they left the page
        placed = new WeakSet();
        watch();
        try {
          window.localStorage.setItem('language', next);
        } catch {
          // a refused storage keeps the choice in the address alone
        }
        const address = new URL(window.location.href);
        address.searchParams.set('lng', next);
        window.history.replaceState(window.history.state, '', address);
        headFor(next);
        settle();
        if (reading !== null) {
          const again = document.getElementById(reading.id);
          window.scrollBy({ top: again.getBoundingClientRect().top - before, behavior: 'instant' });
        }
        // the focus where the choice was made: the bar's tool, or, the contents closed, their button
        page
          .querySelector(fromContents ? '[data-action="menu"]' : '.tools [data-action="language"]')
          .focus();
      }
      return;
    }
    const link = event.target.closest('a[href^="#"]');
    if (link !== null) {
      reveal(idOf(link.getAttribute('href')));
      menu(false);
      return;
    }
    if (root.hasAttribute('data-menu-open') && event.target.closest('.toc') === null) {
      menu(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && root.hasAttribute('data-menu-open')) {
      menu(false);
      page.querySelector('[data-action="menu"]').focus();
    }
  });

  window.addEventListener('hashchange', () => {
    const target = reveal(idOf(window.location.hash));
    if (target !== null) {
      target.scrollIntoView({ behavior: 'instant' });
    }
  });

  // ── First paint ─────────────────────────────────────────────────────────────

  const language = root.getAttribute('data-language') === 'fr' ? 'fr' : 'en';
  try {
    swap(language);
    headFor(language);
  } finally {
    // ! the page is shown whatever the swap did: a throw above would otherwise leave it blank
    root.removeAttribute('data-swapping');
  }
  settle();
  watch();
  const landed = reveal(idOf(window.location.hash));
  if (landed !== null) {
    landed.scrollIntoView({ behavior: 'instant' });
  }
})();
