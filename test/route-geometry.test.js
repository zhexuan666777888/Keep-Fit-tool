import assert from "node:assert/strict";
import { test } from "node:test";
import { computeDistanceMeters, createRouteLine, smoothPoints } from "../public/route-geometry.js";

function routeDisplay() {
  const layers = new Set();
  const leaflet = {
    polyline(points) {
      return {
        points,
        addTo() { layers.add(this); return this; },
        setLatLngs(next) { this.points = next; return this; },
        remove() { layers.delete(this); },
      };
    },
  };
  return { draw: createRouteLine(null, leaflet), layers };
}

test("a point on a section boundary belongs to both sections and contributes distance once", () => {
  const { draw, layers } = routeDisplay();
  const points = Array.from({length: 20000}, (_, index) => ({lat: 26, lng: 119 + index / 1e6}));
  const check = () => {
    const {distance, end} = draw(points, points, 1, true);
    assert.ok(Math.abs(distance - computeDistanceMeters(points)) < .000001);
    assert.deepEqual(end, points.at(-1));
  };
  check();
  assert.equal(layers.size, 40);
  const original = Array.from(layers, layer => layer.points);
  points[512] = {lat: 26.001, lng: 119.000512};
  check();
  assert.deepEqual(Array.from(layers).map((layer, index) => layer.points !== original[index]).filter(Boolean), [true, true]);
  assert.equal([...layers][0].points.at(-1), [...layers][1].points[0]);
  points.length = 513;
  check();
  assert.equal(layers.size, 1);
  points.pop();
  check();
  points.length = 0;
  check();
  assert.equal(layers.size, 0);
});

test("editing displays the original points while measuring the full smoothed and repeated path", () => {
  const { draw, layers } = routeDisplay();
  const points = [{lat: 0, lng: 0}, {lat: .01, lng: 0}, {lat: .01, lng: .01}];
  const smoothed = smoothPoints(points, 7);
  assert.equal(smoothed.length, 15);
  assert.equal(smoothed[7], points[1]);
  const rendered = draw(points, smoothed, 2.5, false);
  const editing = draw(points, smoothed, 2.5, true);
  assert.ok(Math.abs(rendered.distance - computeDistanceMeters([...smoothed, points[0]]) * 2.5) < .01);
  assert.deepEqual(rendered, editing);
  assert.deepEqual([...layers][0].points, points);
});
