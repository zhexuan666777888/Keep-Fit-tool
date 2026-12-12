const MAX_FILES = 25;
const MAX_BYTES = 8 * 1024 * 1024;

export class ExportBatch {
  entries = [];
  bytes = 0;

  constructor() {
    if (typeof globalThis.JSZip !== "function") {
      throw new Error("ZIP 组件未加载，请刷新页面后重试");
    }
    this.zip = new globalThis.JSZip();
  }

  get full() {
    return this.entries.length >= MAX_FILES || this.bytes >= MAX_BYTES;
  }

  overflows(blob) {
    return this.entries.length > 0 && this.bytes + blob.size > MAX_BYTES;
  }

  async add(entry, blob) {
    const { name } = entry.job;
    if (this.zip.file(name)) throw new Error(`文件名重复 · ${name}`);
    this.zip.file(name, await blob.arrayBuffer());
    this.entries.push(entry);
    this.bytes += blob.size;
  }

  async pack(signal, progress) {
    signal.throwIfAborted();
    const stream = this.zip.generateInternalStream({
      type: "uint8array",
      compression: "DEFLATE",
      streamFiles: true
    });
    this.zip = null;
    const chunks = [];
    let percent = -1;
    let cancel;
    try {
      await new Promise((resolve, reject) => {
        cancel = () => {
          stream.pause();
          reject(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        stream.on("data", (chunk, metadata) => {
          chunks.push(chunk);
          const next = Math.floor(metadata.percent);
          if (next !== percent) {
            percent = next;
            progress(percent);
          }
        }).on("error", reject).on("end", resolve).resume();
      });
      signal.throwIfAborted();
      return new Blob(chunks, { type: "application/zip" });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}
