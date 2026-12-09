// 生成 .lnk 快捷方式（纯二进制，不依赖 COM/WScript.Shell）
// 用法：node make-shortcut.js "<输出.lnk>" 
const fs = require('fs');
const path = require('path');

function strData(s) {
  if (!s) return Buffer.alloc(0);
  const body = Buffer.from(s, 'utf16le');
  const cnt = Buffer.alloc(2);
  cnt.writeUInt16LE(s.length, 0);
  return Buffer.concat([cnt, body]);
}

function buildLnk({ target, args, workdir, icon, desc }) {
  // ---- LinkInfo ----
  const volumeId = Buffer.alloc(17);
  volumeId.writeUInt32LE(17, 0);   // VolumeIDSize
  volumeId.writeUInt32LE(3, 4);    // DriveType = DRIVE_FIXED
  volumeId.writeUInt32LE(0, 8);    // DriveSerialNumber
  volumeId.writeUInt32LE(16, 12);  // VolumeLabelOffset -> 空标签
  volumeId[16] = 0;

  const basePath = Buffer.from(target, 'latin1'); // 目标必须是 ASCII 路径
  const basePathZ = Buffer.concat([basePath, Buffer.from([0])]);
  const suffix = Buffer.from([0]);

  const headerSize = 0x1C; // 经典 LinkInfo 头（LocalBasePath 为 ANSI）
  const volOff = headerSize;
  const lbpOff = volOff + volumeId.length;
  const suffixOff = lbpOff + basePathZ.length;
  const total = suffixOff + suffix.length;

  const li = Buffer.alloc(headerSize);
  li.writeUInt32LE(total, 0);
  li.writeUInt32LE(headerSize, 4);
  li.writeUInt32LE(0x1, 8);        // VolumeIDAndLocalBasePath
  li.writeUInt32LE(volOff, 12);
  li.writeUInt32LE(lbpOff, 16);
  li.writeUInt32LE(0, 20);         // CommonNetworkRelativeLink
  li.writeUInt32LE(suffixOff, 24);

  const linkInfo = Buffer.concat([li, volumeId, basePathZ, suffix]);

  // ---- StringData ----
  const strings = Buffer.concat([
    strData(desc || ''),
    strData(workdir || ''),
    strData(args || ''),
    strData(icon || ''),
  ]);

  // ---- Header ----
  const flags = 0x00000002 | 0x00000004 | 0x00000010 | 0x00000020 | 0x00000040 | 0x00000080;
  const h = Buffer.alloc(76);
  h.writeUInt32LE(0x4c, 0);
  // LinkCLSID 00021401-0000-0000-C000-000000000046
  Buffer.from('0114020000000000c000000000000046', 'hex').copy(h, 4);
  h.writeUInt32LE(flags, 20);
  h.writeUInt32LE(0x20, 24);   // FileAttributes = ARCHIVE
  h.writeUInt32LE(1, 60);      // ShowCommand = SW_SHOWNORMAL
  return Buffer.concat([h, linkInfo, strings]);
}

module.exports = { buildLnk };

if (require.main === module) {
  const outArg = process.argv[2];
  if (!outArg) { console.error('缺少输出路径'); process.exit(1); }
  const dir = process.env.APP_DIR || path.resolve(__dirname, '..');
  const lnk = buildLnk({
    target: process.env.LNK_TARGET || 'C:\\Windows\\System32\\wscript.exe',
    args: process.env.LNK_ARGS || `//B "${path.join(dir, 'tools', 'start-and-open.vbs')}"`,
    workdir: process.env.LNK_WD || dir,
    icon: process.env.LNK_ICON || path.join(dir, 'icon.ico'),
    desc: process.env.LNK_DESC || '115 影视库助手',
  });
  fs.writeFileSync(outArg, lnk);
  console.log('已写入', outArg, lnk.length, 'bytes');
}
