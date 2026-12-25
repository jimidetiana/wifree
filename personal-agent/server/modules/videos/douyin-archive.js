// 只解析官方包需要的普通文件和目录。所有路径先过白名单，再由 WiFree 创建新文件。
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { crc32, gunzip, inflateRaw } from 'node:zlib';
import { InputError } from '@wifree/shared/validation.js';

const unzipGzip = promisify(gunzip);
const unzipDeflate = promisify(inflateRaw);
const maxExpanded = 128 * 1024 * 1024;
const maxEntries = 512;
const block = 512;

function check(ok) {
  if (!ok) throw new InputError('安装包格式错误，或包含链接、重复路径、白名单外的文件。');
}

function tarString(bytes) {
  const end = bytes.indexOf(0);
  if (end === -1) return bytes.toString('latin1');
  check(bytes.subarray(end).every((byte) => byte === 0));
  return bytes.toString('latin1', 0, end);
}

function octal(bytes) {
  const text = bytes.toString('latin1').replace(/[\0 ]+$/, '').trimStart();
  check(/^[0-7]+$/.test(text));
  return Number.parseInt(text, 8);
}

async function readTar(bytes) {
  const tar = await unzipGzip(bytes, { maxOutputLength: maxExpanded });
  const entries = [];
  let offset = 0;
  while (offset + block <= tar.length) {
    const header = tar.subarray(offset, offset + block);
    if (header.every((byte) => byte === 0)) {
      check(tar.length % block === 0 && tar.length >= offset + 2 * block
        && tar.subarray(offset).every((byte) => byte === 0));
      return entries;
    }
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0);
    check(sum === octal(header.subarray(148, 156)) && entries.length < maxEntries);
    // 拒绝链接、设备、PAX/GNU 长文件名或其它可改写下一条路径的扩展头。
    const directory = header[156] === 53;
    check((directory || header[156] === 0 || header[156] === 48) && !tarString(header.subarray(157, 257)));
    const prefix = tarString(header.subarray(345, 500));
    const name = (prefix ? prefix + '/' : '') + tarString(header.subarray(0, 100));
    const size = octal(header.subarray(124, 136));
    offset += block;
    check((!directory || !size) && offset + size <= tar.length);
    entries.push({ name, directory, data: tar.subarray(offset, offset + size) });
    offset += Math.ceil(size / block) * block;
  }
  check(false);
}

// Windows 官方包使用 ZIP。限定单卷、无注释、非 ZIP64，按中央目录逐一核对本地头，
// 仅接受 stored/deflate，忽略归档权限，拒绝链接、加密、额外记录和重叠内容。
async function readZip(bytes) {
  const end = bytes.length - 22;
  check(end >= 0 && bytes.readUInt32LE(end) === 0x06054b50 && bytes.readUInt32LE(end + 4) === 0
    && bytes.readUInt16LE(end + 20) === 0);
  const count = bytes.readUInt16LE(end + 10);
  const central = bytes.readUInt32LE(end + 16);
  check(count <= maxEntries && count === bytes.readUInt16LE(end + 8)
    && central + bytes.readUInt32LE(end + 12) === end);
  const entries = [];
  let offset = central;
  let local = 0;
  let total = 0;
  for (let i = 0; i < count; i++) {
    check(offset + 46 <= end && bytes.readUInt32LE(offset) === 0x02014b50
      && bytes.readUInt32LE(offset + 42) === local && bytes.readUInt16LE(offset + 34) === 0);
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const crc = bytes.readUInt32LE(offset + 16);
    const packed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const length = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('latin1', offset + 46, offset + 46 + length);
    const directory = name.endsWith('/');
    const type = bytes.readUInt16LE(offset + 40) & 0xf000;
    total += size;
    check((flags & ~0x080e) === 0 && (method === 0 || method === 8) && total <= maxExpanded
      && (!type || type === (directory ? 0x4000 : 0x8000)) && (!directory || !size)
      && !(bytes.readUInt16LE(offset + 38) & 0x400)); // Windows reparse point
    check(local + 30 <= central && bytes.readUInt32LE(local) === 0x04034b50
      && bytes.readUInt16LE(local + 6) === flags && bytes.readUInt16LE(local + 8) === method
      && bytes.readUInt16LE(local + 26) === length && bytes.toString('latin1', local + 30, local + 30 + length) === name);
    const start = local + 30 + length + bytes.readUInt16LE(local + 28);
    let sizes = local + 14;
    local = start + packed;
    if (flags & 8) {
      sizes = local + (bytes.readUInt32LE(local) === 0x08074b50 ? 4 : 0);
      local = sizes + 12;
    }
    check(local <= central && bytes.readUInt32LE(sizes) === crc && bytes.readUInt32LE(sizes + 4) === packed
      && bytes.readUInt32LE(sizes + 8) === size);
    const input = bytes.subarray(start, start + packed);
    const data = method === 0 ? input : await unzipDeflate(input, { maxOutputLength: size || 1 });
    check(data.length === size && crc32(data) === crc);
    entries.push({ name, directory, data });
    offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  check(offset === end && local === central);
  return entries;
}

// 官方技能包在 skills/douyin-open-cli/ 下，保留其 Markdown 文档及 references（含子目录，
// 如 references/video/read.md）；每段路径名都过白名单字符集，防穿越与奇怪文件名。
const skillRoot = 'skills/douyin-open-cli';
const segment = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
function isSkillDir(name) {
  if (name === 'skills' || name === skillRoot) return true;
  if (!name.startsWith(skillRoot + '/references')) return false;
  const rest = name.slice((skillRoot + '/references').length);
  return rest === '' || (rest.startsWith('/') && rest.slice(1).split('/').every((part) => segment.test(part) && !part.includes('..')));
}
const markdown = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.md$/;
const reservedDevice = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i;

export async function extractDouyinArchive(bytes, staged, { binary, format }) {
  let entries;
  try {
    entries = await (format === 'zip' ? readZip(bytes) : readTar(bytes));
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('安装包解压失败，文件损坏或解压后超过大小限制。');
  }
  const seen = new Set();
  const files = [];
  for (const entry of entries) {
    const path = entry.name.replace(/^\.\//, '');
    const name = entry.directory ? path.replace(/\/$/, '') : path;
    const key = name.toLowerCase();
    check(!seen.has(key));
    seen.add(key);
    if (entry.directory) {
      check(entry.name === './' || isSkillDir(name));
      continue;
    }
    if (name === binary) {
      check(entry.data.length > 0);
      files.push([join('bin', binary), entry.data]);
    } else {
      const slash = name.lastIndexOf('/');
      const file = name.slice(slash + 1);
      check(slash > 0 && isSkillDir(name.slice(0, slash)) && markdown.test(file) && !reservedDevice.test(file));
      files.push([name, entry.data]);
    }
  }
  check(seen.has(binary));
  for (const [name, data] of files) {
    const path = join(staged, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, data, { flag: 'wx', mode: 0o600 });
  }
}
