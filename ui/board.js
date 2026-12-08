// ui/board.js
// Kanban board rendering and drag/drop (PROMPT.md §4.2, §4.5).
// Columns come from the workflow config; cards are filtered work items.

(function (WS) {
'use strict';

const { isMovable } = WS;
const { el, clear, renderRecentList, itemUsage, formatUsd, formatTokens, usageSummaryLines } = WS;

// dataTransfer type for a drag that carries several cards (a JSON array of paths).
const DRAG_TYPE = 'application/x-workspec-paths';

const TYPE_CLASS = {
  EPIC: 'type-epic',
  STORY: 'type-story',
  TASK: 'type-task',
  BUG: 'type-bug',
  SPIKE: 'type-spike',
};

class BoardView {
  constructor(store, { onOpenItem, onDeleteItem, onOpenRecent, onForgetRecent, onSetAutoReopen } = {}) {
    this.store = store;
    // Opening goes through a handler so the app can flush unsaved edits to the
    // previously open item first; falls back to a plain open.
    this.onOpenItem = onOpenItem || ((path) => this.store.open(path));
    this.onDeleteItem = onDeleteItem || (() => {});
    // Remembered repositories shown in the empty state (F1); the app owns the
    // reopen flow and the preference, the board only renders the list.
    this.onOpenRecent = onOpenRecent || null;
    this.onForgetRecent = onForgetRecent || (() => {});
    this.onSetAutoReopen = onSetAutoReopen || (() => {});
    this.root = el('div', { class: 'board', id: 'board' });
    // Where a Shift+click range starts: the last card picked or opened.
    this._anchor = null;
  }

  render() {
    const store = this.store;
    clear(this.root);
    if (!store.model) {
      this.root.append(this._emptyState());
      return this.root;
    }

    const { columns, orphans } = store.columns();
    const cols = [...columns];
    // First, not last: with several workflow columns the board scrolls
    // sideways, and a trailing column is off-screen, so cards whose status
    // matches no column looked missing rather than misfiled.
    if (orphans.length) cols.unshift({ name: '⚠ Unknown status', items: orphans, orphan: true });

    for (const col of cols) {
      this.root.append(this._renderColumn(col));
    }
    if (store.state.picked.length) this.root.append(this._selectionBar(columns));
    return this.root;
  }

  /** Every path a drag of `record` carries: the whole selection if the card is in it. */
  _dragPaths(record) {
    const picked = this.store.state.picked;
    return picked.includes(record.path) ? picked.slice() : [record.path];
  }

  /** Move cards and report the outcome in one toast; a successful move clears the selection. */
  async _move(paths, status) {
    const { moved, unchanged, failed } = await this.store.moveItems(paths, status);
    const label = (p) => {
      const r = this.store.model.items.get(p);
      return (r && r.meta && r.meta.id) || p.split('/').pop();
    };
    const parts = [];
    if (moved.length === 1 && paths.length === 1) parts.push(`Moved to ${status}`);
    else if (moved.length) parts.push(`Moved ${moved.length} item${moved.length === 1 ? '' : 's'} to ${status}`);
    if (failed.length) {
      parts.push(`${failed.length} failed: ` + failed.map((f) => `${label(f.path)} (${f.error.message})`).join('; '));
    }
    if (!moved.length && !failed.length && unchanged.length > 1) parts.push(`Already in ${status}`);
    const patch = {};
    if (parts.length) patch.message = (failed.length && !moved.length ? 'Move failed — ' : '') + parts.join(' · ');
    // Done cards leave the selection; the ones that failed stay picked for a retry.
    if (this.store.state.picked.length) {
      const retry = new Set(failed.map((f) => f.path));
      patch.picked = this.store.state.picked.filter((p) => retry.has(p));
    }
    if (Object.keys(patch).length) this.store.set(patch);
  }

  /**
   * Shown while cards are multi-selected: the count, a "Move to" column picker
   * (reaches columns scrolled off-screen, and works without a mouse) and Clear.
   */
  _selectionBar(columns) {
    const n = this.store.state.picked.length;
    const select = el('select', { class: 'selection-move', 'aria-label': 'Move selected items to column' }, [
      el('option', { value: '', text: 'Move to…' }),
      ...columns.map((c) => el('option', { value: c.name, text: c.name })),
    ]);
    select.addEventListener('change', () => {
      if (select.value) this._move(this.store.state.picked.slice(), select.value);
    });
    const clearBtn = el('button', { class: 'btn-secondary', text: 'Clear', title: 'Clear the selection (Esc)' });
    clearBtn.addEventListener('click', () => this.store.clearPicks());
    return el('div', { class: 'selection-bar', role: 'toolbar', 'aria-label': 'Selected items' }, [
      el('span', { class: 'selection-count', text: `${n} selected` }),
      select,
      clearBtn,
    ]);
  }

  /** Ctrl/Cmd toggles one card; Shift adds the run of cards between the anchor and this one, within a column. */
  _pick(record, card, { range }) {
    if (!isMovable(record)) {
      this.store.set({ message: `${record.meta.id || record.fileName} cannot be moved until its errors are fixed` });
      return;
    }
    if (range && this._anchor && this._anchor !== record.path) {
      const list = card.parentElement;
      const cards = [...list.querySelectorAll('.card')];
      const from = cards.findIndex((c) => c.dataset.path === this._anchor);
      const to = cards.indexOf(card);
      if (from !== -1) {
        const [a, b] = from < to ? [from, to] : [to, from];
        const paths = cards.slice(a, b + 1)
          .map((c) => c.dataset.path)
          .filter((p) => isMovable(this.store.model.items.get(p)));
        this._anchor = record.path;
        this.store.addPicks(paths);
        return;
      }
    }
    this._anchor = record.path;
    this.store.togglePick(record.path);
  }

  _renderColumn(col) {
    const list = el('div', { class: 'column-list', dataset: { status: col.name } });

    if (!col.orphan) {
      list.addEventListener('dragover', (e) => {
        e.preventDefault(); // required so the column is a valid drop target
        e.dataTransfer.dropEffect = 'move';
        list.classList.add('drag-over');
      });
      list.addEventListener('dragleave', (e) => {
        // dragleave also fires when moving onto a child card; only clear the
        // highlight when the pointer truly leaves the column.
        if (!list.contains(e.relatedTarget)) list.classList.remove('drag-over');
      });
      list.addEventListener('drop', async (e) => {
        e.preventDefault();
        list.classList.remove('drag-over');
        // A multi-card drag carries every path in DRAG_TYPE; text/plain holds
        // the first one, as a single-card drag always has.
        let paths = [];
        try {
          paths = JSON.parse(e.dataTransfer.getData(DRAG_TYPE) || '[]');
        } catch (_) { /* fall back to text/plain */ }
        if (!Array.isArray(paths) || !paths.length) {
          const one = e.dataTransfer.getData('text/plain');
          paths = one ? [one] : [];
        }
        if (paths.length) await this._move(paths, col.name);
      });
    }

    for (const record of col.items) list.append(this._renderCard(record));

    // Cost subtotal of the visible cards (same switch as the card chip).
    const sub = this._showCost() ? this.store.columnUsage(col.items) : null;
    let subtotal = null;
    if (sub && sub.runs > 0) {
      subtotal = el('span', {
        class: 'column-cost',
        title: sub.priced
          ? 'Cost of the cards in this column (list-price equivalent)'
          : 'At least this much; some runs are unpriced',
        text: sub.priced ? formatUsd(sub.cost) : `≥ ${formatUsd(sub.knownCost)}`,
      });
    }

    return el('section', { class: 'column' + (col.orphan ? ' column-orphan' : '') }, [
      el('header', { class: 'column-header' }, [
        el('span', { class: 'column-title', text: col.name }),
        subtotal,
        el('span', { class: 'column-count', text: String(col.items.length) }),
      ]),
      list,
    ]);
  }

  _renderCard(record) {
    const m = record.meta || {};
    const type = String(m.type || '').toUpperCase();
    const hasErrors = record.errors && record.errors.length > 0;

    const selected = this.store.state.selectedPath === record.path;
    const picked = this.store.state.picked.includes(record.path);
    const card = el('article', {
      class: 'card' + (hasErrors ? ' card-error' : '') + (selected ? ' selected' : '') + (picked ? ' picked' : ''),
      dataset: { path: record.path },
      tabindex: '0',
      role: 'button',
      'aria-pressed': picked ? 'true' : 'false',
      title: hasErrors ? record.errors.join('\n') : 'Open (Ctrl/⌘+click or Shift+click to select several)',
    });
    // Set the IDL property (not the attribute): `draggable` is an enumerated
    // attribute, so `draggable=""` would map to "auto" and an <article> would
    // not be draggable. Assigning the property reliably enables HTML5 drag.
    // A card whose only error is an unknown status can still be dragged:
    // dropping it on a real column is how that error gets fixed.
    const movable = isMovable(record);
    card.draggable = movable;

    card.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        e.preventDefault(); // no text selection on Shift+click
        this._pick(record, card, { range: e.shiftKey });
        return;
      }
      // A plain click opens the card and drops any multi-selection, as in a file manager.
      this.store.clearPicks();
      this._anchor = record.path;
      this.onOpenItem(record.path);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        // Ctrl/Cmd+Space (or +Enter) is the keyboard toggle for the selection.
        if (e.metaKey || e.ctrlKey) this._pick(record, card, { range: false });
        else this.onOpenItem(record.path);
      }
    });
    if (movable) {
      card.addEventListener('dragstart', (e) => {
        const paths = this._dragPaths(record);
        e.dataTransfer.setData('text/plain', paths[0]);
        e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(paths));
        e.dataTransfer.effectAllowed = 'move';
        const cards = paths.length > 1
          ? [...this.root.querySelectorAll('.card.picked')]
          : [card];
        for (const c of cards) c.classList.add('dragging');
        if (paths.length > 1) this._setDragBadge(e, paths.length);
      });
      card.addEventListener('dragend', () => {
        for (const c of this.root.querySelectorAll('.card.dragging')) c.classList.remove('dragging');
      });
    }

    const del = el('button', {
      class: 'card-delete',
      title: 'Delete item',
      'aria-label': `Delete ${m.id || record.fileName}`,
      text: '🗑',
    });
    // Don't let the delete button open the card or start a drag.
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onDeleteItem(record.path);
    });
    del.addEventListener('pointerdown', (e) => e.stopPropagation());

    const idLine = el('div', { class: 'card-id-row' }, [
      el('span', { class: `card-type ${TYPE_CLASS[type] || ''}`, text: type || '—' }),
      el('span', { class: 'card-id', text: String(m.id || record.fileName) }),
      del,
    ]);

    card.append(idLine);
    card.append(el('div', { class: 'card-title', text: String(m.title || '(untitled)') }));

    // Parent breadcrumb (hierarchy context without breaking the status columns).
    if (m.parent) {
      const parentId = String(m.parent);
      const parentPath = `items/${parentId}.md`;
      const exists = this.store.model.items.has(parentPath);
      const crumb = el('button', {
        class: 'card-parent' + (exists ? '' : ' missing'),
        title: exists ? `Open parent ${parentId}` : `Parent ${parentId} not found`,
        text: `↳ ${parentId}`,
      });
      crumb.disabled = !exists;
      // Don't let the breadcrumb open this card or start a drag.
      crumb.addEventListener('click', (e) => {
        e.stopPropagation();
        if (exists) this.onOpenItem(parentPath);
      });
      crumb.addEventListener('pointerdown', (e) => e.stopPropagation());
      card.append(crumb);
    }

    // With an epic focused, flag dependencies that hold this card up from
    // outside the focused board (README "Epic focus").
    const outside = this.store.outsideBlockers(record);
    if (outside.length) {
      card.append(
        el('div', {
          class: 'card-blocked-outside',
          title: `Held up by work outside this epic that is not done (depends_on, or their blocks):\n${outside.join('\n')}`,
          text: `⛓ blocked outside epic (${outside.length})`,
        })
      );
    }

    const metaRow = el('div', { class: 'card-meta' });
    if (m.priority) {
      metaRow.append(
        el('span', { class: `pill priority-${String(m.priority).toLowerCase()}`, text: String(m.priority) })
      );
    }
    if (m.assignee) metaRow.append(el('span', { class: 'pill assignee', text: `@${m.assignee}` }));
    if (Array.isArray(m.labels)) {
      for (const label of m.labels) metaRow.append(el('span', { class: 'pill label', text: String(label) }));
    }
    // AI usage chip (SPEC.md §18.2, PROMPT.md §4.10): cost when every run is
    // priced, else total tokens; red once the item is over its budget. Hover
    // for tokens by kind, models, handles and the budget line.
    const usage = this._showCost() ? itemUsage(record, this.store.model) : null;
    if (usage && usage.runs > 0) {
      metaRow.append(
        el('span', {
          class: 'pill cost' + (usage.overBudget ? ' over-budget' : ''),
          text: usage.priced ? formatUsd(usage.cost) : `${formatTokens(usage.totalTokens)} tok`,
          title: usageSummaryLines(usage).join('\n'),
        })
      );
    }
    if (metaRow.childNodes.length) card.append(metaRow);

    if (hasErrors) {
      card.append(el('div', { class: 'card-error-badge', text: `⚠ ${record.errors.length} error(s)` }));
    }
    return card;
  }

  /** Use an "N items" chip as the drag image, so a multi-card drag says what it carries. */
  _setDragBadge(e, n) {
    const badge = el('div', { class: 'drag-badge', text: `${n} items` });
    document.body.append(badge);
    e.dataTransfer.setDragImage(badge, 12, 12);
    // The browser snapshots the image synchronously; the node can go next tick.
    setTimeout(() => badge.remove(), 0);
  }

  /**
   * board.yaml `settings.card_fields` may leave out `cost` to hide the usage
   * chip; with no list at all the chip shows whenever an item has runs. The
   * other entries of that list are not honoured yet (docs/REVIEW-2026-09.md §4
   * finding 12).
   */
  _showCost() {
    const settings = (this.store.model && this.store.model.board && this.store.model.board.settings) || {};
    const fields = settings.card_fields;
    return !Array.isArray(fields) || fields.map(String).includes('cost');
  }

  _emptyState() {
    const { recent = [], autoReopen = false } = this.store.state;
    const empty = el('div', { class: 'board-empty' }, [
      el('h2', { text: 'No repository loaded' }),
      el('p', { text: 'Open a .workspec folder to get started.' }),
    ]);
    // The recent list (and its auto-reopen preference) only appears once there
    // is something to reopen, so a first visit stays a single call to action.
    if (this.onOpenRecent && recent.length) {
      empty.append(
        renderRecentList({
          entries: recent,
          autoReopen,
          onOpen: this.onOpenRecent,
          onForget: this.onForgetRecent,
          onSetAutoReopen: this.onSetAutoReopen,
        })
      );
    }
    return empty;
  }
}

Object.assign(WS, { BoardView });
})(window.WS = window.WS || {});
