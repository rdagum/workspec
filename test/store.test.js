// test/store.test.js — state/store.js filters and facets (PROMPT.md §4.6),
// driven against a hand-built model so no filesystem is involved.

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadWS, PURE_MODULES } = require('./load.js');

const WS = loadWS([...PURE_MODULES, 'state/store.js']);
const { Store } = WS;

function record(id, meta) {
  const [type] = id.split('-');
  return {
    path: `items/${id}.md`,
    fileName: `${id}.md`,
    meta: { id, type, title: id, status: 'Backlog', ...meta },
    errors: [],
    warnings: [],
  };
}

function storeWith(records) {
  const store = new Store();
  const items = new Map(records.map((r) => [r.path, r]));
  store.state.model = { workflow: ['Backlog', 'Done'], items, itemsById: new Map(), board: { settings: {} } };
  return store;
}

const RECORDS = [
  record('STORY-000001', { priority: 'low', assignee: 'alice' }),
  record('STORY-000002', { priority: 'critical', assignee: 'bjorn' }),
  record('BUG-000001', { priority: 'high', labels: ['urgent'] }),
  record('TASK-000001', { priority: 'medium' }),
  record('TASK-000002', { priority: 'someday' }),
  record('SPIKE-000001', {}),
];

describe('store: priority filter', () => {
  it('starts empty and is part of the filter set', () => {
    const store = storeWith(RECORDS);
    assert.equal(store.state.filters.priority, '');
    assert.equal(store.filteredItems().length, RECORDS.length);
  });

  it('keeps only items whose priority matches exactly', () => {
    const store = storeWith(RECORDS);
    store.setFilter('priority', 'high');
    assert.deepEqual(
      store.filteredItems().map((r) => r.meta.id),
      ['BUG-000001']
    );
    store.setFilter('priority', 'nope');
    assert.equal(store.filteredItems().length, 0);
  });

  it('combines with the other filters', () => {
    const store = storeWith(RECORDS);
    store.setFilter('type', 'STORY');
    store.setFilter('priority', 'critical');
    assert.deepEqual(store.filteredItems().map((r) => r.meta.id), ['STORY-000002']);
    store.setFilter('assignee', 'alice');
    assert.equal(store.filteredItems().length, 0);
  });

  it('is reset by clearFilters', () => {
    const store = storeWith(RECORDS);
    store.setFilter('priority', 'low');
    store.clearFilters();
    assert.equal(store.state.filters.priority, '');
    assert.equal(store.filteredItems().length, RECORDS.length);
  });

  it('lists facet values most urgent first, then unranked values alphabetically', () => {
    const store = storeWith(RECORDS);
    assert.deepEqual(store.facets().priority, ['critical', 'high', 'medium', 'low', 'someday']);
  });

  it('emits to subscribers when the filter changes', () => {
    const store = storeWith(RECORDS);
    let calls = 0;
    store.subscribe(() => calls++);
    store.setFilter('priority', 'medium');
    assert.equal(calls, 1);
  });
});

describe('store: saveItem honours the round-trip guard (record.lossy)', () => {
  const { parseItem } = WS;
  // CRLF and a BOM, so "verbatim" is checked byte for byte.
  const RAW = [
    '﻿---', 'id: STORY-000042', 'type: STORY', 'title: &t Anchored', 'status: Backlog',
    'created: 2026-10-19', 'updated: 2026-10-19', 'spec_version: 1.0', '---', '', 'Body', '',
  ].join('\r\n');
  const FM_LF = 'id: STORY-000042\ntype: STORY\ntitle: &t Anchored\nstatus: Backlog\ncreated: 2026-10-19\nupdated: 2026-10-19\nspec_version: 1.0';

  function setup(raw) {
    const rec = parseItem('items/STORY-000042.md', raw);
    const store = storeWith([rec]);
    const written = {};
    store.state.fs = { writeFile: async (p, text) => { written[p] = text; } };
    return { store, rec, written };
  }

  it('writes the file back byte for byte and ignores the meta it is given', async () => {
    const { store, rec, written } = setup(RAW);
    assert.equal(rec.lossy, true);
    await store.saveItem(rec.path, { id: 'STORY-000042', title: 'from the form' }, rec.body);
    assert.equal(written[rec.path], RAW);
    assert.equal(rec.raw, RAW);
    assert.equal(rec.meta.title, '&t Anchored');
  });

  it('writes the raw editor text verbatim, in the file\'s own line endings', async () => {
    const { store, rec, written } = setup(RAW);
    await store.saveItem(rec.path, rec.meta, '\nNew body\n', FM_LF.replace('Anchored', 'Renamed'));
    assert.equal(written[rec.path], RAW.replace('Anchored', 'Renamed').replace('\r\nBody\r\n', '\nNew body\n'));
    assert.equal(rec.meta.title, '&t Renamed');
    assert.equal(rec.lossy, true, 'still lossy: the anchor is still there');
    assert.ok(rec.warnings.some((w) => /raw YAML only/.test(w)));
  });

  it('re-parses what it wrote, so fixing the YAML clears the flag', async () => {
    const { store, rec } = setup(RAW);
    await store.saveItem(rec.path, rec.meta, rec.body, FM_LF.replace('&t Anchored', 'Plain'));
    assert.equal(rec.lossy, false);
    assert.deepEqual(rec.errors, []);
    assert.deepEqual(rec.warnings, []);
    assert.equal(rec.meta.title, 'Plain');
  });

  it('keeps front matter that does not parse verbatim when only the body changes', async () => {
    const broken = RAW.replace('title: &t Anchored', 'title: t\r\n   oops: 1');
    const { store, rec, written } = setup(broken);
    assert.equal(rec.lossy, true);
    assert.deepEqual(rec.meta, {});
    await store.saveItem(rec.path, rec.meta, '\r\nEdited body\r\n');
    assert.equal(written[rec.path], broken.replace('Body', 'Edited body'));
    assert.match(rec.errors[0], /^YAML parse error: line 5: unexpected indentation/);
  });

  it('still serializes a record that is not lossy from its meta', async () => {
    const { store, rec, written } = setup(RAW.replace('&t ', ''));
    assert.equal(rec.lossy, false);
    await store.saveItem(rec.path, { ...rec.meta, title: 'From the form' }, rec.body);
    assert.match(written[rec.path], /^---\nid: STORY-000042\n[\s\S]*^title: From the form$/m);
  });

  it('refuses a drag/drop that would have to re-serialize a lossy record', async () => {
    const { store, rec, written } = setup(RAW.replace('status: Backlog\r\n', ''));
    await assert.rejects(store.moveItem(rec.path, 'Done'), /raw YAML/);
    assert.deepEqual(written, {});
  });
});

describe('store: moving an item out of an unknown status', () => {
  const { parseItem, validateItem, isMovable } = WS;
  const RAW = '---\nid: STORY-000186\ntype: STORY\ntitle: Misfiled\nstatus: In Review\n' +
    'created: 2026-12-04\nupdated: 2026-12-08\nspec_version: 1.0\n---\nBody\n';

  function setup(raw) {
    const rec = parseItem('items/STORY-000186.md', raw);
    const store = storeWith([rec]);
    validateItem(rec, store.model.workflow); // as loadRepository does, once columns are known
    rec.errors = [...new Set(rec.errors)];
    const written = {};
    store.state.fs = { writeFile: async (p, text) => { written[p] = text; } };
    return { store, rec, written };
  }

  it('lets a card whose only error is its status be dragged', () => {
    const { rec } = setup(RAW);
    assert.deepEqual(rec.errors, ['Status "In Review" is not a configured workflow column.']);
    assert.equal(isMovable(rec), true);
  });

  it('keeps a card with any other error fixed in place', () => {
    const { rec } = setup(RAW.replace('id: STORY-000186', 'id: STORY-000187'));
    assert.equal(rec.errors.length, 2);
    assert.equal(isMovable(rec), false);
  });

  it('rewrites only the status line and clears the error on drop', async () => {
    const { store, rec, written } = setup(RAW);
    assert.equal(await store.moveItem(rec.path, 'Done'), true);
    assert.equal(written[rec.path], RAW.replace('status: In Review', 'status: Done'));
    assert.deepEqual(rec.errors, []);
    assert.equal(store.columns().orphans.length, 0);
  });

  it('still reports a status error when the target is not a column either', async () => {
    const { store, rec } = setup(RAW);
    await store.moveItem(rec.path, 'Nowhere');
    assert.deepEqual(rec.errors, ['Status "Nowhere" is not a configured workflow column.']);
  });
});

describe('store: multi-selection and batch moves', () => {
  const { parseItem } = WS;
  const raw = (id, status) => `---\nid: ${id}\ntype: STORY\ntitle: ${id}\nstatus: ${status}\n` +
    'created: 2026-12-08\nupdated: 2026-12-08\nspec_version: 1.0\n---\nBody\n';

  function setup() {
    const recs = ['STORY-000001', 'STORY-000002', 'STORY-000003'].map((id) =>
      parseItem(`items/${id}.md`, raw(id, 'Backlog')));
    const store = storeWith(recs);
    const written = {};
    store.state.fs = { writeFile: async (p, text) => { written[p] = text; } };
    let emits = 0;
    store.subscribe(() => emits++);
    return { store, recs, written, emits: () => emits };
  }

  it('toggles and adds picks without duplicates', () => {
    const { store, recs } = setup();
    store.togglePick(recs[0].path);
    store.addPicks([recs[0].path, recs[1].path]);
    assert.deepEqual(store.state.picked, [recs[0].path, recs[1].path]);
    store.togglePick(recs[0].path);
    assert.deepEqual(store.state.picked, [recs[1].path]);
    store.clearPicks();
    assert.deepEqual(store.state.picked, []);
  });

  it('drops picks a filter hides or a reload removes', () => {
    const { store, recs } = setup();
    store.addPicks(recs.map((r) => r.path));
    store.setFilter('text', 'STORY-000002');
    assert.deepEqual(store.state.picked, [recs[1].path]);
    store.set({ model: null });
    assert.deepEqual(store.state.picked, []);
  });

  it('moves every card with a status-line patch and renders once', async () => {
    const { store, recs, written, emits } = setup();
    const before = emits();
    const result = await store.moveItems(recs.map((r) => r.path), 'Done');
    assert.deepEqual(result.moved, recs.map((r) => r.path));
    assert.equal(emits() - before, 1);
    for (const r of recs) {
      assert.equal(written[r.path], raw(r.meta.id, 'Done'));
      assert.equal(r.meta.status, 'Done');
    }
  });

  it('keeps going past a card that fails, and reports cards already there', async () => {
    const { store, recs, written } = setup();
    await store.moveItem(recs[2].path, 'Done');
    store.state.fs.writeFile = async (p, text) => {
      if (p === recs[0].path) throw new Error('disk full');
      written[p] = text;
    };
    const result = await store.moveItems(recs.map((r) => r.path), 'Done');
    assert.deepEqual(result.moved, [recs[1].path]);
    assert.deepEqual(result.unchanged, [recs[2].path]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].path, recs[0].path);
    assert.match(result.failed[0].error.message, /disk full/);
    assert.equal(recs[0].meta.status, 'Backlog'); // the failed card is untouched in memory
  });
});
