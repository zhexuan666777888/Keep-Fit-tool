import assert from "node:assert/strict";
import { test } from "node:test";
import "../public/vendor/chart.js-4.4.7/chart.umd.js";
import { createRoutePlayback } from "../public/route-playback.js";

const preview = {
  totalDurationSec: 71,
  samples: [
    { timeSec: 0, lat: 25, lng: 116, speed: 2, heartRate: 90, cadence: 140, distance: 0 },
    { timeSec: 10, lat: 26, lng: 117, speed: 4, heartRate: 120, cadence: 160, distance: 40 },
    { timeSec: 70, lat: 28, lng: 121, speed: 4, heartRate: 160, cadence: 180, distance: 280 }
  ]
};

class Element extends EventTarget {
  children = [];
  attributes = new Map();
  text = "";

  set textContent(value) {
    this.text = value;
    this.children = [];
  }

  get textContent() {
    return this.text + this.children.map(child => child.textContent).join("");
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.text = "";
    this.children = children;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name);
  }

  find(id) {
    if (this.id === id) return this;
    for (const child of this.children) {
      const match = child.find(id);
      if (match) return match;
    }
  }
}

function createCanvas(id) {
  const canvas = Object.assign(new Element(), { id, width: 320, height: 160 });
  const context = new Proxy({
    canvas,
    arc(horizontal, vertical, radius) {
      if (radius === 4) canvas.cursor = { horizontal, vertical };
    },
    measureText: text => ({ width: String(text).length * 7 })
  }, { get: (target, key) => target[key] ?? (() => {}) });
  canvas.getContext = () => context;
  return canvas;
}

class TestPlatform extends Chart.BasicPlatform {
  addEventListener(chart, type, listener) {
    chart.canvas.addEventListener(type, listener);
  }

  removeEventListener(chart, type, listener) {
    chart.canvas.removeEventListener(type, listener);
  }
}

class InteractiveChart extends Chart {
  constructor(canvas, config) {
    super(canvas, { ...config, platform: TestPlatform });
  }
}

function chartEvent(chart, type, seconds) {
  chart.canvas.dispatchEvent(Object.assign(new Event(type), {
    native: { type },
    x: chart.scales.x.getPixelForValue(seconds),
    y: (chart.chartArea.top + chart.chartArea.bottom) / 2
  }));
}

function setup(context, reduced = false) {
  const controls = new Element();
  const info = new Element();
  const canvases = ["paceChart", "hrChart", "cadenceChart"].map(createCanvas);
  const elements = { playbackControls: controls, liveInfo: info };
  for (const canvas of canvases) elements[canvas.id] = canvas;
  const get = id => elements[id] ?? controls.find(id);
  const frames = new Map();
  const motion = Object.assign(new EventTarget(), { matches: reduced });
  let now = 0;
  let frameId = 0;
  const priorDocument = globalThis.document;
  globalThis.document = {
    getElementById: get,
    createElement: () => new Element(),
    defaultView: {
      matchMedia: () => motion,
      getComputedStyle: () => ({ fontFamily: "system-ui", fontSize: "15px" }),
      performance: { now: () => now },
      requestAnimationFrame(callback) {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame: id => frames.delete(id)
    }
  };
  function advance(milliseconds) {
    now += milliseconds;
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback(now);
    }
  }
  const map = new Set();
  const leaflet = {
    circleMarker(position) {
      return {
        position,
        setLatLng(next) { this.position = next; return this; },
        addTo(target) { target.add(this); return this; },
        remove() { map.delete(this); return this; }
      };
    }
  };
  const player = createRoutePlayback({ map, L: leaflet, Chart: InteractiveChart });
  context.after(() => {
    player.clear();
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
  });
  function send(id, type, value) {
    const element = get(id);
    if (value !== undefined) element.value = String(value);
    element.dispatchEvent(new Event(type));
  }
  const position = () => [...map][0]?.position;
  const charts = () => canvases.map(canvas => Chart.getChart(canvas));
  return { player, get, send, advance, frames, charts, position, map, motion, info, controls };
}

test("the three linear axes and slider use sample seconds, including the last timestamp", context => {
  const { player, charts, get, send, info, position } = setup(context);
  player.show(preview);
  for (const chart of charts()) {
    assert.equal(chart.scales.x.type, "linear");
    assert.deepEqual(chart.data.datasets[0].data.map(point => point.x), [0, 10, 70]);
    assert.equal(chart.scales.x.max, 70);
  }
  assert.equal(charts()[0].scales.y.options.reverse, true);
  assert.equal(get("playbackProgress").type, "range");
  assert.equal(Number(get("playbackProgress").max), 70);
  send("playbackProgress", "input", 40);
  assert.deepEqual(position(), [27, 119]);
  assert.match(info.textContent, /时间 0:40/);
  assert.match(info.textContent, /配速 4′10″\/km/);
  assert.match(info.textContent, /模拟心率 140 bpm/);
  assert.match(info.textContent, /步频 170 spm/);
  assert.match(info.textContent, /0\.16 公里/);
  assert.match(get("playbackProgress").getAttribute("aria-valuetext"), /0:40.*140 bpm/);
  assert.equal(get("playbackTime").textContent, "0:40 / 1:10");
});

test("scrubbing pauses playback, keeps readable metrics and resumes at the selected second", context => {
  const { player, get, send, frames, info, advance } = setup(context);
  player.show(preview);
  send("playbackProgress", "pointerdown");
  assert.equal(frames.size, 0);
  send("playbackProgress", "input", 10);
  assert.match(get("playbackProgress").getAttribute("aria-label"), /进度/);
  assert.match(get("playbackSpeed").getAttribute("aria-label"), /倍速/);
  assert.equal(get("playbackToggle").type, "button");
  assert.equal(get("playbackRestart").type, "button");
  assert.equal(get("playbackStatus").getAttribute("role"), "status");
  assert.ok(info.children.some(item => item.textContent.trim() === "模拟心率 120 bpm"));
  send("playbackToggle", "click");
  advance(3000);
  assert.equal(Number(get("playbackProgress").value), 40);
});

test("speed changes preserve elapsed time, pause freezes it and replay starts a single clock", context => {
  const { player, get, send, frames, advance, position } = setup(context);
  player.show(preview);
  assert.equal(get("playbackToggle").textContent, "暂停");
  advance(1000);
  assert.deepEqual(position(), [26, 117]);
  send("playbackSpeed", "change", 2);
  advance(15000);
  assert.equal(Number(get("playbackProgress").value), 40);
  send("playbackToggle", "click");
  advance(30000);
  assert.equal(frames.size, 0);
  assert.deepEqual(position(), [27, 119]);
  assert.equal(get("playbackToggle").textContent, "继续");
  send("playbackToggle", "click");
  advance(16000);
  assert.deepEqual(position(), [28, 121]);
  assert.equal(frames.size, 0);
  send("playbackRestart", "click");
  send("playbackRestart", "click");
  assert.equal(frames.size, 1);
  assert.deepEqual(position(), [25, 116]);
  advance(5000);
  assert.equal(Number(get("playbackProgress").value), 10);
});

test("hovering previews a sample and clicking pins it on each chart", context => {
  const { player, charts, position, frames, info, get, send, advance } = setup(context);
  player.show(preview);
  for (const chart of charts()) {
    send("playbackRestart", "click");
    chartEvent(chart, "mousemove", 68);
    advance(1000);
    assert.deepEqual(position(), [28, 121]);
    assert.match(info.textContent, /160 bpm/);
    assert.equal(Number(get("playbackProgress").value), 70);
    chartEvent(chart, "mouseout", 70);
    assert.deepEqual(position(), [25, 116]);
    assert.equal(frames.size, 1);
    chartEvent(chart, "click", 12);
    chartEvent(chart, "mouseout", 12);
    assert.deepEqual(position(), [26, 117]);
    assert.match(info.textContent, /120 bpm/);
    assert.equal(frames.size, 0);
  }
});

test("a full preview draws the cursor at the same time on all charts, including the endpoint", context => {
  const { player, charts, get, send, frames } = setup(context);
  const samples = Array.from({ length: 600 }, (_, index) => ({
    ...preview.samples[1], timeSec: Math.round(index * 3600 / 599), distance: index * 10
  }));
  player.show({ samples, totalDurationSec: 3601 });
  for (const seconds of [1760, 3600]) {
    send("playbackProgress", "input", seconds);
    for (const chart of charts()) {
      assert.equal(chart.data.datasets[0].data.length, 600);
      assert.equal(chart.canvas.cursor.horizontal, chart.scales.x.getPixelForValue(seconds));
    }
  }
  assert.equal(get("playbackTime").textContent, "60:00 / 60:00");
  assert.equal(frames.size, 0);
  send("playbackToggle", "click");
  assert.equal(Number(get("playbackProgress").value), 0);
  assert.equal(frames.size, 1);
});

test("reduced motion opts out of autoplay and a preference change stops playback", context => {
  const { player, get, frames, send, advance, motion } = setup(context, true);
  player.show(preview);
  assert.equal(frames.size, 0);
  assert.equal(get("playbackToggle").textContent, "播放");
  send("playbackToggle", "click");
  advance(500);
  assert.equal(Number(get("playbackProgress").value), 5);
  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  assert.equal(frames.size, 0);
  send("playbackProgress", "input", 10);
  assert.equal(Number(get("playbackProgress").value), 10);
});

test("show replaces the previous session and clear releases its charts, clock, marker and listeners", context => {
  const { player, get, frames, charts, map, controls, info } = setup(context);
  player.clear();
  player.show(preview);
  const previous = charts();
  const restart = get("playbackRestart");
  player.show(preview);
  assert.ok(previous.every(chart => chart.canvas === null));
  assert.equal(frames.size, 1);
  assert.equal(map.size, 1);
  player.clear();
  player.clear();
  restart.dispatchEvent(new Event("click"));
  assert.ok(charts().every(chart => !chart));
  assert.equal(frames.size, 0);
  assert.equal(map.size, 0);
  assert.equal(controls.children.length, 0);
  assert.equal(info.textContent, "");
});

test("a single sample is readable, missing values are gaps and an empty preview resets the view", context => {
  const { player, charts, get, info, frames, controls, map } = setup(context);
  player.show({ samples: [{ timeSec: 0, speed: 0, cadenceSpm: 160 }] });
  assert.equal(frames.size, 0);
  assert.equal(map.size, 0);
  assert.equal(get("playbackProgress").disabled, true);
  assert.equal(get("playbackToggle").disabled, true);
  assert.match(info.textContent, /配速 —.*模拟心率 —.*步频 160 spm/);
  assert.equal(charts()[0].data.datasets[0].data[0].y, null);
  assert.ok(Number.isFinite(charts()[2].canvas.cursor.horizontal));
  assert.ok(Number.isFinite(charts()[2].canvas.cursor.vertical));
  player.show({ samples: [] });
  assert.equal(controls.children.length, 0);
  assert.equal(info.textContent, "");
  assert.ok(charts().every(chart => !chart));
});
