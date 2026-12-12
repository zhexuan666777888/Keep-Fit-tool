import { createFitInspector } from "./fit-inspector.js";
import { MAX_ROUTE_POINTS, parseGpx, serializeGpx } from "./route-files.js";
import { createRouteEditor, createDraftStore } from "./route-editor.js";
import { createRouteSelection } from "./route-selection.js";
import { createRouteLine, computeDistanceMeters, pointDistance, smoothPoints } from "./route-geometry.js";
import { createRouteLibrary } from "./route-library.js";
import { createRoutePlayback } from "./route-playback.js";
import { createExportQueue } from "./export-queue.js";

const PANEL_MODE_KEY = "fit_panel_mode";
const SIDEBAR_WIDTH_KEY = "fit_sidebar_width";
const preferences = {
  getItem(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  },
  setItem(key, value) {
    try { window.localStorage.setItem(key, value); return true; } catch { return false; }
  },
  removeItem(key) {
    try { window.localStorage.removeItem(key); return true; } catch { return false; }
  }
};
const SIDEBAR_MIN_W = 280;
const SIDEBAR_MAX_W = 600;
const startingPanelMode = preferences.getItem(PANEL_MODE_KEY) === "free" ? "free" : "docked";
document.body.classList.toggle("panel-docked", startingPanelMode === "docked");

function setSidebarWidth(width) {
  const bounded = Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, width));
  document.documentElement.style.setProperty("--sidebar-w", bounded + "px");
  return bounded;
}

// Leaflet 在创建时读取容器宽度。先恢复面板，第一笔就落在点击的位置。
const storedWidth = parseInt(preferences.getItem(SIDEBAR_WIDTH_KEY), 10);
if (Number.isFinite(storedWidth)) setSidebarWidth(storedWidth);

// 限制地图显示范围（本工具面向国内校园跑场景）
const chinaBounds = L.latLngBounds(
  L.latLng(3.86, 73.66),    // 西南角：南海
  L.latLng(53.55, 135.05)   // 东北角：黑龙江
);

const map = L.map("map", {
  maxBounds: chinaBounds,
  maxBoundsViscosity: 1.0,  // 1.0 = 硬边界，0.0 = 软边界
  zoomControl: false,       // 默认左上角会被悬浮面板遮挡，改为右上角
  attributionControl: true
}).setView([26.083719, 119.246678], 13);
L.control.zoom({ position: "topright" }).addTo(map);

function frameCoordinates(points) {
  const bounds = L.latLngBounds(points);
  if (!bounds.isValid()) return;
  map.invalidateSize({ pan: false, animate: false });
  map.setMaxBounds(chinaBounds.contains(bounds) ? chinaBounds : null);
  map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17, animate: false });
}

const fitInspector = createFitInspector({ map, L, Chart: window.Chart, frameCoordinates });
const playback = createRoutePlayback({ map, L, Chart: window.Chart });

// ===== 地图源注册表 =====
// 只收录无坐标偏移的图源（WGS-84 / CGCS2000）：
// 高德/腾讯等 GCJ-02 图源会让点下的坐标整体偏移数百米，不能用作轨迹绘制底图。
const TIANDITU_TK_KEY = "fit_tianditu_tk";
let tiandituToken = preferences.getItem(TIANDITU_TK_KEY)?.trim() || "";
const TIANDITU_ATTR = "© 天地图 GS (2025) 1508号 - 甲测资字11110974 | 数据来源: 自然资源部 & NavInfo";
const TIANDITU_LOGO_PREFIX =
  '<div class="tianditu-mark">' +
  '<a href="https://www.tianditu.gov.cn" target="_blank" rel="noopener noreferrer" title="天地图">' +
  '<img src="https://www.tianditu.gov.cn/assets/logo-Tuu47PEg.svg" alt="天地图">' +
  '</a>' +
  '</div>';
const LEAFLET_PREFIX = '<a href="https://leafletjs.com" title="A JavaScript library for interactive maps">Leaflet</a>';

function tiandituLayer(code, maxNativeZoom) {
  return L.tileLayer(
    `https://t{s}.tianditu.gov.cn/${code}_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${code}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${encodeURIComponent(tiandituToken)}`,
    {
      subdomains: ["0", "1", "2", "3", "4", "5", "6", "7"],
      minZoom: 5,
      maxZoom: 20,
      maxNativeZoom,
      attribution: TIANDITU_ATTR
    }
  );
}

const MAP_SOURCES = {
  tianditu_vec: {
    name: "天地图 · 矢量",
    tianditu: true,
    create: () => [tiandituLayer("vec", 18), tiandituLayer("cva", 17)]
  },
  tianditu_img: {
    name: "天地图 · 卫星影像",
    tianditu: true,
    create: () => [tiandituLayer("img", 18), tiandituLayer("cia", 18)]
  },
  tianditu_ter: {
    name: "天地图 · 地形",
    tianditu: true,
    create: () => [tiandituLayer("ter", 14), tiandituLayer("cta", 14)]
  },
  osm: {
    name: "OpenStreetMap",
    create: () => [
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>'
      })
    ]
  },
  esri_sat: {
    name: "Esri · 世界影像",
    create: () => [
      L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        {
          maxZoom: 20,
          maxNativeZoom: 18,
          attribution: "Esri, Maxar, Earthstar Geographics"
        }
      )
    ]
  }
};

const MAP_SOURCE_KEY = "fit_map_source";
const mapSourceSelect = document.getElementById("mapSource");
let pendingTianSource = null;
let currentBaseLayers = [];
let currentSourceId = null;
const missingMapTiles = new Set();

function updateTileStatus() {
  const status = document.getElementById("tileStatus");
  if (!status) return;
  const hasErrors = missingMapTiles.size > 0;
  if (status.hidden === !hasErrors) return;
  status.textContent = hasErrors ? "部分底图未能加载，可在「地图和坐标」中切换图源。" : "";
  status.hidden = !hasErrors;
}

function onTileError(event) {
  missingMapTiles.add(event.tile);
  updateTileStatus();
}

function forgetTileError(event) {
  if (missingMapTiles.delete(event.tile)) updateTileStatus();
}

function switchMapSource(id, save = true, refresh = false) {
  if (!Object.hasOwn(MAP_SOURCES, id)) return;
  const source = MAP_SOURCES[id];
  if (source.tianditu && !tiandituToken) {
    pendingTianSource = id;
    mapSourceSelect.value = currentSourceId;
    updateMessage("请先填写并保存天地图 Token，保存后会切换到所选图层。", true);
    document.getElementById("tkInput").focus();
    return;
  }
  pendingTianSource = null;
  if (id === currentSourceId && !refresh) return;
  for (const layer of currentBaseLayers) {
    layer.off("tileerror", onTileError);
    layer.off("tileload tileunload", forgetTileError);
    map.removeLayer(layer);
  }
  missingMapTiles.clear();
  updateTileStatus();
  currentBaseLayers = source.create();
  for (const layer of currentBaseLayers) {
    layer.on("tileerror", onTileError);
    layer.on("tileload tileunload", forgetTileError);
    layer.addTo(map);
  }
  currentSourceId = id;
  mapSourceSelect.value = id;
  // 天地图系列按其服务条款显示 logo 版权，其余图源恢复 Leaflet 默认前缀
  map.attributionControl.setPrefix(source.tianditu ? TIANDITU_LOGO_PREFIX : LEAFLET_PREFIX);
  if (save) preferences.setItem(MAP_SOURCE_KEY, id);
}

{
  const savedSource = preferences.getItem(MAP_SOURCE_KEY);
  const initialSource = Object.hasOwn(MAP_SOURCES, savedSource) ? savedSource : "tianditu_vec";
  if (MAP_SOURCES[initialSource].tianditu && !tiandituToken) {
    switchMapSource("osm", false);
    pendingTianSource = initialSource;
  } else {
    switchMapSource(initialSource, false);
  }
}

mapSourceSelect.addEventListener("change", () => {
  switchMapSource(mapSourceSelect.value);
  if (!pendingTianSource) updateMessage(`已切换地图源：${MAP_SOURCES[currentSourceId].name}`);
});

// ===== 天地图 Token 自助管理 =====
// 保存到浏览器 localStorage：存一次，以后每次打开自动使用
{
  const tkInput = document.getElementById("tkInput");
  const saveBtn = document.getElementById("saveTkBtn");
  tkInput.value = tiandituToken;

  function applyTianToken() {
    const val = tkInput.value.trim();
    const saved = val ? preferences.setItem(TIANDITU_TK_KEY, val) : preferences.removeItem(TIANDITU_TK_KEY);
    tiandituToken = val;
    if (MAP_SOURCES[currentSourceId].tianditu) {
      switchMapSource(val ? currentSourceId : "osm", true, true);
    } else if (val && pendingTianSource) {
      switchMapSource(pendingTianSource);
    }
    if (!saved) {
      updateMessage("浏览器无法保存设置，本次修改只在当前页面生效", true);
    } else if (val && !/^[0-9a-f]{32}$/i.test(val)) {
      updateMessage("Token 已保存，格式与常见的 32 位十六进制密钥不同，请核对。", true);
    } else {
      updateMessage(val ? "天地图 Token 已保存在本机浏览器中" : "已清除天地图 Token");
    }
  }

  saveBtn?.addEventListener("click", applyTianToken);
  tkInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") applyTianToken();
  });
}
// 天地图 Token 管理END
// 地图源END

// 定位功能
let currentLocationMarker = null;
// 定位功能测试开关
const USE_TEST_LOCATION = false;  // true = 测试模式，false = 真实定位

const getLocationBtn = document.getElementById('getLocationBtn');
if (getLocationBtn) {
    const locationLabel = getLocationBtn.textContent.trim();
    const finishLocation = () => {
        getLocationBtn.disabled = false;
        clearActionLoading(getLocationBtn);
        getLocationBtn.textContent = locationLabel;
    };
    getLocationBtn.addEventListener('click', () => {
        getLocationBtn.disabled = true;
        showActionLoading(getLocationBtn, '定位中');
        updateMessage('正在获取您的位置...');

        if (USE_TEST_LOCATION) {
            // 测试模式
            setTimeout(() => {
                const lat = 39.905130;
                const lng = 116.122225;
                const accuracy = 114514;

                if (currentLocationMarker) {
                    map.removeLayer(currentLocationMarker);
                }

                currentLocationMarker = L.marker([lat, lng], {
                    icon: L.divIcon({
                        className: 'current-location-marker',
                        html: '<div class="location-pulse"></div>',
                        iconSize: [20, 20]
                    })
                }).addTo(map);

                currentLocationMarker.bindPopup(
                    `<b>当前位置（若想获取真实位置请退出测试模式）</b><br>` +
                    `纬度: ${lat.toFixed(6)}<br>` +
                    `经度: ${lng.toFixed(6)}<br>` +
                    `精度: ±${accuracy}米`
                ).openPopup();

                map.setView([lat, lng], 15);

                finishLocation();
                showActionConfirmation(getLocationBtn, '已定位');
                updateMessage(`定位成功！精度约 ${accuracy} 米（测试模式）`);
            }, 500);
        } else {
            // 真实定位模式
            if (!navigator.geolocation) {
                updateMessage('您的浏览器不支持定位功能', true);
                finishLocation();
                return;
            }

            navigator.geolocation.getCurrentPosition(
                (position) => {
                    const lat = position.coords.latitude;
                    const lng = position.coords.longitude;
                    const accuracy = position.coords.accuracy;

                    if (currentLocationMarker) {
                        map.removeLayer(currentLocationMarker);
                    }

                    currentLocationMarker = L.marker([lat, lng], {
                        icon: L.divIcon({
                            className: 'current-location-marker',
                            html: '<div class="location-pulse"></div>',
                            iconSize: [20, 20]
                        })
                    }).addTo(map);

                    currentLocationMarker.bindPopup(
                        `<b>您的当前位置</b><br>` +
                        `纬度: ${lat.toFixed(6)}<br>` +
                        `经度: ${lng.toFixed(6)}<br>` +
                        `精度: ±${accuracy.toFixed(0)}米`
                    ).openPopup();

                    map.setView([lat, lng], 15);

                    finishLocation();
                    showActionConfirmation(getLocationBtn, '已定位');
                    updateMessage(`定位成功！精度约 ${accuracy.toFixed(0)} 米`);
                },
                (error) => {
                    let errorMsg = '定位失败，请手动选择';

                    switch(error.code) {
                        case error.PERMISSION_DENIED:
                            errorMsg = '定位失败：您拒绝了位置权限请求';
                            break;
                        case error.POSITION_UNAVAILABLE:
                            errorMsg = '定位失败：位置信息不可用';
                            break;
                        case error.TIMEOUT:
                            errorMsg = '定位失败：请求超时';
                            break;
                    }

                    updateMessage(errorMsg, true);

                    finishLocation();
                },
                {
                    enableHighAccuracy: true,
                    timeout: 10000,
                    maximumAge: 0
                }
            );
        }
    });
}
// 定位功END

// 定位到坐标按钮
const goToCoordBtn = document.getElementById('goToCoordBtn');
if (goToCoordBtn) {
  const latInput = document.getElementById('startLat');
  const lngInput = document.getElementById('startLng');
  const setCoordinateValidity = (latValid, lngValid) => {
    for (const [input, valid] of [[latInput, latValid], [lngInput, lngValid]]) {
      if (valid) input.removeAttribute('aria-invalid');
      else input.setAttribute('aria-invalid', 'true');
    }
  };
  const clearCoordinateValidity = (event) => {
    if (event.target === latInput || event.target === lngInput) {
      event.target.removeAttribute('aria-invalid');
    }
  };
  latInput?.addEventListener('input', clearCoordinateValidity);
  lngInput?.addEventListener('input', clearCoordinateValidity);

  goToCoordBtn.addEventListener('click', () => {
    const lat = readNumericValue(latInput?.value);
    const lng = readNumericValue(lngInput?.value);
    const latValid = Number.isFinite(lat) && Math.abs(lat) <= 90;
    const lngValid = Number.isFinite(lng) && Math.abs(lng) <= 180;
    if (!latValid || !lngValid) {
      setCoordinateValidity(latValid, lngValid);
      const invalidInput = latValid ? lngInput : latInput;
      invalidInput?.focus();
      shakeInvalidInput(invalidInput);
      const hasNumber = Number.isFinite(lat) && Number.isFinite(lng);
      updateMessage(hasNumber
        ? '纬度须在 −90 至 90 之间，经度须在 −180 至 180 之间'
        : '请输入有效的纬度和经度', true);
      return;
    }
    setCoordinateValidity(true, true);
    if (currentLocationMarker) {
      map.removeLayer(currentLocationMarker);
    }
    currentLocationMarker = L.marker([lat, lng], {
      icon: L.divIcon({
        className: 'current-location-marker',
        html: '<div class="location-pulse"></div>',
        iconSize: [20, 20]
      })
    }).addTo(map);
    currentLocationMarker.bindPopup(
      `<b>指定坐标</b><br>` +
      `纬度: ${lat.toFixed(6)}<br>` +
      `经度: ${lng.toFixed(6)}`
    ).openPopup();
    map.setView([lat, lng], 16);
    showActionConfirmation(goToCoordBtn, '已定位');
    updateMessage(`已定位到坐标 (${lat.toFixed(6)}, ${lng.toFixed(6)})`);
  });
}
// 定位到坐标按钮END

const weightInput = document.getElementById("weightInput");

const savedWeight = preferences.getItem("fit_weight");

weightInput.value = savedWeight ? savedWeight : 65;

weightInput.addEventListener("change", () => {
  let v = parseFloat(weightInput.value);
  if (!Number.isFinite(v)) v = 65;
  v = Math.max(30, Math.min(150, v));
  weightInput.value = v;
  preferences.setItem("fit_weight", v);
});

const editor = createRouteEditor();
const draftStore = createDraftStore({
  getItem: key => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: key => window.localStorage.removeItem(key),
});
const draftStatus = document.getElementById("draftStatus");
const draftWarning = document.getElementById("draftWarning");
let backupFailed = false;
let routeDistanceMeters = 0;
const drawRouteLine = createRouteLine(map, L);
let otherSegmentsLayer = null;
let displayedSegment = null;
let routeStartMarker = null;
let routeEndMarker = null;
let routeImportVersion = 0;
let routeDraftTimer = null;
let editingRoutePoints = false;
let routeEditIndex = 0;
let routeEditMarker = null;
let previewPayload = null;
let previewRequest = null;
const previewBtn = document.getElementById("previewBtn");
const previewLabel = previewBtn?.textContent ?? "预览曲线";
let previewConfirmationTimer;

function resetPreviewButtonState() {
  clearTimeout(previewConfirmationTimer);
  delete previewBtn?.dataset.state;
  if (previewBtn) previewBtn.textContent = previewLabel;
}

function showPreviewConfirmation() {
  resetPreviewButtonState();
  previewBtn.dataset.state = "done";
  previewBtn.textContent = "已预览";
  previewConfirmationTimer = setTimeout(resetPreviewButtonState, 1600);
}

function readNumericValue(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

function isValidCoordinate(lat, lng) {
  return Number.isFinite(lat) && Math.abs(lat) <= 90 &&
    Number.isFinite(lng) && Math.abs(lng) <= 180;
}

function updateMessage(text, isError = false) {
  const el = document.getElementById("message");
  const nextText = text || "";
  const textChanged = el.textContent !== nextText;
  const stateChanged = el.classList.contains("error") !== isError;
  if (textChanged) el.textContent = nextText;
  el.className = "message" + (isError ? " error" : "");
  el.dataset.state = nextText ? (isError ? "error" : "status") : "";
  if (isError && (textChanged || stateChanged) && typeof el.animate === "function" &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.animate([
      { translate: "0 0" },
      { translate: "-7px 0" },
      { translate: "6px 0" },
      { translate: "-4px 0" },
      { translate: "0 0" },
    ], { duration: 360, easing: "ease-out" });
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 延迟回收，避免个别浏览器在下载尚未开始时就吊销了地址
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const actionConfirmations = new WeakMap();

function clearActionConfirmation(button) {
  const pending = actionConfirmations.get(button);
  if (!pending) return;
  clearTimeout(pending.timer);
  actionConfirmations.delete(button);
  button.classList.remove("action-confirmed");
  delete button.dataset.state;
  button.textContent = pending.originalLabel;
}

function showActionConfirmation(button, label, duration = 1600) {
  const pending = actionConfirmations.get(button);
  clearActionConfirmation(button);
  const originalLabel = pending?.originalLabel ?? button.textContent.trim();
  button.classList.add("action-confirmed");
  button.dataset.state = "done";
  button.textContent = label;
  const timer = setTimeout(() => {
    clearActionConfirmation(button);
  }, duration);
  actionConfirmations.set(button, { originalLabel, timer });
}

function showActionLoading(button, label) {
  clearActionConfirmation(button);
  button.classList.add("action-loading");
  button.textContent = label;
}

function clearActionLoading(button) {
  button.classList.remove("action-loading");
  const pending = actionConfirmations.get(button);
  if (pending) button.textContent = pending.originalLabel;
}

function shakeInvalidInput(input) {
  if (!input || typeof input.animate !== "function" ||
      matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  input.animate([
    { translate: "0 0" },
    { translate: "-6px 0" },
    { translate: "5px 0" },
    { translate: "-3px 0" },
    { translate: "0 0" },
  ], { duration: 360, easing: "ease-out" });
}

// ===== 轨迹平滑（Catmull-Rom 样条）=====
function getSmoothness() {
  const val = parseInt(document.getElementById("smoothness")?.value, 10);
  return Number.isFinite(val) ? Math.max(0, val) : 0;
}

function setSmoothness(val) {
  const v = Math.max(0, Math.min(20, Math.round(val)));
  const slider = document.getElementById("smoothness");
  const num = document.getElementById("smoothnessNum");
  if (slider) slider.value = v;
  if (num) num.value = v;
}

function getEffectivePoints() {
  return smoothPoints(editor.points, getSmoothness());
}

function readRouteLapCount(value = document.getElementById("lapCount")?.value) {
  const laps = readNumericValue(value);
  return laps >= 1 && laps <= 500 ? laps : NaN;
}

const routeSegmentSelect = document.getElementById("routeSegment");
const routeEditInput = document.getElementById("routeEditPoint");
const routeEditButton = document.getElementById("editRouteBtn");

function syncRouteSegments() {
  editingRoutePoints = false;
  routeEditIndex = 0;
  const { segments, active } = editor;
  document.getElementById("routeSegmentGroup").hidden = segments.length <= 1;
  routeSegmentSelect.replaceChildren(...segments.map((_, position) => {
    return new Option(`第 ${position + 1} 段`, String(position));
  }));
  routeSegmentSelect.value = String(active);
}

function routePointCount(segments) {
  return segments.reduce((count, segment) => count + segment.length, 0);
}

function parseRoutePoints(points) {
  if (!Array.isArray(points) || points.length > MAX_ROUTE_POINTS) {
    throw new Error(`轨迹点数量无效（上限 ${MAX_ROUTE_POINTS} 个）`);
  }
  return points.map(point => {
    const lat = readNumericValue(Array.isArray(point) ? point[0] : point?.lat);
    const lng = readNumericValue(Array.isArray(point) ? point[1] : point?.lng);
    if (!isValidCoordinate(lat, lng)) throw new Error("存在无效或超出范围的经纬度坐标");

    const normalized = { lat, lng };
    if (Number.isFinite(point?.ele)) normalized.ele = point.ele;
    if (typeof point?.time === "string" && Number.isFinite(Date.parse(point.time))) normalized.time = point.time;
    return normalized;
  });
}

function routeSnapshot() {
  return {
    version: 1, segments: editor.segments, activeSegment: editor.active,
    lapCount: readRouteLapCount() || 1, smoothness: getSmoothness()
  };
}

function reportDraftProblem(text) {
  draftWarning.hidden = !text;
  draftWarning.textContent = text;
}

function rememberRoute() {
  if (!editor.segments.some(segment => segment.length)) return;
  try {
    draftStore.remember(routeSnapshot());
    backupFailed = false;
  } catch {
    backupFailed = true;
    reportDraftProblem("旧草稿仅能在本页恢复。关闭页面前请在路线库中另存。");
  }
}

function flushRouteDraft() {
  clearTimeout(routeDraftTimer);
  routeDraftTimer = null;
  try {
    draftStore.write(routeSnapshot());
    draftStatus.textContent = editor.segments.some(segment => segment.length) ? "草稿已存" : "";
    if (!backupFailed) reportDraftProblem("");
  } catch {
    draftStatus.textContent = "未保存";
    reportDraftProblem("浏览器无法保存草稿。请在关闭页面前导出 GPX 备份。");
  }
}

function loadSnapshot(draft, restoring = false) {
  if (draft?.version !== 1 || !Array.isArray(draft.segments) || !draft.segments.length) {
    throw new Error("路线格式无法读取");
  }
  const segments = draft.segments.map(parseRoutePoints);
  const count = routePointCount(segments);
  if (!count || count > MAX_ROUTE_POINTS) throw new Error("路线点数无效");
  const index = Number.isInteger(draft.activeSegment) && segments[draft.activeSegment] ? draft.activeSegment : 0;
  if (!restoring) rememberRoute();
  editor.replace(segments, index);
  syncRouteSegments();
  document.getElementById("lapCount").value = readRouteLapCount(draft.lapCount) || 1;
  setSmoothness(Number.isFinite(draft.smoothness) ? draft.smoothness : 0);
  if (!restoring) updateRoute();
  frameCoordinates(segments.flat());
}

function restoreRouteDraft() {
  try {
    const draft = draftStore.read();
    if (!draft) return;
    loadSnapshot(draft, true);
    draftStatus.textContent = "草稿已存";
    updateMessage("已恢复路线草稿");
  } catch {
    reportDraftProblem("未能读取本机草稿。请检查浏览器存储权限或打开已保存的路线。");
  }
}

window.addEventListener("pagehide", () => {
  if (routeDraftTimer !== null) flushRouteDraft();
});

function refreshRouteActions() {
  const hasRoute = editor.points.length >= 2 && routeDistanceMeters > 0;
  const hasAnyPoints = editor.segments.some(segment => segment.length > 0);
  document.getElementById("undoPoint").disabled = !editor.canUndo;
  document.getElementById("redoPoint").disabled = !editor.canRedo;
  for (const id of ["clearRoute", "exportRouteBtn", "exportGpxBtn", "previewBtn", "generateFit"]) {
    const button = document.getElementById(id);
    if (!button) continue;
    if (id === "clearRoute" || id === "exportGpxBtn") {
      button.disabled = !hasAnyPoints;
    } else {
      button.disabled = !hasRoute || Boolean(previewRequest) ||
        (id === "generateFit" && button.dataset.busy === "true");
    }
    if (id === "previewBtn") {
      button.setAttribute("aria-busy", String(Boolean(previewRequest)));
    }
    if (id === "generateFit" && !hasRoute && button.hasAttribute("data-exported")) {
      clearExportConfirmation();
    }
  }
}

function applyRoutePointEdit(index, deleteCount, ...points) {
  editor.edit(index, deleteCount, points);
  routeEditIndex = Math.min(index, editor.points.length - 1);
  updateRoute();
}

const routeFeedbackIcon = L.divIcon({
  className: "route-point-feedback",
  iconSize: [32, 32],
  html: '<span aria-hidden="true"></span>',
});

function showRoutePointFeedback(point) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !Element.prototype.animate) return;
  const marker = L.marker(point, {
    icon: routeFeedbackIcon,
    interactive: false,
    keyboard: false,
  }).addTo(map);
  // Animate the ring inside the marker so Leaflet retains control of its position.
  const animation = marker.getElement().firstElementChild.animate([
    { transform: "scale(.5)", opacity: 1, easing: "cubic-bezier(.16, 1, .3, 1)" },
    { transform: "scale(.85)", opacity: .8, offset: .38, easing: "ease-out" },
    { transform: "scale(1.1)", opacity: 0 },
  ], { duration: 400 });
  const removeMarker = () => marker.remove();
  void animation.finished.then(removeMarker, removeMarker);
}

const selection = createRouteSelection({
  map, leaflet: L, editor, distance: pointDistance, notify: updateMessage,
  selectPoint(index) {
    routeEditIndex = index;
    renderRouteEditPoint();
  },
  onChange(index, message) {
    routeEditIndex = index;
    updateRoute();
    updateMessage(message);
  },
});

function renderRouteEditPoint() {
  const routePoints = editor.points;
  selection.reset();
  if (routeEditMarker) map.removeLayer(routeEditMarker);
  routeEditMarker = null;
  if (!routePoints.length) editingRoutePoints = false;
  routeEditButton.disabled = !routePoints.length;
  routeEditButton.setAttribute("aria-pressed", String(editingRoutePoints));
  document.getElementById("routeEditControls").hidden = !editingRoutePoints;
  if (!editingRoutePoints) return;

  routeEditIndex = Math.max(0, Math.min(routeEditIndex, routePoints.length - 1));
  const index = routeEditIndex;
  const point = routePoints[index];
  routeEditInput.max = String(routePoints.length);
  routeEditInput.value = String(index + 1);
  const marker = L.marker(point, {
    icon: L.divIcon({ className: "route-edit-marker", iconSize: [16, 16], iconAnchor: [8, 8] }),
    title: `拖动第 ${index + 1} 个路线点`,
    alt: `拖动第 ${index + 1} 个路线点`,
    draggable: true,
    zIndexOffset: 1000,
    bubblingMouseEvents: false,
  }).addTo(map);
  routeEditMarker = marker;
  marker.on("dragend", () => {
    if (routeEditMarker !== marker) return;
    const { lat, lng } = marker.getLatLng().wrap();
    if (!isValidCoordinate(lat, lng) || lat === point.lat && lng === point.lng) return;
    applyRoutePointEdit(index, 1, { lat, lng });
  });
}

function editAtMapLocation(lat, lng) {
  const routePoints = editor.points;
  const location = map.latLngToLayerPoint([lat, lng]);
  const projected = routePoints.map(point => map.latLngToLayerPoint(point));
  let pointIndex = -1;
  let distance = 10;
  for (let index = 0; index < projected.length; index++) {
    const gap = location.distanceTo(projected[index]);
    if (gap > distance) continue;
    distance = gap;
    pointIndex = index;
  }
  if (pointIndex >= 0) {
    routeEditIndex = pointIndex;
    renderRouteEditPoint();
    return;
  }

  let insertAt = -1;
  distance = 14;
  for (let index = 1; index < projected.length; index++) {
    const gap = L.LineUtil.pointToSegmentDistance(location, projected[index - 1], projected[index]);
    if (gap > distance) continue;
    distance = gap;
    insertAt = index;
  }
  if (insertAt >= 0 && routePointCount(editor.segments) < MAX_ROUTE_POINTS) {
    const point = { lat, lng };
    applyRoutePointEdit(insertAt, 0, point);
    showRoutePointFeedback(point);
  }
}

function redrawRoute() {
  const routePoints = editor.points;
  const points = getEffectivePoints();
  const first = points[0];
  const laps = readRouteLapCount() || 1;
  const { distance, end } = drawRouteLine(routePoints, points, laps, editingRoutePoints);
  routeDistanceMeters = distance;
  if (displayedSegment !== routePoints) {
    displayedSegment = routePoints;
    otherSegmentsLayer?.remove();
    const otherSegments = editor.segments.filter(segment => segment !== routePoints && segment.length > 1);
    otherSegmentsLayer = otherSegments.length
      ? L.polyline(otherSegments, { color: "#737b82", weight: 3, dashArray: "5 5", interactive: false }).addTo(map)
      : null;
    otherSegmentsLayer?.bringToBack();
  }
  const sharedEndpoint = points.length >= 2 && pointDistance(first, end) < 0.01;
  routeStartMarker = drawEndpoint(routeStartMarker, first, 7, "#096574");
  routeEndMarker = drawEndpoint(routeEndMarker, points.length >= 2 ? end : null, sharedEndpoint ? 4 : 6, "#18181b");
  document.getElementById("distanceInfo").textContent = (routeDistanceMeters / 1000).toFixed(2);
  const pointCount = document.getElementById("routePointCount");
  if (pointCount) pointCount.textContent = String(routePoints.length);
  renderRouteEditPoint();
  document.getElementById("mapHelp").textContent = editingRoutePoints ? "选点拖动，点击线段插点。可框选或输入点号测距。"
    : routePoints.length === 0 ? "点击地图放置起点，再点击连接路线。"
    : routePoints.length === 1 ? "起点已放好，点击下一处连接路线。" : "点击地图可继续延长路线。";
  refreshRouteActions();
}

function drawEndpoint(marker, point, radius, fillColor) {
  if (!point) {
    marker?.remove();
    return null;
  }
  if (marker) return marker.setLatLng(point).setRadius(radius).bringToFront();
  return L.circleMarker(point, {
    radius, color: "#fff", weight: 2, fillColor, fillOpacity: 1, interactive: false
  }).addTo(map);
}

function updateRoute() {
  routeImportVersion++;
  invalidatePreview();
  redrawRoute();
  clearTimeout(routeDraftTimer);
  draftStatus.textContent = "保存中";
  routeDraftTimer = setTimeout(flushRouteDraft, 160);
}

map.on("click", (e) => {
  const { lat, lng } = e.latlng.wrap();
  if (!isValidCoordinate(lat, lng)) return;
  if (editingRoutePoints) return editAtMapLocation(lat, lng);
  if (routePointCount(editor.segments) >= MAX_ROUTE_POINTS) {
    updateMessage(`轨迹点已达到 ${MAX_ROUTE_POINTS} 个上限`, true);
    return;
  }
  const last = editor.points.at(-1);
  if (last?.lat === lat && last.lng === lng) return;
  const point = { lat, lng };
  applyRoutePointEdit(editor.points.length, 0, point);
  showRoutePointFeedback(point);
  updateMessage(`已添加点数：${editor.points.length}`);
});

routeSegmentSelect.addEventListener("change", () => {
  editor.select(Number(routeSegmentSelect.value));
  editingRoutePoints = false;
  routeEditIndex = 0;
  updateRoute();
  if (editor.points.length) frameCoordinates(editor.points);
});

routeEditButton.addEventListener("click", () => {
  editingRoutePoints = !editingRoutePoints;
  redrawRoute();
});

routeEditInput.addEventListener("change", () => {
  if (Number.isInteger(routeEditInput.valueAsNumber)) routeEditIndex = routeEditInput.valueAsNumber - 1;
  renderRouteEditPoint();
});

function moveThroughHistory(redo) {
  const previous = editor.segments;
  if (!(redo ? editor.redo() : editor.undo())) return;
  if (previous !== editor.segments) syncRouteSegments();
  if (editor.points.length && !map.getBounds().contains(L.latLngBounds(editor.points))) {
    frameCoordinates(editor.points);
  }
  updateRoute();
  updateMessage(`${redo ? "已重做" : "已撤销"} · 当前路段 ${editor.points.length} 个点`);
}

document.getElementById("undoPoint").addEventListener("click", () => moveThroughHistory(false));
document.getElementById("redoPoint").addEventListener("click", () => moveThroughHistory(true));
document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) return;
  if (event.target.closest("input, textarea, select, [contenteditable], dialog") || document.querySelector("dialog[open]")) return;
  const key = event.key.toLowerCase();
  if (key !== "z" && key !== "y") return;
  event.preventDefault();
  moveThroughHistory(key === "y" || event.shiftKey);
});

const clearBtn = document.getElementById("clearRoute");
clearBtn.addEventListener("click", () => {
  rememberRoute();
  editor.clear();
  syncRouteSegments();
  updateRoute();
  updateMessage("已清空全部路段，可撤销");
});

createRouteLibrary({
  getSnapshot: () => structuredClone(routeSnapshot()),
  loadSnapshot: snapshot => loadSnapshot(snapshot),
  getPrevious() {
    try { return draftStore.previous(); } catch { return null; }
  },
  notify: updateMessage,
});

function dateToLocalInputValue(d) {
  const tzOffset = d.getTimezoneOffset();
  const local = new Date(d.getTime() - tzOffset * 60000);
  return local.toISOString().slice(0, 16);
}

function readPaceSeconds(minutesInput, secondsInput) {
  const minutes = minutesInput.valueAsNumber;
  const seconds = secondsInput.valueAsNumber;
  const pace = minutes * 60 + seconds;
  if (!Number.isInteger(minutes) || !Number.isInteger(seconds) ||
      minutes < 0 || seconds < 0 || seconds > 59 || pace < 90 || pace > 1800) {
    return null;
  }
  return pace;
}

function getRandomTimeInInterval(earliest, latest) {
  const minutesPerDay = 24 * 60;
  const end = latest < earliest ? latest + minutesPerDay : latest;
  const minuteOfDay = (earliest + Math.floor(Math.random() * (end - earliest + 1))) % minutesPerDay;
  const hour = String(Math.floor(minuteOfDay / 60)).padStart(2, "0");
  const minute = String(minuteOfDay % 60).padStart(2, "0");
  return `${hour}:${minute}`;
}

function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function varyRoutePoints(points, variationPct, minKm, maxKm, fraction) {
  // 对基础轨迹做随机缩放，保持路线形状基本不变
  // 距离围绕基础值在 ±variationPct% 内波动，再用 minKm/maxKm 做绝对上下限
  const baseDist = computeDistanceMeters(points);
  const baseKm = baseDist / 1000;
  if (baseKm <= 0) return points.map(p => ({ lat: p.lat, lng: p.lng }));

  const loKm = minKm > 0 ? minKm : 0;
  const hiKm = maxKm > 0 ? maxKm : Infinity;

  // 在"随机幅度 ∩ 用户上下限"的交集内均匀随机，
  // 避免大量文件被钳制在同一边界值导致距离雷同
  const range = Math.max(0, variationPct) / 100;
  let lo = Math.max(loKm, baseKm * (1 - range));
  let hi = Math.min(hiKm, baseKm * (1 + range));
  if (hi < lo) {
    lo = hi = Math.min(hiKm, Math.max(loKm, baseKm));
  }

  const targetKm = lo + fraction * (hi - lo);
  const targetDist = targetKm * 1000;
  const distScale = targetDist / baseDist;

  const origin = points[0];
  const result = points.map(p => ({
    lat: origin.lat + (p.lat - origin.lat) * distScale,
    lng: origin.lng + (p.lng - origin.lng) * distScale
  }));

  return result;
}

function activityInputs() {
  const points = getEffectivePoints().map(({lat, lng}) => ({lat, lng}));
  if (points.length < 2 || computeDistanceMeters(points) <= 0) {
    throw new Error("请至少在地图上选择两个点形成轨迹");
  }
  const number = id => document.getElementById(id).valueAsNumber;
  const hrRest = number("hrRest");
  const hrMax = number("hrMax");
  const weightKg = number("weightInput");
  const lapCount = readRouteLapCount();
  if (!Number.isFinite(lapCount)) throw new Error("圈数须在 1 至 500 之间");
  if (![hrRest, hrMax].every(Number.isInteger) || hrRest >= hrMax || hrRest < 20 || hrMax > 250) {
    throw new Error("静息心率需小于最大心率，且两者须为 20 至 250 之间的整数");
  }
  if (!(weightKg >= 30 && weightKg <= 150)) throw new Error("体重须在 30 至 150 千克之间");
  const vary = document.getElementById("randomDistance").checked;
  const variation = number("distanceVariation");
  const minKm = number("minKm");
  const maxKm = number("maxKm");
  if (vary && (!(variation >= 1 && variation <= 50) || !(minKm >= 0 && maxKm >= 0) || maxKm > 0 && maxKm < minKm)) {
    throw new Error("请检查距离幅度和上下限，最高公里数填 0 表示不限");
  }
  return (row, fraction) => ({
    ...row, hrRest, hrMax, weightKg, lapCount,
    points: vary ? varyRoutePoints(points, variation, minKm, maxKm, fraction) : points
  });
}

// 限制浏览器一次渲染及打包的批量大小，避免误输入导致页面卡死。
const MAX_EXPORT_COUNT = 500;
let exportSchedule;

function rebuildExportTimes(options) {
  exportSchedule = syncExportRows(options);
  refreshScheduleReading();
  return exportSchedule;
}

function syncExportRows({ reroll = false } = {}) {
  const container = document.getElementById("exportTimes");
  const count = document.getElementById("exportCount").valueAsNumber;
  if (!Number.isInteger(count) || count < 1 || count > MAX_EXPORT_COUNT) {
    return { count: null, error: `导出份数需为 1 至 ${MAX_EXPORT_COUNT} 之间的整数` };
  }
  const dateMode = document.getElementById("dateMode").value;
  const baseDay = dateMode.startsWith("selected-")
    ? document.getElementById("selectedDate").value
    : dateToLocalInputValue(new Date()).slice(0, 10);
  const baseDate = new Date(`${baseDay}T12:00`);
  if (!baseDay || !Number.isFinite(baseDate.getTime())) {
    return { count, error: "请选择有效的日期" };
  }

  const consecutive = dateMode === "consecutive" || dateMode === "selected-consecutive";
  const dateKey = `${baseDay}:${dateMode}`;
  const dateChanged = container.dataset.dateKey !== dateKey;
  const existingCount = container.childElementCount;
  if (!reroll && !dateChanged && existingCount === count) return { count };

  const lastDate = new Date(baseDate);
  if (consecutive) lastDate.setDate(lastDate.getDate() + count - 1);
  if (!Number.isFinite(lastDate.getTime()) || lastDate.getFullYear() > 9999) {
    return { count, error: "记录日期超出可用范围" };
  }

  const firstNewRow = reroll ? 0 : Math.min(existingCount, count);
  let earliest, latest, fast, slow;
  if (firstNewRow < count) {
    earliest = document.getElementById("startTimeMin").valueAsNumber / 60000;
    latest = document.getElementById("startTimeMax").valueAsNumber / 60000;
    if (!Number.isInteger(earliest) || !Number.isInteger(latest)) {
      return { count, error: "请输入有效的随机时间区间" };
    }
    fast = readPaceSeconds(document.getElementById("paceFastMin"), document.getElementById("paceFastSec"));
    slow = readPaceSeconds(document.getElementById("paceSlowMin"), document.getElementById("paceSlowSec"));
    if (fast === null || slow === null) {
      return { count, error: "配速区间两端均需在 1 分 30 秒至 30 分 00 秒之间" };
    }
  }

  const dayAtIndex = (index) => {
    if (!consecutive || index === 0) return baseDay;
    const date = new Date(baseDate);
    date.setDate(date.getDate() + index);
    return dateToLocalInputValue(date).slice(0, 10);
  };

  if (reroll) container.replaceChildren();
  while (container.childElementCount > count) container.lastElementChild.remove();
  if (dateChanged && !reroll) {
    for (let i = 0; i < firstNewRow; i++) {
      const input = container.children[i].querySelector(".export-time-input");
      if (input.value) input.value = `${dayAtIndex(i)}T${input.value.split("T")[1]}`;
    }
  }

  const fragment = document.createDocumentFragment();
  for (let i = firstNewRow; i < count; i++) {
    const row = document.createElement("div");
    row.className = "export-time-row";

    const label = document.createElement("span");
    label.textContent = `第 ${i + 1} 份`;

    const timeInput = document.createElement("input");
    timeInput.type = "datetime-local";
    timeInput.className = "export-time-input";
    timeInput.dataset.index = String(i);
    timeInput.value = `${dayAtIndex(i)}T${getRandomTimeInInterval(earliest, latest)}`;
    timeInput.setAttribute("aria-label", `第 ${i + 1} 份开始时间`);

    const pace = Math.min(fast, slow) + Math.floor(Math.random() * (Math.abs(slow - fast) + 1));

    const paceMinInput = document.createElement("input");
    paceMinInput.type = "number";
    paceMinInput.className = "export-pace-min";
    paceMinInput.min = "0";
    paceMinInput.max = "30";
    paceMinInput.step = "1";
    paceMinInput.value = String(Math.floor(pace / 60));
    paceMinInput.setAttribute("aria-label", `第 ${i + 1} 份配速分钟`);

    const paceSeparator = document.createElement("span");
    paceSeparator.textContent = ":";
    paceSeparator.setAttribute("aria-hidden", "true");

    const paceSecInput = document.createElement("input");
    paceSecInput.type = "number";
    paceSecInput.className = "export-pace-sec";
    paceSecInput.min = "0";
    paceSecInput.max = "59";
    paceSecInput.step = "1";
    paceSecInput.value = String(pace % 60).padStart(2, "0");
    paceSecInput.setAttribute("aria-label", `第 ${i + 1} 份配速秒数`);

    row.appendChild(label);
    row.appendChild(timeInput);
    row.appendChild(paceMinInput);
    row.appendChild(paceSeparator);
    row.appendChild(paceSecInput);
    fragment.appendChild(row);
  }
  container.appendChild(fragment);
  container.dataset.dateKey = dateKey;
  invalidatePreview();
  return { count };
}

function readExportRow(row) {
  const time = row.querySelector(".export-time-input");
  const start = new Date(time.value);
  if (!time.value || !Number.isFinite(start.getTime()) ||
      dateToLocalInputValue(start) !== time.value.slice(0, 16)) {
    return { error: "开始时间无效" };
  }
  const pace = readPaceSeconds(row.querySelector(".export-pace-min"), row.querySelector(".export-pace-sec"));
  if (pace === null) return { error: "配速需在 1 分 30 秒至 30 分 00 秒之间，秒数需为 0 至 59 的整数" };
  return { startTime: start.toISOString(), paceSecondsPerKm: pace };
}

function refreshScheduleReading() {
  const reading = document.getElementById("scheduleReading");
  if (!reading) return;
  if (!exportSchedule?.count || exportSchedule.error) {
    reading.textContent = "请完善导出设置";
    return;
  }

  const [firstRow, ...otherRows] = document.getElementById("exportTimes").children;
  const { count } = exportSchedule;
  const firstRecord = firstRow && readExportRow(firstRow);
  if (!firstRecord || firstRecord.error || otherRows.length !== count - 1 ||
      otherRows.some((row) => readExportRow(row).error)) {
    reading.textContent = "请完善开始时间和配速";
    return;
  }

  const time = firstRow.querySelector(".export-time-input").value.slice(5, 16).replace("-", "/").replace("T", " ");
  const { paceSecondsPerKm } = firstRecord;
  const minutes = Math.floor(paceSecondsPerKm / 60);
  const seconds = String(paceSecondsPerKm % 60).padStart(2, "0");
  const prefix = count > 1 ? `${count} 份 · 首份 ` : "1 份 · ";
  reading.textContent = `${prefix}${time} · ${minutes}′${seconds}″/km`;
}

const genBtn = document.getElementById("generateFit");
const generateLabel = genBtn.textContent;
let exportConfirmationTimer;

function clearExportConfirmation() {
  clearTimeout(exportConfirmationTimer);
  delete genBtn.dataset.exported;
  genBtn.textContent = generateLabel;
}

const exportQueue = createExportQueue({
  downloadBlob,
  inspect: (blob, name) => fitInspector.inspect(blob, name, "export"),
  notify: updateMessage,
  onBusy(busy) {
    if (busy) {
      clearExportConfirmation();
      genBtn.dataset.busy = "true";
      genBtn.textContent = "生成中…";
    } else {
      delete genBtn.dataset.busy;
      if (!genBtn.hasAttribute("data-exported")) genBtn.textContent = generateLabel;
    }
    refreshRouteActions();
  },
  onSuccess() {
    if (!editor.points.length) return;
    genBtn.dataset.exported = "";
    genBtn.textContent = "已生成";
    exportConfirmationTimer = setTimeout(clearExportConfirmation, 1600);
  },
});

async function generateFit() {
  if (genBtn.dataset.busy === "true" || previewRequest) return;
  try {
    const {count, error} = rebuildExportTimes();
    if (error) throw new Error(error);
    const inputs = activityInputs();
    const rows = Array.from(document.getElementById("exportTimes").children, readExportRow);
    const numbers = Array.from({length: count}, (_, index) => index + 1);
    const fileNumbers = document.getElementById("shuffleOrder").checked ? shuffleArray(numbers) : numbers;
    const snapshot = previewPayload;
    const jobs = rows.map((row, index) => {
      const variantIndex = fileNumbers[index];
      const first = index === 0 && snapshot?.startTime === row.startTime && snapshot?.paceSecondsPerKm === row.paceSecondsPerKm;
      const fraction = Math.random();
      const sampleSeed = Math.floor(Math.random() * 2 ** 32);
      return {
        name: count > 1 ? `runfit(${variantIndex}).fit` : "runfit.fit",
        error: row.error,
        body: () => first ? {...snapshot, variantIndex} : {...inputs(row, fraction), sampleSeed, variantIndex},
      };
    });
    await exportQueue.run(jobs);
  } catch (error) {
    updateMessage(error.message || "导出失败，请重试", true);
  }
}

genBtn.addEventListener("click", generateFit);

const lapInputInit = document.getElementById("lapCount");
if (lapInputInit) {
  lapInputInit.addEventListener("input", updateRoute);
}
const exportInputInit = document.getElementById("exportCount");
if (exportInputInit) {
  exportInputInit.max = String(MAX_EXPORT_COUNT);
  exportInputInit.addEventListener("input", () => {
    const { count } = rebuildExportTimes();
    if (count === null) {
      exportInputInit.setAttribute("aria-invalid", "true");
      invalidatePreview();
    } else {
      exportInputInit.removeAttribute("aria-invalid");
    }
  });
  exportInputInit.addEventListener("change", () => {
    const { error } = rebuildExportTimes();
    if (error) updateMessage(error, true);
  });
}
const dateModeInit = document.getElementById("dateMode");
if (dateModeInit) {
  dateModeInit.addEventListener("change", () => {
    const mode = dateModeInit.value;
    const show = mode === "selected-date" || mode === "selected-consecutive" ? "" : "none";
    document.getElementById("selectedDateGroup").style.display = show;
    refreshExportDate();
  });
}

function refreshExportDate() {
  const { error } = rebuildExportTimes();
  if (error) {
    invalidatePreview();
    updateMessage(error, true);
  }
}

document.getElementById("selectedDate").addEventListener("input", refreshExportDate);
document.getElementById("selectedDate").addEventListener("change", refreshExportDate);
document.getElementById("exportTimes").addEventListener("input", refreshScheduleReading);
document.getElementById("exportTimes").addEventListener("change", refreshScheduleReading);

const rerollBtnInit = document.getElementById("rerollBtn");
if (rerollBtnInit) {
  rerollBtnInit.addEventListener("click", () => {
    const { error } = rebuildExportTimes({ reroll: true });
    if (error) {
      updateMessage(error, true);
    } else {
      updateMessage("已重新随机生成各份开始时间和配速");
    }
  });
}

// ===== 路线文件 =====
function routeExportName(extension) {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `route-${now.getFullYear()}${month}${day}.${extension}`;
}

function exportRoute() {
  const routePoints = editor.points;
  if (routePoints.length < 2) {
    updateMessage("请先绘制至少两个轨迹点再导出", true);
    return;
  }
  const lapCount = readRouteLapCount();
  if (Number.isNaN(lapCount)) {
    updateMessage("圈数须在 1 至 500 之间", true);
    return;
  }
  const data = {
    version: 1,
    exportedAt: new Date().toISOString(),
    lapCount,
    smoothness: getSmoothness(),
    points: routePoints.map(p => ({ lat: p.lat, lng: p.lng }))
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  downloadBlob(blob, routeExportName("json"));
  showActionConfirmation(exportRouteBtn, "已导出");
  updateMessage(`已导出 ${routePoints.length} 个轨迹点`);
}

function exportGpx() {
  const segments = editor.segments.filter(segment => segment.length);
  if (!segments.length) return;
  try {
    const xml = serializeGpx(segments);
    downloadBlob(new Blob([xml], { type: "application/gpx+xml" }), routeExportName("gpx"));
    showActionConfirmation(document.getElementById("exportGpxBtn"), "已导出");
    updateMessage(`已导出 GPX · ${segments.length} 段`);
  } catch (error) {
    updateMessage(`GPX 导出失败：${error.message}`, true);
  }
}

async function importRoute(file) {
  if (!file) return;
  const version = ++routeImportVersion;
  clearActionConfirmation(importRouteBtn);
  if (file.size > 8 * 1024 * 1024) {
    updateMessage("导入失败：路线文件超过 8 MB", true);
    return;
  }
  let text;
  try {
    text = await file.text();
  } catch {
    if (version === routeImportVersion) updateMessage("导入失败：文件读取错误", true);
    return;
  }
  if (version !== routeImportVersion) return;

  try {
    if (/\.gpx$/i.test(file.name) || text.trimStart().startsWith("<")) {
      const segments = parseGpx(text);
      loadSnapshot({version: 1, segments, lapCount: 1, smoothness: 0});
      showActionConfirmation(importRouteBtn, "已导入");
      updateMessage(`已导入 GPX · ${segments.length} 段，${routePointCount(segments)} 点`);
      return;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("文件不是有效的 JSON");
    }
    const points = Array.isArray(data) ? data : data?.points;
    if (!Array.isArray(points) || points.length < 2) throw new Error("文件需包含至少两个轨迹点");
    const validPoints = parseRoutePoints(points);
    if (computeDistanceMeters(validPoints) === 0) throw new Error("轨迹距离须大于零");
    const lapCount = Object.hasOwn(data, "lapCount") ? readRouteLapCount(data.lapCount) : 1;
    if (Number.isNaN(lapCount)) throw new Error("圈数须在 1 至 500 之间");
    loadSnapshot({version: 1, segments: [validPoints], lapCount, smoothness: readNumericValue(data.smoothness)});
    showActionConfirmation(importRouteBtn, "已导入");
    updateMessage(`已导入 ${validPoints.length} 个轨迹点`);
  } catch (error) {
    updateMessage(`导入失败：${error.message}`, true);
  }
}

const exportRouteBtn = document.getElementById("exportRouteBtn");
if (exportRouteBtn) {
  exportRouteBtn.addEventListener("click", exportRoute);
}
document.getElementById("exportGpxBtn").addEventListener("click", exportGpx);

const importRouteBtn = document.getElementById("importRouteBtn");
if (importRouteBtn) {
  importRouteBtn.addEventListener("click", () => {
    document.getElementById("importFileInput")?.click();
  });
}

const importFileInput = document.getElementById("importFileInput");
if (importFileInput) {
  importFileInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) {
      importRoute(file);
      e.target.value = "";
    }
  });
}

// ===== 平滑度控件联动 =====
const smoothnessSlider = document.getElementById("smoothness");
const smoothnessNumInput = document.getElementById("smoothnessNum");
if (smoothnessSlider) {
  smoothnessSlider.addEventListener("input", () => {
    if (smoothnessNumInput) smoothnessNumInput.value = smoothnessSlider.value;
    updateRoute();
  });
}
if (smoothnessNumInput) {
  smoothnessNumInput.addEventListener("input", () => {
    let v = parseInt(smoothnessNumInput.value, 10);
    if (!Number.isFinite(v)) v = 0;
    v = Math.max(0, Math.min(20, v));
    if (smoothnessSlider) smoothnessSlider.value = v;
    updateRoute();
  });
}

const randomDistInit = document.getElementById("randomDistance");
if (randomDistInit) {
  randomDistInit.addEventListener("change", () => {
    const show = randomDistInit.checked ? "" : "none";
    document.getElementById("distanceVariationGroup").style.display = show;
    document.getElementById("minKmGroup").style.display = show;
    document.getElementById("maxKmGroup").style.display = show;
  });
}
// 初始化日期选择器默认值为今天
{
  const selectedDateInput = document.getElementById("selectedDate");
  if (selectedDateInput) {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, "0");
    const dd = String(today.getDate()).padStart(2, "0");
    selectedDateInput.value = `${y}-${m}-${dd}`;
  }
}
rebuildExportTimes();

function clearPreviewContent() {
  playback.clear();
  previewPayload = null;
  resetPreviewButtonState();
  document.getElementById("previewEnergy").hidden = true;
  document.getElementById("previewEnergyNote").textContent = "";
  const previewSection = document.getElementById("previewSection");
  if (previewSection) {
    previewSection.open = false;
    previewSection.hidden = true;
  }
}

function invalidatePreview() {
  const hasPreview = Boolean(previewRequest || previewPayload);
  exportQueue.reset();
  if (genBtn.hasAttribute("data-exported")) clearExportConfirmation();
  previewRequest?.abort();
  previewRequest = null;
  if (hasPreview) {
    clearPreviewContent();
    updateMessage("设置已更新，请重新预览");
  }
  refreshRouteActions();
}

function renderEnergyEstimate(estimate) {
  document.getElementById("previewEnergy").hidden = !estimate;
  const note = document.getElementById("previewEnergyNote");
  if (!estimate) {
    note.textContent = "当前配速超出成人活动手册的跑步估算范围。";
    return;
  }

  document.getElementById("previewActiveCalories").textContent = `约 ${estimate.activeCalories} kcal`;
  document.getElementById("previewTotalCalories").textContent = `约 ${estimate.totalCalories} kcal`;
  note.textContent = `参考成人平路配速（${estimate.met} MET）。总消耗含同一时段的静息消耗。`;
}

async function previewActivity() {
  if (previewRequest) return;
  if (editor.points.length < 2 || routeDistanceMeters <= 0) {
    updateMessage("请在地图上绘制距离大于零的路线", true);
    return;
  }

  const { error: listError } = rebuildExportTimes();
  if (listError) {
    updateMessage(listError, true);
    return;
  }
  const firstRow = document.querySelector("#exportTimes .export-time-row");
  const { startTime, paceSecondsPerKm, error } = readExportRow(firstRow);
  if (error) {
    updateMessage(error, true);
    return;
  }

  let payload;
  try {
    payload = activityInputs()({ startTime, paceSecondsPerKm }, Math.random());
  } catch (error) {
    updateMessage(error.message, true);
    return;
  }

  clearPreviewContent();
  const request = new AbortController();
  previewRequest = request;
  previewBtn.dataset.state = "loading";
  previewBtn.textContent = "生成中…";
  refreshRouteActions();
  updateMessage("正在生成预览，请稍候...");

  try {
    const res = await fetch("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: request.signal,
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (previewRequest !== request) return;
      resetPreviewButtonState();
      updateMessage(err.error || "预览失败", true);
      return;
    }

    const data = await res.json();
    if (previewRequest !== request) return;
    if (!Array.isArray(data?.samples) || data.samples.length === 0) {
      resetPreviewButtonState();
      updateMessage("预览数据为空", true);
      return;
    }
    const section = document.getElementById("previewSection");
    section.hidden = false;
    section.open = true;
    renderEnergyEstimate(data.energyEstimate);
    const showTrace = document.getElementById("randomDistance").checked;
    if (showTrace && !map.getBounds().contains(L.latLngBounds(data.samples))) frameCoordinates(data.samples);
    playback.show({...data, showTrace});
    previewPayload = { ...payload, sampleSeed: data.sampleSeed };
    const km = (data.totalDistanceMeters / 1000).toFixed(2);
    const min = (data.totalDurationSec / 60).toFixed(1);
    updateMessage(`${showTrace ? "黑色虚线为模拟路线" : "模拟预览"} · ${km} 公里 · ${min} 分钟`);
    section.scrollIntoView({ block: "nearest" });
    showPreviewConfirmation();
  } catch (e) {
    if (previewRequest !== request) return;
    clearPreviewContent();
    console.error(e);
    updateMessage("预览请求失败，请稍后重试", true);
  } finally {
    if (previewRequest === request) {
      previewRequest = null;
      refreshRouteActions();
    }
  }
}

if (previewBtn) {
  previewBtn.addEventListener("click", previewActivity);
}

document.addEventListener("input", (event) => {
  if (event.target.matches(
    "#hrRest, #hrMax, #weightInput, #randomDistance, #distanceVariation, #minKm, #maxKm, " +
    "#exportCount, #dateMode, #selectedDate, #startTimeMin, #startTimeMax, " +
    "#paceFastMin, #paceFastSec, #paceSlowMin, #paceSlowSec, #exportTimes input"
  )) {
    invalidatePreview();
  }
});
restoreRouteDraft();
redrawRoute();

// ===== 面板位置与尺寸自由调整（移动 / 调宽 / 调高 / 角拖）=====
{
  const sidebar = document.querySelector(".sidebar");
  const dragZone = document.getElementById("panelDragZone");
  const gripMove = document.getElementById("gripMove");
  const handleR = document.getElementById("resizeHandle");
  const handleB = document.getElementById("resizeHandleB");
  const handleC = document.getElementById("resizeHandleC");
  const PANEL_POS_KEY = "fit_panel_pos";
  const PANEL_H_KEY = "fit_panel_height";
  const SIDEBAR_DEFAULT_W = 380;
  const PANEL_MIN_H = 240;
  const PANEL_EDGE = 8;      // 面板与屏幕边缘的最小间距
  const PANEL_VISIBLE = 140; // 拖动时面板至少保留在屏幕内的宽度

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // 地图尺寸重算按帧合并，拖动时避免每个像素位移都触发布局抖动
  let mapInvalidatePending = false;
  function scheduleMapInvalidate() {
    if (mapInvalidatePending) return;
    mapInvalidatePending = true;
    requestAnimationFrame(() => {
      mapInvalidatePending = false;
      map.invalidateSize();
    });
  }

  const setPanelVar = (name, value) =>
    document.documentElement.style.setProperty(name, value);

  // ---- 宽度 ----
  function applySidebarWidth(w, persist = false) {
    const cw = setSidebarWidth(w);
    if (persist) preferences.setItem(SIDEBAR_WIDTH_KEY, String(cw));
    scheduleMapInvalidate();
    return cw;
  }

  // ---- 高度（不超过屏幕底部）----
  function applyPanelHeight(h, persist = false) {
    const top = sidebar.getBoundingClientRect().top;
    const maxH = Math.max(PANEL_MIN_H, window.innerHeight - top - PANEL_EDGE);
    const ch = Math.round(clamp(h, PANEL_MIN_H, maxH));
    setPanelVar("--panel-h", ch + "px");
    if (persist) preferences.setItem(PANEL_H_KEY, String(ch));
    scheduleMapInvalidate();
    return ch;
  }

  // ---- 位置（拖出屏幕时做软限制：至少保留 PANEL_VISIBLE 宽度可见）----
  function applyPanelPos(left, top, persist = false) {
    const width = sidebar.getBoundingClientRect().width;
    const l = Math.round(clamp(left, PANEL_EDGE - width + PANEL_VISIBLE, window.innerWidth - PANEL_VISIBLE));
    // 顶部不能低到让最小高度都放不下
    const t = Math.round(clamp(top, PANEL_EDGE, window.innerHeight - PANEL_MIN_H - PANEL_EDGE));
    setPanelVar("--panel-left", l + "px");
    setPanelVar("--panel-top", t + "px");
    if (persist) preferences.setItem(PANEL_POS_KEY, `${l},${t}`);
    // 移动后高度若超出屏幕底部，立即收回来（默认高度是撑满整屏的）
    const rect = sidebar.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - PANEL_EDGE) {
      applyPanelHeight(rect.height);
    }
    return { l, t };
  }

  // ---- 模式：固定（停靠）/ 移动（自由摆放），默认固定 ----
  let panelMode = startingPanelMode;
  const DOCKED_INSET = 12;

  function applyDockedGeometry() {
    setPanelVar("--panel-left", DOCKED_INSET + "px");
    setPanelVar("--panel-top", DOCKED_INSET + "px");
    setPanelVar("--panel-h", (window.innerHeight - DOCKED_INSET * 2) + "px");
  }

  function setPanelMode(mode, persist = true) {
    panelMode = mode;
    document.body.classList.toggle("panel-docked", mode === "docked");
    if (mode === "docked") {
      // 停靠：左上角、撑满高度（宽度记忆保留，与原版一致）
      applyDockedGeometry();
    } else {
      // 自由：恢复上次的位置/高度；没有就从此刻停靠位置起步
      const savedPos = preferences.getItem(PANEL_POS_KEY);
      if (savedPos) {
        const [pl, pt] = savedPos.split(",").map(Number);
        if (Number.isFinite(pl) && Number.isFinite(pt)) {
          applyPanelPos(pl, pt);
        } else {
          const rect = sidebar.getBoundingClientRect();
          setPanelVar("--panel-left", Math.round(rect.left) + "px");
          setPanelVar("--panel-top", Math.round(rect.top) + "px");
        }
      } else {
        const rect = sidebar.getBoundingClientRect();
        setPanelVar("--panel-left", Math.round(rect.left) + "px");
        setPanelVar("--panel-top", Math.round(rect.top) + "px");
      }
      const savedH = parseInt(preferences.getItem(PANEL_H_KEY), 10);
      if (Number.isFinite(savedH)) {
        applyPanelHeight(savedH);
      } else {
        setPanelVar("--panel-h", Math.round(sidebar.getBoundingClientRect().height) + "px");
      }
    }
    document.querySelectorAll("#panelMode .mode-btn").forEach((button) => {
      const selected = button.dataset.mode === mode;
      button.setAttribute("aria-pressed", String(selected));
    });
    if (persist) preferences.setItem(PANEL_MODE_KEY, mode);
    scheduleMapInvalidate();
  }

  // ---- 恢复：宽度总是生效；位置/高度仅移动模式生效 ----
  setPanelMode(panelMode, false);

  // 分段控件：固定 / 移动
  const modeSwitch = document.getElementById("panelMode");
  modeSwitch?.addEventListener("click", (e) => {
    const btn = e.target.closest(".mode-btn");
    if (!btn || btn.dataset.mode === panelMode) return;
    setPanelMode(btn.dataset.mode);
    updateMessage(panelMode === "docked" ? "面板已固定（左上停靠）" : "面板已切换为自由移动");
  });

  // ---- 移动面板：标题区 / 右上角六点抓手（统一在 dragZone 上捕获）----
  if (dragZone && sidebar) {
    let moving = false;
    let moveStartX = 0, moveStartY = 0, moveBaseL = 0, moveBaseT = 0;

    dragZone.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || panelMode === "docked") return;
      // 分段控件（固定/移动）要自己接收点击；一旦这里捕获指针，click 会重定向到 dragZone
      if (e.target.closest("#panelMode")) return;
      e.preventDefault();
      dragZone.setPointerCapture(e.pointerId);
      moving = true;
      moveStartX = e.clientX;
      moveStartY = e.clientY;
      const rect = sidebar.getBoundingClientRect();
      moveBaseL = rect.left;
      moveBaseT = rect.top;
      document.body.classList.add("panel-moving");
    });
    dragZone.addEventListener("pointermove", (e) => {
      if (!moving) return;
      applyPanelPos(moveBaseL + (e.clientX - moveStartX), moveBaseT + (e.clientY - moveStartY));
    });
    const endMove = () => {
      if (!moving) return;
      moving = false;
      document.body.classList.remove("panel-moving");
      const rect = sidebar.getBoundingClientRect();
      preferences.setItem(PANEL_POS_KEY, `${Math.round(rect.left)},${Math.round(rect.top)}`);
    };
    dragZone.addEventListener("pointerup", endMove);
    dragZone.addEventListener("pointercancel", endMove);

    // 双击抓手：面板位置复位（回左上角停靠位）。
    // 注意自由模式下指针捕获会把 click/dblclick 重定向到 dragZone，所以监听在 dragZone 上
    dragZone.addEventListener("dblclick", (e) => {
      if (!e.target.closest("#gripMove")) return;
      e.stopPropagation();
      preferences.removeItem(PANEL_POS_KEY);
      document.documentElement.style.removeProperty("--panel-left");
      document.documentElement.style.removeProperty("--panel-top");
      scheduleMapInvalidate();
    });

    // 键盘移动面板（抓手聚焦后）
    gripMove?.addEventListener("keydown", (e) => {
      const rect = sidebar.getBoundingClientRect();
      let nl = rect.left, nt = rect.top, handled = false;
      if (e.key === "ArrowLeft") { nl -= 16; handled = true; }
      else if (e.key === "ArrowRight") { nl += 16; handled = true; }
      else if (e.key === "ArrowUp") { nt -= 16; handled = true; }
      else if (e.key === "ArrowDown") { nt += 16; handled = true; }
      if (handled) {
        e.preventDefault();
        applyPanelPos(nl, nt, true);
      }
    });
  }

  // ---- 右缘：调宽 ----
  if (handleR && sidebar) {
    let resizing = false;
    let startX = 0, baseW = SIDEBAR_DEFAULT_W;

    handleR.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handleR.setPointerCapture(e.pointerId);
      resizing = true;
      startX = e.clientX;
      baseW = sidebar.getBoundingClientRect().width;
      handleR.classList.add("dragging");
      document.body.classList.add("resizing");
    });
    handleR.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      applySidebarWidth(baseW + (e.clientX - startX));
    });
    const endR = () => {
      if (!resizing) return;
      resizing = false;
      handleR.classList.remove("dragging");
      document.body.classList.remove("resizing");
      preferences.setItem(
        SIDEBAR_WIDTH_KEY,
        String(clamp(sidebar.getBoundingClientRect().width, SIDEBAR_MIN_W, SIDEBAR_MAX_W))
      );
      scheduleMapInvalidate();
    };
    handleR.addEventListener("pointerup", endR);
    handleR.addEventListener("pointercancel", endR);

    handleR.addEventListener("dblclick", () => applySidebarWidth(SIDEBAR_DEFAULT_W, true));
    handleR.addEventListener("keydown", (e) => {
      const current = sidebar.getBoundingClientRect().width;
      let next = null;
      if (e.key === "ArrowLeft") next = current - 16;
      else if (e.key === "ArrowRight") next = current + 16;
      else if (e.key === "Home") next = SIDEBAR_MIN_W;
      else if (e.key === "End") next = SIDEBAR_MAX_W;
      if (next !== null) {
        e.preventDefault();
        applySidebarWidth(next, true);
      }
    });
  }

  // ---- 底缘：调高 ----
  if (handleB && sidebar) {
    let resizing = false;
    let startY = 0, baseH = 0;

    handleB.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || panelMode === "docked") return;
      e.preventDefault();
      handleB.setPointerCapture(e.pointerId);
      resizing = true;
      startY = e.clientY;
      baseH = sidebar.getBoundingClientRect().height;
      handleB.classList.add("dragging");
      document.body.classList.add("resizing");
    });
    handleB.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      applyPanelHeight(baseH + (e.clientY - startY));
    });
    const endB = () => {
      if (!resizing) return;
      resizing = false;
      handleB.classList.remove("dragging");
      document.body.classList.remove("resizing");
      preferences.setItem(
        PANEL_H_KEY,
        String(Math.round(sidebar.getBoundingClientRect().height))
      );
      scheduleMapInvalidate();
    };
    handleB.addEventListener("pointerup", endB);
    handleB.addEventListener("pointercancel", endB);

    // 双击复位高度（移除变量回到 CSS 默认：撑满可视高度）
    handleB.addEventListener("dblclick", () => {
      preferences.removeItem(PANEL_H_KEY);
      document.documentElement.style.removeProperty("--panel-h");
      scheduleMapInvalidate();
    });
    handleB.addEventListener("keydown", (e) => {
      const current = sidebar.getBoundingClientRect().height;
      let next = null;
      if (e.key === "ArrowUp") next = current - 16;
      else if (e.key === "ArrowDown") next = current + 16;
      if (next !== null) {
        e.preventDefault();
        applyPanelHeight(next, true);
      }
    });
  }

  // ---- 右下角：宽 + 高 同时调 ----
  if (handleC && sidebar) {
    let resizing = false;
    let startX = 0, startY = 0, baseW = 0, baseH = 0;

    handleC.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || panelMode === "docked") return;
      e.preventDefault();
      handleC.setPointerCapture(e.pointerId);
      resizing = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = sidebar.getBoundingClientRect();
      baseW = rect.width;
      baseH = rect.height;
      handleC.classList.add("dragging");
      document.body.classList.add("resizing");
    });
    handleC.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      applySidebarWidth(baseW + (e.clientX - startX));
      applyPanelHeight(baseH + (e.clientY - startY));
    });
    const endC = () => {
      if (!resizing) return;
      resizing = false;
      handleC.classList.remove("dragging");
      document.body.classList.remove("resizing");
      const rect = sidebar.getBoundingClientRect();
      preferences.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(rect.width)));
      preferences.setItem(PANEL_H_KEY, String(Math.round(rect.height)));
      scheduleMapInvalidate();
    };
    handleC.addEventListener("pointerup", endC);
    handleC.addEventListener("pointercancel", endC);

    handleC.addEventListener("dblclick", () => {
      preferences.removeItem(PANEL_H_KEY);
      document.documentElement.style.removeProperty("--panel-h");
      applySidebarWidth(SIDEBAR_DEFAULT_W, true);
    });
  }

  // ---- 窗口缩放时把面板夹回可视范围（固定模式则重算停靠几何）----
  window.addEventListener("resize", () => {
    if (panelMode === "docked") {
      applyDockedGeometry();
      return;
    }
    const rect = sidebar.getBoundingClientRect();
    if (rect.left > window.innerWidth - PANEL_VISIBLE ||
        rect.top > window.innerHeight - 72) {
      applyPanelPos(rect.left, rect.top);
    }
    if (rect.bottom > window.innerHeight - PANEL_EDGE) {
      applyPanelHeight(rect.height);
    }
  });
}
