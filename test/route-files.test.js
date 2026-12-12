import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MAX_ROUTE_POINTS, serializeGpx } from "../public/route-files.js";

const GPX_11 = "http://www.topografix.com/GPX/1/1";
const point = { lat: 22.318, lng: 114.169 };

test("export writes GPX 1.1 track segments and preserves optional point data", () => {
  const time = "2026-12-02T07:30:00.123456+08:00";
  const xml = serializeGpx([[{ ...point, ele: 0, time }], [{ lat: 23, lng: 115 }]]);

  assert.match(xml, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.ok(xml.includes(`xmlns="${GPX_11}"`));
  assert.match(xml, /<gpx[^>]+version="1\.1"/);
  assert.equal(xml.match(/<trkseg>/g)?.length, 2);
  assert.ok(xml.includes(`<trkpt lat="22.318" lon="114.169"><ele>0</ele><time>${time}</time></trkpt>`));
  assert.equal(xml.match(/<ele>/g)?.length, 1);
  assert.equal(xml.match(/<time>/g)?.length, 1);
});

test("export writes XML Schema decimals at tiny magnitudes and the antimeridian", () => {
  const xml = serializeGpx([[{ lat: 1e-7, lng: 180, ele: -1e-8 }]]);

  assert.ok(xml.includes('<trkpt lat="0.0000001" lon="-180"><ele>-0.00000001</ele>'));
});

test("export omits invalid optional fields and rejects invalid coordinates", () => {
  const xml = serializeGpx([[{ ...point, ele: Infinity, time: "<time>bad</time>" }]]);

  assert.doesNotMatch(xml, /<ele>|<time>|Infinity|bad/);
  for (const invalid of [
    { ...point, lat: "" },
    { ...point, lat: NaN },
    { ...point, lat: -90.001 },
    { ...point, lng: Infinity },
    { ...point, lng: 180.001 },
  ]) {
    assert.throws(() => serializeGpx([[invalid]]), /坐标/);
  }
});

test("export requires route points and caps the total across segments", () => {
  assert.equal(MAX_ROUTE_POINTS, 20000);
  assert.throws(() => serializeGpx([[], []]), /路线点/);
  const withinLimit = Array(MAX_ROUTE_POINTS - 1).fill(point);
  assert.doesNotThrow(() => serializeGpx([withinLimit, [point]]));
  assert.throws(() => serializeGpx([withinLimit, [point, point]]), /20000/);
});

const prefixedTrack = `<g:gpx xmlns:g="${GPX_11}" xmlns:vendor="urn:vendor">
  <g:wpt lat="1" lon="2"/>
  <g:rte>
    <g:rtept lat="22.32" lon="114.17"/>
    <vendor:rtept lat="1" lon="2"/>
  </g:rte>
  <g:trk>
    <g:trkseg>
      <g:trkpt lat="22.318" lon="114.169">
        <g:ele>0</g:ele>
        <g:time>2026-12-02T07:30:00.123456+08:00</g:time>
      </g:trkpt>
      <g:trkpt lat="22.319" lon="114.17">
        <g:ele>invalid</g:ele>
        <g:time>2026-02-30T07:30:00Z</g:time>
        <vendor:time>2026-12-02T07:30:00Z</vendor:time>
      </g:trkpt>
      <g:extensions><vendor:trkpt lat="3" lon="4"/></g:extensions>
    </g:trkseg>
    <g:trkseg/>
    <g:trkseg><g:trkpt lat="22.325" lon="114.175"/></g:trkseg>
  </g:trk>
  <g:trk><g:trkseg><g:trkpt lat="22.33" lon="114.18"/></g:trkseg></g:trk>
</g:gpx>`;

// Set FITTOOL_TEST_EDGE to the Microsoft Edge executable to run the browser parser test.
const edgePath = process.env.FITTOOL_TEST_EDGE;
test("Edge imports GPX fixtures and round-trips separate segments", { skip: !edgePath }, async () => {
  const tempRoot = await realpath(tmpdir());
  const temp = await mkdtemp(join(tempRoot, "fittool-gpx-test-"));
  try {
    const source = await readFile(new URL("../public/route-files.js", import.meta.url));
    const fixturePath = join(temp, "test.html");
    await writeFile(fixturePath, `<!doctype html><meta charset="utf-8"><pre id="result"></pre>
      <script type="module">
        import { MAX_ROUTE_POINTS, parseGpx, serializeGpx } from "data:text/javascript;base64,${source.toString("base64")}";
        function run(operation) {
          try {
            return { value: operation() };
          } catch (error) {
            return { error: error.message };
          }
        }
        const fixture = ${JSON.stringify(prefixedTrack)};
        const point = '<trkpt lat="22" lon="114"/>';
        const result = {
          prefixed: run(() => parseGpx(fixture)),
          roundTrip: run(() => parseGpx(serializeGpx(parseGpx(fixture)))),
          legacy: run(() => parseGpx('<gpx xmlns="http://www.topografix.com/GPX/1/0"><rte><rtept lat="22" lon="114"/></rte></gpx>')),
          noNamespace: run(() => parseGpx('<gpx><rte><rtept lat="22" lon="114"/></rte></gpx>')),
          wrongNamespace: run(() => parseGpx('<gpx xmlns="urn:other"><rte><rtept lat="22" lon="114"/></rte></gpx>')),
          malformed: run(() => parseGpx('<gpx><trk><trkseg>' + point + '</trkseg>')),
          doctype: run(() => parseGpx('<!DOCTYPE gpx><gpx><trk><trkseg>' + point + '</trkseg></trk></gpx>')),
          empty: run(() => parseGpx('<gpx><wpt lat="22" lon="114"/></gpx>')),
          invalidCoordinate: run(() => parseGpx('<gpx><rte><rtept lat="" lon="114"/></rte></gpx>')),
          tooMany: run(() => parseGpx('<gpx><trk><trkseg>' + point.repeat(MAX_ROUTE_POINTS) + '</trkseg><trkseg>' + point + '</trkseg></trk></gpx>')),
        };
        document.getElementById("result").textContent = encodeURIComponent(JSON.stringify(result));
      </script>`);
    const { stdout } = await promisify(execFile)(
      edgePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--disable-background-networking",
        "--no-first-run",
        `--user-data-dir=${join(temp, "profile")}`,
        "--dump-dom",
        pathToFileURL(fixturePath).href,
      ],
      { timeout: 30000, windowsHide: true },
    );
    const result = stdout.match(/<pre id="result">([^<]+)<\/pre>/)?.[1];
    assert.ok(result, "Edge completed the GPX fixture checks");
    const { prefixed, roundTrip, legacy, noNamespace, wrongNamespace, malformed, doctype, empty, invalidCoordinate, tooMany } =
      JSON.parse(decodeURIComponent(result));
    const expectedSegments = [
      [{ lat: 22.32, lng: 114.17 }],
      [
        { ...point, ele: 0, time: "2026-12-02T07:30:00.123456+08:00" },
        { lat: 22.319, lng: 114.17 },
      ],
      [{ lat: 22.325, lng: 114.175 }],
      [{ lat: 22.33, lng: 114.18 }],
    ];

    assert.deepEqual(prefixed, { value: expectedSegments });
    assert.deepEqual(roundTrip, { value: expectedSegments });
    assert.deepEqual(legacy, { value: [[{ lat: 22, lng: 114 }]] });
    assert.deepEqual(noNamespace, legacy);
    assert.match(wrongNamespace.error, /GPX/);
    assert.match(malformed.error, /XML/);
    assert.match(doctype.error, /DTD/);
    assert.match(empty.error, /路线点/);
    assert.match(invalidCoordinate.error, /坐标/);
    assert.match(tooMany.error, /20000/);
  } finally {
    const resolvedTemp = await realpath(temp);
    assert.equal(dirname(resolvedTemp), tempRoot);
    await rm(resolvedTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
