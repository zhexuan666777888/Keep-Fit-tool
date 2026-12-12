const colors = ["#3264b2", "#bd5426", "#148060", "#8051ac", "#b43061", "#826813"];
const number = (value, digits = 1) => value.toLocaleString("zh-CN", { maximumFractionDigits: digits });
const metres = value => Number.isFinite(value) ? `${number(value)} m` : "—";

export function clock(seconds) {
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

export function activityColor(index) {
  return colors[index] ?? `hsl(${Math.round(index * 137.508) % 360}, 60%, 39%)`;
}

const signals = {
  heartRate: { title: "心率", unit: "bpm", read: sample => sample.heartRate },
  pace: { title: "配速", unit: "分/公里", read: sample => sample.speedMps > 0 ? 1000 / sample.speedMps : null },
  speed: { title: "速度", unit: "m/s", read: sample => sample.speedMps },
  altitude: { title: "海拔", unit: "m", read: sample => sample.altitudeMeters }
};

export function createRecordChart(Chart, canvas, samples, signal, selectSample) {
  const { title, unit, read } = signals[signal];
  const format = signal === "pace" ? clock : value => number(value, 2);
  const data = [];
  const indices = [];
  for (const [index, sample] of samples.entries()) {
    const value = read(sample);
    const last = data.at(-1);
    if (sample.breaks?.includes(signal) && Number.isFinite(last?.y) && Number.isFinite(value)) {
      data.push({ x: (last.x + sample.timeSeconds) / 2, y: null });
    }
    indices.push(data.length);
    data.push({ x: sample.timeSeconds, y: Number.isFinite(value) ? value : null, sampleIndex: index });
  }
  const chart = new Chart(canvas, {
    type: "line",
    data: { datasets: [{
      label: `文件记录${title}`, data, borderColor: "#191b1d", backgroundColor: "#191b1d",
      borderWidth: 2, spanGaps: false, pointHoverRadius: 4,
      pointRadius: ({ dataIndex }) =>
        !Number.isFinite(data[dataIndex - 1]?.y) && !Number.isFinite(data[dataIndex + 1]?.y) ? 2 : 0
    }] },
    options: {
      parsing: false, responsive: true, aspectRatio: 2.4, animation: false,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      onHover: (event, [point]) => {
        const index = data[point?.index]?.sampleIndex;
        if (index !== undefined) selectSample(index);
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          displayColors: false,
          callbacks: {
            title: ([item]) => `记录时间 ${clock(item.parsed.x)}`,
            label: item => `${title} ${format(item.parsed.y)} ${unit}`
          }
        }
      },
      scales: {
        x: {
          type: "linear", min: 0,
          title: { display: true, text: "距首条记录的时间（分:秒）" },
          ticks: { maxTicksLimit: 5, maxRotation: 0, precision: 0, callback: clock }
        },
        y: {
          reverse: signal === "pace", title: { display: true, text: unit },
          ticks: { maxTicksLimit: 5, callback: format }
        }
      }
    }
  });
  return {
    destroy: () => chart.destroy(),
    highlight(sampleIndex) {
      const index = indices[sampleIndex];
      chart.setActiveElements(Number.isFinite(data[index]?.y) ? [{ datasetIndex: 0, index }] : []);
      chart.update("none");
    }
  };
}

function element(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, action, label) {
  const control = element("button", "", text);
  control.type = "button";
  if (label) control.setAttribute("aria-label", label);
  control.addEventListener("click", action);
  return control;
}

function heading(title, action) {
  const header = element("div", "activity-heading");
  header.append(element("h3", "", title));
  if (action) header.append(action);
  return header;
}

function comparisonMetrics({ summary = {}, analysis }) {
  const sessionTime = summary.timerSeconds ?? summary.elapsedSeconds;
  const useRecords = (summary.distanceMeters == null || sessionTime == null) && analysis?.distanceMeters != null;
  const distance = useRecords ? analysis.distanceMeters : summary.distanceMeters;
  const seconds = useRecords ? analysis.durationSeconds : sessionTime ?? analysis?.durationSeconds;
  const sameSource = useRecords || sessionTime != null;
  const timeLabel = useRecords || sessionTime == null ? "记录用时" : summary.timerSeconds != null ? "计时" : "经过";
  return [
    [useRecords ? "记录 km" : "距离 km", Number.isFinite(distance) ? number(distance / 1000, 3) : "—"],
    [timeLabel, Number.isFinite(seconds) ? clock(seconds) : "—"],
    ["配速 /km", sameSource && distance > 0 && seconds > 0 ? clock(1000 * seconds / distance) : "—"],
    ["平均心率", Number.isFinite(summary.averageHeartRate) ? number(summary.averageHeartRate) : "—"]
  ];
}

function activityRow(entry, selected, actions) {
  const row = element("div", "activity-row");
  const show = button("", () => actions.select(entry), `查看 ${entry.name}`);
  show.setAttribute("aria-pressed", String(selected));
  const name = element("span", "activity-name", entry.name);
  name.title = entry.name;
  const swatch = element("span", "activity-swatch");
  swatch.style.backgroundColor = entry.color;
  const label = element("span", "activity-label");
  label.append(swatch, name, element("span", "activity-origin", entry.origin));
  const metrics = element("span", "activity-values");
  for (const [term, value] of comparisonMetrics(entry.result)) {
    const cell = element("span");
    cell.append(element("span", "activity-term", term), element("strong", "", value));
    metrics.append(cell);
  }
  show.append(label, metrics);
  row.append(show, button("移除", () => actions.remove(entry), `移除 ${entry.name}`));
  return row;
}

function splitTable(splits) {
  const section = element("section", "activity-block");
  const distance = splits.reduce((total, split) => total + split.distanceMeters, 0);
  section.append(heading("每公里配速", element("span", "", `覆盖 ${number(distance / 1000, 3)} km`)));
  const scroll = element("div", "activity-scroll");
  const table = element("table");
  const header = element("tr");
  for (const title of ["分段", "距离 m", "用时", "配速 /km"]) header.append(element("th", "", title));
  const head = element("thead");
  head.append(header);
  const body = element("tbody");
  const grouped = splits.at(-1).segment > 1;
  let segment = 0;
  let kilometre = 0;
  for (const split of splits) {
    if (segment !== split.segment) {
      segment = split.segment;
      kilometre = 0;
    }
    const row = element("tr");
    const label = split.distanceMeters === 1000 ? `${++kilometre} km` : "末段";
    row.append(
      element("th", "", grouped ? `${segment} 段 · ${label}` : label),
      element("td", "", number(split.distanceMeters, 2)),
      element("td", "", split.durationSeconds < 1 ? "<1 秒" : clock(split.durationSeconds)),
      element("td", "", clock(split.paceSecondsPerKm))
    );
    body.append(row);
  }
  table.append(head, body);
  scroll.append(table);
  section.append(scroll);
  return section;
}

function heartRateDistribution({ bins, seconds }) {
  const section = element("section", "activity-block");
  section.append(heading("心率分布 · bpm", element("span", "", `有效 ${clock(seconds)}`)));
  let lower = 0;
  for (const bin of bins) {
    const range = !lower ? `<${bin.upperBpm}` : bin.upperBpm ? `${lower}–${bin.upperBpm - 1}` : `≥${lower}`;
    const row = element("div", "activity-bin");
    const bar = element("span", "activity-bar");
    const fill = element("span");
    const share = bin.seconds / seconds * 100;
    fill.style.width = `${share}%`;
    bar.append(fill);
    row.append(element("span", "", range), bar, element("span", "", clock(bin.seconds)),
      element("span", "", `${number(share)}%`));
    section.append(row);
    lower = bin.upperBpm;
  }
  return section;
}

function elevationSummary(elevation) {
  const section = element("section", "activity-block");
  const range = `${metres(elevation.minimumMeters)} 至 ${metres(elevation.maximumMeters)}`;
  section.append(heading("海拔变化", element("span", "", range)));
  if (elevation.ascentMeters !== null) {
    section.append(element("div", "activity-elevation",
      `逐点累计上升 ${metres(elevation.ascentMeters)} · 下降 ${metres(elevation.descentMeters)}`));
  }
  return section;
}

export function createActivityPanel(root, Chart, actions) {
  const comparison = element("div", "activity-comparison");
  const details = element("div", "activity-details");
  root.hidden = true;
  root.replaceChildren(comparison, details);
  let chart = null;
  let mode = "pace";

  function list(entries, active, errors = []) {
    root.hidden = !entries.length && !errors.length && !active?.result.analysis;
    comparison.replaceChildren();
    if (entries.length) {
      comparison.append(heading(`活动对比 · ${entries.length}`, button("退出对比", actions.exit)));
      const rows = element("div", "activity-list");
      for (const entry of entries) rows.append(activityRow(entry, entry === active, actions));
      comparison.append(rows);
    }
    for (const error of errors) comparison.append(element("p", "activity-error", error));
  }

  function showTrend(samples) {
    const available = ["pace", "speed", "altitude"].filter(signal =>
      samples.some(sample => Number.isFinite(signals[signal].read(sample))));
    if (!available.length || typeof Chart !== "function") return;
    const controls = element("div", "activity-signals");
    const panel = element("section", "activity-block");
    const container = element("div", "activity-chart");
    const canvas = element("canvas");
    canvas.setAttribute("role", "img");
    container.append(canvas);
    panel.append(heading("运动趋势", controls), container);
    details.append(panel);
    const buttons = available.map(signal => button(signals[signal].title, () => plot(signal)));
    controls.append(...buttons);

    function plot(signal) {
      chart?.destroy();
      chart = null;
      mode = signal;
      buttons.forEach((control, index) => control.setAttribute("aria-pressed", String(available[index] === mode)));
      canvas.setAttribute("aria-label", `文件记录的${signals[mode].title}随时间变化`);
      try {
        chart = createRecordChart(Chart, canvas, samples, mode, actions.selectSample);
      } catch {
        Chart.getChart?.(canvas)?.destroy();
        panel.replaceChildren(element("p", "activity-error", "运动趋势图暂不可用。"));
      }
    }

    plot(available.includes(mode) ? mode : available[0]);
  }

  function show(analysis, samples) {
    chart?.destroy();
    chart = null;
    details.replaceChildren();
    if (!analysis) return;
    if (analysis.interruptions) {
      details.append(element("p", "activity-note", "记录有中断或里程缺失，分段配速从连续记录重新计算。"));
    }
    showTrend(samples);
    if (analysis.splits.length) details.append(splitTable(analysis.splits));
    if (analysis.heartRate.seconds) details.append(heartRateDistribution(analysis.heartRate));
    if (analysis.elevation.minimumMeters !== null) details.append(elevationSummary(analysis.elevation));
  }

  return { list, show, highlight: index => chart?.highlight(index) };
}
