import assert from "node:assert/strict";
import { test } from "node:test";
import { createRouteEditor, selectedLength, createDraftStore } from "../public/route-editor.js";

function segments() {
  return [[10, 11, 12, 13, 14], [21, 22]].map(values =>
    values.map(lng => ({lat: 26, lng, ele: lng * 10})));
}

test("switching segments preserves edits without treating imported points as undo history", () => {
  const route = createRouteEditor();
  route.replace(segments(), 0);
  assert.equal(route.undo(), false);
  assert.deepEqual(route.points, segments()[0]);
  route.edit(1, 1, [{lat: 26, lng: 11.5}]);
  route.select(1);
  assert.equal(route.canUndo, false);
  route.reverse();
  route.select(0);
  assert.equal(route.undo(), true);
  assert.deepEqual(route.points, segments()[0]);
  assert.equal(route.redo(), true);
  assert.equal(route.points[1].lng, 11.5);
  route.select(1);
  assert.equal(route.undo(), true);
  assert.deepEqual(route.points, segments()[1]);
  route.edit(0, 1, []);
  assert.equal(route.canRedo, false);
});

test("clear and redo affect the whole route without losing earlier segment edits", () => {
  const route = createRouteEditor();
  route.replace(segments(), 1);
  route.edit(0, 1, []);
  route.clear();
  assert.deepEqual(route.segments, [[]]);
  assert.equal(route.canUndo, true);
  route.undo();
  assert.equal(route.active, 1);
  assert.equal(route.points[0].lng, 22);
  route.redo();
  assert.deepEqual(route.segments, [[]]);
  route.undo();
  route.undo();
  assert.deepEqual(route.segments, segments());
});

test("disjoint selection measures only selected edges and deletes in one undo step", () => {
  const route = createRouteEditor();
  route.replace(segments(), 0);
  const indices = [0, 1, 3, 4];
  assert.equal(selectedLength(route.points, indices, (start, end) => end.lng - start.lng), 2);
  route.remove(indices);
  assert.deepEqual(route.points.map(point => point.lng), [12]);
  route.undo();
  assert.deepEqual(route.segments, segments());
  route.redo();
  assert.deepEqual(route.points.map(point => point.lng), [12]);
});

test("the previous draft survives a cleared working draft and later edits", () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const draft = createDraftStore(storage);
  const snapshot = {version: 1, activeSegment: 1, lapCount: 2.5, smoothness: 6, segments: segments()};
  draft.write(snapshot);
  assert.deepEqual(JSON.parse(values.get("fit_route_draft_v1")), snapshot);
  draft.remember(snapshot);
  draft.write({ ...snapshot, segments: [[]] });
  snapshot.segments[0].pop();
  const reopened = createDraftStore(storage);
  assert.equal(reopened.read(), null);
  assert.deepEqual(reopened.previous().segments, segments());
  assert.equal(reopened.previous().activeSegment, 1);
  assert.equal(reopened.previous().lapCount, 2.5);
});

test("draft failures are reported and the previous route remains available in memory", () => {
  const draft = createDraftStore({ setItem() { throw new Error("storage full"); } });
  const snapshot = { version: 1, segments: segments() };
  assert.throws(() => draft.write(snapshot), /storage full/);
  assert.throws(() => draft.remember(snapshot), /storage full/);
  assert.deepEqual(draft.previous(), snapshot);
});
