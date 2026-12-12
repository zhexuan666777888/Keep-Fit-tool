import { MAX_ROUTE_POINTS } from "./route-files.js";

function createDocument(segments, active) {
  return { segments, active, histories: new Map() };
}

export function createRouteEditor() {
  let current = createDocument([[]], 0);
  let beforeClear = null;
  let afterClear = null;

  function history() {
    if (!current.histories.has(current.active)) {
      current.histories.set(current.active, { undo: [], redo: [] });
    }
    return current.histories.get(current.active);
  }

  function canApply(change) {
    const delta = change.insert.length - change.remove;
    return delta <= 0 || current.segments.reduce((total, segment) => total + segment.length, delta) <= MAX_ROUTE_POINTS;
  }

  function apply(change, destination) {
    const points = current.segments[current.active];
    const removed = points.splice(change.index, change.remove, ...change.insert);
    destination.push({index: change.index, remove: change.insert.length, insert: removed});
    if (destination.length > 100) destination.shift();
  }

  function edit(index, remove, insert) {
    const change = {index, remove, insert};
    if (!canApply(change)) throw new Error(`轨迹点总数不能超过 ${MAX_ROUTE_POINTS}`);
    apply(change, history().undo);
    history().redo.length = 0;
    afterClear = null;
  }

  return {
    get segments() { return current.segments; },
    get active() { return current.active; },
    get points() { return current.segments[current.active]; },
    get canUndo() {
      const change = history().undo.at(-1);
      return change ? canApply(change) : Boolean(beforeClear);
    },
    get canRedo() {
      const change = history().redo.at(-1);
      return Boolean(afterClear) || Boolean(change && canApply(change));
    },
    replace(segments, active = 0) {
      current = createDocument(segments, active);
      beforeClear = afterClear = null;
    },
    select(index) {
      if (Number.isInteger(index) && current.segments[index]) current.active = index;
      afterClear = null;
    },
    edit,
    reverse() {
      edit(0, this.points.length, this.points.slice().reverse());
    },
    remove(indices) {
      if (!indices.length) return;
      const first = indices[0];
      const length = indices.at(-1) - first + 1;
      const selected = new Set(indices);
      const retained = this.points.slice(first, first + length).filter((point, offset) => !selected.has(first + offset));
      edit(first, length, retained);
    },
    clear() {
      beforeClear = current;
      afterClear = null;
      current = createDocument([[]], 0);
    },
    undo() {
      if (!this.canUndo) return false;
      if (history().undo.length) {
        apply(history().undo.pop(), history().redo);
        afterClear = null;
      } else {
        afterClear = current;
        current = beforeClear;
        beforeClear = null;
      }
      return true;
    },
    redo() {
      if (!this.canRedo) return false;
      if (afterClear) {
        beforeClear = current;
        current = afterClear;
        afterClear = null;
      } else {
        apply(history().redo.pop(), history().undo);
      }
      return true;
    },
  };
}

export function selectedLength(points, indices, distance) {
  let length = 0;
  for (let offset = 1; offset < indices.length; offset++) {
    const index = indices[offset];
    if (index === indices[offset - 1] + 1) length += distance(points[index - 1], points[index]);
  }
  return length;
}

export function createDraftStore(storage) {
  const currentKey = "fit_route_draft_v1";
  const previousKey = "fit_route_previous_v1";
  let backup = null;
  return {
    read: () => JSON.parse(storage.getItem(currentKey)),
    previous: () => JSON.parse(backup ?? storage.getItem(previousKey)),
    remember(snapshot) {
      if (!snapshot.segments.some(segment => segment.length)) return;
      backup = JSON.stringify(snapshot);
      storage.setItem(previousKey, backup);
    },
    write(snapshot) {
      if (snapshot.segments.some(segment => segment.length)) {
        storage.setItem(currentKey, JSON.stringify(snapshot));
      } else {
        storage.removeItem(currentKey);
      }
    },
  };
}
