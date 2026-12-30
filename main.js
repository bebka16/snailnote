const { app, BrowserWindow, ipcMain, Menu, shell, dialog, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,AutofillServerCommunication,Translate,OptimizationHints');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

let mainWindow = null;
let localServer = null;
let localServerRoot = null;
let localServerPort = 0;
let pendingOpenFiles = [];
let rendererReadyForFiles = false;

function extractFilePathsFromArgs(argv, cwd) {
  const startIndex = app.isPackaged ? 1 : 2;
  const results = [];
  if (!Array.isArray(argv)) return results;
  for (let i = startIndex; i < argv.length; i++) {
    const raw = String(argv[i] || '').trim();
    if (!raw || raw.startsWith('-')) continue;
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(cwd || process.cwd(), raw);
    try {
      if (fs.statSync(resolved).isFile()) {
        results.push(resolved);
      }
    } catch (e) {}
  }
  return results;
}

function enqueueOrOpenFile(filePath) {
  if (!filePath) return;
  const resolved = path.resolve(filePath);
  const payload = { filePath: resolved, name: path.basename(resolved) };
  if (mainWindow && !mainWindow.isDestroyed() && rendererReadyForFiles) {
    mainWindow.webContents.send('open-file-from-os', payload);
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  } else {
    pendingOpenFiles.push(payload);
  }
}

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf'
};

function stopLocalServer() {
  return new Promise(resolve => {
    if (!localServer) {
      localServerRoot = null;
      localServerPort = 0;
      resolve(true);
      return;
    }
    const srv = localServer;
    localServer = null;
    localServerRoot = null;
    localServerPort = 0;
    try {
      srv.close(() => resolve(true));
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    } catch (e) {
      resolve(true);
    }
  });
}

function handleLocalRequest(req, res) {
  if (!localServerRoot) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  let reqUrl = '/';
  try {
    reqUrl = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]);
  } catch (e) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const safeRel = reqUrl.replace(/^\/+/, '');
  let targetPath = path.resolve(localServerRoot, safeRel);
  const rootPrefix = process.platform === 'win32'
    ? localServerRoot.toLowerCase() + path.sep
    : localServerRoot + path.sep;
  const targetCmp = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const rootCmp = process.platform === 'win32' ? localServerRoot.toLowerCase() : localServerRoot;
  if (targetCmp !== rootCmp && !targetCmp.startsWith(rootPrefix)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.stat(targetPath, (err, stat) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    if (stat.isDirectory()) {
      const indexPath = path.join(targetPath, 'index.html');
      fs.stat(indexPath, (idxErr, idxStat) => {
        if (!idxErr && idxStat.isFile()) {
          streamLocalFile(indexPath, res);
        } else {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Directory listing disabled');
        }
      });
      return;
    }
    streamLocalFile(targetPath, res);
  });
}

function streamLocalFile(filePath, res) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store'
  });
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end('Read Error');
  });
  stream.pipe(res);
}

async function startLocalServer(dirPath) {
  if (!dirPath) return { ok: false, error: 'Missing directory' };
  const resolved = path.resolve(dirPath);
  if (localServer && localServerRoot && normalizeKey(localServerRoot) === normalizeKey(resolved)) {
    return { ok: true, url: `http://127.0.0.1:${localServerPort}/`, port: localServerPort, root: localServerRoot };
  }
  await stopLocalServer();
  try {
    const stat = await fs.promises.stat(resolved);
    if (!stat.isDirectory()) return { ok: false, error: 'Not a directory' };
  } catch (e) {
    return { ok: false, error: 'Directory not found' };
  }
  return new Promise(resolve => {
    const server = http.createServer(handleLocalRequest);
    server.on('error', err => {
      resolve({ ok: false, error: err ? err.message : 'Server error' });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      localServer = server;
      localServerRoot = resolved;
      localServerPort = addr.port;
      resolve({ ok: true, url: `http://127.0.0.1:${localServerPort}/`, port: localServerPort, root: localServerRoot });
    });
  });
}

const watchedFiles = new Map();
const dirWatchers = new Map();

function normalizeKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getDirKey(dirPath) {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cleanupAllWatchers() {
  for (const entry of watchedFiles.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  watchedFiles.clear();
  for (const dirEntry of dirWatchers.values()) {
    try {
      dirEntry.watcher.close();
    } catch (e) {}
  }
  dirWatchers.clear();
}

function unwatchFile(filePath) {
  if (!filePath) return;
  const key = normalizeKey(filePath);
  const entry = watchedFiles.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  watchedFiles.delete(key);

  const dirKey = entry.dirKey;
  const dirEntry = dirWatchers.get(dirKey);
  if (dirEntry) {
    dirEntry.files.delete(key);
    if (dirEntry.files.size === 0) {
      try {
        dirEntry.watcher.close();
      } catch (e) {}
      dirWatchers.delete(dirKey);
    }
  }
}

function scheduleFileCheck(key) {
  const entry = watchedFiles.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    checkFileChange(key);
  }, 180);
}

async function checkFileChange(key) {
  const entry = watchedFiles.get(key);
  if (!entry || !mainWindow || mainWindow.isDestroyed()) return;
  if (Date.now() < entry.ignoringUntil) return;

  try {
    const stat = await fs.promises.stat(entry.filePath);
    if (Date.now() < entry.ignoringUntil) return;
    if (Math.abs(stat.mtimeMs - entry.lastKnownMtimeMs) > 1 || stat.size !== entry.lastKnownSize) {
      entry.lastKnownMtimeMs = stat.mtimeMs;
      entry.lastKnownSize = stat.size;
      mainWindow.webContents.send('file-changed-externally', {
        filePath: entry.filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        deleted: false
      });
    }
  } catch (err) {
    if (err && err.code === 'ENOENT' && !entry.deletedNotified) {
      entry.deletedNotified = true;
      mainWindow.webContents.send('file-changed-externally', {
        filePath: entry.filePath,
        mtimeMs: 0,
        size: 0,
        deleted: true
      });
    }
  }
}

function checkAllWatchedFiles() {
  for (const key of watchedFiles.keys()) {
    checkFileChange(key);
  }
}

async function watchFile(filePath, knownMtimeMs, knownSize) {
  if (!filePath || !path.isAbsolute(filePath)) return false;
  const resolved = path.resolve(filePath);
  const key = normalizeKey(resolved);
  const dirPath = path.dirname(resolved);
  const dirKey = getDirKey(dirPath);
  const baseName = process.platform === 'win32' ? path.basename(resolved).toLowerCase() : path.basename(resolved);

  let mtimeMs = knownMtimeMs;
  let size = knownSize;
  if (typeof mtimeMs !== 'number' || typeof size !== 'number') {
    try {
      const stat = await fs.promises.stat(resolved);
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch (e) {
      return false;
    }
  }

  const existing = watchedFiles.get(key);
  if (existing) {
    existing.mtimeMs = mtimeMs;
    existing.size = size;
    existing.lastKnownMtimeMs = mtimeMs;
    existing.lastKnownSize = size;
    existing.deletedNotified = false;
    return true;
  }

  watchedFiles.set(key, {
    filePath: resolved,
    dirKey,
    baseName,
    mtimeMs,
    size,
    lastKnownMtimeMs: mtimeMs,
    lastKnownSize: size,
    ignoringUntil: 0,
    deletedNotified: false,
    timer: null
  });

  let dirEntry = dirWatchers.get(dirKey);
  if (!dirEntry) {
    try {
      const watcher = fs.watch(dirPath, { persistent: false }, (eventType, filename) => {
        if (!filename) {
          const current = dirWatchers.get(dirKey);
          if (current) {
            for (const fk of current.files) scheduleFileCheck(fk);
          }
          return;
        }
        const normalizedName = process.platform === 'win32' ? String(filename).toLowerCase() : String(filename);
        const current = dirWatchers.get(dirKey);
        if (!current) return;
        for (const fk of current.files) {
          const fe = watchedFiles.get(fk);
          if (fe && fe.baseName === normalizedName) {
            scheduleFileCheck(fk);
          }
        }
      });
      watcher.on('error', () => {});
      dirEntry = { watcher, files: new Set() };
      dirWatchers.set(dirKey, dirEntry);
    } catch (e) {
      watchedFiles.delete(key);
      return false;
    }
  }

  dirEntry.files.add(key);
  return true;
}

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf8');
    const data = JSON.parse(raw);
    return {
      width: Number.isFinite(data.width) && data.width >= 800 ? data.width : 960,
      height: Number.isFinite(data.height) && data.height >= 600 ? data.height : 640,
      x: Number.isFinite(data.x) ? data.x : undefined,
      y: Number.isFinite(data.y) ? data.y : undefined,
      maximized: Boolean(data.maximized)
    };
  } catch (e) {
    return { width: 960, height: 640, maximized: false };
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    fs.writeFileSync(
      getWindowStatePath(),
      JSON.stringify({
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
        maximized
      }),
      'utf8'
    );
  } catch (e) {}
}

function createWindow() {
  const winState = loadWindowState();
  mainWindow = new BrowserWindow({
    width: winState.width,
    height: winState.height,
    x: winState.x,
    y: winState.y,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      preload: path.join(__dirname, 'preload.js'),
      spellcheck: false,
      backgroundThrottling: true,
      enableWebSQL: false,
      webviewTag: true
    },
    frame: false,
    icon: path.join(__dirname, 'snail.png'),
    backgroundColor: '#1e1e1e'
  });

  if (winState.maximized) mainWindow.maximize();

  mainWindow.loadFile('snail/index.html');

  let stateTimer = null;
  const scheduleWindowStateSave = () => {
    if (stateTimer) clearTimeout(stateTimer);
    stateTimer = setTimeout(() => {
      stateTimer = null;
      saveWindowState(mainWindow);
    }, 300);
  };
  mainWindow.on('resize', scheduleWindowStateSave);
  mainWindow.on('move', scheduleWindowStateSave);
  mainWindow.on('maximize', scheduleWindowStateSave);
  mainWindow.on('unmaximize', scheduleWindowStateSave);
  mainWindow.on('close', () => saveWindowState(mainWindow));

  mainWindow.on('focus', () => {
    checkAllWatchedFiles();
  });

  mainWindow.on('closed', () => {
    cleanupAllWatchers();
    stopLocalServer();
    rendererReadyForFiles = false;
    mainWindow = null;
  });

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.send('app-ready');
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  const menu = Menu.buildFromTemplate([
    {
      label: ' ',
      submenu: [
        {
          label: ' ',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('menu-new-file');
            }
          }
        }
      ]
    }
  ]);
  Menu.setApplicationMenu(menu);
}

ipcMain.on('minimize-window', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('maximize-window', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.on('close-window', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle('clipboard-read', () => {
  return clipboard.readText();
});

ipcMain.handle('clipboard-write', (event, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});

ipcMain.handle('open-file-dialog', async (event, options) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [{ name: 'All Files', extensions: ['*'] }],
    ...options
  });
  if (!result.canceled && result.filePaths.length > 0) {
    const filePath = result.filePaths[0];
    try {
      const [content, stat] = await Promise.all([
        fs.promises.readFile(filePath, 'utf8'),
        fs.promises.stat(filePath)
      ]);
      return {
        filePath,
        content,
        name: path.basename(filePath),
        mtimeMs: stat.mtimeMs,
        size: stat.size
      };
    } catch (e) {
      return { filePath, content: null, name: path.basename(filePath), isBinary: true };
    }
  }
  return null;
});

ipcMain.handle('open-directory-dialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.handle('save-file-dialog', async (event, defaultName) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: defaultName || 'untitled.txt',
    filters: [{ name: 'All Files', extensions: ['*'] }]
  });
  if (!result.canceled && result.filePath) {
    return result.filePath;
  }
  return null;
});

ipcMain.handle('save-file', async (event, filePath, content) => {
  const key = normalizeKey(filePath);
  const entry = watchedFiles.get(key);
  if (entry) {
    entry.ignoringUntil = Date.now() + 1200;
  }
  try {
    await fs.promises.writeFile(filePath, content, 'utf8');
    const stat = await fs.promises.stat(filePath);
    if (entry) {
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      entry.lastKnownMtimeMs = stat.mtimeMs;
      entry.lastKnownSize = stat.size;
      entry.deletedNotified = false;
      entry.ignoringUntil = Date.now() + 800;
    }
    return { ok: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    return { ok: false, error: error ? error.message : 'Unknown error' };
  }
});

ipcMain.handle('watch-file', async (event, filePath, mtimeMs, size) => {
  return watchFile(filePath, mtimeMs, size);
});

ipcMain.handle('unwatch-file', (event, filePath) => {
  unwatchFile(filePath);
  return true;
});

ipcMain.handle('acknowledge-file-change', async (event, filePath) => {
  const key = normalizeKey(filePath);
  const entry = watchedFiles.get(key);
  if (!entry) return true;
  try {
    const stat = await fs.promises.stat(entry.filePath);
    entry.mtimeMs = stat.mtimeMs;
    entry.size = stat.size;
    entry.lastKnownMtimeMs = stat.mtimeMs;
    entry.lastKnownSize = stat.size;
    entry.deletedNotified = false;
  } catch (e) {}
  return true;
});

ipcMain.handle('read-directory', async (event, dirPath) => {
  try {
    const files = await fs.promises.readdir(dirPath, { withFileTypes: true });
    return files
      .map(file => ({
        name: file.name,
        isDirectory: file.isDirectory(),
        path: path.join(dirPath, file.name)
      }))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch (error) {
    return [];
  }
});

ipcMain.handle('read-file', async (event, filePath) => {
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    return null;
  }
});

ipcMain.handle('read-file-info', async (event, filePath) => {
  try {
    const [content, stat] = await Promise.all([
      fs.promises.readFile(filePath, 'utf8'),
      fs.promises.stat(filePath)
    ]);
    return { content, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    return null;
  }
});

ipcMain.handle('read-file-binary', async (event, filePath) => {
  try {
    const data = await fs.promises.readFile(filePath);
    return data.toString('base64');
  } catch (error) {
    return null;
  }
});

ipcMain.handle('get-home-dir', () => os.homedir());

ipcMain.handle('start-local-server', async (event, dirPath) => {
  return startLocalServer(dirPath);
});

ipcMain.handle('stop-local-server', async () => {
  return stopLocalServer();
});

ipcMain.handle('get-local-server-status', () => {
  return {
    running: Boolean(localServer),
    url: localServer ? `http://127.0.0.1:${localServerPort}/` : null,
    port: localServerPort,
    root: localServerRoot
  };
});

ipcMain.handle('consume-pending-open-files', () => {
  rendererReadyForFiles = true;
  const items = pendingOpenFiles.slice();
  pendingOpenFiles = [];
  return items;
});

ipcMain.handle('path-exists', async (event, p) => {
  try {
    await fs.promises.access(p);
    return true;
  } catch (e) {
    return false;
  }
});

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (event, argv, workingDirectory) => {
    const files = extractFilePathsFromArgs(argv, workingDirectory);
    files.forEach(enqueueOrOpenFile);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    enqueueOrOpenFile(filePath);
  });

  app.whenReady().then(() => {
    const initialFiles = extractFilePathsFromArgs(process.argv, process.cwd());
    initialFiles.forEach(fp => {
      pendingOpenFiles.push({ filePath: fp, name: path.basename(fp) });
    });
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  cleanupAllWatchers();
  stopLocalServer();
  if (process.platform !== 'darwin') app.quit();
});
