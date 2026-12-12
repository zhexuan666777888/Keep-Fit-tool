const EDGES_PER_LINE = 512;
const RADIANS = Math.PI / 180;

export function pointDistance(first, second) {
  const latitude = (second.lat - first.lat) * RADIANS;
  const longitude = (second.lng - first.lng) * RADIANS;
  const square = Math.sin(latitude / 2) ** 2 +
    Math.cos(first.lat * RADIANS) * Math.cos(second.lat * RADIANS) * Math.sin(longitude / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, square)));
}

export function computeDistanceMeters(points) {
  let total = 0;
  for (let index = 1; index < points.length; index++) total += pointDistance(points[index - 1], points[index]);
  return total;
}

function interpolate(before, start, end, after, fraction) {
  const linear = end - before;
  const quadratic = 2 * before - 5 * start + 4 * end - after;
  const cubic = 3 * (start - end) + after - before;
  return start + .5 * fraction * (linear + fraction * (quadratic + fraction * cubic));
}

export function smoothPoints(points, smoothness) {
  const steps = Math.min(Math.round(smoothness), Math.floor(4999 / Math.max(1, points.length - 1)));
  if (points.length < 3 || steps <= 1) return points;
  const result = [points[0]];
  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index];
    const end = points[index + 1];
    const before = points[index - 1] ?? start;
    const after = points[index + 2] ?? end;
    for (let step = 1; step < steps; step++) {
      const fraction = step / steps;
      result.push({
        lat: interpolate(before.lat, start.lat, end.lat, after.lat, fraction),
        lng: interpolate(before.lng, start.lng, end.lng, after.lng, fraction),
      });
    }
    result.push(end);
  }
  return result;
}

function repeatedRoute(track, laps, baseDistance) {
  const first = track[0];
  const last = track.at(-1);
  const wholeLaps = Math.floor(laps);
  const remainder = laps - wholeLaps;
  if (!baseDistance || laps === 1) return { distance: baseDistance, end: last };
  const repeatedDistance = baseDistance - pointDistance(first, track[1]) + pointDistance(last, track[1]);
  let distance = baseDistance + (wholeLaps - 1) * repeatedDistance;
  if (remainder <= 0.001) return { distance, end: last };
  const target = baseDistance * remainder;
  let walked = 0;
  let previous = last;
  for (let index = 1; index < track.length; index++) {
    const start = track[index - 1];
    const next = track[index];
    const segment = pointDistance(start, next);
    if (walked + segment > target) {
      const ratio = (target - walked) / segment;
      const end = {
        lat: start.lat + ratio * (next.lat - start.lat),
        lng: start.lng + ratio * (next.lng - start.lng)
      };
      return { distance: distance + pointDistance(previous, end), end };
    }
    walked += segment;
    distance += pointDistance(previous, next);
    previous = next;
  }
  return { distance, end: last };
}

export function createRouteLine(map, leaflet) {
  const sections = [];
  const style = {color: "#087f8c", weight: 4, interactive: false};

  function draw(line) {
    const count = Math.max(0, Math.ceil((line.length - 1) / EDGES_PER_LINE));
    while (sections.length > count) sections.pop().layer.remove();
    let total = 0;
    for (let index = 0; index < count; index++) {
      const start = index * EDGES_PER_LINE;
      const end = Math.min(line.length, start + EDGES_PER_LINE + 1);
      const section = sections[index];
      if (!section || section.points.length !== end - start ||
          section.points.some((point, offset) => point !== line[start + offset])) {
        const points = line.slice(start, end);
        const layer = section ? section.layer.setLatLngs(points) : leaflet.polyline(points, style).addTo(map);
        sections[index] = { layer, points, distance: computeDistanceMeters(points) };
      }
      total += sections[index].distance;
    }
    return total;
  }

  return (rawPoints, points, laps, editing) => {
    const close = laps > 1 && points.length >= 2 && pointDistance(points[0], points.at(-1)) >= 5;
    const track = close ? [...points, points[0]] : points;
    const line = editing ? rawPoints : track;
    const displayedDistance = draw(line);
    return repeatedRoute(track, laps, line === track ? displayedDistance : computeDistanceMeters(track));
  };
}
