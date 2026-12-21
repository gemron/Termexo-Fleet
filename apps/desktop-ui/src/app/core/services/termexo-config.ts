/** Accept the two clipboard formats emitted by Termexo's AI Control panel. */
export function readTermexoConfig(raw: string): { url: string; token: string } | null {
  const text = raw.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  const invalid = '无法识别 Termexo 配置，请复制「AI 操控 (MCP)」中的 JSON 或 Codex 配置';
  let url: unknown;
  let header: unknown;
  try {
    if (text.startsWith('{')) {
      const server = JSON.parse(text)?.mcpServers?.termexo;
      url = server?.url;
      header = server?.headers?.Authorization;
    } else {
      // Parse just Termexo's exported snippet. Never evaluate arbitrary TOML.
      const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (lines.length !== 3 || lines[0] !== '[mcp_servers.termexo]') throw new Error(invalid);
      url = JSON.parse(lines[1].match(/^url\s*=\s*(".*")$/)?.[1] ?? '');
      header = JSON.parse(lines[2].match(/^http_headers\s*=\s*\{\s*Authorization\s*=\s*(".*")\s*\}$/)?.[1] ?? '');
    }
  } catch {
    throw new Error(invalid);
  }
  const token = typeof header === 'string' ? header.trim().match(/^Bearer\s+([^\s<>]+)$/i)?.[1] : '';
  if (typeof url !== 'string' || !url.trim() || !token || url.includes(token)) throw new Error(invalid);
  return { url: url.trim(), token };
}

export function loopbackAddress(raw: string): boolean {
  try {
    const host = new URL(raw).hostname;
    return host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host);
  } catch {
    return false;
  }
}

export function endpointKey(raw: string): string {
  try {
    const url = new URL(raw);
    if (loopbackAddress(raw)) url.hostname = 'localhost';
    url.hash = '';
    return url.href.replace(/\/+$/, '');
  } catch {
    return raw.trim();
  }
}
