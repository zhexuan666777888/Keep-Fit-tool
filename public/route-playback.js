const metrics = [
  { id: "paceChart", key: "pace", label: "配速", unit: "/km", color: "#126e72" },
  { id: "hrChart", key: "heartRate", label: "模拟心率", unit: "bpm", color: "#a4504a" },
  { id: "cadenceChart", key: "cadence", label: "步频", unit: "spm", color: "#526b86" }
];

function clock(seconds) {
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

function createReadings(info) {
  const fields = ["时间", "距离", "配速", "模拟心率", "步频"].map(label => {
    const field = document.createElement("span");
    const value = document.createElement("strong");
    field.textContent = `${label} `;
    field.append(value);
    info.append(field);
    return value;
  });
  return sample => {
    const values = [
      clock(sample.timeSec),
      Number.isFinite(sample.distance) ? `${(sample.distance / 1000).toFixed(2)} 公里` : "—",
      Number.isFinite(sample.pace) ? `${clock(sample.pace).replace(":", "′")}″/km` : "—",
      Number.isFinite(sample.heartRate) ? `${Math.round(sample.heartRate)} bpm` : "—",
      Number.isFinite(sample.cadence) ? `${Math.round(sample.cadence)} spm` : "—"
    ];
    fields.forEach((field, index) => {
      if (field.textContent !== values[index]) field.textContent = values[index];
    });
  };
}

function sampleAt(samples, timeSec) {
  let lower = 0;
  let upper = samples.length - 1;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    if (samples[middle].timeSec <= timeSec) lower = middle;
    else upper = middle;
  }
  const before = samples[lower];
  const after = samples[upper];
  if (timeSec <= before.timeSec) return before;
  if (timeSec >= after.timeSec) return after;
  const fraction = (timeSec - before.timeSec) / (after.timeSec - before.timeSec);
  const result = { timeSec };
  for (const key of ["lat", "lng", "distance", "pace", "heartRate", "cadence"]) {
    result[key] = Number.isFinite(before[key]) && Number.isFinite(after[key])
      ? before[key] + (after[key] - before[key]) * fraction : null;
  }
  return result;
}

function createControls(container, start, end) {
  const element = (tag, properties) => Object.assign(document.createElement(tag), properties);
  const summary = element("div", { className: "playback-summary" });
  const status = element("span", { id: "playbackStatus" });
  status.setAttribute("role", "status");
  const time = element("span", { id: "playbackTime" });
  summary.append(status, time);
  const disabled = start === end;
  const progress = element("input", {
    id: "playbackProgress", type: "range", min: String(start), max: String(end), step: "1", disabled
  });
  progress.setAttribute("aria-label", "模拟路线回放进度");
  const toggle = element("button", { id: "playbackToggle", type: "button", disabled });
  const restart = element("button", {
    id: "playbackRestart", type: "button", textContent: "重新播放", disabled
  });
  const speed = element("select", { id: "playbackSpeed", disabled });
  speed.setAttribute("aria-label", "回放倍速");
  for (const rate of [1, 2, 5, 10, 20, 50, 100]) {
    speed.append(element("option", { value: String(rate), textContent: `${rate}×` }));
  }
  speed.value = "10";
  container.append(summary, progress, toggle, restart, speed);
  return { status, time, progress, toggle, restart, speed };
}

function drawCursor({ ctx, chartArea, scales }, metric, sample) {
  const horizontal = scales.x.getPixelForValue(sample.timeSec);
  ctx.save();
  ctx.strokeStyle = "#73787c";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(horizontal, chartArea.top);
  ctx.lineTo(horizontal, chartArea.bottom);
  ctx.stroke();
  if (Number.isFinite(sample[metric.key])) {
    ctx.beginPath();
    ctx.arc(horizontal, scales.y.getPixelForValue(sample[metric.key]), 4, 0, Math.PI * 2);
    ctx.fillStyle = metric.color;
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.restore();
}

function chartConfig(samples, metric, font, cursor, afterEvent) {
  const isPace = metric.key === "pace";
  const start = samples[0].timeSec;
  const end = samples.at(-1).timeSec;
  const padding = start === end ? 1 : 0;
  return {
    type: "line",
    data: { datasets: [{
      label: metric.label,
      data: samples.map(sample => ({ x: sample.timeSec, y: sample[metric.key] })),
      borderColor: metric.color, borderWidth: 2, pointRadius: 0, pointHoverRadius: 0
    }] },
    plugins: [{
      id: "routePlaybackCursor",
      afterEvent,
      afterDatasetsDraw: chart => drawCursor(chart, metric, cursor())
    }],
    options: {
      responsive: true,
      animation: false,
      parsing: false,
      events: ["mousemove", "mouseout", "click"],
      interaction: { mode: "nearest", axis: "x", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          displayColors: false,
          titleFont: font,
          bodyFont: font,
          callbacks: {
            title: ([item]) => `用时 ${clock(item.parsed.x)}`,
            label: item => `${metric.label} ${isPace ? clock(item.parsed.y) : item.formattedValue} ${metric.unit}`
          }
        }
      },
      scales: {
        x: {
          type: "linear", min: start - padding, max: end + padding,
          grid: { display: false },
          ticks: {
            font, maxTicksLimit: 5, maxRotation: 0, precision: 0,
            callback: seconds => seconds < start || seconds > end ? null : clock(seconds)
          },
          title: { display: true, text: "用时（分:秒）", font }
        },
        y: {
          reverse: isPace,
          grid: { color: "#e0e5e6" },
          ticks: { font, maxTicksLimit: 5, precision: 0, ...(isPace && { callback: clock }) }
        }
      }
    }
  };
}

export function createRoutePlayback({ map, L: leaflet, Chart }) {
  const controls = document.getElementById("playbackControls");
  const info = document.getElementById("liveInfo");
  let dispose;

  function clear() {
    dispose?.();
    dispose = null;
    controls.replaceChildren();
    info.textContent = "";
  }

  function show(data) {
    clear();
    if (!Array.isArray(data?.samples)) return;
    const samples = data.samples.filter(sample => Number.isFinite(sample?.timeSec)).map(sample => ({
      ...sample,
      pace: sample.speed > 0 ? 1000 / sample.speed : null,
      heartRate: sample.heartRate ?? null,
      cadence: sample.cadence ?? sample.cadenceSpm ?? null
    }));
    if (!samples.length) return;

    const view = document.defaultView;
    const motion = view.matchMedia("(prefers-reduced-motion: reduce)");
    const start = samples[0].timeSec;
    const end = samples.at(-1).timeSec;
    const { status, time, progress, toggle, restart, speed } = createControls(controls, start, end);
    const updateReadings = createReadings(info);
    const listeners = new AbortController();
    const { signal } = listeners;
    const charts = [];
    let marker;
    let trace;
    let current = samples[0];
    let position = start;
    let rate = Number(speed.value);
    let startedAt = 0;
    let frame = null;
    let playing = false;
    let hovered = null;

    function display(sample) {
      current = sample;
      progress.value = String(sample.timeSec);
      time.textContent = `${clock(sample.timeSec)} / ${clock(end)}`;
      updateReadings(sample);
      progress.setAttribute("aria-valuetext", Array.from(info.children, field => field.textContent).join("，"));
      if (Number.isFinite(sample.lat) && Number.isFinite(sample.lng)) {
        const coordinates = [sample.lat, sample.lng];
        if (marker) marker.setLatLng(coordinates);
        else marker = leaflet.circleMarker(coordinates, {
          radius: 7, weight: 2, color: "#fff", fillColor: "#191b1d", fillOpacity: 1, interactive: false
        }).addTo(map);
      } else {
        marker?.remove();
        marker = null;
      }
      for (const chart of charts) chart.draw();
    }

    function elapsed(now = view.performance.now()) {
      if (!playing || hovered) return position;
      return Math.min(end, position + Math.max(0, now - startedAt) * rate / 1000);
    }

    function stopClock() {
      if (frame !== null) view.cancelAnimationFrame(frame);
      frame = null;
    }

    function tick(now) {
      const seconds = elapsed(now);
      if (seconds >= end) {
        setPlayback(end, false);
        return;
      }
      const whole = Math.floor(seconds);
      if (whole !== current.timeSec) display(sampleAt(samples, whole));
      frame = view.requestAnimationFrame(tick);
    }

    function setPlayback(seconds, play) {
      stopClock();
      hovered = null;
      position = Math.min(end, Math.max(start, seconds));
      playing = play && position < end;
      rate = Number(speed.value);
      const paused = position > start && position < end;
      toggle.textContent = playing ? "暂停" : paused ? "继续" : "播放";
      toggle.setAttribute("data-playing", String(playing));
      const state = playing ? "模拟回放中" : paused ? "模拟回放已暂停"
        : position === end && start !== end ? "模拟回放已结束" : "模拟回放";
      if (status.textContent !== state) status.textContent = state;
      display(sampleAt(samples, Math.floor(position)));
      if (playing) {
        startedAt = view.performance.now();
        frame = view.requestAnimationFrame(tick);
      }
    }

    function handleChartEvent(chart, { event, inChartArea, replay }) {
      if (replay) return;
      if (event.type === "mouseout" || !inChartArea) {
        if (hovered === chart) setPlayback(position, playing);
        return;
      }
      const [point] = chart.getActiveElements();
      if (!point) return;
      const sample = samples[point.index];
      if (event.type === "click") {
        setPlayback(sample.timeSec, false);
        return;
      }
      if (!hovered) {
        position = elapsed();
        stopClock();
      }
      hovered = chart;
      if (sample !== current) display(sample);
    }

    dispose = () => {
      stopClock();
      listeners.abort();
      marker?.remove();
      trace?.remove();
      for (const chart of charts) chart.destroy();
    };

    if (data.showTrace) {
      const coordinates = samples.filter(sample => Number.isFinite(sample.lat) && Number.isFinite(sample.lng));
      if (coordinates.length > 1) {
        trace = leaflet.polyline(coordinates, {
          className: "preview-trace", color: "#202325", weight: 3, dashArray: "5 7", interactive: false
        }).addTo(map);
      }
    }

    const style = view.getComputedStyle(document.getElementById("paceChart"));
    const font = { family: style.fontFamily, size: Number.parseFloat(style.fontSize) };
    for (const metric of metrics) {
      const canvas = document.getElementById(metric.id);
      const config = chartConfig(samples, metric, font, () => current, handleChartEvent);
      charts.push(new Chart(canvas, config));
    }
    toggle.addEventListener("click", () => {
      setPlayback(!playing && position === end ? start : elapsed(), !playing);
    }, { signal });
    restart.addEventListener("click", () => setPlayback(start, true), { signal });
    speed.addEventListener("change", () => setPlayback(elapsed(), playing), { signal });
    progress.addEventListener("pointerdown", () => {
      if (playing) setPlayback(elapsed(), false);
    }, { signal });
    progress.addEventListener("input", () => setPlayback(Number(progress.value), false), { signal });
    motion.addEventListener("change", () => {
      if (motion.matches && playing) setPlayback(elapsed(), false);
    }, { signal });
    setPlayback(start, !motion.matches);
  }

  return { show, clear };
}
