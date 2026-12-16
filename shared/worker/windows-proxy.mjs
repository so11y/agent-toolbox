import { spawnSync } from 'node:child_process';

export function parseWindowsProxyServer(rawServer) {
  const value = String(rawServer ?? '').trim();
  if (!value) return null;
  const ensureUrl = (entry, scheme = 'http') => {
    const trimmed = String(entry ?? '').trim();
    if (!trimmed) return null;
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${scheme}://${trimmed}`;
  };
  if (value.includes('=')) {
    const map = {};
    for (const part of value.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const proto = part.slice(0, idx).trim().toLowerCase();
      const addr = part.slice(idx + 1).trim();
      if (proto && addr) map[proto] = addr;
    }
    const http = ensureUrl(map.http || map.https) || ensureUrl(map.socks, 'socks5h');
    const https = ensureUrl(map.https || map.http) || ensureUrl(map.socks, 'socks5h');
    return http || https ? { http: http || https, https: https || http } : null;
  }
  const url = ensureUrl(value);
  return url ? { http: url, https: url } : null;
}

export function discoverWindowsSystemProxy({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const enableProbe = spawnSync('reg.exe', ['query', key, '/v', 'ProxyEnable'], {
    env,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (enableProbe.status !== 0 || !enableProbe.stdout) return null;
  const enableMatch = enableProbe.stdout.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
  if (!enableMatch || Number(enableMatch[1]) !== 1) return null;

  const serverProbe = spawnSync('reg.exe', ['query', key, '/v', 'ProxyServer'], {
    env,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (serverProbe.status !== 0 || !serverProbe.stdout) return null;
  const serverMatch = serverProbe.stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
  if (!serverMatch) return null;
  return parseWindowsProxyServer(serverMatch[1]);
}

export function withWindowsSystemProxy(env = process.env, {
  enabled = true,
  platform = process.platform,
  systemProxy = undefined
} = {}) {
  if (!enabled || platform !== 'win32') return { env, proxy: null };
  const proxy = systemProxy !== undefined ? systemProxy : discoverWindowsSystemProxy({ platform, env });
  if (!proxy || (!proxy.http && !proxy.https)) return { env, proxy: null };

  const nextEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const lower = k.toLowerCase();
    if (lower === 'http_proxy' || lower === 'https_proxy' || lower === 'all_proxy') continue;
    nextEnv[k] = v;
  }
  const httpProxy = proxy.http || proxy.https;
  const httpsProxy = proxy.https || proxy.http;
  nextEnv.HTTP_PROXY = httpProxy;
  nextEnv.HTTPS_PROXY = httpsProxy;
  nextEnv.http_proxy = httpProxy;
  nextEnv.https_proxy = httpsProxy;
  return { env: nextEnv, proxy: httpsProxy };
}
