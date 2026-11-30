import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

function inlineScript(file) {
  const source = fs.readFileSync(file, 'utf8');
  const scripts = [...source.matchAll(/<script is:inline>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, `Expected one interaction script in ${file}`);
  return scripts[0][1];
}

class Element {
  constructor(tagName = 'div', attributes = {}) {
    this.tagName = tagName;
    this.attributes = { ...attributes };
    this.className = attributes.class || '';
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.value = '';
    this.textContent = '';
    this.classList = {
      contains: token => this.className.split(/\s+/).includes(token),
      add: (...tokens) => {
        this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...tokens])].join(' ');
      },
      remove: (...tokens) => {
        this.className = this.className.split(/\s+/).filter(token => !tokens.includes(token)).join(' ');
      },
      toggle: (token, force) => {
        const enabled = force ?? !this.classList.contains(token);
        this.classList[enabled ? 'add' : 'remove'](token);
        return enabled;
      },
    };
  }

  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type, target = this) {
    for (const listener of this.listeners.get(type) || []) listener({ target });
  }

  focus() { this.document.activeElement = this; }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter(existing => existing !== child);
    }
    child.parentNode = this;
    this.children.push(child);
  }

  insertBefore(child, reference) {
    this.children.splice(this.children.indexOf(reference), 0, child);
    child.parentNode = this;
  }

  closest(selectors) {
    for (let element = this; element; element = element.parentNode) {
      if (selectors.split(',').some(selector => {
        const value = selector.trim();
        return value.startsWith('#')
          ? element.getAttribute('id') === value.slice(1)
          : element.tagName === value;
      })) return element;
    }
    return null;
  }

  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
}

function documentFixture() {
  const ids = new Map();
  const selectors = new Map();
  const document = {
    readyState: 'loading',
    activeElement: null,
    getElementById: id => ids.get(id) || null,
    querySelectorAll: selector => selectors.get(selector) || [],
    addEventListener() {},
    createElement(tagName) {
      const element = new Element(tagName);
      element.document = document;
      return element;
    },
  };
  function add(id, tagName = 'div', attributes = {}) {
    const element = document.createElement(tagName);
    element.attributes = { id, ...attributes };
    element.className = attributes.class || '';
    ids.set(id, element);
    return element;
  }
  return { document, selectors, add };
}

function searchFixture(fetchResponse, initialSearch = '') {
  const fixture = documentFixture();
  const input = fixture.add('search-input', 'input');
  const count = fixture.add('count-number');
  const noResults = fixture.add('no-results', 'div', { class: 'hidden' });
  const status = fixture.add('search-status', 'div', { class: 'hidden' });
  const message = fixture.add('search-status-message');
  const retry = fixture.add('retry-search-btn', 'button', { class: 'hidden' });
  const reset = fixture.add('reset-filters-btn', 'button');
  const categories = ['All', 'Entra ID', 'Conditional Access'].map(category =>
    new Element('button', { 'data-category': category })
  );
  const cards = [
    new Element('article', {
      'data-id': 'emergency', 'data-title': 'emergency access',
      'data-summary': 'secure your accounts', 'data-tags': 'breakglass', 'data-category': 'Entra ID',
    }),
    new Element('article', {
      'data-id': 'cae', 'data-title': 'continuous access evaluation',
      'data-summary': 'token revocation', 'data-tags': 'cae', 'data-category': 'Conditional Access',
    }),
  ];
  const tag = new Element('button', { 'data-tag': 'CAE' });
  tag.document = fixture.document;
  fixture.selectors.set('.category-filter-btn', categories);
  fixture.selectors.set('.post-card', cards);
  fixture.selectors.set('.tag-filter-pill', [tag]);
  const location = { href: `https://example.test/${initialSearch}`, search: initialSearch };
  const errors = [];
  let requests = 0;
  const context = vm.createContext({
    document: fixture.document, URL, URLSearchParams,
    window: { location },
    history: {
      replaceState(_state, _title, target) {
        location.href = new URL(target, location.href).href;
        location.search = new URL(location.href).search;
      },
    },
    console: { error: (...args) => errors.push(args) },
    fetch: () => { requests++; return fetchResponse(); },
  });
  vm.runInContext(inlineScript(path.join('src', 'pages', 'index.astro')), context);
  return {
    ...fixture, input, count, noResults, status, message, retry, reset, categories, cards, tag,
    location, errors, requests: () => requests,
    search(query) { input.value = query; input.dispatch('input'); },
  };
}

const index = [
  { id: 'emergency', content: 'hardware security keys recovery exercise' },
  { id: 'cae', content: 'claims challenge protocol recovery exercise' },
];
const success = async () => ({ ok: true, json: async () => index });
const settled = () => new Promise(resolve => setImmediate(resolve));

test('HTTP failure is visible, retains metadata search and recovers by manual retry', async () => {
  let healthy = false;
  const page = searchFixture(() => healthy ? success() : Promise.resolve({ ok: false, status: 503 }));
  assert.equal(page.requests(), 0);
  page.search('hardware');
  assert.equal(page.noResults.classList.contains('hidden'), true);
  assert.match(page.message.textContent, /Loading/);
  await settled();
  assert.equal(page.errors.length, 1);
  assert.match(page.message.textContent, /unavailable/);
  assert.equal(page.retry.classList.contains('hidden'), false);
  page.search('breakglass');
  await settled();
  assert.equal(page.requests(), 1);
  assert.equal(page.count.textContent, '1');
  page.search('hardware');
  healthy = true;
  page.retry.dispatch('click');
  await settled();
  assert.equal(page.requests(), 2);
  assert.equal(page.count.textContent, '1');
  assert.equal(page.status.classList.contains('hidden'), true);
  assert.equal(page.document.activeElement, page.input);
});

test('network errors and malformed search indexes expose the limitation without retry loops', async t => {
  const failures = [
    async () => { throw new Error('offline'); },
    async () => ({ ok: true, json: async () => { throw new SyntaxError('invalid JSON'); } }),
    async () => ({ ok: true, json: async () => ({ results: index }) }),
    async () => ({ ok: true, json: async () => [{ id: 'emergency', content: 123 }] }),
    async () => ({ ok: true, json: async () => [null] }),
  ];
  for (const [i, response] of failures.entries()) {
    await t.test(`failure ${i + 1}`, async () => {
      const page = searchFixture(response);
      page.search('emergency');
      await settled();
      assert.match(page.message.textContent, /Only titles, summaries and tags/);
      assert.equal(page.count.textContent, '1');
      assert.equal(page.errors.length, 1);
      page.search('no match');
      await settled();
      assert.equal(page.requests(), 1);
      assert.equal(page.noResults.classList.contains('hidden'), false);
    });
  }
});

test('one lazy download filters with the latest query and category, preserving URL and reset', async () => {
  let resolveResponse;
  const response = new Promise(resolve => { resolveResponse = resolve; });
  const page = searchFixture(() => response, '?q=hardware&category=Entra+ID');
  page.search('recovery');
  page.categories[2].dispatch('click');
  assert.equal(page.requests(), 1);
  resolveResponse({ ok: true, json: async () => index });
  await settled();
  assert.equal(page.count.textContent, '1');
  assert.equal(page.cards[0].classList.contains('hidden'), true);
  assert.equal(page.cards[1].classList.contains('hidden'), false);
  const url = new URL(page.location.href);
  assert.equal(url.searchParams.get('q'), 'recovery');
  assert.equal(url.searchParams.get('category'), 'Conditional Access');
  page.tag.dispatch('click');
  assert.equal(page.count.textContent, '1');
  page.reset.dispatch('click');
  assert.equal(page.count.textContent, '2');
  assert.equal(page.location.search, '');
  assert.equal(page.requests(), 1);
});

test('a completed retry does not restore a query cleared while loading', async () => {
  let resolveResponse;
  let response = Promise.reject(new Error('offline'));
  const page = searchFixture(() => response);
  page.search('hardware');
  await settled();
  response = new Promise(resolve => { resolveResponse = resolve; });
  page.retry.dispatch('click');
  page.reset.dispatch('click');
  resolveResponse({ ok: true, json: async () => index });
  await settled();
  assert.equal(page.input.value, '');
  assert.equal(page.count.textContent, '2');
  assert.equal(page.status.classList.contains('hidden'), true);
  assert.equal(page.noResults.classList.contains('hidden'), true);
  assert.equal(page.location.search, '');
});

test('lightbox uses a native trigger, restores focus, and leaves linked images intact', () => {
  const fixture = documentFixture();
  const dialog = fixture.add('image-lightbox', 'dialog');
  const stage = fixture.add('lightbox-stage');
  const expanded = fixture.add('lightbox-img', 'img');
  const caption = fixture.add('lightbox-caption');
  const close = fixture.add('lightbox-close', 'button');
  const parent = fixture.document.createElement('p');
  const image = fixture.document.createElement('img');
  image.src = '/diagram.png';
  image.currentSrc = '/diagram.webp';
  image.alt = 'Emergency access architecture';
  parent.appendChild(image);
  const link = fixture.document.createElement('a');
  link.setAttribute('href', '/original.png');
  const linkedImage = fixture.document.createElement('img');
  link.appendChild(linkedImage);
  fixture.selectors.set('#markdown-container img', [image, linkedImage]);
  const context = vm.createContext({
    document: fixture.document,
    window: { addEventListener() {} },
  });
  vm.runInContext(inlineScript(path.join('src', 'layouts', 'PostLayout.astro')), context);
  vm.runInContext('initImageLightbox(); initImageLightbox();', context);
  const trigger = image.parentNode;
  assert.equal(trigger.tagName, 'button');
  assert.equal(parent.children.length, 1);
  assert.equal(linkedImage.parentNode, link);
  trigger.dispatch('click');
  assert.equal(dialog.open, true);
  assert.equal(expanded.src, image.currentSrc);
  assert.equal(caption.textContent, image.alt);
  dialog.dispatch('click', caption);
  assert.equal(dialog.open, true);
  dialog.dispatch('click', stage);
  assert.equal(dialog.open, false);
  assert.equal(fixture.document.activeElement, trigger);
  trigger.dispatch('click');
  assert.equal(dialog.open, true);
  dialog.dispatch('click', dialog);
  assert.equal(dialog.open, false);
  assert.equal(fixture.document.activeElement, trigger);
  trigger.dispatch('click');
  assert.equal(dialog.open, true);
  dialog.dispatch('click', close);
  assert.equal(dialog.open, false);
  assert.equal(fixture.document.activeElement, trigger);
  image.alt = '';
  trigger.dispatch('click');
  assert.equal(caption.classList.contains('hidden'), true);
  assert.equal(dialog.getAttribute('aria-describedby'), null);
  dialog.close();
  assert.equal(fixture.document.activeElement, trigger);
});
