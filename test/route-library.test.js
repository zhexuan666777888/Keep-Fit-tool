import assert from "node:assert/strict";
import { test } from "node:test";
import { createRouteStore } from "../public/route-store.js";

function sampleRoute() {
  return {
    version: 1,
    segments: [
      [{ lat: 23, lng: 114, ele: 0, time: "2026-12-02T07:30:00+08:00" }, { lat: 23.01, lng: 114 }],
      [],
      [{ lat: 23.02, lng: 114.01 }, { lat: 23.02, lng: 114.03 }],
    ],
    activeSegment: 2,
    lapCount: 1.5,
    smoothness: 4,
  };
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test("named routes survive reopening and keep full, independent snapshots out of the list", async () => {
  const scope = { localStorage: memoryStorage() };
  scope.localStorage.setItem("fit_route_draft_v1", "untouched");
  const store = createRouteStore(scope);
  const original = sampleRoute();
  const saving = store.create("  操场  ", original);
  original.segments[0][0].lat = 35;
  const first = await saving;
  const second = await store.create("操场", original);
  assert.notEqual(first.id, second.id);
  const reopened = createRouteStore(scope);
  const entries = await reopened.list();
  assert.equal(entries.length, 2);
  assert.equal(first.name, "操场");
  assert.doesNotMatch(JSON.stringify(entries), /"segments"/);
  assert.deepEqual(await reopened.read(first.id, 1), sampleRoute());
  assert.deepEqual(await reopened.read(second.id, 1), original);
  assert.equal(scope.localStorage.getItem("fit_route_draft_v1"), "untouched");
});

test("each segment starts a separate SVG subpath and isolated points stay visible", async () => {
  const store = createRouteStore({ localStorage: memoryStorage() });
  const snapshot = sampleRoute();
  snapshot.segments.push([{ lat: 23, lng: 114 }]);
  const route = await store.create("分段", snapshot);
  const [preview] = route.versions;
  assert.equal(preview.pointCount, 5);
  assert.equal(preview.segmentCount, 3);
  assert.equal(preview.path.match(/M/g).length, 3);
  assert.doesNotMatch(preview.path, /NaN|Infinity/);
  const single = await store.create("一点", { ...snapshot, activeSegment: 0, segments: [snapshot.segments.at(-1)] });
  assert.match(single.versions[0].path, /^M[\d. ,]+[Ll]/);
  assert.doesNotMatch(single.versions[0].path, /NaN|Infinity/);
});

test("thumbnail sampling never changes the full route or drops the ends of long segments", async () => {
  const points = Array.from({ length: 1000 }, (point, index) => ({ lat: 23, lng: 110 + index / 1000 }));
  const snapshot = { ...sampleRoute(), segments: [points, [], [...points].reverse()] };
  const store = createRouteStore({ localStorage: memoryStorage() });
  const saved = await store.create("往返", snapshot);
  const [outbound, inbound] = saved.versions[0].path.split("M").slice(1);
  assert.ok(outbound.split("L").length < 200);
  assert.equal(outbound.split("L").at(-1), inbound.split("L")[0]);
  assert.deepEqual(await store.read(saved.id, 1), snapshot);
  await assert.rejects(store.create("太长", { ...snapshot, segments: Array(21).fill(points) }), /20000/);
});

test("rename and favorite preserve history, restoring appends a version without discarding edits", async () => {
  const store = createRouteStore({ localStorage: memoryStorage() });
  const { id } = await store.create("一号", sampleRoute());
  const edited = { ...sampleRoute(), lapCount: 3, activeSegment: 0 };
  await store.saveVersion(id, edited);
  await store.rename(id, "  校园北门  ");
  await store.toggleFavorite(id);
  const restored = await store.restoreVersion(id, 1);
  assert.equal(restored.name, "校园北门");
  assert.equal(restored.favorite, true);
  assert.equal(restored.versions.length, 3);
  assert.deepEqual(await store.read(id, 2), edited);
  assert.deepEqual(await store.read(id, 3), sampleRoute());
  await assert.rejects(store.restoreVersion(id, 4), /版本/);
  assert.equal((await store.list())[0].versions.length, 3);
});

test("copy starts with the latest version and survives removal of the original and its versions", async () => {
  const store = createRouteStore({ localStorage: memoryStorage() });
  const { id } = await store.create("操场", sampleRoute());
  const latest = { ...sampleRoute(), smoothness: 0 };
  await store.saveVersion(id, latest);
  await store.toggleFavorite(id);
  const copy = await store.copy(id);
  assert.notEqual(copy.id, id);
  assert.match(copy.name, /操场.*副本/);
  assert.equal(copy.favorite, false);
  assert.equal(copy.versions.length, 1);
  await store.remove(id);
  assert.deepEqual(await store.list(), [copy]);
  assert.deepEqual(await store.read(copy.id, 1), latest);
  await assert.rejects(store.read(id, 1), /不存在|已删除/);
  await assert.rejects(store.read(id, 2), /不存在|已删除/);
  await assert.rejects(store.rename(id, "已删除的路线"), /不存在|已删除/);
});

test("invalid names and empty or malformed snapshots cannot change saved routes", async () => {
  const store = createRouteStore({ localStorage: memoryStorage() });
  const saved = await store.create("操场", sampleRoute());
  await assert.rejects(store.create("  ", sampleRoute()), /名称/);
  await assert.rejects(store.rename(saved.id, "\t"), /名称/);
  for (const override of [
    { segments: [[], []], activeSegment: 0 },
    { segments: [[{ lat: 23, lng: NaN }]], activeSegment: 0 },
    { segments: [[{ lat: 91, lng: 114 }]], activeSegment: 0 },
    { version: 2 },
    { activeSegment: 4 },
  ]) {
    await assert.rejects(store.saveVersion(saved.id, { ...sampleRoute(), ...override }));
  }
  assert.deepEqual(await store.list(), [saved]);
});

test("unavailable, corrupt and full storage report errors without replacing earlier data", async () => {
  await assert.rejects(createRouteStore({}).list(), /存储/);
  const denied = { get localStorage() { throw new DOMException("blocked", "SecurityError"); } };
  await assert.rejects(createRouteStore(denied).list(), /存储/);
  const corrupt = { getItem: () => "{", setItem: () => assert.fail("overwrote corrupt data") };
  await assert.rejects(createRouteStore({ localStorage: corrupt }).create("路线", sampleRoute()), /损坏|读取/);
  const localStorage = memoryStorage();
  const store = createRouteStore({ localStorage });
  const saved = await store.create("操场", sampleRoute());
  localStorage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  await assert.rejects(store.saveVersion(saved.id, sampleRoute()), /空间不足/);
  assert.deepEqual(await store.list(), [saved]);
});

function memoryDatabase() {
  const tables = new Map();
  function request(result) {
    const pending = { result };
    queueMicrotask(() => pending.onsuccess?.({ target: pending }));
    return pending;
  }
  const database = {
    createObjectStore(name) {
      tables.set(name, new Map());
    },
    transaction(names, mode) {
      const staged = structuredClone(tables);
      const transaction = {
        objectStore(name) {
          assert.ok(names.includes(name));
          const table = staged.get(name);
          return {
            getAll: () => request([...table.values()]),
            get: key => request(table.get(key)),
            put: (value, key) => request(table.set(key, value)),
            delete: key => request(table.delete(key)),
          };
        },
        abort() { transaction.aborted = true; },
      };
      setImmediate(() => {
        if (database.full && mode === "readwrite") {
          transaction.error = new DOMException("full", "QuotaExceededError");
          transaction.aborted = true;
        }
        if (transaction.aborted) return transaction.onabort?.();
        if (mode === "readwrite") {
          for (const [name, table] of staged) tables.set(name, table);
        }
        transaction.oncomplete?.();
      });
      return transaction;
    },
    close() {},
    open() {
      const opening = { result: database };
      queueMicrotask(() => {
        if (!tables.size) opening.onupgradeneeded({ target: opening });
        opening.onsuccess({ target: opening });
      });
      return opening;
    },
  };
  return database;
}

test("IndexedDB wins over localStorage and a late transaction abort never reports a successful save", async () => {
  const indexedDB = memoryDatabase();
  const scope = { indexedDB, localStorage: { setItem: () => assert.fail("unexpected fallback write") } };
  const store = createRouteStore(scope);
  const initial = await store.create("操场", sampleRoute());
  const updated = await store.saveVersion(initial.id, { ...sampleRoute(), lapCount: 2 });
  indexedDB.full = true;
  await assert.rejects(store.saveVersion(initial.id, sampleRoute()), /空间不足/);
  const reopened = createRouteStore(scope);
  assert.deepEqual(await reopened.list(), [updated]);
  assert.equal((await reopened.read(initial.id, 2)).lapCount, 2);
  indexedDB.full = false;
  await reopened.remove(initial.id);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.read(initial.id, 2), /不存在|已删除/);
});

test("denied IndexedDB can fall back, but blocked upgrades and quota failures do not fork the library", async () => {
  const localStorage = memoryStorage();
  const denied = { get indexedDB() { throw new DOMException("blocked", "SecurityError"); }, localStorage };
  const store = createRouteStore(denied);
  const saved = await store.create("东操场", sampleRoute());
  await Promise.all([store.saveVersion(saved.id, sampleRoute()), store.saveVersion(saved.id, sampleRoute())]);
  assert.equal((await store.list())[0].versions.length, 3);

  const blocked = {
    open() {
      const opening = {};
      queueMicrotask(() => opening.onblocked?.());
      return opening;
    },
  };
  await assert.rejects(createRouteStore({ indexedDB: blocked, localStorage }).list(), /其他页面|其他标签/);
  const full = { open() { throw new DOMException("full", "QuotaExceededError"); } };
  await assert.rejects(createRouteStore({ indexedDB: full, localStorage }).list(), /空间不足/);
});

class Control extends EventTarget {
  children = [];
  dataset = {};
  attributes = new Map();
  value = "";
  textContent = "";

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  focus() { document.activeElement = this; }
  select() { this.focus(); }
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event("close")); }
  fire(type = "click") {
    if (!this.disabled) this.dispatchEvent(new Event(type, { cancelable: true }));
    return new Promise(resolve => setImmediate(resolve));
  }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find(predicate);
      if (found) return found;
    }
  }
}

async function openLibrary(context, callbacks = {}, scope = { localStorage: memoryStorage() }) {
  const { createRouteLibrary } = await import("../public/route-library.js");
  const dialog = new Control();
  const controls = { routeLibrary: dialog, openLibrary: new Control() };
  Object.defineProperty(dialog, "innerHTML", {
    set(markup) {
      for (const match of markup.matchAll(/\bid="([^"]+)"/g)) controls[match[1]] = new Control();
    },
  });
  const previousDocument = globalThis.document;
  globalThis.document = {
    defaultView: scope,
    getElementById: id => controls[id],
    createElement: () => new Control(),
    createElementNS: () => new Control(),
  };
  context.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  const messages = [];
  const loaded = [];
  createRouteLibrary({
    getSnapshot: sampleRoute,
    getPrevious: () => null,
    loadSnapshot: snapshot => loaded.push(snapshot),
    notify: (message, isError = false) => messages.push({ message, isError }),
    ...callbacks,
  });
  await controls.openLibrary.fire();
  assert.equal(dialog.open, true);
  assert.ok(controls.libraryTitle);
  const rows = () => controls.libraryList.children.filter(item => item.dataset.routeId);
  const action = (name, row = rows()[0]) => {
    const button = row?.find(element => element.dataset.action === name);
    assert.ok(button, `Expected a ${name} control`);
    return button;
  };
  async function save(name) {
    controls.libraryName.value = name;
    await controls.libraryName.fire("input");
    assert.equal(controls.librarySave.disabled, false);
    await controls.libraryCreate.fire("submit");
  }
  return { controls, dialog, messages, loaded, rows, action, save, store: createRouteStore(scope) };
}

test("empty routes disable both save paths and old drafts can be restored independently of storage", async context => {
  const previous = sampleRoute();
  const empty = () => ({ ...sampleRoute(), segments: [[], []], activeSegment: 0 });
  const scope = { localStorage: memoryStorage() };
  await createRouteStore(scope).create("操场", sampleRoute());
  const { controls, action, loaded, dialog } = await openLibrary(context, {
    getSnapshot: empty, getPrevious: () => previous,
  }, scope);
  assert.equal(controls.librarySave.disabled, true);
  await action("more").fire();
  assert.equal(action("save-version").disabled, true);
  await controls.libraryPrevious.fire();
  assert.deepEqual(loaded, [previous]);
  assert.notEqual(loaded[0], previous);
  assert.equal(dialog.open, false);
});

test("search combines with favorites and names are rendered as text", async context => {
  const { controls, rows, action, save } = await openLibrary(context);
  assert.equal(controls.libraryPrevious.hidden, true);
  await save("A区 <北门>");
  assert.ok(rows()[0].find(element => element.textContent === "A区 <北门>"));
  await action("favorite").fire();
  await save("B区");
  await controls.libraryFavorites.fire();
  assert.equal(rows().length, 1);
  assert.equal(action("favorite").getAttribute("aria-pressed"), "true");
  controls.librarySearch.value = "  b区 ";
  await controls.librarySearch.fire("input");
  assert.equal(rows().length, 0);
  await controls.libraryFavorites.fire();
  assert.equal(rows().length, 1);
  await action("more").fire();
  await action("copy").fire();
  assert.equal(rows().length, 3);
});

test("renaming and deleting require explicit submission and deletion can be cancelled", async context => {
  const { rows, action, save, store } = await openLibrary(context);
  await save("旧名称");
  await action("more").fire();
  await action("rename").fire();
  const input = rows()[0].find(element => element.id === "libraryRename");
  input.value = "新名称";
  await rows()[0].find(element => element.id === "libraryRenameForm").fire("submit");
  assert.equal((await store.list())[0].name, "新名称");
  await action("more").fire();
  await action("delete").fire();
  assert.equal((await store.list()).length, 1);
  await action("cancel").fire();
  assert.equal((await store.list()).length, 1);
  await action("more").fire();
  await action("delete").fire();
  await action("confirm-delete").fire();
  assert.deepEqual(await store.list(), []);
  assert.equal(rows().length, 0);
});

test("saving again takes fresh editor data and history restoration preserves the intervening version", async context => {
  let current = sampleRoute();
  const { action, save, store, loaded } = await openLibrary(context, { getSnapshot: () => current });
  await save("校门");
  current = { ...sampleRoute(), lapCount: 5 };
  await action("more").fire();
  await action("save-version").fire();
  await action("more").fire();
  await action("history").fire();
  await action("restore-version").fire();
  const [route] = await store.list();
  assert.equal(route.versions.length, 3);
  assert.deepEqual(await store.read(route.id, 2), current);
  assert.equal(loaded.length, 0);
  await action("load").fire();
  assert.deepEqual(loaded, [sampleRoute()]);
});

test("load exceptions are visible in the dialog and notify the workbench without closing", async context => {
  let failing = true;
  const { dialog, messages, save, action, controls } = await openLibrary(context, {
    getPrevious: sampleRoute,
    loadSnapshot() { if (failing) throw new Error("编辑器拒绝载入"); },
  });
  await save("操场");
  for (const button of [action("load"), controls.libraryPrevious]) {
    await button.fire();
    assert.equal(dialog.open, true);
    assert.equal(messages.at(-1).isError, true);
    assert.match(controls.libraryStatus.textContent, /编辑器拒绝载入/);
  }
  failing = false;
  await action("load").fire();
  assert.equal(dialog.open, false);
  assert.equal(messages.at(-1).isError, false);
});

test("storage errors leave the dialog usable and failed writes keep the typed name", async context => {
  const localStorage = memoryStorage();
  localStorage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  const { controls, messages, rows, save, dialog } = await openLibrary(context, {}, { localStorage });
  await save("晨跑");
  assert.equal(dialog.open, true);
  assert.equal(controls.libraryName.value, "晨跑");
  assert.match(messages.at(-1).message, /空间不足/);
  assert.equal(messages.at(-1).isError, true);
  assert.equal(rows().length, 0);
});

test("a blocked library never prevents recovery of the previous draft", async context => {
  const { controls, messages, loaded } = await openLibrary(context, { getPrevious: sampleRoute }, {});
  assert.equal(controls.librarySave.disabled, true);
  assert.equal(messages.at(-1).isError, true);
  await controls.libraryPrevious.fire();
  assert.deepEqual(loaded, [sampleRoute()]);
});

test("previous draft recovery does not wait for a slow IndexedDB open request", async context => {
  const opening = {};
  const scope = { indexedDB: { open: () => opening } };
  const { controls, loaded, dialog, messages } = await openLibrary(context, { getPrevious: sampleRoute }, scope);
  await controls.libraryPrevious.fire();
  opening.onblocked();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loaded, [sampleRoute()]);
  assert.equal(dialog.open, false);
  assert.equal(messages.at(-1).isError, false);
});

test("a repeated submit saves once and reopening ignores unfinished loads from the old dialog", async context => {
  let current = sampleRoute();
  let previous = null;
  const { controls, action, rows, loaded, dialog } = await openLibrary(context, {
    getSnapshot: () => current, getPrevious: () => previous,
  });
  controls.libraryName.value = "晨跑";
  await controls.libraryName.fire("input");
  await Promise.all([controls.libraryCreate.fire("submit"), controls.libraryCreate.fire("submit")]);
  assert.equal(rows().length, 1);
  const pending = action("load").fire();
  previous = current;
  current = { ...sampleRoute(), segments: [[]], activeSegment: 0 };
  await Promise.all([pending, controls.libraryClose.fire(), controls.openLibrary.fire()]);
  assert.equal(dialog.open, true);
  assert.equal(loaded.length, 0);
  assert.equal(controls.libraryPrevious.hidden, false);
  assert.equal(controls.libraryName.disabled, true);
  assert.equal(rows().length, 1);
});

test("switching rows keeps keyboard focus on the active controls and Escape disarms deletion", async context => {
  const { action, dialog, save, rows } = await openLibrary(context);
  await save("操场");
  await save("公园");
  await action("more").fire();
  const other = action("more", rows()[1]);
  await other.fire();
  assert.equal(document.activeElement, other);
  await action("delete", rows()[1]).fire();
  assert.equal(document.activeElement, action("cancel", rows()[1]));
  const escape = new Event("cancel", { cancelable: true });
  dialog.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(other.getAttribute("aria-expanded"), "false");
  assert.equal(rows().length, 2);
});

test("delete confirmation cannot remove a newer version saved in another window", async context => {
  const { action, save, store, messages } = await openLibrary(context);
  await save("校园");
  await action("more").fire();
  await action("delete").fire();
  const [saved] = await store.list();
  const newer = await store.saveVersion(saved.id, { ...sampleRoute(), lapCount: 7 });
  await action("confirm-delete").fire();
  assert.deepEqual(await store.list(), [newer]);
  assert.equal(messages.at(-1).isError, true);
  assert.match(messages.at(-1).message, /已更新/);
});

test("loading an earlier version directly leaves the latest version unchanged", async context => {
  let current = sampleRoute();
  const { action, save, store, loaded, dialog } = await openLibrary(context, { getSnapshot: () => current });
  await save("公园");
  current = { ...sampleRoute(), lapCount: 9 };
  await action("more").fire();
  await action("save-version").fire();
  await action("more").fire();
  await action("history").fire();
  await action("load-version").fire();
  assert.equal(dialog.open, false);
  assert.deepEqual(loaded, [sampleRoute()]);
  const [route] = await store.list();
  assert.equal(route.versions.length, 2);
  assert.deepEqual(await store.read(route.id, 2), current);
});
