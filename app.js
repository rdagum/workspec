// app.js
// Application entry point. Wires the store to the views, handles repository
// loading via the filesystem abstraction, the create-item flow, the read-only
// context viewer, keyboard navigation and the toast/notice area.

(function (WS) {
'use strict';

const { WorkspecFS, isSupported } = WS;
const { RecentRepositories, IndexedDbStore, probeHandle, isMissingError } = WS;
const { renderRecentList } = WS;
const { loadRepository, detailDisplay } = WS;
const { Store } = WS;
const { BoardView } = WS;
const { EditorView } = WS;
const { SidebarView } = WS;
const { el, clear, renderMarkdown } = WS;
const { allocateId, allocationState, allocationProblemMessage, describeBlock, REGISTRY_PATH, LOCAL_PATH } = WS;
const { CANONICAL_ORDER } = WS;

const store = new Store();
const editor = new EditorView(store, { confirmLeave: promptUnsaved });
// Make the currently open item safe to leave before switching, creating or
// reloading: its edits are saved, or the user chose to discard them. Resolves
// false when they chose to stay (or could not save); the caller must then stop
// and leave the buffer alone, so navigation never silently drops changes.
async function flushOpenEditor() {
  return store.state.selectedPath ? editor.leave() : true;
}
async function openItem(path) {
  if (store.state.selectedPath && store.state.selectedPath !== path && !(await flushOpenEditor())) return;
  store.open(path);
}
const board = new BoardView(store, {
  onOpenItem: openItem,
  onDeleteItem: (path) => confirmDelete(path),
  onOpenRecent: (entry) => openRecent(entry),
  onForgetRecent: (entry) => forgetRecent(entry),
  onSetAutoReopen: (on) => setAutoReopen(on),
});
const sidebar = new SidebarView(store, {
  onNewItem: () => openCreateDialog(),
  onOpenContext: async (path) => {
    if (!(await flushOpenEditor())) return;
    store.openContext(path);
  },
});

const refs = {
  boardMount: document.getElementById('board-mount'),
  sidebarMount: document.getElementById('sidebar-mount'),
  editorMount: document.getElementById('editor-mount'),
  overlay: document.getElementById('overlay'),
  editorBackdrop: document.getElementById('editor-backdrop'),
  toast: document.getElementById('toast'),
  repoName: document.getElementById('repo-name'),
  boardName: document.getElementById('board-name'),
  openBtn: document.getElementById('open-btn'),
  openMenuBtn: document.getElementById('open-menu-btn'),
  openMenu: document.getElementById('open-menu'),
  refreshBtn: document.getElementById('refresh-btn'),
  themeBtn: document.getElementById('theme-btn'),
  contrastBtn: document.getElementById('contrast-btn'),
};

let lastMessage = '';

// --- Render loop -----------------------------------------------------------

let lastEditorKey;
store.subscribe((state) => {
  renderSidebarPreservingFocus();
  // Rebuilding the board resets scroll; capture and restore it so opening a card
  // (or saving/moving) doesn't jump the columns back to the top.
  const scroll = captureBoardScroll();
  // A keyboard pick (Ctrl/Cmd+Space) re-renders the board; put focus back on
  // the same card so the user can keep picking with the keyboard.
  const active = document.activeElement;
  const focusedCard = active && refs.boardMount.contains(active) && active.classList.contains('card')
    ? active.dataset.path : null;
  refs.boardMount.replaceChildren(board.render());
  restoreBoardScroll(scroll);
  if (focusedCard) {
    const again = [...refs.boardMount.querySelectorAll('.card')].find((c) => c.dataset.path === focusedCard);
    if (again) again.focus({ preventScroll: true });
  }
  // Only (re)build the editor when the open item or open/closed state changes.
  // Rebuilding on every emit would destroy the focused input mid-typing; while
  // an item stays open the editor manages its own DOM in place.
  const editorKey = state.selectedPath || '';
  if (editorKey !== lastEditorKey) {
    refs.editorMount.replaceChildren(editor.render());
    lastEditorKey = editorKey;
  } else {
    // Same item still open: it may have moved to a new version underneath the
    // editor (dragged to another column), which the editor reloads or merges.
    editor.sync();
  }
  renderContextOverlay();
  if (!refs.openMenu.hidden) renderOpenMenu();

  refs.repoName.textContent = state.model ? state.model.name : '';
  refs.boardName.textContent = state.model ? state.model.board.name || '' : 'WorkSpec';
  refs.refreshBtn.disabled = !state.fs || state.status === 'loading';
  document.body.classList.toggle('has-editor', !!state.selectedPath);
  // Item detail layout (side-panel-vertical | side-panel-horizontal | floating).
  const detailMode = state.model ? detailDisplay(state.model) : 'side-panel-vertical';
  document.body.dataset.detailDisplay = detailMode;
  // The floating layout needs a click-to-close backdrop behind the modal.
  refs.editorBackdrop.classList.toggle('open', detailMode === 'floating' && !!state.selectedPath);

  if (state.message && state.message !== lastMessage) {
    showToast(state.message);
    lastMessage = state.message;
  }
});

// --- Repository loading -----------------------------------------------------

async function openRepository() {
  if (!isSupported()) {
    showToast('This browser is not supported. Use a Chromium browser (Chrome/Edge).', 8000);
    return;
  }
  try {
    store.set({ status: 'loading', message: '' });
    const fs = await WorkspecFS.open();
    if (!(await fs.ensurePermission())) {
      store.set({ status: 'idle' });
      return;
    }
    await loadInto(fs);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      store.set({ status: 'idle' });
      return;
    }
    reportLoadError(err);
  }
}

/**
 * Reopen a remembered repository (F1): re-request permission on the stored
 * handle — one click, no directory picker — and load it. Returns true on
 * success. With `silent` (the auto-reopen on page load) a refused permission
 * just leaves the empty state, where the entry can be clicked instead.
 */
async function openRecent(entry, { silent = false } = {}) {
  if (!entry || !isSupported()) return false;
  closeOpenMenu();
  try {
    store.set({ status: 'loading', message: '' });
    const fs = new WorkspecFS(entry.handle);
    if (!(await fs.ensurePermission())) {
      store.set({ status: 'idle' });
      if (!silent) showToast(`Access to ${entry.name} was not granted.`, 5000);
      return false;
    }
    // loadRepository tolerates missing sub-directories, so a deleted or moved
    // folder would otherwise load as an empty repository; check it first.
    if ((await probeHandle(entry.handle)) === 'missing') {
      throw Object.assign(new Error('The folder no longer exists.'), { name: 'NotFoundError' });
    }
    await loadInto(fs);
    return true;
  } catch (err) {
    if (isMissingError(err)) {
      await markUnavailable(entry);
      store.set({ status: 'idle' });
      showToast(`${entry.name} is unavailable: the folder was moved or deleted.`, 7000);
      return false;
    }
    // Without a user gesture the browser refuses to prompt for permission;
    // for the automatic reopen that is the expected outcome, not an error.
    if (silent && err && (err.name === 'SecurityError' || err.name === 'NotAllowedError')) {
      store.set({ status: 'idle' });
      return false;
    }
    reportLoadError(err);
    return false;
  }
}

/** Read the repository from an open backend, publish it and remember it. */
async function loadInto(fs) {
  const model = await loadRepository(fs);
  applyTheme(model.local && model.local.theme);
  store.set({ fs, model, sort: sortDefault(model), status: 'ready', selectedPath: null, contextPath: null });
  const errs = model.loadErrors.length;
  showToast(
    `Loaded ${model.items.size} item(s)` + (errs ? `, ${errs} file error(s)` : ''),
    errs ? 6000 : 3000
  );
  await rememberRepository(fs, model);
}

function reportLoadError(err) {
  store.set({ status: 'error' });
  showToast(`Could not load repository: ${err.message}`, 8000);
  console.error(err);
}

// --- Recent repositories (F1) ----------------------------------------------

// Directory handles persisted in IndexedDB by core/recent.js. `null` when the
// browser offers no IndexedDB: the board then simply never lists anything.
const recent = IndexedDbStore.available() ? new RecentRepositories(new IndexedDbStore(window.indexedDB)) : null;

async function rememberRepository(fs, model) {
  if (!recent) return;
  try {
    // The picked directory is always called `.workspec`, so the board name
    // from board.yaml is what identifies the repository to the user.
    await recent.remember({ handle: fs.root, name: model.board.name || fs.name });
    await refreshRecent();
  } catch (err) {
    console.warn('Could not remember the repository:', err);
  }
}

// Reload the list into the store, flagging entries whose directory is gone.
// That check needs an existing permission grant; entries the browser would
// have to prompt for stay listed as they are until they are clicked.
async function refreshRecent() {
  if (!recent) return;
  try {
    const entries = await recent.list();
    for (const entry of entries) {
      if (!entry.unavailable && (await probeHandle(entry.handle)) === 'missing') {
        entry.unavailable = true;
        await recent.setUnavailable(entry.key, true);
      }
    }
    store.set({ recent: entries });
  } catch (err) {
    console.warn('Recent repositories are unavailable:', err);
  }
}

async function markUnavailable(entry) {
  if (!recent) return;
  try {
    await recent.setUnavailable(entry.key, true);
    await refreshRecent();
  } catch (err) {
    console.warn('Could not update the recent repositories:', err);
  }
}

async function forgetRecent(entry) {
  if (!recent) return;
  try {
    await recent.forget(entry.key);
    await refreshRecent();
    showToast(`Removed ${entry.name} from recent repositories.`);
  } catch (err) {
    showToast(`Could not remove the entry: ${err.message}`, 5000);
  }
}

// Topbar ▾ menu: the same list as the empty state, reachable while a
// repository is open. Rebuilt from the store each time it is shown.
function renderOpenMenu() {
  const { recent: entries = [], autoReopen } = store.state;
  refs.openMenu.replaceChildren(
    renderRecentList({
      entries,
      autoReopen,
      onOpen: (entry) => openRecent(entry),
      onForget: forgetRecent,
      onSetAutoReopen: setAutoReopen,
    })
  );
}
function toggleOpenMenu(open = refs.openMenu.hidden) {
  if (open) renderOpenMenu();
  refs.openMenu.hidden = !open;
  refs.openMenuBtn.setAttribute('aria-expanded', String(open));
}
function closeOpenMenu() {
  if (!refs.openMenu.hidden) toggleOpenMenu(false);
}

// Re-read config, items, templates and context from the already-open folder
// (no re-pick). Pending edits are saved first so a reload never loses them.
async function refreshRepository() {
  if (!store.state.fs) return;
  if (!(await flushOpenEditor())) return;
  try {
    store.set({ status: 'loading' });
    const model = await loadRepository(store.state.fs);
    applyTheme(model.local && model.local.theme);
    editor.reset(); // working copy is stale after reload — rebind on next open
    store.set({ model, status: 'ready', selectedPath: null, contextPath: null });
    const errs = model.loadErrors.length;
    showToast(
      `Reloaded ${model.items.size} item(s)` + (errs ? `, ${errs} file error(s)` : ''),
      errs ? 6000 : 2500
    );
  } catch (err) {
    store.set({ status: 'error' });
    showToast(`Reload failed: ${err.message}`, 8000);
    console.error(err);
  }
}

// --- Create work item -------------------------------------------------------

function openCreateDialog() {
  const model = store.model;
  if (!model) return;

  const templates = model.templates;
  const typeOptions = templates.length
    ? templates
    : ['STORY', 'TASK', 'BUG', 'EPIC', 'SPIKE'].map((t) => ({ name: t, type: t, meta: null, body: '' }));

  const typeSelect = el('select', { class: 'field-input', id: 'create-type' });
  for (const t of typeOptions) {
    typeSelect.append(el('option', { value: t.name }, `${t.type}${t.name !== t.type ? ` (${t.name})` : ''}`));
  }
  const titleInput = el('input', { class: 'field-input', type: 'text', placeholder: 'Title…' });
  const currentTemplate = () => typeOptions.find((t) => t.name === typeSelect.value) || typeOptions[0];

  // Generated-ID preview. Under `id_allocation.strategy: block` the ID comes
  // from this clone's block and the owner/label are shown next to it, so the
  // scheme is visible rather than magical (SPEC.md §18.1).
  const previewId = el('code', { class: 'create-id-preview' });
  const previewBlock = el('span', { class: 'create-id-block' });
  const previewNote = el('div', { class: 'field-note create-id-note' });
  const createBtn = el('button', {
    class: 'btn-primary',
    onclick: async () => createItem(currentTemplate(), titleInput.value.trim()),
    text: 'Create',
  });

  // "Claim a block": offered inline when the repository allocates in blocks
  // but this working copy has none. Claiming appends the lowest free block to
  // the committed registry and records it in the git-ignored local config.
  const local = model.local || {};
  const ownerInput = el('input', {
    class: 'field-input', type: 'text', placeholder: 'handle',
    value: local.handle || local.default_assignee || local.name || '',
  });
  const labelInput = el('input', { class: 'field-input', type: 'text', placeholder: 'e.g. windows-pc, macbook, ci-agent' });
  const claimText = el('p', { class: 'claim-text' });
  const claimBtn = el('button', { class: 'btn-secondary', text: 'Claim a block', onclick: () => claimBlock() });
  const claimBox = el('div', { class: 'claim-block' }, [
    claimText,
    el('div', { class: 'field-row' }, [
      el('div', { class: 'field' }, [el('label', { class: 'field-label', text: 'Owner' }), ownerInput]),
      el('div', { class: 'field' }, [el('label', { class: 'field-label', text: 'Label for this working copy' }), labelInput]),
    ]),
    el('div', { class: 'claim-actions' }, [claimBtn]),
  ]);

  // Tell the user where the item will land while an epic is focused.
  const parentNote = el('div', { class: 'field-note create-parent-note' });

  const refresh = () => {
    const tpl = currentTemplate();
    const focusParent = store.newItemParent(tpl.type);
    const tplParent = tpl.meta && tpl.meta.parent != null && tpl.meta.parent !== '' ? String(tpl.meta.parent) : '';
    parentNote.textContent = focusParent
      ? tplParent
        ? `Parent: ${tplParent} (from the template; the focused epic is ${focusParent})`
        : `Parent: ${focusParent} (the focused epic)`
      : '';
    parentNote.hidden = !focusParent;
    const state = allocationState(model);
    claimBox.hidden = !state.problem;
    previewBlock.textContent = '';
    previewNote.textContent = '';
    previewId.classList.remove('unavailable');
    try {
      previewId.textContent = allocateId(model, currentTemplate().type);
      if (state.entry) previewBlock.textContent = `block ${state.entry.block} · ${describeBlock(state.entry)}`;
      createBtn.disabled = false;
    } catch (err) {
      previewId.textContent = '—';
      previewId.classList.add('unavailable');
      previewNote.textContent = err.message;
      createBtn.disabled = true;
      if (state.problem) {
        claimText.textContent =
          `${allocationProblemMessage(state)} Every working copy owns a block of ${state.blockSize} IDs per type so ` +
          `parallel clones never collide. Claiming adds one line to ${REGISTRY_PATH} (commit it) and sets id_block in ` +
          `${LOCAL_PATH} (git-ignored).`;
      }
    }
  };

  async function claimBlock() {
    const owner = ownerInput.value.trim();
    const label = labelInput.value.trim();
    if (!owner) {
      showToast('Enter the owner handle for this block.');
      ownerInput.focus();
      return;
    }
    if (!label) {
      showToast('Give this working copy a label, for example windows-pc.');
      labelInput.focus();
      return;
    }
    claimBtn.disabled = true;
    try {
      const entry = await store.claimIdBlock({ owner, label });
      showToast(
        `Claimed ID block ${entry.block} for ${describeBlock(entry)}. Commit ${REGISTRY_PATH} so no other clone can take it.`,
        9000
      );
      refresh();
      titleInput.focus();
    } catch (err) {
      showToast(`Claim failed: ${err.message}`, 6000);
    } finally {
      claimBtn.disabled = false;
    }
  }

  typeSelect.addEventListener('change', refresh);
  refresh();

  const form = el('div', { class: 'modal' }, [
    el('h2', { text: 'New work item' }),
    el('div', { class: 'field' }, [el('label', { class: 'field-label', text: 'Type / template' }), typeSelect, parentNote]),
    el('div', { class: 'field' }, [el('label', { class: 'field-label', text: 'Title' }), titleInput]),
    el('div', { class: 'field' }, [
      el('label', { class: 'field-label', text: 'Generated ID' }),
      el('div', { class: 'create-id-row' }, [previewId, previewBlock]),
      previewNote,
    ]),
    claimBox,
    el('div', { class: 'modal-actions' }, [
      el('button', { class: 'btn-link', onclick: () => closeOverlay(), text: 'Cancel' }),
      createBtn,
    ]),
  ]);

  showOverlay(form);
  titleInput.focus();
}

async function createItem(template, title) {
  const model = store.model;
  let id;
  try {
    // Sequential max+1, or the next number inside this clone's block; never
    // an ID that another working copy could also generate.
    id = allocateId(model, template.type);
  } catch (err) {
    showToast(err.message, 8000);
    return;
  }
  const today = new Date().toISOString().slice(0, 10);

  // Start from template metadata (if any), then enforce identity/required fields
  // in canonical order (SPEC.md §8).
  const base = template.meta ? JSON.parse(JSON.stringify(template.meta)) : {};
  // With an epic focused, new work lands in it; a template's own parent wins.
  const focusParent = store.newItemParent(template.type);
  if (focusParent && (base.parent == null || base.parent === '')) base.parent = focusParent;
  const meta = {};
  for (const key of CANONICAL_ORDER) {
    if (key in base) meta[key] = base[key];
  }
  for (const key of Object.keys(base)) {
    if (!(key in meta)) meta[key] = base[key]; // keep any extra template fields
  }
  meta.id = id;
  meta.type = template.type;
  meta.title = title || 'Untitled';
  if (!meta.status) meta.status = model.workflow[0] || 'Backlog';
  meta.created = today;
  meta.updated = today;
  if (!meta.spec_version) meta.spec_version = model.specVersion || '1.0';
  // Ensure required keys exist even if no template was used.
  for (const k of ['priority', 'labels']) if (!(k in meta)) meta[k] = k === 'labels' ? [] : null;

  // Seed people fields from local preferences (config/user.local.yaml, SPEC §14).
  const local = model.local || {};
  const me = local.default_assignee || local.name;
  if (me) {
    if (meta.assignee == null || meta.assignee === '') meta.assignee = local.default_assignee || me;
    if (meta.reporter == null || meta.reporter === '') meta.reporter = local.default_assignee || me;
  }

  const body = template.body || '# Summary\n\n';
  const path = `items/${id}.md`;

  try {
    if (await store.state.fs.exists(path)) {
      showToast(`${id} already exists.`, 5000);
      return;
    }
    if (!(await flushOpenEditor())) return; // don't lose edits on the currently open item
    await store.addItem(path, meta, body);
    closeOverlay();
  } catch (err) {
    showToast(`Create failed: ${err.message}`, 6000);
  }
}

// --- Delete work item -------------------------------------------------------

function confirmDelete(path) {
  const id = path.split('/').pop().replace(/\.md$/i, '');
  const dialog = el('div', { class: 'modal' }, [
    el('h2', { text: 'Delete work item' }),
    el('p', { text: `Permanently delete ${id}? This removes the file from disk and cannot be undone.` }),
    el('div', { class: 'modal-actions' }, [
      el('button', { class: 'btn-link', onclick: () => closeOverlay(), text: 'Cancel' }),
      el('button', {
        class: 'btn-danger',
        onclick: async () => {
          try {
            await store.deleteItem(path);
            closeOverlay();
          } catch (err) {
            showToast(`Delete failed: ${err.message}`, 6000);
          }
        },
        text: 'Delete',
      }),
    ]),
  ]);
  showOverlay(dialog);
}

// --- Context overlay (read-only) -------------------------------------------

async function renderContextOverlay() {
  const path = store.state.contextPath;
  if (!path) return;
  // Render once per open.
  if (refs.overlay.dataset.context === path) return;
  refs.overlay.dataset.context = path;
  try {
    const text = await store.state.fs.readFile(path);
    const doc = el('div', { class: 'modal modal-context' }, [
      el('header', { class: 'context-header' }, [
        el('h2', { text: path.split('/').pop() }),
        el('button', { class: 'btn-close', onclick: () => closeOverlay(), text: '✕' }),
        el('span', { class: 'readonly-tag', text: 'read-only' }),
      ]),
      el('div', { class: 'markdown context-body', html: renderMarkdown(text) }),
    ]);
    showOverlay(doc, { keepContext: true });
  } catch (err) {
    showToast(`Could not open context: ${err.message}`, 5000);
    store.closeContext();
  }
}

// --- Preferences -----------------------------------------------------------

// Theme resolution order: a manual toggle (persisted in localStorage) wins over
// the repo's user.local.yaml value, which in turn falls back to dark. A theme is
// a base (dark | light) plus an optional "-aa" suffix for the accessible,
// WCAG AA contrast variant of that base; the two topbar buttons flip one part
// each and keep the other.
const THEME_KEY = 'workspec.theme';
const THEMES = ['dark', 'light', 'dark-aa', 'light-aa'];
function storedTheme() {
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    return null; // localStorage unavailable (e.g. private mode)
  }
}
function setTheme(theme) {
  const t = THEMES.includes(theme) ? theme : 'dark';
  const light = t.startsWith('light');
  const aa = t.endsWith('-aa');
  document.body.dataset.theme = t;
  refs.themeBtn.textContent = light ? '☾' : '☀';
  refs.themeBtn.title = light ? 'Switch to dark theme' : 'Switch to light theme';
  refs.contrastBtn.setAttribute('aria-pressed', String(aa));
  refs.contrastBtn.title = aa ? 'Switch to standard contrast' : 'Switch to high contrast (WCAG AA)';
}
function applyTheme(configTheme) {
  const stored = storedTheme();
  setTheme(THEMES.includes(stored) ? stored : configTheme || 'dark');
}
function saveTheme(theme) {
  setTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* ignore — the choice just won't persist across reloads */
  }
}
function toggleTheme() {
  const cur = document.body.dataset.theme;
  const base = cur.startsWith('light') ? 'dark' : 'light';
  saveTheme(base + (cur.endsWith('-aa') ? '-aa' : ''));
}
function toggleContrast() {
  const cur = document.body.dataset.theme;
  saveTheme(cur.endsWith('-aa') ? cur.slice(0, -3) : cur + '-aa');
}

// "Reopen the last repository automatically" (F1). Stored next to the theme
// choice in localStorage; off by default, because on most origins the browser
// still asks for permission on every page load.
const AUTO_REOPEN_KEY = 'workspec.autoReopen';
function storedAutoReopen() {
  try {
    return localStorage.getItem(AUTO_REOPEN_KEY) === '1';
  } catch {
    return false;
  }
}
function setAutoReopen(on) {
  try {
    if (on) localStorage.setItem(AUTO_REOPEN_KEY, '1');
    else localStorage.removeItem(AUTO_REOPEN_KEY);
  } catch {
    /* ignore — the choice just won't persist across reloads */
  }
  store.set({ autoReopen: !!on });
}

// Initial sort from board.yaml's `sort.default` (falls back to unsorted/desc).
function sortDefault(model) {
  const d = (model.board && model.board.sort && model.board.sort.default) || {};
  return { field: d.field || '', direction: d.direction === 'asc' ? 'asc' : 'desc' };
}

// Re-render the sidebar while keeping the search box focused and its caret in
// place — otherwise live filtering would steal focus on every keystroke.
function renderSidebarPreservingFocus() {
  const active = document.activeElement;
  const wasSearch = active && active.classList && active.classList.contains('search-input');
  const caret = wasSearch ? [active.selectionStart, active.selectionEnd] : null;
  refs.sidebarMount.replaceChildren(sidebar.render());
  if (wasSearch) {
    const input = refs.sidebarMount.querySelector('.search-input');
    if (input) {
      input.focus();
      if (caret[0] != null) {
        try { input.setSelectionRange(caret[0], caret[1]); } catch { /* non-text input */ }
      }
    }
  }
}

// Board scroll preservation across re-render (keyed by column status).
function captureBoardScroll() {
  const lists = {};
  refs.boardMount.querySelectorAll('.column-list').forEach((l) => {
    lists[l.dataset.status] = l.scrollTop;
  });
  return { left: refs.boardMount.scrollLeft, lists };
}
function restoreBoardScroll(scroll) {
  refs.boardMount.scrollLeft = scroll.left;
  refs.boardMount.querySelectorAll('.column-list').forEach((l) => {
    const top = scroll.lists[l.dataset.status];
    if (top != null) l.scrollTop = top;
  });
}

// --- Overlay & toast plumbing ----------------------------------------------

// Called when the overlay is closed without using one of its own buttons
// (Escape, a click outside it), so a dialog that is awaiting an answer can
// treat that as Cancel.
let overlayDismiss = null;

function showOverlay(content, { keepContext = false, onDismiss = null } = {}) {
  clear(refs.overlay);
  refs.overlay.append(content);
  refs.overlay.classList.add('open');
  if (!keepContext) refs.overlay.dataset.context = '';
  overlayDismiss = onDismiss;
  refs.overlay.onclick = (e) => {
    if (e.target === refs.overlay) closeOverlay();
  };
}

function closeOverlay() {
  const dismiss = overlayDismiss;
  overlayDismiss = null;
  refs.overlay.classList.remove('open');
  clear(refs.overlay);
  refs.overlay.dataset.context = '';
  if (store.state.contextPath) store.closeContext();
  if (dismiss) dismiss();
}

/**
 * The open editor could not save its edits and the user is about to leave the
 * item (STORY-000002): ask what to do. Resolves 'save' | 'discard' | 'cancel';
 * Cancel, Escape and a click outside the dialog all mean cancel. It is layered
 * over whatever overlay is already showing (the create dialog, say) and puts
 * that back afterwards, so cancelling loses nothing there either.
 */
function promptUnsaved({ id, reason }) {
  return new Promise((resolve) => {
    const before = {
      nodes: Array.from(refs.overlay.childNodes),
      open: refs.overlay.classList.contains('open'),
      context: refs.overlay.dataset.context || '',
      dismiss: overlayDismiss,
    };
    const finish = (choice) => {
      overlayDismiss = null;
      if (before.open) {
        clear(refs.overlay);
        refs.overlay.append(...before.nodes);
        refs.overlay.classList.add('open');
        refs.overlay.dataset.context = before.context;
        overlayDismiss = before.dismiss;
      } else {
        closeOverlay();
      }
      resolve(choice);
    };
    const saveBtn = el('button', { class: 'btn-primary', onclick: () => finish('save'), text: 'Save' });
    showOverlay(
      el('div', { class: 'modal' }, [
        el('h2', { text: 'Unsaved changes' }),
        el('p', { text: `${id} has changes that could not be saved: ${reason || 'unknown error'}.` }),
        el('p', { text: 'Save tries again, Discard throws the edits away, Cancel stays on the item with them.' }),
        el('div', { class: 'modal-actions' }, [
          el('button', { class: 'btn-link', onclick: () => finish('cancel'), text: 'Cancel' }),
          el('button', { class: 'btn-danger', onclick: () => finish('discard'), text: 'Discard' }),
          saveBtn,
        ]),
      ]),
      { onDismiss: () => finish('cancel') }
    );
    saveBtn.focus();
  });
}

let toastTimer = null;
function showToast(message, ms = 3000) {
  refs.toast.textContent = message;
  refs.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => refs.toast.classList.remove('show'), ms);
}

// --- Keyboard --------------------------------------------------------------

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!refs.openMenu.hidden) {
      closeOpenMenu();
    } else if (refs.overlay.classList.contains('open')) {
      closeOverlay();
    } else if (store.state.selectedPath) {
      editor.handleEscape();
    } else if (store.state.picked.length) {
      store.clearPicks();
    }
    return;
  }
  // Ctrl+S / Cmd+S saves the open item.
  if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
    if (store.state.selectedPath) {
      e.preventDefault();
      editor.save();
    }
  }
});

refs.openBtn.addEventListener('click', openRepository);
refs.openMenuBtn.addEventListener('click', () => toggleOpenMenu());
// Clicking anywhere outside the split button closes the recent-repositories menu.
document.addEventListener('click', (e) => {
  if (!refs.openMenu.hidden && !(e.target.closest && e.target.closest('.open-group'))) closeOpenMenu();
});
refs.refreshBtn.addEventListener('click', refreshRepository);
refs.themeBtn.addEventListener('click', toggleTheme);
refs.contrastBtn.addEventListener('click', toggleContrast);
// Clicking the floating-mode backdrop closes the open item (save-on-close guarded).
refs.editorBackdrop.addEventListener('click', () => editor.handleEscape());

// Apply any persisted theme immediately, before a repository is opened.
applyTheme();

// Surface unsupported browsers immediately.
if (!isSupported()) {
  document.body.classList.add('unsupported');
}

store.emit(); // initial paint

// List the remembered repositories and, when the preference is on, reopen the
// last one. A page load carries no user gesture, so the browser may refuse to
// prompt; then the entry is focused so a single Enter or click finishes it.
async function start() {
  store.set({ autoReopen: storedAutoReopen() });
  await refreshRecent();
  const last = store.state.recent[0];
  if (!store.state.autoReopen || !last || last.unavailable || !isSupported()) return;
  if (await openRecent(last, { silent: true })) return;
  const current = store.state.recent.find((r) => r.key === last.key);
  if (store.state.status !== 'idle' || !current || current.unavailable) return;
  const first = refs.boardMount.querySelector('.recent-open');
  if (first) first.focus();
  showToast(`Press Enter or click "${last.name}" to reopen it.`, 6000);
}
start();
})(window.WS = window.WS || {});
