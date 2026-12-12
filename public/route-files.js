export const MAX_ROUTE_POINTS = 20000;

const GPX_11_NAMESPACE = "http://www.topografix.com/GPX/1/1";
const GPX_NAMESPACES = new Set([GPX_11_NAMESPACE, "http://www.topografix.com/GPX/1/0", null]);
const XML_ERROR_NAMESPACES = new Set([
  "http://www.w3.org/1999/xhtml",
  "http://www.mozilla.org/newlayout/xml/parsererror.xml",
]);
const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const GPX_TIME = /^\d{4}-\d{2}-\d{2}T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?|24:00:00(?:\.0+)?)(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?$/;
const xmlDecimal = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 17,
});

function readNumber(text) {
  const value = text?.trim();
  return NUMBER_TEXT.test(value) ? Number(value) : NaN;
}

function isGpxTime(value) {
  if (typeof value !== "string" || !GPX_TIME.test(value)) return false;
  const date = value.slice(0, 10);
  const midnight = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === date;
}

function assertCoordinates(lat, lng) {
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    throw new Error("路线包含无效坐标。");
  }
}

function assertPointLimit(count) {
  if (count > MAX_ROUTE_POINTS) {
    throw new Error(`路线最多包含 ${MAX_ROUTE_POINTS} 个点。`);
  }
}

function readPoint(element, namespace) {
  const lat = readNumber(element.getAttribute("lat"));
  const lng = readNumber(element.getAttribute("lon"));
  assertCoordinates(lat, lng);
  const point = { lat, lng };

  for (const child of element.children) {
    if (child.namespaceURI !== namespace || child.children.length > 0) continue;
    if (child.localName === "ele") {
      const ele = readNumber(child.textContent);
      if (Number.isFinite(ele)) point.ele = ele;
    } else if (child.localName === "time") {
      const time = child.textContent.trim();
      if (isGpxTime(time)) point.time = time;
    }
  }
  return point;
}

export function parseGpx(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trim()) {
    throw new Error("GPX 文件为空。");
  }
  const document = new DOMParser().parseFromString(xmlText, "application/xml");
  const root = document.documentElement;
  // Edge can put a parser error inside a partially parsed GPX root.
  const errors = Array.from(document.getElementsByTagNameNS("*", "parsererror"));
  if (!root || errors.some((element) => XML_ERROR_NAMESPACES.has(element.namespaceURI))) {
    throw new Error("GPX 文件的 XML 格式无效。");
  }
  if (document.doctype) throw new Error("GPX 文件含有不支持的 DTD 声明。");
  if (root.localName !== "gpx" || !GPX_NAMESPACES.has(root.namespaceURI)) {
    throw new Error("请选择有效的 GPX 路线文件。");
  }

  const namespace = root.namespaceURI;
  const segments = [];
  let pointCount = 0;

  function appendSegment(element, pointName) {
    const points = [];
    for (const child of element.children) {
      if (child.namespaceURI !== namespace || child.localName !== pointName) continue;
      pointCount++;
      assertPointLimit(pointCount);
      points.push(readPoint(child, namespace));
    }
    if (points.length > 0) segments.push(points);
  }

  for (const child of root.children) {
    if (child.namespaceURI !== namespace) continue;
    if (child.localName === "rte") {
      appendSegment(child, "rtept");
    } else if (child.localName === "trk") {
      for (const segment of child.children) {
        if (segment.namespaceURI === namespace && segment.localName === "trkseg") {
          appendSegment(segment, "trkpt");
        }
      }
    }
  }

  if (pointCount === 0) throw new Error("GPX 文件中没有路线点。");
  return segments;
}

export function serializeGpx(segments) {
  if (!Array.isArray(segments)) throw new Error("路线分段格式无效。");
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<gpx version="1.1" creator="FitTool" xmlns="${GPX_11_NAMESPACE}">`,
    "  <trk>",
  ];
  let pointCount = 0;

  for (const segment of segments) {
    if (!Array.isArray(segment)) throw new Error("路线分段格式无效。");
    pointCount += segment.length;
    assertPointLimit(pointCount);
    if (segment.length === 0) continue;

    xml.push("    <trkseg>");
    for (const point of segment) {
      const { lat, lng, ele, time } = point ?? {};
      assertCoordinates(lat, lng);
      // GPX 1.1 excludes positive 180, which is equivalent to negative 180.
      const longitude = lng === 180 ? -180 : lng;
      const elevation = Number.isFinite(ele) ? `<ele>${xmlDecimal.format(ele)}</ele>` : "";
      const timestamp = isGpxTime(time) ? `<time>${time}</time>` : "";
      xml.push(`      <trkpt lat="${xmlDecimal.format(lat)}" lon="${xmlDecimal.format(longitude)}">${elevation}${timestamp}</trkpt>`);
    }
    xml.push("    </trkseg>");
  }

  if (pointCount === 0) throw new Error("没有可导出的路线点。");
  xml.push("  </trk>", "</gpx>");
  return xml.join("\n");
}
