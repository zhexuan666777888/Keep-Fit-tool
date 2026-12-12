import { activityColor, clock, createActivityPanel, createRecordChart } from "./activity-analysis.js";

const missing = "未记录";
const idleStatus = "可多选或追加 FIT 文件，比较活动数据和轨迹。";

function duration(seconds) {
  const milliseconds = Math.round(seconds * 1000);
  const time = clock(Math.floor(milliseconds / 1000));
  const remainder = milliseconds % 1000;
  if (!remainder) return time;
  return `${time}.${String(remainder).padStart(3, "0").replace(/0+$/, "")}`;
}

function hasPosition(sample) {
  return Number.isFinite(sample?.lat) && Math.abs(sample.lat) <= 90
    && Number.isFinite(sample.lng) && Math.abs(sample.lng) <= 180;
}

function inspectionFailure(result) {
  if (!result.isFit) {
    return "未识别为 FIT 文件。CRC 校验、解码和活动摘要均不可用。";
  }
  if (result.integrity === "passed" && result.decode === "passed") return "";
  const integrity = { passed: "通过", failed: "失败" }[result.integrity] ?? "不可用";
  const decode = { passed: "成功", failed: "失败" }[result.decode] ?? "不可用";
  const errors = result.decodeErrorCount > 0 ? `（${result.decodeErrorCount} 个错误）` : "";
  return `已识别 FIT 格式，CRC 校验${integrity}，解码${decode}${errors}。活动摘要不可用。`;
}

function renderSummary(metrics, result) {
  const summary = result.summary ?? {};
  const measure = (value, format) => Number.isFinite(value) ? format(value) : missing;
  const bpm = value => `${value.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} bpm`;
  const averageSource = summary.averageHeartRateSource === "records" ? "（按文件记录计算）" : "";
  const rows = [
    ["文件类型", result.fileType === "activity" ? "活动（activity）" : (result.fileType ?? missing)],
    ["采样记录", `${result.recordCount} 条，其中 ${result.heartRateRecordCount} 条带心率`],
    ["分圈 / 会话 / 活动", `${result.lapCount} / ${result.sessionCount} / ${result.activityCount}`],
    ["文件记录距离", measure(summary.distanceMeters, value => `${(value / 1000).toFixed(3)} 公里`)],
    ["计时器用时", measure(summary.timerSeconds, duration)],
    ["总经过时间", measure(summary.elapsedSeconds, duration)],
    ["文件记录热量", measure(summary.calories, value => `${value} 千卡`)],
    [`平均心率${averageSource}`, measure(summary.averageHeartRate, bpm)],
    ["最高心率", measure(summary.maxHeartRate, bpm)]
  ];
  metrics.replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = value;
    row.append(term, description);
    return row;
  }));
  metrics.hidden = false;
}

function trackSegments(samples) {
  const segments = [];
  let segment = [];
  for (const sample of samples) {
    if (!hasPosition(sample) || sample.breaks?.includes("position")) segment = [];
    if (!hasPosition(sample)) continue;
    if (!segment.length) segments.push(segment);
    segment.push({ lat: sample.lat, lng: sample.lng });
  }
  return segments;
}

function sourceLabels(source, result) {
  if (source === "export") return { label: "本次导出的模拟样本", origin: "模拟导出" };
  if (result?.isSimulated) return { label: "导入的模拟样本", origin: "模拟文件" };
  return { label: "导入的文件", origin: "导入文件" };
}

async function readFile(blob, signal) {
  const response = await fetch("/api/inspect-fit", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: blob,
    signal
  });
  if (!response.ok) {
    return { failure: response.status === 413
      ? "文件超过读取大小限制，请选择较小的 FIT 文件。"
      : "无法读取文件，请重新选择 FIT 文件后重试。" };
  }
  const result = await response.json();
  return { result, failure: inspectionFailure(result) };
}

export function createFitInspector({ map, L: leaflet, Chart, frameCoordinates }) {
  const section = document.getElementById("fitInspectionSection");
  const reading = document.getElementById("fitInspectionReading");
  const status = document.getElementById("fitInspectionStatus");
  const metrics = document.getElementById("fitInspectionMetrics");
  const input = document.getElementById("fitInspectionInput");
  const mapButton = document.getElementById("fitInspectionMap");
  const chartPanel = document.getElementById("fitInspectionChartPanel");
  const canvas = document.getElementById("fitInspectionChart");
  const cursorPanel = document.getElementById("fitInspectionCursorPanel");
  const cursor = document.getElementById("fitInspectionCursor");
  const cursorReading = document.getElementById("fitInspectionCursorReading");
  const openButton = document.getElementById("inspectFitBtn");
  const root = document.getElementById("activityAnalysis");
  const panel = root && createActivityPanel(root, Chart, { select, remove, exit, selectSample });
  const entries = [];
  let active = null;
  let controller = new AbortController();
  let pending = Promise.resolve();
  let nextColor = 0;
  let chart = null;
  let marker = null;
  let samples = [];

  function canLocate(entry) {
    return entry?.coordinates.length && !entry.mapError && (entry.line || typeof leaflet?.circleMarker === "function");
  }

  function updateList(errors) {
    panel?.list(entries, active, errors);
    openButton.textContent = entries.length ? "追加 FIT 文件" : "打开 FIT 文件";
    const mapped = entries.filter(canLocate);
    mapButton.hidden = !(map && typeof frameCoordinates === "function"
      && (mapped.length || canLocate(active)));
    mapButton.textContent = mapped.length > 1 ? "查看全部轨迹" : "在地图查看";
  }

  function clearResults() {
    chart?.destroy();
    marker?.remove();
    chart = null;
    marker = null;
    samples = [];
    active = null;
    panel?.show(null);
    metrics.hidden = true;
    metrics.replaceChildren();
    mapButton.hidden = true;
    chartPanel.hidden = true;
    cursorPanel.hidden = true;
    cursorReading.textContent = "";
    cursor.removeAttribute("aria-valuetext");
  }

  function selectSample(index, highlight = false) {
    const sample = samples[index];
    if (!sample) return;
    const recordedPosition = hasPosition(sample);
    const heartRate = Number.isFinite(sample.heartRate) ? `${sample.heartRate} bpm` : missing;
    const position = active.coordinates.length ? ` · 位置${recordedPosition ? "已记录" : missing}` : "";
    const speed = Number.isFinite(sample.speedMps) ? ` · ${sample.speedMps.toFixed(2)} m/s` : "";
    const altitude = Number.isFinite(sample.altitudeMeters) ? ` · 海拔 ${sample.altitudeMeters.toFixed(1)} m` : "";
    const detail = `记录时间 ${clock(sample.timeSeconds)} · 心率 ${heartRate}${speed}${altitude}${position}`;
    cursor.value = String(index);
    cursor.setAttribute("aria-valuetext", detail);
    cursorReading.textContent = detail;
    if (!mapButton.hidden && !active.mapError && recordedPosition && typeof leaflet?.circleMarker === "function") {
      const point = [sample.lat, sample.lng];
      try {
        marker ??= leaflet.circleMarker(point, {
          radius: 6, color: "#fff", weight: 2, fillColor: active.color, fillOpacity: 1, interactive: false
        });
        marker.setLatLng(point).addTo(map);
      } catch {
        marker?.remove();
        marker = null;
        active.mapError = true;
        updateList();
      }
    } else {
      marker?.remove();
    }
    if (highlight) {
      chart?.highlight(index);
      panel?.highlight(index);
    }
  }

  function select(entry, errors) {
    clearResults();
    active = entry;
    const { result, coordinates } = entry;
    samples = entry.samples;
    reading.textContent = `${entry.label} · ${entry.name}`;
    reading.hidden = false;
    updateList(errors);
    renderSummary(metrics, result);
    const notices = ["已识别 FIT 格式，CRC 校验通过，解码成功。"];
    notices.push(result.summaryComplete ? "活动摘要消息齐全。" : "活动摘要消息不齐。");
    if (!result.recordCount) notices.push("文件没有采样记录。");
    if (!result.hasCoordinates) {
      notices.push("文件未记录位置。");
    } else if (!coordinates.length) {
      notices.push("位置记录缺少可用于定位的时间。");
    }
    const hasHeartRate = samples.some(sample => Number.isFinite(sample.heartRate));
    if (hasHeartRate && typeof Chart === "function") {
      try {
        chartPanel.hidden = false;
        chart = createRecordChart(Chart, canvas, samples, "heartRate", selectSample);
      } catch {
        Chart.getChart?.(canvas)?.destroy();
        chartPanel.hidden = true;
        notices.push("心率图表暂不可用，可通过采样滑块查看记录。");
      }
    } else if (hasHeartRate) {
      notices.push("心率图表暂不可用，可通过采样滑块查看记录。");
    } else if (result.heartRateRecordCount > 0) {
      notices.push("心率记录缺少可用于绘图的时间。");
    }
    panel?.show(result.analysis, samples);
    if (hasHeartRate || coordinates.length || samples.some(sample =>
      Number.isFinite(sample.altitudeMeters) || Number.isFinite(sample.speedMps))) {
      cursorPanel.hidden = false;
      cursor.min = "0";
      cursor.max = String(samples.length - 1);
      cursor.step = "1";
      cursor.disabled = samples.length < 2;
      selectSample(0);
    }
    if (coordinates.length && (mapButton.hidden || entry.mapError)) notices.push("地图组件暂不可用。");
    status.textContent = notices.join("");
  }

  function exit() {
    controller.abort();
    controller = new AbortController();
    pending = Promise.resolve();
    for (const entry of entries) entry.line?.remove();
    entries.length = 0;
    nextColor = 0;
    clearResults();
    updateList();
    reading.hidden = true;
    reading.textContent = "";
    status.textContent = idleStatus;
  }

  function remove(entry) {
    const index = entries.indexOf(entry);
    if (index < 0) return;
    entry.line?.remove();
    entries.splice(index, 1);
    if (!entries.length) exit();
    else if (active === entry) select(entries[Math.min(index, entries.length - 1)]);
    else updateList();
  }

  function add(result, name, source) {
    const records = (result.samples ?? []).map((sample, index) => ({ ...sample, ...result.analysis?.trend?.[index] }))
      .filter(sample => Number.isFinite(sample.timeSeconds));
    const segments = result.hasCoordinates ? trackSegments(records) : [];
    const entry = {
      result, name, ...sourceLabels(source, result), samples: records,
      coordinates: segments.flat(), color: activityColor(nextColor)
    };
    if (panel && (result.recordCount || result.sessionCount || result.lapCount)) {
      const lines = segments.filter(segment => segment.length > 1);
      if (map && lines.length && typeof leaflet?.polyline === "function") {
        try {
          entry.line = leaflet.polyline(lines, {
            color: entry.color, weight: 4, opacity: 0.85, interactive: false,
            dashArray: result.isSimulated || source === "export" ? "8 5" : null
          });
          entry.line.addTo(map);
        } catch {
          entry.line?.remove();
          entry.line = null;
          entry.mapError = true;
        }
      }
      entries.push(entry);
      nextColor++;
    }
    return entry;
  }

  async function readBatch(files, signal) {
    if (signal.aborted) return;
    section.hidden = false;
    if (section.tagName === "DETAILS") section.open = true;
    const errors = [];
    let selected = null;
    for (const [index, { blob, name, source }] of files.entries()) {
      const progress = files.length > 1 ? `（${index + 1}/${files.length}）` : "";
      status.textContent = `正在读取并校验 FIT 文件${progress}…`;
      const { result, failure } = await readFile(blob, signal).catch(() => ({
        failure: "读取 FIT 文件失败，请确认本地工具正在运行后重试。"
      }));
      if (signal.aborted) return;
      if (failure) {
        errors.push(`${name} · ${failure}`);
        continue;
      }
      const entry = add(result, name, source);
      if (result.recordCount || !selected) selected = entry;
      if (!result.recordCount && files.length > 1) errors.push(`${name} · 文件没有采样记录。`);
    }
    if (selected) {
      select(selected, errors);
    } else {
      clearResults();
      updateList();
      reading.hidden = false;
      reading.textContent = `${sourceLabels(files[0].source).label} · ${files[0].name}`;
      status.textContent = errors.join(" ");
    }
  }

  function enqueue(files) {
    const { signal } = controller;
    pending = pending.then(() => readBatch(files, signal));
    return pending;
  }

  function inspect(blob, name, source = "import") {
    return enqueue([{ blob, name: name || blob.name || "未命名文件", source }]);
  }

  input.multiple = Boolean(panel);
  if (panel) status.textContent = idleStatus;
  openButton.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const files = Array.from(input.files, blob => ({ blob, name: blob.name || "未命名文件", source: "import" }));
    input.value = "";
    if (files.length) return enqueue(files);
  });
  cursor.addEventListener("input", () => selectSample(Number(cursor.value), true));
  mapButton.addEventListener("click", () => {
    if (mapButton.hidden) return;
    const coordinates = entries.length ? entries.filter(canLocate).flatMap(entry => entry.coordinates) : active.coordinates;
    frameCoordinates(coordinates);
    if (active?.coordinates.length && !hasPosition(samples[Number(cursor.value)])) {
      selectSample(samples.findIndex(hasPosition), true);
    }
  });

  return { inspect };
}
