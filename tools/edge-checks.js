import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { inspectFit } from "../lib/fit-inspection.js";

const edge = process.env.FITTOOL_TEST_EDGE;
const require = createRequire(import.meta.url);
const playwright = process.env.FITTOOL_TEST_PLAYWRIGHT;
const routeData = `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>
  <trkseg><trkpt lat="26.08" lon="119.24"/><trkpt lat="26.09" lon="119.245"/>
  <trkpt lat="26.09" lon="119.255"/><trkpt lat="26.08" lon="119.26"/></trkseg>
  <trkseg><trkpt lat="26.08" lon="119.24"/><trkpt lat="26.07" lon="119.25"/></trkseg>
</trk></gpx>`;

async function openRoute(page) {
  await page.locator("#importFileInput").setInputFiles({
    name: "two-segments.gpx", mimeType: "application/gpx+xml", buffer: Buffer.from(routeData)
  });
  await page.waitForFunction(() => document.getElementById("routePointCount").textContent === "4");
}

async function changeNumber(page, selector, value) {
  await page.fill(selector, String(value));
  await page.locator(selector).press("Tab");
}

async function download(page) {
  const [file] = await Promise.all([page.waitForEvent("download"), page.click("#generateFit")]);
  assert.equal(await file.failure(), null);
  return readFile(await file.path());
}

async function screenshot(page, name) {
  if (process.env.FITTOOL_TEST_SCREENSHOTS) {
    await page.screenshot({path: `${process.env.FITTOOL_TEST_SCREENSHOTS}/${name}.png`});
  }
}

export function registerWorkbenchChecks(getBaseUrl) {
  test("Edge workbench", {skip: !edge || !playwright, timeout: 100000}, async context => {
    const {chromium} = require(playwright);
    const browser = await chromium.launch({executablePath: edge, headless: true});
    context.after(() => browser.close());
    const origin = getBaseUrl();
    const errors = [];
    async function openPage() {
      const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
      page.setDefaultTimeout(5500);
      page.on("pageerror", error => errors.push(error.message));
      page.on("response", response => {
        if (response.url().startsWith(origin) && response.status() >= 400 && !response.url().includes("/api/")) {
          errors.push(`${response.status()} ${response.url()}`);
        }
      });
      await page.route("**/*", route => {
        if (route.request().url().startsWith(origin)) return route.continue();
        return route.fulfill({contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"/>'});
      });
      await page.goto(origin);
      assert.deepEqual(errors, []);
      return page;
    }
    await context.test("Tianditu requires a local token and clearing it restores a working map", async () => {
      const page = await openPage();
      const source = page.locator("#mapSource");
      const tiles = page.locator("#map img.leaflet-tile");
      const token = "ab".repeat(16);
      assert.equal(await source.inputValue(), "osm");
      assert.match(await tiles.first().getAttribute("src"), /tile\.openstreetmap\.org/);
      await page.evaluate(() => localStorage.setItem("fit_map_source", "tianditu_vec"));
      await page.reload();
      assert.equal(await source.inputValue(), "osm");
      await page.click("#mapSettings summary");
      await source.selectOption("tianditu_img");
      assert.equal(await source.inputValue(), "osm");
      assert.match(await page.textContent("#message"), /Token/);
      await page.fill("#tkInput", token);
      await page.click("#saveTkBtn");
      assert.equal(await source.inputValue(), "tianditu_img");
      await page.reload();
      assert.equal(await source.inputValue(), "tianditu_img");
      const tile = new URL(await tiles.first().getAttribute("src"));
      assert.ok(tile.hostname.endsWith(".tianditu.gov.cn"));
      assert.equal(tile.searchParams.get("tk"), token);
      await page.click("#mapSettings summary");
      await page.fill("#tkInput", "");
      await page.click("#saveTkBtn");
      assert.equal(await source.inputValue(), "osm");
      assert.equal(await page.evaluate(() => localStorage.getItem("fit_tianditu_tk")), null);
      await page.reload();
      assert.equal(await source.inputValue(), "osm");
      assert.match(await tiles.first().getAttribute("src"), /tile\.openstreetmap\.org/);
      await page.close();
    });
    await context.test("segment undo, selection, reverse, clear and previous draft", async () => {
      const page = await openPage();
      await openRoute(page);
      assert.ok(await page.isDisabled("#undoPoint"));
      await page.click("#editRouteBtn");
      await changeNumber(page, "#routeEditPoint", 2);
      await changeNumber(page, "#routeEditEnd", 3);
      assert.match(await page.textContent("#selectionReading"), /2 点.*米/);
      await page.click("#deleteRoutePoint");
      assert.equal(await page.textContent("#routePointCount"), "2");
      await page.selectOption("#routeSegment", "1");
      assert.ok(await page.isDisabled("#undoPoint"));
      await page.selectOption("#routeSegment", "0");
      await page.click("#undoPoint");
      assert.equal(await page.textContent("#routePointCount"), "4");
      await page.click("#redoPoint");
      assert.equal(await page.textContent("#routePointCount"), "2");
      await page.click("#undoPoint");
      await page.click("#editRouteBtn");
      await page.click("#reverseRoute");
      await page.waitForFunction(() => JSON.parse(localStorage.getItem("fit_route_draft_v1"))?.segments[0][0].lng === 119.26);
      await page.click("#selectBox");
      const surface = await page.locator("#selectionSurface").boundingBox();
      await page.mouse.move(surface.x + 1, surface.y + 1);
      await page.mouse.down();
      await page.mouse.move(surface.x + surface.width - 2, surface.y + surface.height - 2, {steps: 8});
      await page.mouse.up();
      assert.match(await page.textContent("#selectionReading"), /框选 4 点/);
      await page.click("#clearRoute");
      await page.keyboard.press("Control+z");
      assert.equal(await page.textContent("#routePointCount"), "4");
      await page.keyboard.press("Control+y");
      assert.equal(await page.textContent("#routePointCount"), "0");
      await page.reload();
      await page.click("#openLibrary");
      await page.click("#libraryPrevious");
      await page.waitForSelector("#routeLibrary", {state: "hidden"});
      assert.equal(await page.textContent("#routePointCount"), "4");
      assert.equal(await page.locator("#routeSegment option").count(), 2);
      await page.close();
    });
    await context.test("library persists versions, favorite and search with no narrow-screen overflow", async () => {
      const page = await openPage();
      await openRoute(page);
      await page.click("#openLibrary");
      await page.fill("#libraryName", "滨江环线");
      await page.click("#librarySave");
      const action = name => page.locator(`#libraryList [data-action="${name}"]`).first().click();
      await action("favorite");
      await page.waitForSelector('[data-action="favorite"][aria-pressed="true"]');
      await page.click("#libraryClose");
      await page.reload();
      await page.click("#editRouteBtn");
      await page.click("#deleteRoutePoint");
      await page.click("#openLibrary");
      await page.click("#libraryFavorites");
      await page.fill("#librarySearch", "山路");
      assert.equal(await page.locator("#libraryList [data-route-id]").count(), 0);
      await page.fill("#librarySearch", "滨江");
      await action("more");
      await action("save-version");
      await page.waitForFunction(() => document.querySelector("#libraryStatus").textContent.includes("第 2 版"));
      await action("more");
      await action("history");
      await screenshot(page, "library");
      for (const width of [1024,768,375,320]) {
        await page.setViewportSize({width, height: 800});
        const overflow = await page.evaluate(() => [".sidebar", ".panel-scroll", "#routeLibrary", "#libraryScroll"].filter(selector => {
          const node = document.querySelector(selector);
          return node.scrollWidth > node.clientWidth + 1;
        }));
        assert.deepEqual(overflow, [], `overflow at ${width}px: ${overflow}`);
      }
      await screenshot(page, "mobile-library");
      await action("load-version");
      await page.waitForSelector("#routeLibrary", {state: "hidden"});
      assert.equal(await page.textContent("#routePointCount"), "4");
      await screenshot(page, "mobile-route");
      await page.close();
    });
    await context.test("preview can seek and the downloaded file replays the same input", async () => {
      const page = await openPage();
      await openRoute(page);
      await page.locator("details").filter({has: page.locator("#weightInput")}).locator("summary").click();
      await page.check("#randomDistance");
      const [previewResponse] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/api/preview")), page.click("#previewBtn")
      ]);
      const preview = await previewResponse.json();
      await page.waitForSelector("#playbackToggle");
      assert.equal(await page.locator("#map .preview-trace").count(), 1);
      assert.equal(await page.getAttribute("#playbackToggle", "data-playing"), "false");
      await page.selectOption("#playbackSpeed", "50");
      await page.click("#playbackToggle");
      await page.waitForFunction(() => document.querySelector("#playbackProgress").valueAsNumber > 0);
      await page.click("#playbackToggle");
      await page.locator("#playbackProgress").press("End");
      assert.equal(Number(await page.inputValue("#playbackProgress")), preview.samples.at(-1).timeSec);
      await page.locator("#paceChart").click();
      const cursor = Number(await page.inputValue("#playbackProgress"));
      assert.ok(cursor > 0 && cursor < preview.totalDurationSec - 1);
      await screenshot(page, "playback");
      const bytes = await download(page);
      const result = inspectFit(bytes);
      assert.equal(result.integrity, "passed");
      assert.equal(result.summary.calories, preview.energyEstimate.totalCalories);
      assert.ok(Math.abs(result.summary.distanceMeters - preview.totalDistanceMeters) < .01);
      await page.waitForSelector("#fitInspectionMetrics");
      await page.locator("#fitInspectionInput").setInputFiles([
        {name: "first.fit", mimeType: "application/octet-stream", buffer: bytes},
        {name: "second.fit", mimeType: "application/octet-stream", buffer: bytes},
      ]);
      await page.waitForFunction(() => document.getElementById("activityAnalysis").textContent.includes("second.fit"));
      const analysis = await page.textContent("#activityAnalysis");
      for (const phrase of ["first.fit", "每公里配速", "心率分布", "海拔变化", "运动趋势"]) assert.ok(analysis.includes(phrase), phrase);
      assert.match(await page.textContent("#fitInspectionReading"), /导入的模拟样本/);
      await page.locator("#activityAnalysis").scrollIntoViewIfNeeded();
      await screenshot(page, "comparison");
      const overlays = page.locator('#map path[stroke-dasharray="8 5"]');
      assert.equal(await overlays.count(), 3);
      await page.locator("#fitInspectionMap").click();
      await page.getByRole("button", {name: "查看 first.fit"}).click();
      assert.match(await page.textContent("#fitInspectionReading"), /first\.fit/);
      await page.getByRole("button", {name: "移除 first.fit"}).click();
      assert.equal(await overlays.count(), 2);
      await page.getByRole("button", {name: "退出对比"}).click();
      assert.equal(await overlays.count(), 0);
      assert.equal(await page.textContent("#routePointCount"), "4");
      assert.equal(await page.locator('#map path[stroke="#087f8c"]').count(), 1);
      await page.locator("#lapCount").fill("2");
      assert.ok(await page.isHidden("#previewSection"));
      assert.equal(await page.locator("#map .preview-trace").count(), 0);
      await page.close();
    });
    await context.test("cancel an in-flight request, retry a failure and download a ZIP", async () => {
      const page = await openPage();
      await openRoute(page);
      let attempts = 0;
      await page.route("**/api/generate-fit", async route => {
        attempts++;
        if (attempts === 1) {
          await page.waitForSelector("#exportRetry").catch(() => {});
          return route.abort().catch(() => {});
        }
        if (attempts === 2) return route.fulfill({status: 503, json: {error: "测试中断"}});
        return route.continue();
      });
      await page.click("#generateFit");
      await page.click("#exportCancel");
      await page.click("#exportRetry");
      await page.waitForSelector("#exportErrors");
      assert.match(await page.textContent("#exportErrors"), /测试中断/);
      const [retry] = await Promise.all([page.waitForEvent("download"), page.click("#exportRetry")]);
      assert.equal(await retry.failure(), null);
      await page.locator("details").filter({has: page.locator("#exportCount")}).locator("summary").click();
      await changeNumber(page, "#exportCount", 2);
      const bytes = await download(page);
      assert.equal(bytes.subarray(0, 2).toString(), "PK");
      const entries = await page.evaluate(async encoded => {
        const zip = await window.JSZip.loadAsync(encoded, {base64: true, checkCRC32: true});
        return Object.keys(zip.files);
      }, bytes.toString("base64"));
      assert.equal(entries.length, 2);
      await page.close();
    });
    await context.test("draft write errors are visible and editing still works", async () => {
      const page = await openPage();
      await page.addInitScript(() => {
        Object.defineProperty(window, "localStorage", {get() {throw new DOMException("Blocked", "SecurityError");}});
      });
      await page.reload();
      await openRoute(page);
      await page.waitForFunction(() => document.getElementById("draftStatus").textContent === "未保存");
      assert.match(await page.textContent("#draftWarning"), /GPX/);
      await page.close();
    });
    await context.test("moving a single point on a 20,000 point route updates only local geometry", async () => {
      const page = await openPage();
      const points = Array.from({length: 20000}, (_, index) => ({
        lat: 26.08 + .006 * Math.sin(index / 2000),
        lng: 119.24 + index / 1000000,
      }));
      await page.locator("#importFileInput").setInputFiles({
        name: "dense.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({points}))
      });
      await page.click("#editRouteBtn");
      await changeNumber(page, "#routeEditPoint", 10001);
      const distance = await page.textContent("#distanceInfo");
      await page.evaluate(() => {
        const update = window.L.Polyline.prototype.setLatLngs;
        window.changedSizes = [];
        window.L.Polyline.prototype.setLatLngs = function(points) {
          window.changedSizes.push(points.length);
          return update.call(this, points);
        };
      });
      const marker = await page.locator(".route-edit-marker").boundingBox();
      await page.mouse.move(marker.x + 8, marker.y + 8);
      await page.mouse.down();
      await page.mouse.move(marker.x + 68, marker.y + 28, {steps: 6});
      await page.mouse.up();
      await page.waitForFunction(() => window.changedSizes.length > 0);
      const changes = await page.evaluate(() => window.changedSizes);
      assert.deepEqual(changes, [513]);
      assert.notEqual(await page.textContent("#distanceInfo"), distance);
      await page.click("#undoPoint");
      assert.equal(await page.textContent("#distanceInfo"), distance);
      await page.click("#clearRoute");
      assert.equal(await page.locator('#map path[stroke="#087f8c"]').count(), 0);
      await page.close();
    });
    assert.deepEqual(errors, []);
  });
}
