import { describe, expect, it } from 'vitest';
import { endpointKey, loopbackAddress, readTermexoConfig } from './termexo-config';

describe('Termexo clipboard formats', () => {
  const url = 'http://127.0.0.1:7421/mcp';
  const token = 'fixture-local-only';
  const headers = { Authorization: 'Bearer ' + token };
  it('imports the JSON and Codex snippets without treating a plain token as config', () => {
    const json = JSON.stringify({ mcpServers: { termexo: { type: 'http', url, headers } } });
    const toml = '[mcp_servers.termexo]\r\nurl = "' + url + '"\r\nhttp_headers = { Authorization = "Bearer ' + token + '" }\r\n';
    expect(readTermexoConfig(json)).toEqual({ url, token });
    expect(readTermexoConfig(toml)).toEqual({ url, token });
    expect(readTermexoConfig(token)).toBeNull();
  });

  it('rejects other servers, placeholders and malformed input without echoing secrets', () => {
    const other = JSON.stringify({ mcpServers: { another: { url, headers } } });
    expect(() => readTermexoConfig(other)).toThrow('无法识别');
    expect(() => readTermexoConfig('{"secret":"' + token)).toThrow(/^无法识别 Termexo 配置/);
    expect(() => readTermexoConfig(JSON.stringify({
      mcpServers: { termexo: { url, headers: { Authorization: 'Bearer <TOKEN>' } } },
    }))).toThrow('无法识别');
  });

  it('recognizes duplicate loopback endpoints with different names, but keeps ports distinct', () => {
    expect(loopbackAddress(url)).toBe(true);
    expect(loopbackAddress('http://127.test.example:7421/mcp')).toBe(false);
    expect(endpointKey(url)).toBe(endpointKey('http://localhost:7421/mcp/'));
    expect(endpointKey(url)).not.toBe(endpointKey('http://localhost:7422/mcp'));
  });
});
