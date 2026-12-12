import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Decoder, Stream } from "@garmin/fitsdk";
import { registerWorkbenchChecks } from "../tools/edge-checks.js";

let child;
let baseUrl;

before(async () => {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve, reject) => {
    reservation.close(error => error ? reject(error) : resolve());
  });

  child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { ...process.env, PORT: String(port), FIT_TOOL_NO_BROWSER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  baseUrl = await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`Server did not start\n${output}`)), 8_000);
    const failed = error => {
      clearTimeout(timeout);
      reject(error);
    };
    child.once("error", failed);
    child.once("exit", code => failed(new Error(`Server exited (${code})\n${output}`)));
    child.stderr.on("data", chunk => { output += chunk; });
    child.stdout.on("data", chunk => {
      output += chunk;
      const match = /Server listening on http:\/\/localhost:(\d+)/.exec(output);
      if (!match) return;
      clearTimeout(timeout);
      resolve(`http://127.0.0.1:${match[1]}`);
    });
  });
});

after(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill();
  await closed;
});

const route = {
  startTime: "2020-01-01T00:00:00.000Z",
  points: [{ lat: 0, lng: -140 }, { lat: 0, lng: -139.982 }],
  paceSecondsPerKm: 480,
  weightKg: 70,
  hrRest: 60,
  hrMax: 175,
  lapCount: 1,
};

function postJson(path, data) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

function inspect(bytes) {
  return fetch(`${baseUrl}/api/inspect-fit`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes,
  });
}

test("route preview estimates active and total calories from pace, weight and duration", async () => {
  const response = await postJson("/api/preview", route);
  assert.equal(response.status, 200);
  const { energyEstimate, totalDurationSec } = await response.json();

  assert.equal(totalDurationSec, 961);
  assert.deepEqual(energyEstimate, { met: 7.8, activeCalories: 133, totalCalories: 153 });
});

test("route preview keeps working when pace is outside the running energy table", async () => {
  const response = await postJson("/api/preview", { ...route, paceSecondsPerKm: 1800 });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.ok(result.samples.length > 0);
  assert.equal(result.energyEstimate, null);
  assert.equal(result.calories, null);
  const download = await postJson("/api/generate-fit", { ...route, paceSecondsPerKm: 1800 });
  const inspection = await inspect(await download.arrayBuffer());
  assert.equal((await inspection.json()).summary.calories, null);
});

test("5 km in 30 minutes has one calorie estimate in preview, session and lap", async () => {
  const input = { ...route, points: [{lat: 0, lng: 0}, {lat: 0, lng: 5000 / 6371000 * 180 / Math.PI}], paceSecondsPerKm: 360 };
  const preview = await (await postJson("/api/preview", input)).json();
  const download = await postJson("/api/generate-fit", input);
  const bytes = Buffer.from(await download.arrayBuffer());
  const { messages } = new Decoder(Stream.fromBuffer(bytes)).read();
  assert.equal(preview.energyEstimate.totalCalories, 342);
  assert.equal(messages.sessionMesgs[0].totalCalories, preview.energyEstimate.totalCalories);
  assert.equal(messages.lapMesgs[0].totalCalories, preview.energyEstimate.totalCalories);
  assert.equal(preview.calories, preview.energyEstimate.totalCalories);
  assert.equal(messages.deviceInfoMesgs[0].productName, "Fit Tool Simulator");
});

test("a preview can reproduce the sampled positions and readings in a multi-lap export", async () => {
  const input = { ...route, lapCount: 2.5 };
  const preview = await (await postJson("/api/preview", input)).json();
  assert.ok(Number.isInteger(preview.sampleSeed));
  const download = await postJson("/api/generate-fit", { ...input, sampleSeed: preview.sampleSeed });
  const bytes = Buffer.from(await download.arrayBuffer());
  const { messages } = new Decoder(Stream.fromBuffer(bytes)).read();
  assert.equal(messages.recordMesgs.length, preview.totalDurationSec);
  assert.equal(messages.sessionMesgs[0].totalCalories, preview.energyEstimate.totalCalories);
  for (const sample of preview.samples) {
    const record = messages.recordMesgs[sample.timeSec];
    assert.equal(record.heartRate, sample.heartRate);
    assert.equal(record.cadence, Math.round(sample.cadence / 2));
    assert.equal(record.distance, sample.distance);
    assert.ok(Math.abs(record.positionLat * 180 / 2 ** 31 - sample.lat) < 1e-7);
    assert.ok(Math.abs(record.positionLong * 180 / 2 ** 31 - sample.lng) < 1e-7);
  }
});

test("the local inspector reads summaries from the normal FIT export", async () => {
  const exported = await postJson("/api/generate-fit", route);
  assert.equal(exported.status, 200);
  const response = await inspect(await exported.arrayBuffer());
  assert.equal(response.status, 200);
  const result = await response.json();

  assert.equal(result.integrity, "passed");
  assert.equal(result.summaryComplete, true);
  assert.equal(result.summary.timerSeconds, 961);
  assert.equal(result.recordCount, 961);
  assert.equal(result.heartRateRecordCount, 961);
});

test("the local inspector identifies non-FIT data without treating it as a damaged FIT", async () => {
  const response = await inspect(new TextEncoder().encode("ordinary file"));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.isFit, false);
  assert.equal(result.integrity, "unavailable");
});

registerWorkbenchChecks(() => baseUrl);
