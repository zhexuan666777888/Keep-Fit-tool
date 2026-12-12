import { ExportBatch } from "./export-batches.js";

function element(tag, id, text = "") {
  const node = document.createElement(tag);
  node.id = id;
  node.textContent = text;
  if (tag === "button") node.type = "button";
  return node;
}

function createProgress() {
  const root = document.getElementById("exportProgress");
  const status = element("span", "exportProgressText");
  const bar = element("progress", "exportProgressBar");
  const cancel = element("button", "exportCancel", "取消");
  const retry = element("button", "exportRetry");
  const next = element("button", "exportContinue");
  const hint = element("span", "exportDownloadHint", "浏览器可能拦截连续下载。请逐卷下载，必要时允许本站下载多个文件。");
  const errors = element("details", "exportErrors");
  const summary = document.createElement("summary");
  const list = document.createElement("ul");
  status.setAttribute("role", "status");
  bar.setAttribute("aria-label", "FIT 导出进度");
  errors.append(summary, list);
  next.setAttribute("aria-describedby", hint.id);
  root.replaceChildren(status, next, cancel, retry, bar, hint, errors);

  function hideDownload() {
    next.onclick = null;
    next.hidden = true;
    hint.hidden = true;
  }

  function waitForDownload(volume, signal, download) {
    signal.throwIfAborted();
    next.textContent = `下载第 ${volume} 卷`;
    next.hidden = false;
    hint.hidden = false;
    return new Promise((resolve, reject) => {
      const abort = () => {
        hideDownload();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      next.onclick = () => {
        signal.removeEventListener("abort", abort);
        hideDownload();
        resolve(download());
      };
    });
  }

  function clear() {
    root.hidden = true;
    root.scrollTop = 0;
    hideDownload();
    retry.hidden = true;
    cancel.hidden = true;
    errors.hidden = true;
    errors.open = false;
    status.textContent = "";
    summary.textContent = "";
    list.replaceChildren();
  }

  function start(total, completed) {
    clear();
    bar.max = total;
    bar.value = completed;
    bar.hidden = false;
    cancel.hidden = false;
    root.hidden = false;
  }

  function finish(remaining, failures, cancelled) {
    clear();
    if (!remaining) return;
    bar.hidden = true;
    retry.hidden = false;
    retry.textContent = cancelled ? "继续导出" : "重试失败项";
    status.textContent = `待导出 ${remaining} 份`;
    if (failures.length) {
      errors.hidden = false;
      summary.textContent = `查看失败原因（${failures.length}）`;
      for (const message of failures) {
        const row = document.createElement("li");
        row.textContent = message;
        list.append(row);
      }
    }
    root.hidden = false;
  }

  clear();
  return { status, bar, cancel, retry, clear, start, finish, waitForDownload };
}

function errorText(error) {
  return error?.message || String(error || "导出失败");
}

async function requestFit(job, signal) {
  if (job.error) throw new Error(job.error);
  const body = JSON.stringify(job.body());
  let response;
  try {
    response = await fetch("/api/generate-fit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal
    });
  } catch {
    throw new Error("连接失败，请检查本地服务后重试");
  }
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(result?.error || `生成失败（HTTP ${response.status}）`);
  }
  const blob = await response.blob().catch(() => {
    throw new Error("接收文件失败，请重试");
  });
  if (!blob.size) throw new Error("收到空文件，请重试");
  return blob;
}

export function createExportQueue({ downloadBlob, inspect, notify, onBusy, onSuccess }) {
  const view = createProgress();
  let active;
  let session;

  async function download(blob, name) {
    try {
      await downloadBlob(blob, name);
    } catch (error) {
      throw new Error(`下载 ${name} 失败 · ${errorText(error)}`);
    }
  }

  async function sendBatch(batch, last, signal) {
    const count = batch.entries.length;
    const split = !last || session.volumes > 0;
    view.status.textContent = "正在打包 ZIP";
    let output;
    try {
      output = await batch.pack(signal, percent => {
        view.status.textContent = `正在打包 ZIP · ${percent}%`;
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`ZIP 打包失败 · ${errorText(error)}`);
    }
    signal.throwIfAborted();
    if (split) {
      const volume = session.volumes + 1;
      view.status.textContent = `已打包 ${count} 份`;
      await view.waitForDownload(volume, signal,
        () => download(output, `runfit_第${volume}卷_${count}份.zip`));
      session.volumes = volume;
    } else {
      await download(output, `runfit_${count}份.zip`);
    }
    for (const entry of batch.entries) session.pending.delete(entry);
  }

  async function generate(failures, signal) {
    const { pending, total } = session;
    let processed = total - pending.size;
    let batch = pending.size > 1 ? new ExportBatch() : null;
    for (const entry of pending) {
      signal.throwIfAborted();
      const { job, number } = entry;
      const recordFailure = error => {
        signal.throwIfAborted();
        failures.push(`第 ${number} 份 · ${job.name} · ${errorText(error)}`);
      };
      processed++;
      view.status.textContent = `正在生成 ${processed}/${total}`;
      let blob;
      try {
        blob = await requestFit(job, signal);
      } catch (error) {
        recordFailure(error);
      }
      signal.throwIfAborted();
      view.bar.value = processed;
      if (!blob) continue;
      if (!session.inspected) {
        session.inspected = true;
        void Promise.resolve().then(() => inspect(blob, job.name)).catch(() => {});
      }
      if (!batch) {
        await download(blob, job.name);
        pending.delete(entry);
        return;
      }
      if (batch.overflows(blob)) {
        await sendBatch(batch, false, signal);
        signal.throwIfAborted();
        batch = new ExportBatch();
      }
      try {
        await batch.add(entry, blob);
      } catch (error) {
        recordFailure(error);
        continue;
      }
      if (batch.full && processed < total) {
        await sendBatch(batch, false, signal);
        signal.throwIfAborted();
        batch = new ExportBatch();
      }
    }
    if (batch?.entries.length) await sendBatch(batch, true, signal);
  }

  async function execute() {
    if (!session || active) return;
    active = new AbortController();
    const { signal } = active;
    const { total, pending } = session;
    const failures = [];
    let interruption;
    try {
      onBusy(true);
      view.start(total, total - pending.size);
      notify("");
      await generate(failures, signal);
    } catch (error) {
      if (!signal.aborted) {
        interruption = errorText(error);
        failures.push(interruption);
      }
    } finally {
      view.finish(pending.size, failures, signal.aborted);
      active = null;
      if (!pending.size) session = null;
      onBusy(false);
    }
    if (signal.aborted) {
      notify(`已取消导出，还有 ${pending.size} 份未下载`);
    } else if (pending.size) {
      const completed = total - pending.size;
      const summary = completed ? `已发起下载 ${completed} 份，${pending.size} 份失败` : `${total} 份导出失败`;
      const message = interruption || (total === 1 ? failures[0] : summary);
      notify(message.length > 72 ? `${message.slice(0, 72)}…` : message, true);
    } else {
      notify(total === 1 ? "已生成 FIT 文件并开始下载" : `已生成 ${total} 份 FIT 文件并开始下载`);
      onSuccess();
    }
  }

  function reset() {
    if (active) return;
    if (session) notify("");
    session = null;
    view.clear();
  }

  async function run(jobs) {
    if (active) return;
    if (!jobs.length) {
      reset();
      notify("没有可导出的文件", true);
      return;
    }
    const pending = new Set(jobs.map((job, index) => ({ job, number: index + 1 })));
    session = { pending, total: jobs.length, inspected: false, volumes: 0 };
    return execute();
  }

  view.cancel.onclick = () => active?.abort();
  view.retry.onclick = execute;
  return { run, reset };
}
