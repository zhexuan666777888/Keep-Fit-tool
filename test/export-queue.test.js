import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "../public/jszip.min.js";
import { createExportQueue } from "../public/export-queue.js";

const Zip = globalThis.JSZip;

class Element extends EventTarget {
  children = [];
  hidden = false;
  text = "";

  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(key, value) { this[key] = String(value); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }

  find(id) {
    if (this.id === id) return this;
    for (const child of this.children) {
      const found = child.find(id);
      if (found) return found;
    }
  }

  click() {
    assert.equal(this.type, "button");
    assert.ok(!this.hidden && !this.disabled, `${this.id} should be enabled`);
    const event = new Event("click");
    this.dispatchEvent(event);
    this.onclick?.(event);
  }
}

function jobs(count) {
  return Array.from({ length: count }, (unused, index) => ({
    name: `runfit(${index + 1}).fit`,
    body: () => ({ variantIndex: index + 1 })
  }));
}

function fit(data) {
  return new Response(data, { headers: { "Content-Type": "application/vnd.ant.fit" } });
}

function setup(context, respond = number => fit(`fit-${number}`), callbacks = {}) {
  const originalFetch = globalThis.fetch;
  const root = new Element("div");
  root.hidden = true;
  root.id = "exportProgress";
  const get = id => root.find(id);
  globalThis.document = { getElementById: get, createElement: tag => new Element(tag) };
  context.after(() => {
    delete globalThis.document;
    globalThis.fetch = originalFetch;
    globalThis.JSZip = Zip;
  });

  const requests = [];
  const downloads = [];
  const samples = [];
  const messages = [];
  const events = [];
  globalThis.fetch = async (url, options) => {
    const number = JSON.parse(options.body).variantIndex;
    requests.push({ number, url, options });
    return respond(number, options.signal);
  };
  const queue = createExportQueue({
    downloadBlob: (blob, name) => downloads.push({ blob, name }),
    inspect: (blob, name) => samples.push({ blob, name }),
    notify: (text, isError = false) => messages.push({ text, isError }),
    onBusy: busy => events.push(busy),
    onSuccess: () => events.push("success"),
    ...callbacks
  });
  return { queue, root, get, requests, downloads, samples, messages, events };
}

async function waitFor(condition) {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${condition}`);
    await delay(2);
  }
}

async function unzip(download) {
  return Zip.loadAsync(await download.blob.arrayBuffer(), { checkCRC32: true });
}

test("a single FIT is posted as JSON, inspected and downloaded under the supplied name", async context => {
  const { queue, root, requests, downloads, samples, events, messages } = setup(context);
  assert.equal(root.hidden, true);
  await queue.run([{ name: "runfit.fit", body: () => ({ variantIndex: 7, points: [1, 2] }) }]);
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url, "/api/generate-fit");
  assert.equal(options.method, "POST");
  assert.equal(new Headers(options.headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(options.body), { variantIndex: 7, points: [1, 2] });
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(downloads[0].name, "runfit.fit");
  assert.equal(await downloads[0].blob.text(), "fit-7");
  assert.deepEqual(samples, downloads);
  assert.deepEqual(events, [true, false, "success"]);
  assert.equal(messages.at(-1).isError, false);
  assert.match(messages.at(-1).text, /下载/);
});

test("builds one body at a time, ignores concurrent runs and reset, and writes a compatible ZIP", async context => {
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const { queue, root, get, requests, downloads, samples, events } = setup(context,
    number => number === 1 ? first : fit(`fit-${number}`));
  const built = [];
  const pending = queue.run(jobs(3).map(job => ({
    name: job.name,
    body() { built.push(job.name); return job.body(); }
  })));
  await waitFor(() => requests.length > 0);
  queue.reset();
  void queue.run(jobs(2));
  assert.equal(root.hidden, false);
  assert.equal(get("exportProgressBar").max, 3);
  assert.equal(get("exportCancel").hidden, false);
  assert.deepEqual(events, [true]);
  assert.deepEqual(built, ["runfit(1).fit"]);
  assert.equal(requests.length, 1);
  release(fit("fit-1"));
  await pending;
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].name, "runfit_3份.zip");
  const archive = await unzip(downloads[0]);
  assert.deepEqual(Object.keys(archive.files), jobs(3).map(job => job.name));
  assert.equal(await archive.file("runfit(3).fit").async("string"), "fit-3");
  assert.deepEqual(samples.map(sample => sample.name), ["runfit(1).fit"]);
  assert.deepEqual(events, [true, false, "success"]);
});

test("summarizes setup, HTTP, network and empty response errors without sending invalid jobs", async context => {
  const { queue, root, get, requests, samples, downloads, messages, events } = setup(context, number => {
    if (number === 3) return new Response('{"error":"配速无效"}', { status: 400 });
    if (number === 4) return new Response("<html>bad gateway</html>", { status: 502 });
    if (number === 5) throw new TypeError("Failed to fetch");
    return fit("");
  });
  const batch = jobs(6);
  let invalidBodyCalled = false;
  batch[0].error = "时间无效 <img>";
  batch[0].body = () => { invalidBodyCalled = true; };
  batch[1].body = () => { throw new Error("轨迹为空"); };
  await queue.run(batch);
  assert.equal(invalidBodyCalled, false);
  assert.deepEqual(requests.map(request => request.number), [3, 4, 5, 6]);
  assert.equal(root.hidden, false);
  const errors = get("exportErrors").textContent;
  for (const reason of ["时间无效 <img>", "轨迹为空", "配速无效", "502", "连接", "空"]) {
    assert.ok(errors.includes(reason), errors);
  }
  assert.doesNotMatch(errors, /<html>/);
  assert.match(errors, /runfit\(6\)\.fit/);
  assert.equal(samples.length, 0);
  assert.equal(downloads.length, 0);
  assert.deepEqual(events, [true, false]);
  assert.equal(messages.at(-1).isError, true);
  assert.ok(messages.at(-1).text.length < 100);
  queue.reset();
  assert.equal(root.hidden, true);
  assert.ok(!get("exportRetry") || get("exportRetry").hidden);
  assert.doesNotMatch(root.textContent, /轨迹为空/);
});

test("partial success retries only failed jobs and inspects the first good sample just once", async context => {
  let firstAttempt = true;
  const { queue, get, requests, samples, events, downloads, messages } = setup(context, number => {
    if (number === 1 && firstAttempt) return new Response('{"error":"临时错误"}', { status: 503 });
    return fit(`fit-${number}`);
  });
  await queue.run(jobs(3));
  assert.deepEqual(events, [true, false]);
  assert.match(get("exportErrors").textContent, /临时错误/);
  assert.deepEqual(Object.keys((await unzip(downloads[0])).files), ["runfit(2).fit", "runfit(3).fit"]);
  assert.equal(messages.at(-1).isError, true);
  firstAttempt = false;
  get("exportRetry").click();
  await waitFor(() => events.length >= 4);
  assert.deepEqual(requests.map(request => request.number), [1, 2, 3, 1]);
  assert.deepEqual(downloads.map(download => download.name), ["runfit_2份.zip", "runfit(1).fit"]);
  assert.deepEqual(samples.map(sample => sample.name), ["runfit(2).fit"]);
  assert.deepEqual(events, [true, false, true, false, "success"]);
  assert.equal(messages.at(-1).isError, false);
});

test("cancel aborts the in-flight fetch and retries all undelivered jobs, including an unfinished ZIP", async context => {
  let blocked = true;
  const { queue, get, requests, downloads, events, samples, messages } = setup(context, (number, signal) => {
    if (number !== 2 || !blocked) return fit(`fit-${number}`);
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const pending = queue.run(jobs(3));
  await waitFor(() => requests.length === 2);
  get("exportCancel").click();
  await pending;
  assert.equal(requests[1].options.signal.aborted, true);
  assert.equal(downloads.length, 0);
  assert.deepEqual(events, [true, false]);
  assert.match(messages.at(-1).text, /取消/);
  blocked = false;
  get("exportRetry").click();
  await waitFor(() => events.length >= 4);
  assert.deepEqual(requests.map(request => request.number), [1, 2, 1, 2, 3]);
  assert.equal(samples.length, 1);
  assert.equal(Object.keys((await unzip(downloads[0])).files).length, 3);
  assert.equal(events.at(-1), "success");
});

test("a late blob after cancel cannot be inspected or downloaded", async context => {
  let finish;
  const { queue, get, samples, downloads, events } = setup(context, () => ({
    ok: true,
    blob: () => new Promise(resolve => { finish = resolve; })
  }));
  const pending = queue.run(jobs(1));
  await waitFor(() => finish);
  get("exportCancel").click();
  finish(new Blob(["late"]));
  await pending;
  assert.equal(samples.length + downloads.length, 0);
  assert.deepEqual(events, [true, false]);
});

async function readyVolume({ get, events }) {
  await waitFor(() => get("exportContinue")?.hidden === false || events.at(-1) !== true);
  assert.equal(events.at(-1), true, "queue should wait for a user gesture");
  return get("exportContinue");
}

test("large exports stop at 25 files and resume after a click without replaying downloaded volumes", async context => {
  const tools = setup(context);
  const { queue, get, root, requests, downloads, events, samples } = tools;
  const pending = queue.run(jobs(26));
  const next = await readyVolume(tools);
  assert.match(root.textContent, /浏览器.*拦截/);
  assert.match(next.textContent, /下载.*1.*卷/);
  assert.equal(requests.length, 25);
  assert.equal(downloads.length, 0);
  queue.reset();
  next.click();
  assert.equal(downloads.length, 1, "download must start inside the click handler");
  assert.equal(next.hidden || next.disabled, true);
  assert.equal(Object.keys((await unzip(downloads[0])).files).length, 25);
  const last = await readyVolume(tools);
  assert.match(last.textContent, /下载.*2.*卷/);
  assert.equal(requests.length, 26);
  get("exportCancel").click();
  await pending;
  assert.deepEqual(events, [true, false]);
  assert.equal(downloads.length, 1);
  get("exportRetry").click();
  await waitFor(() => events.length >= 4);
  assert.deepEqual(requests.slice(25).map(request => request.number), [26, 26]);
  assert.equal(downloads[1].name, "runfit(26).fit");
  assert.equal(samples.length, 1);
  assert.equal(events.at(-1), "success");
});

test("a byte limit splits even two files before crossing 8 MiB and waits for each download", async context => {
  const payload = new Uint8Array(4 * 1024 * 1024 + 1);
  const tools = setup(context, () => fit(payload));
  const { queue, downloads, events } = tools;
  const pending = queue.run(jobs(2));
  (await readyVolume(tools)).click();
  const last = await readyVolume(tools);
  assert.equal(downloads.length, 1);
  assert.deepEqual(events, [true]);
  last.click();
  await pending;
  assert.deepEqual(events, [true, false, "success"]);
  assert.equal(downloads.length, 2);
  assert.notEqual(downloads[0].name, downloads[1].name);
  for (const [index, download] of downloads.entries()) {
    assert.match(download.name, /\.zip$/);
    const archive = await unzip(download);
    assert.deepEqual(Object.keys(archive.files), [`runfit(${index + 1}).fit`]);
  }
});

test("cancelling during compression stops the real JSZip stream before download", async context => {
  const { queue, get, downloads, events } = setup(context);
  let paused = false;
  globalThis.JSZip = class extends Zip {
    generateInternalStream(options) {
      const stream = super.generateInternalStream(options);
      const pause = stream.pause.bind(stream);
      stream.pause = () => { paused = true; return pause(); };
      stream.on("data", () => {
        if (!paused) get("exportCancel").click();
      });
      return stream;
    }
  };
  await queue.run(jobs(2));
  assert.equal(paused, true);
  assert.equal(downloads.length, 0);
  assert.deepEqual(events, [true, false]);
});

test("a missing JSZip reports how to recover without starting a flood of single downloads", async context => {
  const { queue, get, downloads, requests, samples, events } = setup(context);
  globalThis.JSZip = undefined;
  await queue.run(jobs(3));
  assert.match(get("exportErrors").textContent, /ZIP.*加载/);
  assert.equal(requests.length + downloads.length + samples.length, 0);
  assert.deepEqual(events, [true, false]);
  globalThis.JSZip = Zip;
  get("exportRetry").click();
  await waitFor(() => events.length >= 4);
  assert.equal(downloads[0].name, "runfit_3份.zip");
  assert.equal(events.at(-1), "success");
});

test("a failed download remains retryable and a failed inspection does not block delivery", async context => {
  const delivered = [];
  let attempts = 0;
  let inspections = 0;
  const { queue, get, events } = setup(context, undefined, {
    async downloadBlob(blob, name) {
      attempts++;
      if (attempts === 1) throw new Error("浏览器拒绝");
      delivered.push(name);
    },
    async inspect() {
      inspections++;
      throw new Error("检查失败");
    }
  });
  await queue.run(jobs(2));
  assert.match(get("exportErrors").textContent, /下载.*浏览器拒绝/);
  assert.deepEqual(events, [true, false]);
  get("exportRetry").click();
  await waitFor(() => events.length >= 4);
  assert.equal(inspections, 1);
  assert.deepEqual(delivered, ["runfit_2份.zip"]);
  assert.equal(events.at(-1), "success");
});

test("reset discards failed work, an empty run is not a success, and a new run gets a fresh sample", async context => {
  const { queue, root, get, requests, events, samples } = setup(context, number =>
    number === 2 ? new Response("{}", { status: 400 }) : fit("good"));
  await queue.run(jobs(2));
  const oldRetry = get("exportRetry");
  queue.reset();
  oldRetry.dispatchEvent(new Event("click"));
  oldRetry.onclick?.();
  assert.equal(root.hidden, true);
  await queue.run([]);
  assert.deepEqual(events, [true, false]);
  await queue.run(jobs(1));
  assert.deepEqual(requests.map(request => request.number), [1, 2, 1]);
  assert.equal(samples.length, 2);
  assert.deepEqual(events, [true, false, true, false, "success"]);
});

test("a local read error excludes only that file from the ZIP and preserves its original number", async context => {
  const { queue, get, requests, downloads, events } = setup(context, number => {
    const response = fit(`fit-${number}`);
    if (number === 2 && requests.length === 2) {
      const unreadable = new Blob(["unreadable"]);
      unreadable.arrayBuffer = async () => { throw new Error("读取出错"); };
      response.blob = async () => unreadable;
    }
    return response;
  });
  await queue.run(jobs(3));
  assert.match(get("exportErrors").textContent, /第 2 份.*读取出错/);
  assert.deepEqual(Object.keys((await unzip(downloads[0])).files), ["runfit(1).fit", "runfit(3).fit"]);
  get("exportRetry").click();
  await waitFor(() => events.length >= 4);
  assert.deepEqual(requests.map(request => request.number), [1, 2, 3, 2]);
  assert.equal(events.at(-1), "success");
});

test("the main message explains a single failure, and resetting the queue clears that message", async context => {
  const { queue, messages, events } = setup(context, () => new Response('{"error":"配速无效"}', { status: 400 }));
  await queue.run(jobs(1));
  assert.match(messages.at(-1).text, /配速无效/);
  assert.equal(messages.at(-1).isError, true);
  queue.reset();
  assert.deepEqual(messages.at(-1), { text: "", isError: false });
  assert.deepEqual(events, [true, false]);
});

test("a compression failure identifies the stage and retries only volumes still outstanding", async context => {
  const tools = setup(context);
  const { queue, get, events, downloads, requests, messages } = tools;
  let attempts = 0;
  globalThis.JSZip = class extends Zip {
    generateInternalStream(options) {
      attempts++;
      if (attempts === 2) throw new Error("内存不足");
      return super.generateInternalStream(options);
    }
  };
  const pending = queue.run(jobs(27));
  (await readyVolume(tools)).click();
  await pending;
  assert.match(messages.at(-1).text, /打包失败/);
  assert.deepEqual(events, [true, false]);
  get("exportRetry").click();
  const next = await readyVolume(tools);
  assert.match(next.textContent, /第 2 卷/);
  next.click();
  await waitFor(() => events.length >= 4);
  assert.equal(downloads.length, 2);
  assert.deepEqual(requests.slice(27).map(request => request.number), [26, 27]);
  assert.equal(events.at(-1), "success");
});
