import assert from 'node:assert/strict';
import test from 'node:test';
import { Encoder, Profile } from '@garmin/fitsdk';
import { inspectFit } from '../lib/fit-inspection.js';
import { createFitInspector } from '../public/fit-inspector.js';

const { DEVICE_INFO, EVENT, FILE_ID, RECORD, SESSION } = Profile.MesgNum;
const timestamp = seconds => new Date(Date.UTC(2025, 3, 10) + seconds * 1000);

function activity(records, messages = []) {
  const encoder = new Encoder();
  encoder.onMesg(FILE_ID, { type: 'activity', manufacturer: 'development' });
  for (const [number, fields] of messages) encoder.onMesg(number, fields);
  for (const [seconds, fields] of records) {
    encoder.onMesg(RECORD, seconds === null ? fields : { timestamp: timestamp(seconds), ...fields });
  }
  return Buffer.from(encoder.close());
}

test('interpolates kilometre crossings and normalizes the final short split on the full record stream', () => {
  const records = Array.from({ length: 1002 }, (_, index) => [index, {
    distance: index * 2.5, altitude: index === 337 ? 42 : 20, heartRate: index === 338 ? 180 : 121,
  }]);
  records[400][1].distance = 999;
  records[401][1].distance = 1001;
  const result = inspectFit(activity(records));
  assert.ok(result.analysis);
  const { splits, elevation, heartRate, trend } = result.analysis;
  assert.deepEqual(splits.map(split => split.distanceMeters), [1000, 1000, 502.5]);
  assert.deepEqual(splits.map(split => split.durationSeconds), [400.5, 399.5, 201]);
  assert.deepEqual(splits.map(split => split.paceSecondsPerKm), [400.5, 399.5, 400]);
  assert.equal(elevation.ascentMeters, 22);
  assert.equal(elevation.descentMeters, 22);
  assert.equal(heartRate.seconds, 1001);
  assert.equal(heartRate.bins.at(-1).seconds, 1);
  assert.equal(trend.length, result.samples.length);
  assert.ok(trend.length <= 600);
  assert.ok(trend.some(point => point.altitudeMeters === 42));
  assert.equal(trend.at(-1).speedMps, 2.5);
  assert.equal(trend.at(-1).timeSeconds, 1001);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('uses enhanced and ordinary fields, accepts negative altitude and weights heart rate by covered seconds', () => {
  const result = inspectFit(activity([
    [0, { distance: 30, enhancedSpeed: 2.5, enhancedAltitude: -3, heartRate: 119 }],
    [3, { distance: 39, speed: 3.5, altitude: 0, heartRate: 140 }],
    [13, { distance: 69, enhancedAltitude: -1, heartRate: 179 }],
    [15, { distance: 75, heartRate: 0 }],
    [20, { distance: 90, altitude: 500, heartRate: 130 }],
  ]));
  assert.ok(result.analysis);
  const { splits, heartRate, elevation, trend } = result.analysis;
  assert.equal(splits.length, 1);
  assert.equal(splits[0].distanceMeters, 60);
  assert.equal(splits[0].durationSeconds, 20);
  assert.deepEqual(heartRate.bins.map(bin => bin.seconds), [3, 0, 10, 0, 0]);
  assert.equal(heartRate.seconds, 13);
  assert.equal(elevation.minimumMeters, -3);
  assert.equal(elevation.maximumMeters, 500);
  assert.equal(elevation.ascentMeters, 3);
  assert.equal(elevation.descentMeters, 1);
  assert.deepEqual(trend.map(point => point.altitudeMeters), [-3, 0, -1, null, 500]);
  assert.deepEqual(trend.map(point => point.speedMps), [2.5, 3.5, 3, 3, 3]);
});

test('prefers explicit enhanced fields even when ordinary FIT components are also present', () => {
  const { analysis } = inspectFit(activity([
    [0, { altitude: 101, enhancedAltitude: 20, speed: 3.4, enhancedSpeed: 2 }],
    [2, { altitude: 102, enhancedAltitude: 23, speed: 3.6, enhancedSpeed: 3 }],
  ]));
  assert.deepEqual(analysis?.trend.map(point => point.altitudeMeters), [20, 23]);
  assert.deepEqual(analysis.trend.map(point => point.speedMps), [2, 3]);
  assert.equal(analysis.elevation.ascentMeters, 3);
});

test('breaks time series and splits at pauses, long gaps, distance resets and missing readings', () => {
  const readings = (distance, altitude) => ({ distance, altitude, heartRate: 160 });
  const result = inspectFit(activity([
    [0, readings(0, 10)], [20, readings(60, 12)],
    [40, readings(80, 32)], [60, readings(140, 33)],
    [1000, readings(1500, 99)], [1020, readings(1560, 97)],
    [1030, readings(0, 1)], [1050, readings(60, 0)],
    [1060, {}], [1070, readings(900, 80)], [1090, readings(960, 80)],
  ], [
    [EVENT, { event: 'timer', eventType: 'stopAll', timestamp: timestamp(20) }],
    [EVENT, { event: 'timer', eventType: 'start', timestamp: timestamp(40) }],
  ]));
  assert.ok(result.analysis);
  const { splits, elevation, heartRate, distanceMeters, durationSeconds, trend } = result.analysis;
  assert.equal(distanceMeters, 300);
  assert.equal(durationSeconds, 100);
  assert.equal(heartRate.seconds, 100);
  assert.equal(elevation.ascentMeters, 3);
  assert.equal(elevation.descentMeters, 3);
  assert.deepEqual(splits.map(split => split.distanceMeters), [60, 60, 60, 60, 60]);
  for (const index of [2, 4, 6, 9]) {
    assert.equal(trend[index].speedMps, null);
    assert.ok(trend[index].breaks.includes('heartRate'));
  }
});

test('does not fabricate a pace or elevation gain from isolated, invalid or untimed values', () => {
  const result = inspectFit(activity([
    [0, { distance: 0, heartRate: 110, altitude: 0 }],
    [0, { distance: 0, heartRate: 0 }],
    [1, { distance: 20000000, heartRate: 255 }],
    [null, { heartRate: 128, altitude: 999 }],
    [2, { distance: 20000002, heartRate: 155 }],
  ]));
  assert.ok(result.analysis);
  assert.equal(result.analysis.distanceMeters, null);
  assert.deepEqual(result.analysis.splits, []);
  assert.equal(result.analysis.heartRate.seconds, 0);
  assert.equal(result.analysis.elevation.ascentMeters, null);
  assert.equal(result.analysis.elevation.maximumMeters, 0);
  assert.ok(result.analysis.trend.every(point => point.speedMps === null));
});

test('keeps gaps when downsampling and avoids a zero-length tail on an exact kilometre', () => {
  const records = Array.from({ length: 1001 }, (_, index) => [index, {
    distance: index, heartRate: index === 503 ? 0 : 134, altitude: index === 505 ? undefined : 15,
    ...(index === 507 ? {} : { positionLat: 1234000 + index, positionLong: 6789000 }),
  }]);
  const { analysis } = inspectFit(activity(records));
  assert.ok(analysis);
  assert.equal(analysis.splits.length, 1);
  assert.equal(analysis.splits[0].paceSecondsPerKm, 1000);
  for (const signal of ['heartRate', 'altitude', 'position']) {
    assert.ok(analysis.trend.some(point => point.timeSeconds > 500 && point.breaks.includes(signal)));
  }
});

test('identifies the Fit Tool device on reimport without guessing from the manufacturer', () => {
  const device = productName => [DEVICE_INFO, { manufacturer: 'development', product: 1, productName }];
  const sample = activity([[0, { heartRate: 120 }]], [device('HR sensor'), device('Fit Tool Simulator')]);
  assert.equal(inspectFit(sample).isSimulated, true);
  assert.equal(inspectFit(activity([], [device('Other')])).isSimulated, false);
  assert.equal(inspectFit(activity([])).analysis, null);
  sample[sample.length - 1] ^= 1;
  assert.equal(inspectFit(sample).analysis, null);
  assert.equal(inspectFit(sample).isSimulated, false);
  assert.equal(inspectFit(Buffer.from('not FIT')).analysis, null);
});

function inspectorFixture(context, options = {}) {
  const elements = new Map();
  const layers = new Set();
  const charts = new Set();
  const frames = [];
  const handDrawn = {};
  layers.add(handDrawn);
  function element(tagName) {
    const handlers = {};
    return {
      tagName, children: [], style: {}, dataset: {}, textContent: '',
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this[key] = value; },
      removeAttribute(key) { delete this[key]; },
      addEventListener(event, handler) { handlers[event] = handler; },
      fire(event) { return handlers[event]?.({ target: this }); },
      click() { return this.fire('click'); },
    };
  }
  function getElementById(name) {
    if (!elements.has(name)) elements.set(name, element(name === 'fitInspectionSection' ? 'DETAILS' : 'DIV'));
    return elements.get(name);
  }
  function layer(points, options) {
    return {
      points, options,
      addTo() { layers.add(this); return this; },
      setLatLng(point) { this.points = point; return this; },
      remove() { layers.delete(this); },
    };
  }
  class Chart {
    constructor(canvas, config) {
      this.canvas = canvas;
      this.data = config.data;
      this.options = config.options;
      charts.add(this);
    }
    setActiveElements(points) { this.active = points; }
    update() {}
    destroy() { charts.delete(this); }
  }
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  context.after(() => {
    if (originalDocument) globalThis.document = originalDocument;
    else delete globalThis.document;
    globalThis.fetch = originalFetch;
  });
  globalThis.document = { getElementById, createElement: element };
  globalThis.fetch = async (url, { body }) => {
    assert.equal(url, '/api/inspect-fit');
    return { ok: true, json: async () => inspectFit(body.bytes) };
  };
  const inspector = createFitInspector({
    map: {}, L: { polyline: layer, circleMarker: layer }, Chart,
    frameCoordinates: points => frames.push(points),
    ...options,
  });
  const nodes = root => [root, ...root.children.flatMap(nodes)];
  const content = () => nodes(getElementById('activityAnalysis'));
  const button = label => {
    const found = content().find(node => node.tagName === 'button' && (node['aria-label'] === label || node.textContent === label));
    assert.ok(found, `Expected button ${label}`);
    return found;
  };
  const input = getElementById('fitInspectionInput');
  return {
    inspector, getElementById, button, charts, frames, layers, handDrawn, input,
    text: () => content().map(node => node.textContent).join(' '),
    lines: () => [...layers].filter(item => item.options && !item.options.radius),
    async open(...files) { input.files = files; await input.fire('change'); },
  };
}

function routeFile(name, simulated = false) {
  const messages = [[SESSION, { totalDistance: 1200, totalTimerTime: 360, totalElapsedTime: 420 }]];
  if (simulated) messages.push([DEVICE_INFO, { productName: 'Fit Tool Simulator' }]);
  const records = [0, 10, 900, 910].map((seconds, index) => [seconds, {
    positionLat: 10000000 + index * 100, positionLong: 20000000, heartRate: 130 + index,
    distance: index * 30, altitude: 30 + index,
  }]);
  return { name, bytes: activity(records, messages) };
}

test('multi-selects and appends files, preserves simulation labels, and clears only inspection layers', async context => {
  const view = inspectorFixture(context);
  const element = view.getElementById;
  assert.equal(view.input.multiple, true);
  await view.open(routeFile('run.fit'), routeFile('sim.fit', true));
  assert.equal(view.lines().length, 2);
  assert.equal(new Set(view.lines().map(line => line.options.color)).size, 2);
  assert.ok(view.lines().every(line => !line.options.interactive && line.points.length === 2 && line.points[0].length === 2));
  assert.match(view.text(), /run\.fit/);
  assert.match(view.text(), /sim\.fit/);
  assert.match(view.text(), /模拟/);
  assert.match(view.text(), /5:00/);
  assert.match(view.text(), /6:00/);
  element('fitInspectionMap').click();
  assert.equal(view.frames.at(-1).length, 8);
  await view.open(routeFile('next.fit'));
  assert.equal(view.lines().length, 3);
  await view.inspector.inspect(routeFile('recent.fit'), 'recent.fit', 'export');
  assert.match(element('fitInspectionReading').textContent, /本次导出的模拟样本/);
  assert.equal(view.lines().length, 4);
  view.button('查看 sim.fit').click();
  assert.match(element('fitInspectionReading').textContent, /模拟.*sim\.fit/);
  const cursor = element('fitInspectionCursor');
  cursor.value = '3';
  cursor.fire('input');
  assert.match(element('fitInspectionCursorReading').textContent, /133 bpm/);
  const heartChart = [...view.charts].find(chart => chart.canvas === element('fitInspectionChart'));
  assert.ok(heartChart.data.datasets[0].data.some(point => point.y === null));
  assert.equal(heartChart.data.datasets[0].data[heartChart.active[0].index].y, 133);
  view.button('移除 sim.fit').click();
  assert.equal(view.lines().length, 3);
  assert.doesNotMatch(view.text(), /sim\.fit/);
  view.button('退出对比').click();
  assert.deepEqual([...view.layers], [view.handDrawn]);
  assert.equal(view.charts.size, 0);
  assert.equal(element('fitInspectionCursorPanel').hidden, true);
  assert.equal(element('fitInspectionMap').hidden, true);
});

test('keeps valid comparisons after bad uploads and still inspects empty FIT containers', async context => {
  const view = inspectorFixture(context);
  await view.open({ name: 'broken.fit', bytes: Buffer.from('bad') }, routeFile('valid.fit'));
  assert.equal(view.lines().length, 1);
  assert.match(view.text(), /broken\.fit/);
  assert.match(view.text(), /valid\.fit/);
  await view.open({ name: 'empty.fit', bytes: activity([]) });
  assert.match(view.getElementById('fitInspectionStatus').textContent, /解码成功/);
  assert.equal(view.getElementById('fitInspectionCursorPanel').hidden, true);
  assert.equal(view.charts.size, 0);
  assert.equal(view.lines().length, 1);
  view.button('查看 valid.fit').click();
  assert.equal(view.getElementById('fitInspectionCursorPanel').hidden, false);
  view.button('移除 valid.fit').click();
  assert.deepEqual([...view.layers], [view.handDrawn]);
});

test('exiting cancels in-flight and queued imports without bringing back a deleted activity', async context => {
  const view = inspectorFixture(context);
  await view.open(routeFile('first.fit'));
  const fetchFile = globalThis.fetch;
  let release;
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  globalThis.fetch = (url, options) => new Promise(resolve => {
    release = () => resolve(fetchFile(url, options));
    notify(options.signal);
  });
  const reading = view.open(routeFile('late.fit'));
  const signal = await started;
  const queued = view.open(routeFile('queued.fit'));
  view.button('退出对比').click();
  globalThis.fetch = fetchFile;
  release();
  await Promise.all([reading, queued]);
  assert.equal(signal.aborted, true);
  assert.deepEqual([...view.layers], [view.handDrawn]);
  assert.equal(view.charts.size, 0);
  assert.equal(view.getElementById('activityAnalysis').hidden, true);
  await view.open(routeFile('fresh.fit'));
  assert.doesNotMatch(view.text(), /late\.fit|queued\.fit/);
  assert.equal(view.lines().length, 1);
});

test('keeps inspection, splits and cursor usable when rendering libraries are unavailable', async context => {
  const view = inspectorFixture(context, { Chart: undefined, L: undefined });
  await view.open(routeFile('offline.fit'));
  assert.equal(view.getElementById('fitInspectionMap').hidden, true);
  assert.equal(view.getElementById('fitInspectionChartPanel').hidden, true);
  assert.equal(view.getElementById('fitInspectionCursorPanel').hidden, false);
  assert.match(view.text(), /每公里配速/);
  assert.match(view.text(), /心率分布/);
  assert.match(view.text(), /海拔变化/);
  assert.match(view.getElementById('fitInspectionStatus').textContent, /心率图表暂不可用/);
});

test('isolates Leaflet failures from the batch and accepts a later file', async context => {
  const view = inspectorFixture(context, {
    L: { polyline() { throw new Error('unavailable'); }, circleMarker() { throw new Error('unavailable'); } },
  });
  await view.open(routeFile('one.fit'), routeFile('two.fit'));
  assert.match(view.text(), /one\.fit/);
  assert.match(view.text(), /two\.fit/);
  assert.match(view.getElementById('fitInspectionStatus').textContent, /地图组件暂不可用/);
  await view.open(routeFile('three.fit'));
  assert.match(view.text(), /three\.fit/);
});

test('switches trends without leaking charts or connecting gaps and supports a file without GPS or summaries', async context => {
  const view = inspectorFixture(context);
  const records = [[0, { distance: 0, altitude: 10 }], [10, { distance: 25, altitude: 20 }],
    [500, { distance: 1000, altitude: 300 }], [510, { distance: 1025, altitude: 300 }]];
  await view.open({ name: 'indoor.fit', bytes: activity(records) });
  assert.equal(view.getElementById('fitInspectionMap').hidden, true);
  assert.equal(view.charts.size, 1);
  assert.match(view.text(), /记录用时/);
  assert.match(view.text(), /0:20/);
  assert.match(view.text(), /6:40/);
  view.button('海拔').click();
  assert.equal(view.charts.size, 1);
  const [chart] = view.charts;
  assert.deepEqual(chart.data.datasets[0].data.map(point => point.y), [10, 20, null, 300, 300]);
  chart.options.onHover(null, [{ index: 3 }]);
  assert.equal(view.getElementById('fitInspectionCursor').value, '2');
  view.button('速度').click();
  assert.equal(view.charts.size, 1);
  view.button('退出对比').click();
  assert.equal(view.charts.size, 0);
});
