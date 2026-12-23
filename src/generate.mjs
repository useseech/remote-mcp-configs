import { EXAMPLE_NAME, EXAMPLE_TOKEN_ENV, EXAMPLE_URL, getClient } from './clients.mjs';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('Server name must be a non-empty string.');
  }
  if (name !== name.trim()) {
    throw new TypeError('Server name must not have leading or trailing whitespace.');
  }
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new TypeError('Server name must not contain control characters.');
  }
  if (name.length > 64) {
    throw new TypeError('Server name must be 64 characters or fewer.');
  }
  return name;
}

function validateUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new TypeError('URL must be a non-empty string.');
  }
  if (url !== url.trim()) {
    throw new TypeError('URL must not have leading or trailing whitespace.');
  }
  if (/[\u0000-\u001f\u007f]/.test(url)) {
    throw new TypeError('URL must not contain control characters.');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError('URL is not a valid absolute URL.');
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('URL must not contain a username or password.');
  }
  if (parsed.protocol !== 'https:') {
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
    if (!(parsed.protocol === 'http:' && local)) {
      throw new TypeError('Remote MCP URL must use https:// (http:// is allowed only for localhost).');
    }
  }
  return url;
}

function validateTokenEnv(tokenEnv) {
  if (typeof tokenEnv !== 'string' || !ENV_NAME_RE.test(tokenEnv)) {
    throw new TypeError('Token environment variable name must match /^[A-Za-z_][A-Za-z0-9_]*$/.');
  }
  return tokenEnv;
}

function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function inputIdFor(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'server';
  return `${slug}-token`;
}

export function generateConfig({ client, name = EXAMPLE_NAME, url = EXAMPLE_URL, tokenEnv = EXAMPLE_TOKEN_ENV }) {
  const meta = getClient(client);
  const serverName = validateName(name);
  const endpoint = validateUrl(url);
  const envName = validateTokenEnv(tokenEnv);

  if (client === 'cursor') {
    return `${JSON.stringify({
      mcpServers: {
        [serverName]: {
          url: endpoint,
          headers: { Authorization: `Bearer \${env:${envName}}` },
        },
      },
    }, null, 2)}\n`;
  }

  if (client === 'claude-code') {
    return `${JSON.stringify({
      mcpServers: {
        [serverName]: {
          type: 'http',
          url: endpoint,
          headers: { Authorization: `Bearer \${${envName}}` },
        },
      },
    }, null, 2)}\n`;
  }

  if (client === 'codex') {
    return [
      `[mcp_servers.${tomlKey(serverName)}]`,
      `url = ${JSON.stringify(endpoint)}`,
      `bearer_token_env_var = ${JSON.stringify(envName)}`,
      '',
    ].join('\n');
  }

  if (client === 'vscode') {
    const inputId = inputIdFor(serverName);
    return `${JSON.stringify({
      inputs: [
        {
          type: 'promptString',
          id: inputId,
          description: `${serverName} MCP token`,
          password: true,
        },
      ],
      servers: {
        [serverName]: {
          type: 'http',
          url: endpoint,
          headers: { Authorization: `Bearer \${input:${inputId}}` },
        },
      },
    }, null, 2)}\n`;
  }

  if (client === 'windsurf') {
    return `${JSON.stringify({
      mcpServers: {
        [serverName]: {
          serverUrl: endpoint,
          headers: { Authorization: `Bearer \${env:${envName}}` },
        },
      },
    }, null, 2)}\n`;
  }

  if (client === 'cline') {
    return `${JSON.stringify({
      mcpServers: {
        [serverName]: {
          type: 'streamableHttp',
          url: endpoint,
          headers: { Authorization: `Bearer <YOUR_${envName}>` },
          disabled: false,
          autoApprove: [],
        },
      },
    }, null, 2)}\n`;
  }

  if (client === 'opencode') {
    return `${JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        servers: {
          [serverName]: {
            type: 'remote',
            url: endpoint,
            oauth: false,
            headers: { Authorization: `Bearer {env:${envName}}` },
          },
        },
      },
    }, null, 2)}\n`;
  }

  if (client === 'gemini') {
    return `${JSON.stringify({
      mcpServers: {
        [serverName]: {
          httpUrl: endpoint,
          headers: { Authorization: `Bearer \${${envName}}` },
        },
      },
    }, null, 2)}\n`;
  }

  throw new Error(`No generator implemented for client "${meta.id}"`);
}

export function exampleOptions(clientId) {
  return {
    client: clientId,
    name: EXAMPLE_NAME,
    url: EXAMPLE_URL,
    tokenEnv: EXAMPLE_TOKEN_ENV,
  };
}
