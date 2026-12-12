import { MAX_ROUTE_POINTS } from "./route-files.js";

const LIBRARY_KEY = "fit_route_library_v1";
const STORAGE_UNAVAILABLE = "本机存储不可用，请允许此站点保存数据后重试。";

class RouteError extends Error {}

function routeName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) throw new RouteError("请输入路线名称。");
  return name;
}

function boundsOf(snapshot) {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.segments) ||
      !Number.isInteger(snapshot.activeSegment) || !snapshot.segments[snapshot.activeSegment] ||
      !Number.isFinite(snapshot.lapCount) || snapshot.lapCount < 1 || !Number.isFinite(snapshot.smoothness)) {
    throw new RouteError("路线数据无效。");
  }
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;
  let pointCount = 0;
  let segmentCount = 0;
  for (const segment of snapshot.segments) {
    if (!Array.isArray(segment)) throw new RouteError("路段数据无效。");
    if (!segment.length) continue;
    segmentCount++;
    pointCount += segment.length;
    if (pointCount > MAX_ROUTE_POINTS) throw new RouteError(`路线最多包含 ${MAX_ROUTE_POINTS} 个点。`);
    for (const point of segment) {
      if (!Number.isFinite(point?.lat) || Math.abs(point.lat) > 90 ||
          !Number.isFinite(point?.lng) || Math.abs(point.lng) > 180) {
        throw new RouteError("路线包含无效坐标。");
      }
      south = Math.min(south, point.lat);
      north = Math.max(north, point.lat);
      west = Math.min(west, point.lng);
      east = Math.max(east, point.lng);
    }
  }
  if (!pointCount) throw new RouteError("当前路线没有轨迹点。");
  return { south, north, west, east, pointCount, segmentCount };
}

export function previewRoute(snapshot) {
  const { south, north, west, east, pointCount, segmentCount } = boundsOf(snapshot);
  const midLat = (south + north) / 2;
  const midLng = (west + east) / 2;
  const widthFactor = Math.cos(midLat * Math.PI / 180);
  const scale = Math.min(80 / Math.max((east - west) * widthFactor, 1e-10), 48 / Math.max(north - south, 1e-10));
  let path = "";
  for (const segment of snapshot.segments) {
    const stride = Math.ceil(segment.length / 160);
    segment.forEach(({ lat, lng }, index) => {
      if (index % stride && index !== segment.length - 1) return;
      const horizontal = 48 + (lng - midLng) * scale * widthFactor;
      const vertical = 32 - (lat - midLat) * scale;
      path += `${index === 0 ? "M" : "L"}${horizontal.toFixed(1)},${vertical.toFixed(1)}`;
    });
    if (segment.length === 1) path += "l0 0";
  }
  return { pointCount, segmentCount, path, lapCount: snapshot.lapCount };
}

function localBackend(storage) {
  if (!storage) throw new RouteError(STORAGE_UNAVAILABLE);
  return async (mode, operation) => {
    const raw = storage.getItem(LIBRARY_KEY);
    let routes;
    let snapshots;
    try {
      const data = raw === null ? { routes: [], snapshots: [] } : JSON.parse(raw);
      if (!Array.isArray(data.routes) || !Array.isArray(data.snapshots)) throw new TypeError();
      routes = new Map(data.routes);
      snapshots = new Map(data.snapshots);
    } catch {
      throw new RouteError("本机路线库读取失败，原始数据已保留。");
    }
    const result = await operation(routes, snapshots);
    if (mode === "readwrite") {
      storage.setItem(LIBRARY_KEY, JSON.stringify({ routes: [...routes], snapshots: [...snapshots] }));
    }
    return result;
  };
}

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function indexedTable(table) {
  return {
    values: () => requestValue(table.getAll()),
    get: key => requestValue(table.get(key)),
    set: (key, value) => table.put(value, key),
    delete: key => table.delete(key),
  };
}

function indexedBackend(database) {
  return async (mode, operation) => {
    const transaction = database.transaction(["routes", "snapshots"], mode);
    let failure;
    const committed = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = event => { failure ??= event.target.error; };
      transaction.onabort = () => reject(failure ?? transaction.error ?? new RouteError(STORAGE_UNAVAILABLE));
    });
    try {
      const routes = indexedTable(transaction.objectStore("routes"));
      const snapshots = indexedTable(transaction.objectStore("snapshots"));
      const result = await operation(routes, snapshots);
      await committed;
      return result;
    } catch (error) {
      try { transaction.abort(); } catch {}
      await committed.catch(() => {});
      throw error;
    }
  };
}

async function openBackend(scope, reset) {
  try {
    const opening = scope.indexedDB?.open(LIBRARY_KEY, 1);
    if (opening) {
      return await new Promise((resolve, reject) => {
        let blocked = false;
        opening.onblocked = () => {
          blocked = true;
          reject(new RouteError("请关闭其他页面中的 FitTool，再打开路线库。"));
        };
        opening.onerror = () => reject(opening.error);
        opening.onupgradeneeded = () => {
          opening.result.createObjectStore("routes");
          opening.result.createObjectStore("snapshots");
        };
        opening.onsuccess = () => {
          const database = opening.result;
          if (blocked) return database.close();
          database.onversionchange = () => {
            database.close();
            reset();
          };
          database.onclose = reset;
          resolve(indexedBackend(database));
        };
      });
    }
  } catch (error) {
    if (!["SecurityError", "InvalidStateError", "NotSupportedError"].includes(error.name)) throw error;
  }
  return localBackend(scope.localStorage);
}

async function findRoute(routes, id) {
  const route = await routes.get(id);
  if (!route) throw new RouteError("路线不存在或已删除，请重新打开路线库。");
  return route;
}

async function readVersion(snapshots, id, version) {
  const snapshot = await snapshots.get(`${id}:${version}`);
  if (!snapshot) throw new RouteError("该版本不存在。");
  boundsOf(snapshot);
  return snapshot;
}

function newRoute(name) {
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { id, name: routeName(name), favorite: false, versions: [] };
}

function appendVersion(routes, snapshots, route, snapshot) {
  const preview = previewRoute(snapshot);
  route.versions.push({ ...preview, savedAt: Date.now() });
  snapshots.set(`${route.id}:${route.versions.length}`, snapshot);
  routes.set(route.id, route);
  return route;
}

export function createRouteStore(scope = globalThis) {
  let backend;
  let pending = Promise.resolve();

  function run(mode, operation) {
    const result = pending.then(async () => {
      try {
        backend ??= await openBackend(scope, () => { backend = null; });
        return await backend(mode, operation);
      } catch (error) {
        if (error instanceof RouteError) throw error;
        if (error.name === "QuotaExceededError") throw new RouteError("本机存储空间不足，请释放空间后重试。");
        throw new RouteError(STORAGE_UNAVAILABLE);
      }
    });
    pending = result.catch(() => {});
    return result;
  }

  function update(id, edit) {
    return run("readwrite", async routes => {
      const route = await findRoute(routes, id);
      edit(route);
      routes.set(id, route);
      return route;
    });
  }

  return {
    list() {
      return run("readonly", async routes => {
        const entries = Array.from(await routes.values());
        return entries.sort((first, second) => second.versions.at(-1).savedAt - first.versions.at(-1).savedAt);
      });
    },
    read(id, version) {
      return run("readonly", (routes, snapshots) => readVersion(snapshots, id, version));
    },
    create(name, snapshot) {
      const copy = structuredClone(snapshot);
      return run("readwrite", (routes, snapshots) => appendVersion(routes, snapshots, newRoute(name), copy));
    },
    rename(id, name) {
      return update(id, route => { route.name = routeName(name); });
    },
    toggleFavorite(id) {
      return update(id, route => { route.favorite = !route.favorite; });
    },
    copy(id) {
      return run("readwrite", async (routes, snapshots) => {
        const route = await findRoute(routes, id);
        const snapshot = await readVersion(snapshots, id, route.versions.length);
        return appendVersion(routes, snapshots, newRoute(`${route.name} 副本`), snapshot);
      });
    },
    saveVersion(id, snapshot) {
      const copy = structuredClone(snapshot);
      return run("readwrite", async (routes, snapshots) => {
        const route = await findRoute(routes, id);
        return appendVersion(routes, snapshots, route, copy);
      });
    },
    restoreVersion(id, version) {
      return run("readwrite", async (routes, snapshots) => {
        const route = await findRoute(routes, id);
        const snapshot = await readVersion(snapshots, id, version);
        return appendVersion(routes, snapshots, route, snapshot);
      });
    },
    remove(id, confirmed) {
      return run("readwrite", async (routes, snapshots) => {
        const route = await findRoute(routes, id);
        if (confirmed && (confirmed.name !== route.name || confirmed.versions.length !== route.versions.length)) {
          throw new RouteError("路线已更新，请重新打开路线库后再确认删除。");
        }
        route.versions.forEach((version, index) => snapshots.delete(`${id}:${index + 1}`));
        routes.delete(id);
      });
    },
  };
}
