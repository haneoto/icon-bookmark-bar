/**
 * 打包成可发布的 zip（用于 GitHub Releases）。
 *
 * 用法：node build.mjs
 *
 * 只打包运行扩展必需的文件。README / LICENSE / CHANGELOG 是仓库文档，
 * 放进 zip 只会让用户多看到几个无关文件；私钥、临时文件、备份一律排除。
 * 明确列出打包路径而不是「全目录递归」，避免以后新增的临时文件被顺手打进去。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const version = manifest.version;

const INCLUDE = ['manifest.json', 'background.js', 'content', 'popup', 'icons'];
const SKIP_EXT = new Set(['.pem', '.key', '.zip', '.log']);

/** 递归收集要打包的文件，返回 [{ abs, rel }]。 */
function collect(relPath, out) {
  const abs = path.join(root, relPath);
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(abs)) collect(path.join(relPath, entry), out);
    return out;
  }
  if (SKIP_EXT.has(path.extname(abs).toLowerCase())) return out;
  if (path.basename(abs) === '.DS_Store') return out;
  out.push({ abs, rel: relPath.split(path.sep).join('/') });
  return out;
}

const files = [];
for (const entry of INCLUDE) {
  if (fs.existsSync(path.join(root, entry))) collect(entry, files);
}

/* ---- 最小 ZIP 写入器（deflate，无外部依赖） ---- */
function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

const chunks = [];
const central = [];
let offset = 0;

for (const file of files) {
  const data = fs.readFileSync(file.abs);
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const useDeflate = deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const crc = crc32(data);
  const nameBuf = Buffer.from(file.rel, 'utf8');

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);          // 解压所需版本
  local.writeUInt16LE(0x0800, 6);      // UTF-8 文件名标志
  local.writeUInt16LE(useDeflate ? 8 : 0, 8);
  local.writeUInt16LE(0, 10);          // 修改时间
  local.writeUInt16LE(0, 12);          // 修改日期
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  chunks.push(local, nameBuf, body);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(useDeflate ? 8 : 0, 10);
  cd.writeUInt16LE(0, 12);
  cd.writeUInt16LE(0, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(body.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(offset, 42);
  central.push(cd, nameBuf);

  offset += local.length + nameBuf.length + body.length;
}

const centralBuf = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, `icon-bookmark-bar-v${version}.zip`);
fs.writeFileSync(outPath, Buffer.concat([...chunks, centralBuf, end]));

const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
console.log(`打包完成：${outPath}`);
console.log(`版本：${version}　大小：${kb} KB　文件数：${files.length}`);
for (const f of files) console.log('  ' + f.rel);