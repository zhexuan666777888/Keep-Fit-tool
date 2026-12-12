import { selectedLength } from "./route-editor.js";

export function createRouteSelection({ map, leaflet, editor, distance, selectPoint, onChange, notify }) {
  const startInput = document.getElementById("routeEditPoint");
  const endInput = document.getElementById("routeEditEnd");
  const selectBox = document.getElementById("selectBox");
  const removeButton = document.getElementById("deleteRoutePoint");
  const reverseButton = document.getElementById("reverseRoute");
  const surface = document.getElementById("selectionSurface");
  const rectangle = document.getElementById("selectionBox");
  const reading = document.getElementById("selectionReading");
  const help = document.getElementById("mapHelp");
  let origin = null;
  let previousHint = "";
  let indices = [];
  let highlight = null;

  function setBoxMode(enabled) {
    if (enabled === !surface.hidden) return;
    surface.hidden = !enabled;
    rectangle.hidden = true;
    origin = null;
    selectBox.setAttribute("aria-pressed", String(enabled));
    selectBox.textContent = enabled ? "取消框选" : "地图框选";
    if (enabled) previousHint = help.textContent;
    help.textContent = enabled ? "拖动框选当前路段的点，按 Esc 取消。" : previousHint;
  }

  function reset() {
    setBoxMode(false);
    highlight?.remove();
    highlight = null;
    indices = [];
    reading.hidden = true;
    endInput.value = "";
    endInput.max = String(editor.points.length);
    removeButton.textContent = "删除当前点";
    reverseButton.disabled = editor.points.length < 2;
  }

  function showSelection(selected, fromBox) {
    reset();
    if (!selected.length) {
      notify("框内没有当前路段的轨迹点");
      return;
    }
    selectPoint(selected[0]);
    indices = selected;
    const groups = [];
    for (const [offset, index] of indices.entries()) {
      if (index !== indices[offset - 1] + 1) groups.push([]);
      groups.at(-1).push(editor.points[index]);
    }
    const coordinates = groups.map(group => group.length === 1 ? [group[0], group[0]] : group);
    highlight = leaflet.polyline(coordinates, {
      color: "#d2671a", weight: 7, opacity: .88, interactive: false, lineCap: "round"
    }).addTo(map);
    const length = selectedLength(editor.points, indices, distance);
    if (groups.length === 1) endInput.value = String(indices.at(-1) + 1);
    reading.hidden = false;
    reading.textContent = `${fromBox ? "框选" : "选中"} ${indices.length} 点 · ${groups.length} 段 · 沿线 ${length.toFixed(1)} 米`;
    removeButton.textContent = "删除选中";
  }

  endInput.addEventListener("change", () => {
    if (!endInput.value) return reset();
    if (!endInput.validity.valid) {
      reset();
      notify(`点号须在 1 至 ${editor.points.length} 之间`, true);
      return;
    }
    const first = startInput.valueAsNumber - 1;
    const last = endInput.valueAsNumber - 1;
    const lower = Math.min(first, last);
    showSelection(Array.from({length: Math.abs(first - last) + 1}, (_, offset) => lower + offset), false);
  });
  reverseButton.addEventListener("click", () => {
    editor.reverse();
    onChange(0, "已反转当前路段，可撤销");
  });
  removeButton.addEventListener("click", () => {
    const selected = indices.length ? indices : [startInput.valueAsNumber - 1];
    if (!editor.points[selected[0]]) return;
    editor.remove(selected);
    onChange(selected[0], `已删除 ${selected.length} 个点，可撤销`);
  });
  selectBox.addEventListener("click", () => setBoxMode(surface.hidden));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !surface.hidden) setBoxMode(false);
  });

  function pointer(event) {
    const bounds = surface.getBoundingClientRect();
    return leaflet.point(event.clientX - bounds.left, event.clientY - bounds.top);
  }
  surface.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary) return;
    surface.setPointerCapture(event.pointerId);
    origin = pointer(event);
  });
  surface.addEventListener("pointermove", event => {
    if (!origin || !event.isPrimary) return;
    const bounds = leaflet.bounds(origin, pointer(event));
    rectangle.hidden = false;
    Object.assign(rectangle.style, {
      left: `${bounds.min.x}px`, top: `${bounds.min.y}px`,
      width: `${bounds.getSize().x}px`, height: `${bounds.getSize().y}px`
    });
  });
  surface.addEventListener("pointerup", event => {
    if (!origin || !event.isPrimary) return;
    const bounds = leaflet.bounds(origin, pointer(event));
    const selected = [];
    editor.points.forEach((point, index) => {
      if (bounds.contains(map.latLngToContainerPoint(point))) selected.push(index);
    });
    showSelection(selected, true);
  });
  surface.addEventListener("pointercancel", () => setBoxMode(false));
  return { reset };
}
