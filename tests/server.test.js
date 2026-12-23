const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

// Runs the built server over stdio, the way an MCP client does.
describe('VITE Manager server', () => {
  let tmp, project, logDir, server, nextId, pending;

  const send = (message) => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (reply) => reply.error ? reject(new Error(reply.error.message)) : resolve(reply.result));
    send({ id, method, params });
  });

  const callTool = async (name, args) => (await request('tools/call', { name, arguments: args })).content[0].text;

  const waitFor = async (check) => {
    for (let i = 0; i < 80; i++) {
      const value = await check();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Timed out');
  };

  const instanceId = () => Buffer.from(project).toString('base64').replace(/[/+=]/g, '');

  const startServer = async (cwd, env) => {
    nextId = 1;
    pending = new Map();
    server = spawn(process.execPath, [path.join(__dirname, '..', 'build', 'index.js')], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    readline.createInterface({ input: server.stdout }).on('line', (line) => {
      const reply = JSON.parse(line);
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    });
    await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    send({ method: 'notifications/initialized' });
  };

  const stopServer = async () => {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  };

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vite-manager-')));
    project = path.join(tmp, 'project');
    logDir = path.join(tmp, 'logs');
    fs.mkdirSync(project);
    fs.mkdirSync(logDir);
    // Stand-in for Vite: prints its arguments and stays up for a few seconds
    fs.writeFileSync(path.join(project, 'dev.cjs'),
      "console.log('ARGS ' + JSON.stringify(process.argv.slice(2))); setTimeout(() => {}, 5000);");
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node dev.cjs' } }));

    await startServer(tmp, { ...process.env, VITE_LOGS_DIR: logDir });
  });

  afterEach(async () => {
    const status = await callTool('get_vite_status', {});
    if (status.includes(project)) {
      await callTool('stop_vite', { projectPath: project });
      await waitFor(async () => (await callTool('get_vite_status', {})).startsWith('No VITE servers'));
    }
    await stopServer();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each(['localhost', '0.0.0.0', '::1', 'my-host.example.com'])('passes port and host %s to the dev script', async (host) => {
    await callTool('start_vite', { projectPath: project, port: 3000, host });
    const log = await waitFor(async () => {
      const text = await callTool('tail_logs', { projectPath: project });
      return text.includes('ARGS ') && text;
    });
    expect(log).toContain(`ARGS ${JSON.stringify(['--port', '3000', '--host', host])}`);
  });

  it('starts without options and serves the log by path, ID and resource', async () => {
    await callTool('start_vite', { projectPath: project });
    await waitFor(async () => (await callTool('tail_logs', { projectPath: project })).includes('ARGS []'));
    expect(await callTool('tail_logs', { projectPath: instanceId() })).toContain('ARGS []');

    const { resources } = await request('resources/list', {});
    const { contents } = await request('resources/read', { uri: resources[0].uri });
    expect(contents[0].text).toContain('ARGS []');
  });

  it('stores logs in the home folder by default, not the working directory', async () => {
    await stopServer();
    const home = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'cwd');
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.VITE_LOGS_DIR;
    await startServer(cwd, env);

    await callTool('start_vite', { projectPath: project });
    await waitFor(async () => (await callTool('tail_logs', { projectPath: project })).includes('ARGS []'));
    expect(fs.readdirSync(path.join(home, '.vite-manager', 'logs'))).toEqual([`vite-${instanceId()}.log`]);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it.each(['not a host', '-x', 'a&b', 'a;b', '$a', '%a%', 'a\nb'])('rejects invalid host %j', async (host) => {
    await expect(callTool('start_vite', { projectPath: project, host })).rejects.toThrow('Invalid host');
    expect(fs.readdirSync(logDir)).toEqual([]);
  });

  it.each([70000, 1.5, 'abc'])('rejects invalid port %j', async (port) => {
    await expect(callTool('start_vite', { projectPath: project, port })).rejects.toThrow('Invalid port');
  });

  it('only accepts instance IDs as log names', async () => {
    const other = path.join(tmp, 'other.log');
    fs.writeFileSync(other, 'keep');
    // Lets "vite-x/../../other.log" resolve on every platform
    fs.mkdirSync(path.join(logDir, 'vite-x'));
    const name = 'x/../../other';

    await expect(callTool('clear_logs', { instanceId: name })).rejects.toThrow('Invalid instance ID');
    await expect(callTool('tail_logs', { projectPath: name })).rejects.toThrow('No log file found');
    await expect(request('resources/read', { uri: `vite://logs/${name}` })).rejects.toThrow('Invalid instance ID');
    expect(fs.readFileSync(other, 'utf-8')).toBe('keep');
  });

  it('clears the log of one instance', async () => {
    const log = path.join(logDir, `vite-${instanceId()}.log`);
    fs.writeFileSync(log, 'old');
    await callTool('clear_logs', { instanceId: instanceId() });
    expect(fs.existsSync(log)).toBe(false);
  });
});
