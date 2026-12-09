'use strict';
// IPv6 体检：一眼看出「路由器开关开了」和「真的通了」的区别
// 用法：node tools/v6-status.js        （或双击根目录的 检查IPv6.bat）
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = process.env.PORT || 7788;

function globalV6() {
  const out = [];
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      const ip = String(a.address || '').split('%')[0];
      if (!/^[23][0-9a-f]{3}:/i.test(ip)) continue;
      if (/^f[cd]/i.test(ip)) continue;
      out.push({ iface, ip });
    }
  }
  return out;
}

function httpGet6() {
  // 只走 IPv6 发一个请求，能通说明家宽 IPv6 出口真的活了
  const https = require('https');
  return new Promise((resolve) => {
    const req = https.get(
      { host: 'ipv6.ip.sb', path: '/ip', family: 6, timeout: 6000, headers: { 'User-Agent': 'curl/8' } },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ ok: res.statusCode === 200, ip: b.trim().slice(0, 60) }));
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, err: '超时' }); });
    req.on('error', (e) => resolve({ ok: false, err: e.code || e.message }));
  });
}

(async () => {
  const list = globalV6();
  console.log('');
  console.log('=== IPv6 体检 ===');
  console.log('本机网卡公网 IPv6：' + (list.length ? '' : '（无）'));
  list.forEach((x) => console.log('  ' + x.ip + '   [' + x.iface + ']'));

  const probe = await httpGet6();
  console.log('IPv6 出网测试：' + (probe.ok ? '通，出口 ' + probe.ip : '不通（' + (probe.err || '失败') + '）'));

  if (!list.length || !probe.ok) {
    console.log('');
    console.log('结论：IPv6 还没通。路由器里那个开关只是「允许使用」，WAN 侧还没拿到运营商前缀。');
    console.log('按顺序查：');
    console.log('  1) 路由器 → 网络设置 → 因特网：上网方式是「宽带拨号 PPPoE」还是「自动获取 IP」？');
    console.log('  2) 若是 PPPoE：IPv6 页把「地址类型」改成 PPPoE / 宽带拨号（光猫桥接时必须这样），保存后等 1~2 分钟');
    console.log('  3) 若是自动获取 IP：光猫在拨号，要用网线直连光猫 LAN 口登录，开 IPv6 并把前缀获取设为 DHCPv6-PD');
    console.log('  4) 还是不行：打 10010 说「家庭宽带 IPv6 不通，没有下发前缀（DHCPv6-PD）」，让客服查账号侧');
    console.log('');
    return;
  }

  console.log('');
  console.log('结论：IPv6 通了。顺手把地址写进 Cloudflare（v6.<你的域名>）：');
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'cf-ddns.js')], { encoding: 'utf8', timeout: 30000 });
    process.stdout.write(out);
  } catch (e) {
    console.log('  DDNS 执行失败：' + (e.stdout || e.message));
  }
  const url = 'http://[' + list[0].ip + ']:' + PORT;
  console.log('');
  console.log('本机直连地址（手机开流量试）：' + url);
  console.log('注意：移动/联通封 80、443 入站，7788 这种高位端口能通；正式对外要在路由器上做端口映射。');
  console.log('');
})();
