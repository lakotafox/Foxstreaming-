const { app, BrowserWindow, dialog, ipcMain, net: electronNet, shell } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');
const treeKill = require('tree-kill');

// Track running processes
let mainWindow = null;
let loadingWindow = null;
const processes = {};

// Ports
const PORTS = { nextjs: 3006, worker: 8787, proxy: 3001 };

// User data directory (writable)
const USER_DATA_DIR = path.join(app.getPath('userData'), 'foxstream-app');

// Persistent settings (TMDB key, proxy key). Lives outside USER_DATA_DIR so it
// survives the app files being replaced on update.
const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');

// Written only after `npm install` succeeds, so a failed or interrupted
// install is retried on the next launch instead of leaving a half-populated
// node_modules that is never repaired.
const DEPS_MARKER = '.foxstream-deps-ok';

function log(msg) {
  console.log(`[FoxStream] ${new Date().toISOString()} - ${msg}`);
}

// Get full PATH including common Node.js locations
function getEnhancedPath() {
  const home = os.homedir();
  const additionalPaths = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
        path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm'),
        path.join(home, 'AppData', 'Local', 'Volta', 'bin'),
      ]
    : [
        '/usr/local/bin',
        '/opt/homebrew/bin',
        `${home}/.volta/bin`,
        `${home}/.fnm/current/bin`,
        `${home}/.local/bin`,
        '/usr/bin',
        '/bin',
      ];

  // nvm installs every version under its own directory; add all of them
  // rather than a hardcoded handful of version numbers.
  const nvmDir = path.join(home, '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmDir)) {
    for (const version of fs.readdirSync(nvmDir).sort().reverse()) {
      additionalPaths.push(path.join(nvmDir, version, 'bin'));
    }
  }

  const currentPath = process.env.PATH || process.env.Path || '';
  return [...additionalPaths, ...currentPath.split(path.delimiter)].join(path.delimiter);
}

// Get bundled app source
function getBundledAppPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app');
  }
  return path.join(__dirname, '..');
}

// Copy directory recursively
function copyDirSync(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }

  const entries = fs.readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    // Skip node_modules, .next, .git, local wrangler state
    if (['node_modules', '.next', '.git', '.wrangler', 'dist', 'electron-app'].includes(entry.name)) {
      continue;
    }

    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// Get enhanced environment
function getEnhancedEnv(extra = {}) {
  const env = { ...process.env };
  // Windows env keys are case-insensitive but a JS object is not; drop any
  // existing spelling so the enhanced PATH is the one the child sees.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') delete env[key];
  }
  return {
    ...env,
    PATH: getEnhancedPath(),
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    ...extra
  };
}

// ---------------------------------------------------------------------------
// Config (TMDB API key, proxy key)
// ---------------------------------------------------------------------------

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

// Minimal KEY=value parser for .env files shipped next to the app (dev runs)
function readEnvFile(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match) out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    // missing file is fine
  }
  return out;
}

function findTmdbKey(config) {
  if (config.tmdbApiKey) return config.tmdbApiKey;
  if (process.env.NEXT_PUBLIC_TMDB_API_KEY) return process.env.NEXT_PUBLIC_TMDB_API_KEY;
  if (process.env.TMDB_API_KEY) return process.env.TMDB_API_KEY;

  const bundled = getBundledAppPath();
  for (const file of ['.env.local', '.env']) {
    const vars = readEnvFile(path.join(bundled, file));
    const key = vars.NEXT_PUBLIC_TMDB_API_KEY || vars.TMDB_API_KEY;
    if (key) return key;
  }
  return null;
}

// Returns { ok: true } or { ok: false, error }
async function validateTmdbKey(key) {
  try {
    // Electron's net.fetch uses Chromium's network stack, so it honours the
    // system proxy settings the way the app's browser windows do.
    const res = await electronNet.fetch(
      `https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (res.ok) return { ok: true };
    if (res.status === 401) {
      return {
        ok: false,
        error: 'TMDB rejected this key. Use the "API Key" (v3), not the long "Read Access Token".'
      };
    }
    return { ok: false, error: `TMDB returned HTTP ${res.status}. Try again.` };
  } catch (err) {
    // Offline or TMDB unreachable: accept the key rather than block startup.
    log(`Could not reach TMDB to validate key: ${err.message}`);
    return { ok: true };
  }
}

// Show a small window asking for a TMDB API key. Resolves with the key, or
// null if the window was closed without saving.
function promptForTmdbKey() {
  return new Promise((resolve) => {
    const setupWindow = new BrowserWindow({
      width: 520,
      height: 460,
      resizable: false,
      title: 'FoxStream Setup',
      backgroundColor: '#0f0f23',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        nodeIntegration: false,
        contextIsolation: true
      }
    });

    // Open the TMDB signup link in the user's browser, not a new app window
    setupWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) shell.openExternal(url);
      return { action: 'deny' };
    });

    let savedKey = null;

    const handler = async (_event, rawKey) => {
      const key = String(rawKey || '').trim();
      if (!key) return { ok: false, error: 'Please paste your TMDB API key.' };
      const result = await validateTmdbKey(key);
      if (result.ok) {
        savedKey = key;
        setImmediate(() => {
          if (!setupWindow.isDestroyed()) setupWindow.close();
        });
      }
      return result;
    };

    ipcMain.handle('foxstream:save-tmdb-key', handler);

    setupWindow.on('closed', () => {
      ipcMain.removeHandler('foxstream:save-tmdb-key');
      resolve(savedKey);
    });

    setupWindow.loadFile(path.join(__dirname, 'setup.html'));
  });
}

async function ensureConfig() {
  const config = readConfig();
  let changed = false;

  if (!config.tmdbApiKey) {
    const key = findTmdbKey(config) || await promptForTmdbKey();
    if (!key) return null;
    config.tmdbApiKey = key;
    changed = true;
  }

  // Shared secret between the local worker and the local proxy
  if (!config.proxyKey) {
    config.proxyKey = crypto.randomBytes(24).toString('hex');
    changed = true;
  }

  if (changed) writeConfig(config);
  return config;
}

// ---------------------------------------------------------------------------
// App files + dependencies
// ---------------------------------------------------------------------------

// Setup app in user directory
async function setupAppDirectory() {
  const bundledPath = getBundledAppPath();
  const versionFile = path.join(USER_DATA_DIR, '.version');
  const currentVersion = app.getVersion();

  // In dev, copy over the existing files every launch so source edits are
  // picked up, but keep node_modules so we don't reinstall each time.
  if (!app.isPackaged) {
    updateLoadingStatus('Copying app files...');
    copyDirSync(bundledPath, USER_DATA_DIR);
    return USER_DATA_DIR;
  }

  let installedVersion = null;
  try {
    installedVersion = fs.readFileSync(versionFile, 'utf8').trim();
  } catch {
    // no version file: fresh install or an interrupted copy
  }

  if (installedVersion !== currentVersion) {
    log(`Setting up FoxStream in ${USER_DATA_DIR}...`);
    updateLoadingStatus('Copying app files...');

    // Remove old version if exists
    if (fs.existsSync(USER_DATA_DIR)) {
      fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
    }

    // Copy app files
    copyDirSync(bundledPath, USER_DATA_DIR);

    // Write version file last so an interrupted copy is redone next launch
    fs.writeFileSync(versionFile, currentVersion);

    log('App files copied');
  }

  return USER_DATA_DIR;
}

// Install dependencies
async function installDependencies(dir, name) {
  const marker = path.join(dir, DEPS_MARKER);

  if (fs.existsSync(marker)) {
    log(`${name} dependencies already installed`);
    return;
  }

  log(`Installing ${name} dependencies...`);
  updateLoadingStatus(`Installing ${name} dependencies (this may take a few minutes)...`);

  await new Promise((resolve, reject) => {
    // spawn rather than exec: exec buffers output and kills npm once it
    // exceeds maxBuffer, which a large install can do.
    const proc = spawn('npm', ['install', '--legacy-peer-deps', '--no-audit', '--no-fund'], {
      cwd: dir,
      shell: true,
      env: getEnhancedEnv({
        // The app doesn't need these browsers at runtime; downloading them
        // makes the first launch much slower and more likely to fail.
        PUPPETEER_SKIP_DOWNLOAD: '1',
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const timer = setTimeout(() => {
      log(`${name} install timed out`);
      treeKill(proc.pid, 'SIGTERM');
    }, 20 * 60 * 1000);

    proc.stdout?.on('data', (d) => log(`[npm] ${d.toString().trim()}`));
    proc.stderr?.on('data', (d) => log(`[npm:err] ${d.toString().trim()}`));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`npm install for ${name} failed (exit ${code})`));
      }
    });
  });

  fs.writeFileSync(marker, new Date().toISOString());
  log(`${name} dependencies installed`);
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

// Wait for port
function waitForPort(port, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const socket = new net.Socket();
      socket.setTimeout(1000);
      socket.on('connect', () => {
        socket.destroy();
        resolve();
      });
      const retry = () => {
        socket.destroy();
        if (Date.now() - start > timeout) {
          reject(new Error(`Port ${port} timeout`));
        } else {
          setTimeout(check, 500);
        }
      };
      socket.on('error', retry);
      socket.on('timeout', retry);
      socket.connect(port, '127.0.0.1');
    };
    check();
  });
}

function isPortInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

// Start service
function startService(name, cmd, args, cwd, env = {}) {
  log(`Starting ${name}...`);
  updateLoadingStatus(`Starting ${name}...`);

  const proc = spawn(cmd, args, {
    cwd,
    env: getEnhancedEnv(env),
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  processes[name] = proc;

  proc.stdout?.on('data', (d) => log(`[${name}] ${d.toString().trim()}`));
  proc.stderr?.on('data', (d) => log(`[${name}:err] ${d.toString().trim()}`));
  proc.on('error', (e) => log(`[${name}] Error: ${e.message}`));
  proc.on('close', (code) => {
    log(`[${name}] Exited (${code})`);
    processes[name] = null;
  });

  return proc;
}

// Stop all services
function stopAll() {
  log('Stopping all services...');
  for (const [name, proc] of Object.entries(processes)) {
    if (proc?.pid) {
      log(`Stopping ${name}...`);
      try {
        treeKill(proc.pid, 'SIGTERM');
      } catch (e) {
        log(`Error stopping ${name}: ${e.message}`);
      }
    }
  }
}

// Update loading window status
function updateLoadingStatus(status) {
  if (loadingWindow && !loadingWindow.isDestroyed()) {
    loadingWindow.webContents.executeJavaScript(
      `document.querySelector('.status').textContent = ${JSON.stringify(status)};`
    ).catch(() => {});
  }
}

// Start all services
async function startAllServices(config) {
  try {
    for (const [name, port] of Object.entries(PORTS)) {
      if (await isPortInUse(port)) {
        throw new Error(
          `Port ${port} (${name}) is already in use. Close any other copy of ` +
          'FoxStream (or whatever is using that port) and try again.'
        );
      }
    }

    // Setup app in user directory
    const appDir = await setupAppDirectory();
    log(`App directory: ${appDir}`);

    // Install main dependencies
    await installDependencies(appDir, 'FoxStream');

    const localProxyUrl = `http://localhost:${PORTS.proxy}`;
    const localWorkerUrl = `http://localhost:${PORTS.worker}`;

    // Start proxy
    const proxyDir = path.join(appDir, 'rpi-proxy');
    if (fs.existsSync(proxyDir)) {
      await installDependencies(proxyDir, 'Proxy');
      startService('proxy', 'node', ['server.js'], proxyDir, {
        PORT: String(PORTS.proxy),
        API_KEY: config.proxyKey
      });
      await waitForPort(PORTS.proxy, 30000).catch((e) => log(`Proxy timeout: ${e.message}`));
    }

    // Start worker
    const workerDir = path.join(appDir, 'cloudflare-proxy');
    if (fs.existsSync(workerDir)) {
      await installDependencies(workerDir, 'Worker');

      // Point the worker at the local proxy with the same key the proxy was
      // started with. The repo's .dev.vars uses a different key, which made
      // every worker -> proxy request fail auth.
      fs.writeFileSync(path.join(workerDir, '.dev.vars'), [
        `RPI_PROXY_URL=${localProxyUrl}`,
        `RPI_PROXY_KEY=${config.proxyKey}`,
        `TMDB_API_KEY=${config.tmdbApiKey}`,
        ''
      ].join('\n'));

      startService('worker', 'npx', [
        'wrangler', 'dev', '--local', '--port', PORTS.worker.toString()
      ], workerDir, { WRANGLER_SEND_METRICS: 'false' });
      await waitForPort(PORTS.worker, 90000).catch((e) => log(`Worker timeout: ${e.message}`));
    }

    // Start Next.js, wired to the local worker/proxy
    updateLoadingStatus('Starting FoxStream...');
    startService('nextjs', 'npm', ['run', 'dev'], appDir, {
      PORT: String(PORTS.nextjs),
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_PUBLIC_TMDB_API_KEY: config.tmdbApiKey,
      TMDB_API_KEY: config.tmdbApiKey,
      NEXT_PUBLIC_CF_STREAM_PROXY_URL: `${localWorkerUrl}/stream`,
      CF_STREAM_PROXY_URL: `${localWorkerUrl}/stream`,
      NEXT_PUBLIC_CF_TV_PROXY_URL: localWorkerUrl,
      NEXT_PUBLIC_CF_PROXY_URL: localWorkerUrl,
      RPI_PROXY_URL: localProxyUrl,
      RPI_PROXY_KEY: config.proxyKey
    });
    await waitForPort(PORTS.nextjs, 120000);

    log('All services started!');
    return { ok: true };
  } catch (err) {
    log(`Startup error: ${err.message}`);
    console.error(err);
    return { ok: false, error: err.message };
  }
}

// Create loading window
function createLoadingWindow() {
  loadingWindow = new BrowserWindow({
    width: 500,
    height: 400,
    frame: false,
    transparent: false,
    backgroundColor: '#0f0f23',
    resizable: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  loadingWindow.loadFile(path.join(__dirname, 'loading.html'));
  loadingWindow.show();
}

// Create main window
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    title: 'FoxStream',
    backgroundColor: '#0f0f23',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    },
    titleBarStyle: 'hiddenInset',
    show: false
  });

  mainWindow.loadURL(`http://localhost:${PORTS.nextjs}`);

  mainWindow.once('ready-to-show', () => {
    if (loadingWindow && !loadingWindow.isDestroyed()) {
      loadingWindow.close();
    }
    mainWindow.show();
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

let starting = true;

// App ready
app.whenReady().then(async () => {
  log('Starting FoxStream...');
  log(`PATH: ${getEnhancedPath()}`);

  const config = await ensureConfig();
  if (!config) {
    log('No TMDB API key provided, quitting');
    app.quit();
    return;
  }

  createLoadingWindow();
  starting = false;

  const result = await startAllServices(config);

  if (result.ok) {
    createMainWindow();
  } else {
    dialog.showErrorBox('FoxStream Error',
      `Failed to start services:\n${result.error}\n\n` +
      'Make sure you have Node.js 18 or newer installed:\n' +
      'https://nodejs.org/\n\n' +
      `App data: ${app.getPath('userData')}`
    );
    app.quit();
  }
});

app.on('window-all-closed', () => {
  // The setup window closing before the loading window opens is not a quit.
  if (starting) return;
  stopAll();
  app.quit();
});

app.on('before-quit', () => {
  stopAll();
});

process.on('uncaughtException', (err) => {
  log(`Uncaught exception: ${err.message}`);
  console.error(err);
});
