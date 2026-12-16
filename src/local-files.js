import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";

export const limit = 16 * 1024 * 1024;

export function readText(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n);
      if (!count) break;
      n += count;
    }
    if (n !== stat.size) throw Error();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

export function read(file) {
  return JSON.parse(readText(file));
}

export function save(file, text) {
  if (Buffer.byteLength(text) > limit) throw Error();
  writeFileSync(file, text, { mode: 0o600, flag: "wx" });
}
