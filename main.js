const { app, BrowserWindow, ipcMain, shell, dialog, Tray, Menu, nativeImage, protocol, screen, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { execSync, execFileSync } = require('child_process');
const { createWriteStream } = require('fs');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');
const axios = require('axios');
const { spawn } = require('child_process');

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  try {
    if (mainWindow) mainWindow.webContents.send('global-error', err.message);
  } catch {}
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

// Development runs must never share a profile with the installed launcher:
// both would use %APPDATA%\crystal-launcher and fight over the same files
// (and the single-instance lock). Keep dev state inside the project instead.
// This has to run before any service module is required, because services read
// app.getPath('userData') while they are being constructed.
if (!app.isPackaged) {
  app.setPath('userData', path.join(__dirname, '.dev-userdata'));
}

const authService = require('./services/authService');
const versionService = require('./services/versionService');
const profileService = require('./services/profileService');
const launchService = require('./services/launchService');
const modrinthService = require('./services/modrinthService');
const curseforgeService = require('./services/curseforgeService');
const i18n = require('./services/i18nService');
const JavaService = require('./services/javaService');
const updateService = require('./services/updateService');
const rpcService = require('./services/rpcService');
const serverPingService = require('./services/serverPingService');
const crashAnalyzer = require('./services/crashAnalyzer');
const repairService = require('./services/repairService');
const os = require('os');
let bgUpdatePath = null;
let activeUpdateDownload = null;
let activeUpdateProgress = 0;

let mainWindow = null;
const isUpdateRestart = process.argv.includes('--updated');

const baseDataDir = path.join(app.getPath('userData'), '.crystall');
const windowStateFile = path.join(baseDataDir, 'window-state.json');
const accountsFile = path.join(baseDataDir, 'accounts.json');
const settingsFile = path.join(baseDataDir, 'settings.json');
const serversFile = path.join(baseDataDir, 'servers.json');
const playtimeFile = path.join(baseDataDir, 'playtime.json');
const javaService = new JavaService(baseDataDir);
updateService.setManifestPath(path.join(baseDataDir, 'latest-version.json'));

// --- Logging ---------------------------------------------------------------
// Without a log file every support case is guesswork: the console output of a
// packaged app goes nowhere. Everything console.* prints also lands on disk.
const launcherLogDir = path.join(baseDataDir, 'logs');
const launcherLogFile = path.join(launcherLogDir, 'launcher.log');

function formatLogArg(arg) {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === 'object' && arg !== null) {
    try { return JSON.stringify(arg); } catch { return String(arg); }
  }
  return String(arg);
}

function appendLog(level, args) {
  try {
    if (!fs.existsSync(launcherLogDir)) fs.mkdirSync(launcherLogDir, { recursive: true });
    try {
      if (fs.statSync(launcherLogFile).size > 2 * 1024 * 1024) {
        fs.renameSync(launcherLogFile, `${launcherLogFile}.1`);
      }
    } catch {}
    const line = `[${new Date().toISOString()}] [${level}] ${args.map(formatLogArg).join(' ')}\n`;
    fs.appendFileSync(launcherLogFile, line, 'utf8');
  } catch {}
}

for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    appendLog(level.toUpperCase(), args);
  };
}

appendLog('INFO', [`Launcher ${app.getVersion()} starting (packaged=${app.isPackaged}, electron=${process.versions.electron}, node=${process.versions.node})`]);
appendLog('INFO', [`userData=${app.getPath('userData')}`]);

// Never execute a downloaded installer without checking it against the hash the
// update source advertised - a tampered manifest or mirror must not lead to code
// execution.
function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch { return null; }
}

function verifyInstallerHash(file, expected) {
  if (!expected) return { ok: true, skipped: true };
  const actual = sha256File(file);
  if (!actual) return { ok: false, error: 'Could not read the downloaded installer' };
  if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
    return { ok: false, error: 'Installer checksum mismatch - download discarded' };
  }
  return { ok: true, sha256: actual };
}

// Write JSON through a temp file + rename, so a crash or a forced quit can
// never leave a half-written accounts.json / profiles.json / settings.json.
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.warn(`Failed to write ${path.basename(file)}:`, err.message);
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

function ensureDataDir() {
  if (!fs.existsSync(baseDataDir)) fs.mkdirSync(baseDataDir, { recursive: true });
  if (!fs.existsSync(accountsFile)) writeJsonAtomic(accountsFile, []);
  if (!fs.existsSync(settingsFile)) {
    writeJsonAtomic(settingsFile, {
      activeAccountId: null, activeProfileId: null, lastLoader: 'vanilla', lastVersion: '1.20.4', defaultRam: 4, jvmArgs: '', keepLauncherOpen: true, language: 'en', discordRpc: true, javaPath: '',
    });
  }
}

function getSavedSettings() {
  ensureDataDir();
  try { return { activeAccountId: null, activeProfileId: null, lastLoader: 'vanilla', lastVersion: '1.20.4', defaultRam: 4, jvmArgs: '', keepLauncherOpen: true, language: 'en', discordRpc: true, javaPath: '', autoBackup: false, backupKeep: 5, activeSkinName: 'default', skinModelType: 'slim', ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) }; }
  catch { return { activeAccountId: null, activeProfileId: null, lastLoader: 'vanilla', lastVersion: '1.20.4', defaultRam: 4, jvmArgs: '', keepLauncherOpen: true, language: 'en', discordRpc: true, javaPath: '', autoBackup: false, backupKeep: 5, activeSkinName: 'default', skinModelType: 'slim' }; }
}

function saveSettingsToStore(newSettings) {
  ensureDataDir();
  const updated = { ...getSavedSettings(), ...newSettings };
  writeJsonAtomic(settingsFile, updated);
  return updated;
}

function getSavedAccounts() {
  ensureDataDir();
  try { return JSON.parse(fs.readFileSync(accountsFile, 'utf8')); } catch { return []; }
}

function saveAccountToStore(account) {
  ensureDataDir();
  const accounts = getSavedAccounts();
  const index = accounts.findIndex((a) => a.id === account.id);
  if (index !== -1) accounts[index] = account;
  else accounts.push(account);
  writeJsonAtomic(accountsFile, accounts);
  return accounts;
}

function removeAccountFromStore(accountId) {
  ensureDataDir();
  const accounts = getSavedAccounts().filter((a) => a.id !== accountId);
  writeJsonAtomic(accountsFile, accounts);
  return accounts;
}

function checkJava(mcVersion) {
  const settings = getSavedSettings();
  // What the game was built against matters more than the newest runtime:
  // NeoForge/Forge crash on a much newer Java than their target.
  const target = launchService.requiredJavaMajor(mcVersion || '1.21.1');
  try {
    const best = javaService.findJava({ settingsPath: settings.javaPath, minMajor: target, preferredMajor: target });
    if (best) {
      return {
        found: true,
        major: best.major,
        version: String(best.major),
        full: best.full,
        path: best.path,
        is64: best.is64,
        required: target,
      };
    }
  } catch {}

  try {
    const any = javaService.findAnyJava();
    if (any) {
      return {
        found: false,
        major: any.major,
        version: String(any.major),
        full: any.full,
        path: any.path,
        is64: any.is64,
        needsInstall: true,
        required: target,
        reason: any.major < target ? `Java ${any.major} is too old (Java ${target} required)` : `Java ${any.major} found, but this version needs Java ${target}`,
      };
    }
  } catch {}

  return { found: false, version: null, full: null, path: null, major: 0, needsInstall: true, required: target };
}

// A saved window position is only usable if a meaningful part of the window
// actually lands on one of the connected displays. Minimized windows report
// their bounds as -32000/-32000 on Windows, and storing that makes the next
// start invisible with no way back except the tray.
function isBoundsVisibleOnSomeDisplay(bounds) {
  if (!bounds || typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return false;
  if (!(bounds.width >= 400) || !(bounds.height >= 300)) return false;
  if (bounds.x <= -10000 || bounds.y <= -10000) return false;
  try {
    return screen.getAllDisplays().some((display) => {
      const area = display.workArea;
      const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
      const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
      return overlapX >= 100 && overlapY >= 100;
    });
  } catch {
    return false;
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    // Never persist the placeholder bounds of a minimized/fullscreen window.
    if (mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
    const bounds = mainWindow.getBounds();
    if (!isBoundsVisibleOnSomeDisplay(bounds)) return;
    const maximized = mainWindow.isMaximized();
    writeJsonAtomic(windowStateFile, { bounds, maximized });
  } catch {}
}

function createWindow() {
  let bounds = { width: 960, height: 660 };
  let maximized = false;
  try {
    if (fs.existsSync(windowStateFile)) {
      const saved = JSON.parse(fs.readFileSync(windowStateFile, 'utf8'));
      if (saved.bounds && isBoundsVisibleOnSomeDisplay(saved.bounds)) bounds = saved.bounds;
      if (saved.maximized) maximized = true;
    }
  } catch {}

  mainWindow = new BrowserWindow({
    ...bounds,
    icon: path.join(__dirname, 'icon.ico'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    thickFrame: false,
    resizable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  if (maximized) mainWindow.maximize();
  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', () => {
    // Safety net: if the restored position is (still) off-screen, recenter
    // before showing so the launcher can never start invisibly.
    if (!isBoundsVisibleOnSomeDisplay(mainWindow.getBounds())) mainWindow.center();
    mainWindow.show();
  });
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);
  mainWindow.on('maximize', saveWindowState);
  mainWindow.on('unmaximize', saveWindowState);
}

// Bring the window back into view no matter where it currently is.
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!isBoundsVisibleOnSomeDisplay(mainWindow.getBounds())) mainWindow.center();
  mainWindow.show();
  mainWindow.focus();
}

app.whenReady().then(() => {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on('second-instance', (event, argv) => {
    const urlArg = argv.find((a) => a.startsWith('crystall://'));
    if (urlArg) handleDeepLink(urlArg);
    showMainWindow();
  });

  try {
    if (process.defaultApp) {
      app.setAsDefaultProtocolClient('crystall', process.execPath, [path.resolve(process.argv[1] || '.')]);
    } else {
      app.setAsDefaultProtocolClient('crystall');
    }
  } catch (err) { console.warn('Protocol register failed:', err.message); }

  const coldLink = process.argv.find((a) => a.startsWith('crystall://'));
  if (coldLink) setTimeout(() => handleDeepLink(coldLink), 1500);

  normalizePlaytimeOnStartup();
  createWindow();
  createTray();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  const updatedFile = path.join(baseDataDir, '.updated');
  if (fs.existsSync(updatedFile) && !isUpdateRestart) {
    // keep marker only during an install restart; cleaned after first successful check
  }

  async function checkUpdate() {
    try {
      const update = await updateService.checkForUpdates();
      if (update.hasUpdate && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-available', update);
        try {
          if (update.downloadUrl && !activeUpdateDownload) {
            const dest = path.join(baseDataDir, 'update_setup.exe');
            activeUpdateProgress = 0;
            activeUpdateDownload = updateService.downloadUpdate(update.downloadUrl, dest, (pct) => {
              activeUpdateProgress = pct;
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update-progress', { percent: pct, status: `Pre-downloading update... ${pct}%`, background: true });
              }
            }).then(() => {
              const autoCheck = verifyInstallerHash(dest, update.sha256);
              if (!autoCheck.ok) {
                try { fs.unlinkSync(dest); } catch {}
                console.error('[update] rejected pre-downloaded installer:', autoCheck.error);
                return;
              }
              bgUpdatePath = dest;
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update-progress', { percent: 100, status: 'Update ready — Restart anytime', background: true, ready: true });
              }
            }).catch((err) => {
              console.warn('[update] pre-download failed:', err.message);
            }).finally(() => {
              activeUpdateDownload = null;
            });
          }
        } catch {}
      }
    } catch {}
  }
  setTimeout(checkUpdate, 5000);
  setInterval(checkUpdate, 300000);
});

app.on('before-quit', () => {
  stopPlaytimeTracking(true);
  if (mainWindow) mainWindow.destroy();
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

ipcMain.handle('open-external', async (e, url) => { shell.openExternal(url); });

ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-maximize', () => { if (mainWindow) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); });
ipcMain.on('window-close', () => { app.quit(); });
ipcMain.on('window-expand', () => mainWindow?.setMinimumSize(850, 580));

ipcMain.handle('check-java', async (e, mcVersion) => checkJava(mcVersion));

ipcMain.handle('browse-java', async () => {
  const { dialog } = require('electron');
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select java executable',
    filters: process.platform === 'win32'
      ? [{ name: 'Java', extensions: ['exe'] }]
      : [{ name: 'Java', extensions: [] }],
    properties: ['openFile'],
  });
  return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
});

ipcMain.handle('install-java', async (e) => {
  try {
    const result = await javaService.downloadAndInstall((progress) => {
      e.sender.send('java-install-progress', progress);
    }, 21);
    return { success: true, path: result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('get-settings', async () => getSavedSettings());
ipcMain.handle('save-settings', async (e, s) => saveSettingsToStore(s));
ipcMain.handle('curseforge-api-key-status', async () => {
  const environmentKey = String(process.env.CURSEFORGE_API_KEY || '').trim();
  const savedKey = Boolean(getCurseForgeApiKey());
  return {
    configured: Boolean(environmentKey || savedKey),
    source: environmentKey ? 'environment' : savedKey ? 'settings' : 'none',
  };
});
ipcMain.handle('save-curseforge-api-key', async (e, keyValue) => {
  const key = String(keyValue || '').trim();
  if (key.length > 512) return { success: false, error: 'API key is too long.' };
  if (key && !safeStorage.isEncryptionAvailable()) {
    return { success: false, error: 'Secure key storage is unavailable. Set CURSEFORGE_API_KEY in the environment instead.' };
  }
  const settings = getSavedSettings();
  try {
    settings.curseforgeApiKeyEncrypted = key ? safeStorage.encryptString(key).toString('base64') : '';
    saveSettingsToStore(settings);
    return { success: true, source: process.env.CURSEFORGE_API_KEY ? 'environment' : key ? 'settings' : 'none' };
  } catch {
    return { success: false, error: 'Could not save the key securely.' };
  }
});
ipcMain.handle('open-game-folder', async () => { const f = path.join(baseDataDir, 'game'); if (!fs.existsSync(f)) fs.mkdirSync(f, { recursive: true }); shell.openPath(f); return f; });
ipcMain.handle('open-saves-folder', async () => { const f = path.join(baseDataDir, 'game', 'saves'); if (!fs.existsSync(f)) fs.mkdirSync(f, { recursive: true }); shell.openPath(f); return f; });
ipcMain.handle('list-worlds', async () => {
  const savesDir = path.join(baseDataDir, 'game', 'saves');
  if (!fs.existsSync(savesDir)) return [];
  const worlds = [];
  for (const entry of fs.readdirSync(savesDir)) {
    const worldDir = path.join(savesDir, entry);
    if (!fs.statSync(worldDir).isDirectory()) continue;
    const levelDat = path.join(worldDir, 'level.dat');
    const iconPath = path.join(worldDir, 'icon.png');
    let name = entry;
    let icon = null;
    let lastPlayed = null;
    let gameVersion = null;
    if (fs.existsSync(levelDat)) {
      try {
        const buf = fs.readFileSync(levelDat);
        const str = buf.toString('utf8', 0, Math.min(buf.length, 65536));
        const nameMatch = str.match(/LevelName[^a-zA-Z]*([^}]+)/);
        if (nameMatch) name = nameMatch[1].trim();
        const timeMatch = str.match(/LastPlayed[^0-9-]*(-?\d+)/);
        if (timeMatch) lastPlayed = parseInt(timeMatch[1]);
        const verMatch = str.match(/VersionName[^"]*"([^"]+)/);
        if (verMatch) gameVersion = verMatch[1];
      } catch {}
    }
    if (fs.existsSync(iconPath)) {
      icon = fs.readFileSync(iconPath).toString('base64');
    }
    const stat = fs.statSync(worldDir);
    worlds.push({ id: entry, name, icon, lastPlayed, gameVersion, size: getDirSize(worldDir), created: stat.birthtimeMs || stat.ctimeMs });
  }
  worlds.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
  return worlds;
});
ipcMain.handle('delete-world', async (e, worldId) => {
  const worldDir = path.join(baseDataDir, 'game', 'saves', worldId);
  if (fs.existsSync(worldDir)) {
    const backupDir = path.join(baseDataDir, 'backups', 'worlds', worldId);
    if (!fs.existsSync(path.dirname(backupDir))) fs.mkdirSync(path.dirname(backupDir), { recursive: true });
    fs.cpSync(worldDir, backupDir, { recursive: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
  return { success: true };
});

function getDirSize(dir) {
  try {
    let size = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) size += getDirSize(full);
      else if (entry.isFile()) size += fs.statSync(full).size;
    }
    return size;
  } catch { return 0; }
}
ipcMain.handle('open-versions-folder', async () => { const f = path.join(baseDataDir, 'game', 'versions'); if (!fs.existsSync(f)) fs.mkdirSync(f, { recursive: true }); shell.openPath(f); return f; });
ipcMain.handle('open-backups-folder', async () => { const f = path.join(baseDataDir, 'backups'); if (!fs.existsSync(f)) fs.mkdirSync(f, { recursive: true }); shell.openPath(f); return f; });
ipcMain.handle('open-log-folder', async () => {
  if (!fs.existsSync(launcherLogDir)) fs.mkdirSync(launcherLogDir, { recursive: true });
  shell.openPath(launcherLogDir);
  return launcherLogFile;
});
ipcMain.handle('get-log-tail', async (e, lines = 200) => {
  try {
    const content = fs.readFileSync(launcherLogFile, 'utf8').split(/\r?\n/);
    return content.slice(-Math.abs(lines)).join('\n');
  } catch { return ''; }
});
ipcMain.handle('get-resourcepacks-folder', async () => { const f = path.join(baseDataDir, 'game', 'resourcepacks'); if (!fs.existsSync(f)) fs.mkdirSync(f, { recursive: true }); return f; });
ipcMain.handle('get-shaderpacks-folder', async () => { const f = path.join(baseDataDir, 'game', 'shaderpacks'); if (!fs.existsSync(f)) fs.mkdirSync(f, { recursive: true }); return f; });

ipcMain.handle('get-versions', async () => await versionService.getAllVersions());

ipcMain.handle('login-microsoft', async (e) => {
  try { const a = await authService.loginWithMicrosoft((s) => e.sender.send('auth-status', s)); saveAccountToStore(a); return { success: true, account: a }; }
  catch (err) { return { success: false, error: err.message }; }
});
ipcMain.handle('create-offline-account', async (e, u) => { const a = authService.createOfflineAccount(u); saveAccountToStore(a); return a; });
ipcMain.handle('get-accounts', async () => getSavedAccounts());
ipcMain.handle('save-account', async (e, a) => saveAccountToStore(a));
ipcMain.handle('remove-account', async (e, id) => removeAccountFromStore(id));

ipcMain.handle('get-profiles', async () => profileService.getProfiles());
ipcMain.handle('save-profile', async (e, p) => profileService.saveProfile(p));
ipcMain.handle('delete-profile', async (e, { profileId, backupMods }) => profileService.deleteProfile(profileId, backupMods));
ipcMain.handle('get-mods', async (e, id) => profileService.listMods(id));
ipcMain.handle('toggle-mod', async (e, { profileId, fileName, enabled }) => profileService.toggleMod(profileId, fileName, enabled));
ipcMain.handle('open-mods-folder', async (e, id) => { const f = profileService.getModsFolder(id); shell.openPath(f); return f; });

ipcMain.handle('launch-game', async (e, { profileId, accountId, server }) => {
  try {
    console.log(`[launch] requested (profile=${profileId}, account=${accountId})`);
    const settings = getSavedSettings();
    const profiles = profileService.getProfiles();
    const profile = profiles.find((p) => p.id === profileId) || profiles[0];
    if (!profile) return { success: false, error: 'No profile found. Create a profile first.' };
    const accounts = getSavedAccounts();
    let account = accounts.find((a) => a.id === accountId) || accounts[0];
    if (!account) return { success: false, error: 'No account selected. Add an account first.' };
    // Minecraft tokens expire after ~24h. Renew them before launching, otherwise
    // the launch dies with a 401 that looks like being randomly logged out.
    if (account.type === 'microsoft') {
      try {
        const fresh = await authService.ensureFreshAccount(account);
        if (fresh && fresh.accessToken && fresh.accessToken !== account.accessToken) {
          account = { ...account, ...fresh };
          saveAccountToStore(account);
          e.sender.send('launch-status', 'Session renewed');
        }
      } catch (authErr) {
        if (authErr.code === 'AUTH_EXPIRED') {
          return { success: false, error: authErr.message, needsLogin: true };
        }
        throw authErr;
      }
    }
    if (settings.defaultRam && (!profile.ram || profile.ram === 4)) profile.ram = settings.defaultRam;
    if (settings.autoBackup) {
      try { runScheduledWorldBackups(); } catch {}
    }
    const sessionStart = Date.now();
    const result = await launchService.launchGame(profile, account,
      (p) => e.sender.send('launch-progress', p),
      (s) => e.sender.send('launch-status', s),
      (l) => e.sender.send('launch-log', l),
      () => {
        if (settings.discordRpc !== false) {
          rpcService.setActivity({
            details: `Playing Minecraft ${profile.mcVersion}`,
            state: 'with Crystal Launcher',
            largeImageKey: 'minecraft_logo',
            largeImageText: 'Minecraft',
            smallImageKey: 'crystal_logo',
            smallImageText: 'Crystal Launcher',
            startTimestamp: Math.floor(sessionStart / 1000),
            instance: true,
          });
        }
      },
      () => {
        stopPlaytimeTracking(true);
        rpcService.clearActivity();
        rpcService.disconnect();
        const settings2 = getSavedSettings();
        if (settings2.discordRpc !== false) {
          setTimeout(() => { rpcService.connect(); }, 500);
        }
      },
      server
    );
    if (result?.status === 'started') {
      const sessions = getPlaytimeSessions();
      const sessionId = Date.now().toString();
      sessions.push({ id: sessionId, start: sessionStart, profile: profile.name, version: profile.mcVersion });
      writeJsonAtomic(playtimeFile, sessions);
      startPlaytimeTracking(sessionId);
      if (settings.discordRpc !== false) {
        rpcService.connect();
        rpcService.setActivity({
          details: `Launching Minecraft ${profile.mcVersion}`,
          state: 'with Crystal Launcher',
          largeImageKey: 'minecraft_logo',
          largeImageText: 'Minecraft',
          smallImageKey: 'crystal_logo',
          smallImageText: 'Crystal Launcher',
          startTimestamp: Math.floor(sessionStart / 1000),
          instance: true,
        });
      }
    }
    return { success: true, result };
  } catch (err) {
    console.error('[launch] failed:', err && err.stack ? err.stack : err);
    return { success: false, error: err.message };
  }
});

function getPlaytimeSessions() {
  if (!fs.existsSync(playtimeFile)) return [];
  try { return JSON.parse(fs.readFileSync(playtimeFile, 'utf8')); }
  catch { return []; }
}

// --- Playtime tracking ----------------------------------------------------
// A session used to be written with only a start time and never closed, so the
// UI counted every session from its start until "now" forever.
const MAX_SESSION_ESTIMATE_MS = 4 * 60 * 60 * 1000;
let activePlaytimeSessionId = null;
let playtimeTicker = null;

function finishPlaytimeSession(id, endTime = Date.now()) {
  if (!id) return;
  const sessions = getPlaytimeSessions();
  const session = sessions.find((s) => s.id === id);
  if (!session) return;
  session.end = Math.max(Number(session.start) || endTime, endTime);
  delete session.estimated;
  writeJsonAtomic(playtimeFile, sessions);
}

function startPlaytimeTracking(id) {
  stopPlaytimeTracking();
  activePlaytimeSessionId = id;
  // Keep the running session's end fresh so a crash loses at most a minute.
  playtimeTicker = setInterval(() => finishPlaytimeSession(id), 60000);
}

function stopPlaytimeTracking(finalize = true) {
  if (playtimeTicker) { clearInterval(playtimeTicker); playtimeTicker = null; }
  if (finalize && activePlaytimeSessionId) finishPlaytimeSession(activePlaytimeSessionId);
  activePlaytimeSessionId = null;
}

// Sessions left open by a crash or a hard kill get a bounded estimate instead of
// growing without limit: at most 4h, and never past the next session's start.
function normalizePlaytimeOnStartup() {
  const sessions = getPlaytimeSessions();
  if (!sessions.length) return;
  let changed = false;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    if (!Number.isFinite(Number(session.start))) {
      session.start = Date.now();
      changed = true;
    }
    if (!Number(session.end)) {
      const next = sessions[i + 1];
      const nextStart = next && Number.isFinite(Number(next.start)) ? Number(next.start) : Date.now();
      session.end = Math.max(Number(session.start), Math.min(nextStart, Number(session.start) + MAX_SESSION_ESTIMATE_MS));
      session.estimated = true;
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(playtimeFile, sessions);
}


// --- Crash recovery -------------------------------------------------------
// Disabling the newest mod (or all of them) is the fix that actually gets a
// player back into the game after a mod-caused crash.
ipcMain.handle('crash-recovery', async (e, { profileId, action }) => {
  try {
    const profiles = profileService.getProfiles();
    const profile = profiles.find((p) => p.id === profileId) || profiles[0];
    if (!profile) return { success: false, error: 'No profile found' };
    const modsDir = profileService.getModsFolder(profile.id);
    const jars = fs.readdirSync(modsDir).filter((f) => f.endsWith('.jar'));
    if (!jars.length) return { success: true, disabled: 0, names: [], message: 'No enabled mods in this profile' };
    const newestFirst = jars
      .map((file) => ({ file, mtime: fs.statSync(path.join(modsDir, file)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const targets = action === 'disable-all' ? newestFirst : newestFirst.slice(0, 1);
    for (const { file } of targets) {
      fs.renameSync(path.join(modsDir, file), path.join(modsDir, `${file}.disabled`));
    }
    return { success: true, disabled: targets.length, names: targets.map((t) => t.file) };
  } catch (err) { return { success: false, error: err.message }; }
});

// --- Preflight ------------------------------------------------------------
// One compact status row instead of a new screen: is Java there, does the RAM
// fit, how many mods are active, is there disk space left.
ipcMain.handle('preflight-check', async (e, { profileId }) => {
  try {
    const profiles = profileService.getProfiles();
    const profile = profiles.find((p) => p.id === profileId) || profiles[0];
    if (!profile) return { success: false, error: 'No profile found' };
    const settings = getSavedSettings();
    const java = checkJava(profile.mcVersion);
    const totalRamGB = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
    const ram = Number(profile.ram || settings.defaultRam || 4);
    let mods = { enabled: 0, disabled: 0 };
    try {
      const list = profileService.listMods(profile.id);
      mods = { enabled: list.filter((m) => m.enabled).length, disabled: list.filter((m) => !m.enabled).length };
    } catch {}
    let freeGB = null;
    try {
      const gameRoot = launchService.getGameRoot(profile);
      // The folder may not exist before the first launch - create it so the
      // disk check has something to measure.
      if (!fs.existsSync(gameRoot)) fs.mkdirSync(gameRoot, { recursive: true });
      const stat = fs.statfsSync(gameRoot);
      freeGB = Math.round(((stat.bavail * stat.bsize) / 1024 ** 3) * 10) / 10;
    } catch {}
    const warnings = [];
    if (!java.found) warnings.push('java');
    if (ram > totalRamGB) warnings.push('ram');
    if (freeGB !== null && freeGB < 5) warnings.push('disk');
    return {
      success: true,
      java: { found: !!java.found, major: java.major || null },
      ram: { value: ram, total: totalRamGB },
      mods,
      freeGB,
      warnings,
    };
  } catch (err) { return { success: false, error: err.message }; }
});

// --- Repair ---------------------------------------------------------------
ipcMain.handle('repair-installation', async (e, { profileId }) => {
  try {
    const profiles = profileService.getProfiles();
    const profile = profiles.find((p) => p.id === profileId) || profiles[0];
    if (!profile) return { success: false, error: 'No profile found' };
    const gameRoot = launchService.getGameRoot(profile);
    const result = await repairService.repairProfile({
      gameRoot,
      profile,
      onProgress: (p) => e.sender.send('repair-progress', p),
    });
    return result;
  } catch (err) { return { success: false, error: err.message }; }
});

// --- Rollback -------------------------------------------------------------
ipcMain.handle('get-previous-release', async () => {
  try {
    const current = app.getVersion();
    const res = await axios.get('https://api.github.com/repos/TotalyNotAlex/crystal-launcher/releases?per_page=30', {
      headers: { 'User-Agent': 'CrystalLauncher', Accept: 'application/vnd.github+json' },
      timeout: 10000,
    });
    const releases = (Array.isArray(res.data) ? res.data : [])
      .filter((r) => r && !r.draft && !r.prerelease && r.tag_name)
      .map((r) => ({ ...r, version: String(r.tag_name).replace(/^v/i, '') }))
      .filter((r) => /^\d+\.\d+/.test(r.version))
      .sort((a, b) => updateService.compareVersions(b.version, a.version));
    const older = releases.find((r) => updateService.compareVersions(r.version, current) < 0);
    if (!older) return { success: true, release: null };
    const assets = older.assets || [];
    const installer = assets.find((a) => /\.exe$/i.test(a.name) && /setup/i.test(a.name))
      || assets.find((a) => /\.exe$/i.test(a.name));
    if (!installer) return { success: true, release: null };
    return {
      success: true,
      currentVersion: current,
      release: {
        version: older.version,
        downloadUrl: installer.browser_download_url,
        sha256: String(installer.digest || '').startsWith('sha256:') ? String(installer.digest).slice(7) : '',
        notes: older.body || '',
      },
    };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('install-release', async (e, { downloadUrl, version, sha256 }) => {
  try {
    if (!downloadUrl) return { success: false, error: 'No download URL' };
    const dest = path.join(baseDataDir, 'rollback_setup.exe');
    if (fs.existsSync(dest)) { try { fs.unlinkSync(dest); } catch {} }
    e.sender.send('update-progress', { percent: 0, status: `Downloading ${version || 'installer'}...` });
    await updateService.downloadUpdate(downloadUrl, dest, (pct) => {
      e.sender.send('update-progress', { percent: pct, status: `Downloading... ${pct}%` });
    });
    const rollbackCheck = verifyInstallerHash(dest, sha256);
    if (!rollbackCheck.ok) {
      try { fs.unlinkSync(dest); } catch {}
      console.error('[update] rejected rollback installer:', rollbackCheck.error);
      return { success: false, error: rollbackCheck.error };
    }
    fs.writeFileSync(path.join(baseDataDir, '.updated'), '1');
    spawn(dest, ['/S', '/currentuser', '/R'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => { mainWindow?.destroy(); app.quit(); }, 4000);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('check-updates', async () => updateService.checkForUpdates());
ipcMain.handle('get-app-version', async () => { try { return app.getVersion(); } catch { return require('./package.json').version; } });

ipcMain.handle('get-saved-skins', async () => {
  const skinDir = path.join(baseDataDir, 'skins');
  if (!fs.existsSync(skinDir)) return [];
  const skins = [];
  for (const f of fs.readdirSync(skinDir)) {
    if (f.endsWith('.png')) {
      const data = fs.readFileSync(path.join(skinDir, f)).toString('base64');
      skins.push({ name: f.replace('.png', ''), data, path: path.join(skinDir, f) });
    }
  }
  return skins;
});

ipcMain.handle('save-skin-file', async (e, { name, base64Data }) => {
  try {
    const skinDir = path.join(baseDataDir, 'skins');
    if (!fs.existsSync(skinDir)) fs.mkdirSync(skinDir, { recursive: true });
    const buf = Buffer.from(base64Data, 'base64');
    const filePath = path.join(skinDir, `${name}.png`);
    fs.writeFileSync(filePath, buf);
    return { success: true, path: filePath };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('delete-skin', async (e, name) => {
  try {
    const p = path.join(baseDataDir, 'skins', `${name}.png`);
    if (fs.existsSync(p)) fs.unlinkSync(p);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('fetch-namemc-skin', async (e, username) => {
  try {
    // 1. Get UUID from Mojang API
    const uuidResp = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(username)}`);
    if (!uuidResp.ok) return { success: false, error: 'Player not found' };
    const uuidData = await uuidResp.json();
    const uuid = uuidData.id;

    // 2. Get profile including skin data from Mojang session server
    const profileResp = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${uuid}`);
    if (!profileResp.ok) return { success: false, error: 'Could not fetch skin profile' };
    const profileData = await profileResp.json();

    // 3. Parse the texture property
    const textureProp = profileData.properties?.find((p) => p.name === 'textures');
    if (!textureProp) return { success: false, error: 'No skin data found' };
    const textureData = JSON.parse(Buffer.from(textureProp.value, 'base64').toString('utf8'));
    const skinUrl = textureData.textures?.SKIN?.url;
    if (!skinUrl) return { success: false, error: 'No skin URL found' };

    // 4. Determine model type (slim/normal)
    const model = textureData.textures?.SKIN?.metadata?.model || 'classic';

    // 5. Download the skin image
    const skinResp = await fetch(skinUrl);
    if (!skinResp.ok) return { success: false, error: 'Could not download skin' };
    const skinBuf = Buffer.from(await skinResp.arrayBuffer());
    const base64 = skinBuf.toString('base64');

    // Try to also get name from NameMC for better display name
    let displayName = username;
    try {
      const namemcResp = await fetch(`https://api.namemc.com/profile/${uuid}`, { signal: AbortSignal.timeout(5000) });
      if (namemcResp.ok) {
        const nmData = await namemcResp.json();
        if (nmData?.name) displayName = nmData.name;
      }
    } catch {}

    return { success: true, base64, model: model === 'slim' ? 'slim' : 'classic', uuid, name: displayName };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('apply-microsoft-skin', async (e, { skinPath, variant, accountId, remove }) => {
  try {
    if (!remove && (!skinPath || skinPath === 'default')) {
      // Never touch the live skin unless the player explicitly picked one or
      // asked for the default. Auto-calls used to DELETE it here, which is why
      // the skin reverted to Steve after a restart.
      return { success: true, skipped: true, message: 'No skin selected - current skin left untouched.' };
    }
    const accounts = getSavedAccounts();
    const settings = getSavedSettings();
    const wantedId = accountId || settings.activeAccountId;
    let active = accounts.find((a) => a.id === wantedId);
    if (!active || active.type !== 'microsoft' || !active.accessToken) {
      active = accounts.find((a) => a.type === 'microsoft' && a.accessToken) || null;
    }
    if (!active) {
      return { success: false, error: 'No Microsoft account logged in. Sign in with Microsoft to auto-apply skins in Minecraft.' };
    }

    const doUpload = async (token) => {
      if (remove) {
        const res = await fetch('https://api.minecraftservices.com/minecraft/profile/skins/active', {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token }
        });
        const text = await res.text();
        return { status: res.status, ok: res.ok || res.status === 204, body: text };
      }

      if (!fs.existsSync(skinPath)) {
        return { status: 400, ok: false, body: 'Skin file not found on disk.' };
      }

      const skinBuf = fs.readFileSync(skinPath);
      const boundary = '----WebKitFormBoundary' + Date.now().toString(36) + Math.random().toString(36).substring(2);
      const nl = '\r\n';
      const variantStr = (variant || 'classic').toString().toLowerCase() === 'slim' ? 'slim' : 'classic';

      const parts = [
        Buffer.from(`--${boundary}${nl}Content-Disposition: form-data; name="variant"${nl}${nl}${variantStr}${nl}`),
        Buffer.from(`--${boundary}${nl}Content-Disposition: form-data; name="file"; filename="skin.png"${nl}Content-Type: image/png${nl}${nl}`),
        skinBuf,
        Buffer.from(`${nl}--${boundary}--${nl}`)
      ];
      const body = Buffer.concat(parts);

      const res = await fetch('https://api.minecraftservices.com/minecraft/profile/skins', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'multipart/form-data; boundary=' + boundary
        },
        body
      });
      const text = await res.text();
      return { status: res.status, ok: res.ok, body: text };
    };

    let token = active.accessToken;
    let res = await doUpload(token);

    if (!res.ok && res.status === 401 && active.refreshToken) {
      try {
        const refreshed = await authService.refreshMicrosoftToken(active.refreshToken);
        if (refreshed && refreshed.accessToken) {
          saveAccountToStore(refreshed);
          token = refreshed.accessToken;
          res = await doUpload(token);
        }
      } catch (refErr) {
        console.warn('Token refresh failed during skin upload:', refErr.message);
      }
    }

    if (res.ok) {
      return { success: true, account: active.name };
    } else {
      let msg = res.body;
      try {
        const json = JSON.parse(res.body);
        if (json.errorMessage) msg = json.errorMessage;
        else if (json.developerMessage) msg = json.errorMessage || json.developerMessage;
      } catch {}
      return { success: false, error: `Minecraft API error (${res.status}): ${msg}` };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('get-crash-logs', async () => {
  const crashDir = path.join(baseDataDir, 'game', 'crash-reports');
  if (!fs.existsSync(crashDir)) return [];
  const logs = [];
  for (const entry of fs.readdirSync(crashDir).sort().reverse().slice(0, 20)) {
    const filePath = path.join(crashDir, entry);
    try {
      const content = fs.readFileSync(filePath, 'utf8').substring(0, 5000);
      const time = fs.statSync(filePath).mtimeMs;
      logs.push({ name: entry, time, content });
    } catch {}
  }
  return logs;
});

ipcMain.handle('read-crash-log', async (e, fileName) => {
  const filePath = path.join(baseDataDir, 'game', 'crash-reports', fileName);
  if (!fs.existsSync(filePath)) return null;
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return null; }
});

ipcMain.handle('download-mc-version', async (e, { version, loaderType }) => {
  try {
    const { execSync } = require('child_process');
    const versionsDir = path.join(baseDataDir, 'game', 'versions');
    const verDir = path.join(versionsDir, version);
    if (fs.existsSync(path.join(verDir, `${version}.json`))) return { success: true, cached: true };
    e.sender.send('mc-download-progress', { percent: 10, status: `Downloading Minecraft ${version}...` });
    const manifest = (await axios.get('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json', { timeout: 10000 })).data;
    const entry = manifest.versions.find((v) => v.id === version);
    if (!entry) throw new Error(`Version ${version} not found`);
    const meta = (await axios.get(entry.url, { timeout: 10000 })).data;
    if (!fs.existsSync(verDir)) fs.mkdirSync(verDir, { recursive: true });
    fs.writeFileSync(path.join(verDir, `${version}.json`), JSON.stringify(meta));
    e.sender.send('mc-download-progress', { percent: 30, status: `Downloading client jar for ${version}...` });
    const clientUrl = meta.downloads?.client?.url;
    if (clientUrl) {
      const jarPath = path.join(verDir, `${version}.jar`);
      const jarRes = await axios.get(clientUrl, { responseType: 'stream', timeout: 120000 });
      const jarWriter = fs.createWriteStream(jarPath);
      const total = parseInt(jarRes.headers['content-length'] || '0');
      let dl = 0;
      jarRes.data.on('data', (c) => { dl += c.length; if (total) e.sender.send('mc-download-progress', { percent: 30 + Math.round((dl / total) * 60), status: `Downloading ${version}.jar...` }); });
      await new Promise((r) => { jarWriter.on('finish', r); jarRes.data.pipe(jarWriter); });
    }
    e.sender.send('mc-download-progress', { percent: 100, status: `${version} ready` });
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('get-playtime', async () => {
  const sessions = getPlaytimeSessions();
  // `end` is an absolute timestamp, not a duration - mixing the two is what used
  // to produce totals in the tens of thousands of hours.
  const durationOf = (s) => {
    const start = Number(s.start);
    const end = Number(s.end);
    if (!Number.isFinite(start)) return 0;
    if (!Number.isFinite(end)) return 0;
    return Math.max(0, end - start);
  };
  const totalMs = sessions.reduce((sum, s) => sum + durationOf(s), 0);
  const today = new Date().toDateString();
  const todayMs = sessions
    .filter((s) => new Date(s.start).toDateString() === today)
    .reduce((sum, s) => sum + durationOf(s), 0);
  const weekStart = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const weekMs = sessions
    .filter((s) => Number(s.start) >= weekStart)
    .reduce((sum, s) => sum + durationOf(s), 0);
  return { totalMs, todayMs, weekMs, sessions: sessions.slice(-50).reverse() };
});

ipcMain.handle('modrinth-search', async (e, { query, facets, offset, index }) => {
  try { return await modrinthService.searchProjects(query, facets, offset, 30, index || 'relevance'); }
  catch (err) { return { hits: [] }; }
});

ipcMain.handle('modrinth-project', async (e, slug) => {
  return await modrinthService.getProject(slug);
});

ipcMain.handle('modrinth-versions', async (e, { projectId, loaders, gameVersions }) => {
  return await modrinthService.getProjectVersions(projectId, loaders || [], gameVersions || []);
});

ipcMain.handle('modrinth-download', async (e, { url, profileId, fileName }) => {
  try {
    const modsDir = profileService.getModsFolder(profileId);
    const dest = path.join(modsDir, fileName);
    const ok = await modrinthService.downloadFile(url, dest, (pct) => {
      e.sender.send('mod-download-progress', { percent: pct, fileName });
    });
    return { success: ok, path: dest };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('modrinth-install-modpack', async (e, { projectId, versionId, profileId }) => {
  try {
    const version = (await modrinthService.getVersionDependencies(versionId));
    const versionData = (await axios.get(`https://api.modrinth.com/v2/version/${versionId}`, { timeout: 10000 })).data;
    const modsDir = profileService.getModsFolder(profileId);

    const filesToDownload = versionData.files || [];
    for (const file of filesToDownload) {
      if (file.filename.endsWith('.jar') || file.filename.endsWith('.mrpack')) {
        const dest = path.join(modsDir, file.filename.replace('.mrpack', '.zip'));
        await modrinthService.downloadFile(file.url, dest);
      }
    }

    const deps = versionData.dependencies || [];
    for (const dep of deps) {
      if (dep.dependency_type === 'required' && dep.project_id) {
        try {
          const depVersions = await modrinthService.getProjectVersions(dep.project_id, [], []);
          if (depVersions.length) {
            const latestDep = depVersions[0];
            for (const f of latestDep.files || []) {
              if (f.filename.endsWith('.jar')) {
                const dest = path.join(modsDir, f.filename);
                await modrinthService.downloadFile(f.url, dest);
              }
            }
          }
        } catch (e2) { console.warn('Dep download warning:', e2.message); }
      }
    }

    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('curseforge-search', async (e, { query, classId, offset }) => {
  try { return await curseforgeService.searchMods(query, classId || 6, offset || 0); }
  catch (err) { return []; }
});

ipcMain.handle('curseforge-versions', async (e, slug) => {
  try { return await curseforgeService.getModVersions(slug); }
  catch (err) { return []; }
});

ipcMain.handle('download-to-folder', async (e, { url, fileName, folderPath }) => {
  try {
    const dest = path.join(folderPath, fileName);
    if (!fs.existsSync(folderPath)) fs.mkdirSync(folderPath, { recursive: true });
    const writer = fs.createWriteStream(dest);
    const res = await axios({ url, responseType: 'stream', timeout: 60000, maxRedirects: 5 });
    await new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
      res.data.pipe(writer);
    });
    return { success: true, path: dest };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('curseforge-download', async (e, { fileId, fileName, profileId }) => {
  try {
    const profileService = require('./services/profileService');
    const modsDir = profileService.getModsFolder(profileId);
    const dest = path.join(modsDir, fileName);
    await curseforgeService.downloadFile(fileId, fileName, dest);
    return { success: true, path: dest };
  } catch (err) { return { success: false, error: err.message }; }
});

const defaultServers = [
  { id: 'hypixel', name: 'Hypixel', address: 'mc.hypixel.net', port: 25565 },
  { id: 'pvpland', name: 'PvP Land', address: 'pvp.land', port: 25565 },
  { id: 'crystal', name: 'Crystal Network', address: 'play.crystalmc.net', port: 25565 }
];

ipcMain.handle('get-servers', async () => {
  if (!fs.existsSync(serversFile)) {
    try {
      writeJsonAtomic(serversFile, defaultServers);
      return defaultServers;
    } catch { return []; }
  }
  try { return JSON.parse(fs.readFileSync(serversFile, 'utf8')); }
  catch { return []; }
});

ipcMain.handle('save-server', async (e, server) => {
  const list = fs.existsSync(serversFile) ? JSON.parse(fs.readFileSync(serversFile, 'utf8')) : [];
  const idx = list.findIndex((s) => s.id === server.id);
  if (idx !== -1) list[idx] = server;
  else list.push(server);
  writeJsonAtomic(serversFile, list);
  return list;
});

ipcMain.handle('delete-server', async (e, id) => {
  const list = fs.existsSync(serversFile) ? JSON.parse(fs.readFileSync(serversFile, 'utf8')) : [];
  const filtered = list.filter((s) => s.id !== id);
  writeJsonAtomic(serversFile, filtered);
  return filtered;
});

ipcMain.handle('download-update', async (e, downloadUrl) => {
  try {
    if (!downloadUrl) return { success: false, error: 'No download URL for this update' };
    const update = await updateService.checkForUpdates().catch(() => null);
    const dest = path.join(baseDataDir, 'update_setup.exe');

    // If already pre-downloaded and verified, install immediately
    if (bgUpdatePath && fs.existsSync(bgUpdatePath)) {
      const check = verifyInstallerHash(bgUpdatePath, update && update.sha256);
      if (check.ok) {
        fs.writeFileSync(path.join(baseDataDir, '.updated'), '1');
        spawn(bgUpdatePath, ['/S', '/currentuser', '/R'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        setTimeout(() => { mainWindow?.destroy(); app.quit(); }, 4000);
        return { success: true };
      }
    }

    // If pre-download is currently running, wait for it instead of colliding
    if (activeUpdateDownload) {
      e.sender.send('update-progress', { percent: activeUpdateProgress || 50, status: 'Downloading update...' });
      await activeUpdateDownload;
      if (bgUpdatePath && fs.existsSync(bgUpdatePath)) {
        fs.writeFileSync(path.join(baseDataDir, '.updated'), '1');
        spawn(bgUpdatePath, ['/S', '/currentuser', '/R'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        setTimeout(() => { mainWindow?.destroy(); app.quit(); }, 4000);
        return { success: true };
      }
    }

    const isLocal = downloadUrl.match(/^[A-Z]:\\/i) || downloadUrl.startsWith('file://') || downloadUrl.startsWith('\\\\');
    if (isLocal) {
      const local = downloadUrl.replace(/^file:\/\//i, '');
      if (!fs.existsSync(local)) return { success: false, error: 'Installer not found: ' + local };
      const target = update?.version || '';
      if (target && !path.basename(local).toLowerCase().includes(String(target).toLowerCase())) {
        return { success: false, error: `Wrong installer for ${target}: ${path.basename(local)}` };
      }
    }
    if (fs.existsSync(dest)) { try { fs.unlinkSync(dest); } catch {} }
    e.sender.send('update-progress', { percent: 0, status: 'Downloading update...' });
    activeUpdateProgress = 0;
    activeUpdateDownload = updateService.downloadUpdate(downloadUrl, dest, (pct) => {
      activeUpdateProgress = pct;
      e.sender.send('update-progress', { percent: pct, status: `Downloading... ${pct}%` });
    });
    await activeUpdateDownload;
    activeUpdateDownload = null;
    e.sender.send('update-progress', { percent: 100, status: 'Download complete' });
    const check = verifyInstallerHash(dest, update && update.sha256);
    if (!check.ok) {
      try { fs.unlinkSync(dest); } catch {}
      console.error('[update] rejected installer:', check.error);
      return { success: false, error: check.error };
    }
    bgUpdatePath = dest;
    fs.writeFileSync(path.join(baseDataDir, '.updated'), '1');
    spawn(dest, ['/S', '/currentuser', '/R'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => { mainWindow?.destroy(); app.quit(); }, 4000);
    return { success: true };
  } catch (err) {
    activeUpdateDownload = null;
    return { success: false, error: err.message };
  }
});

ipcMain.handle('backup-profile', async (e, { profileId }) => {
  try {
    const profiles = profileService.getProfiles();
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) return { success: false, error: 'Profile not found' };
    const modsDir = profileService.getModsFolder(profileId);
    const backupDir = path.join(baseDataDir, 'backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const safeName = profile.name.replace(/[^a-z0-9]/gi, '_');
    const timestamp = new Date().toISOString().slice(0, 10);
    const zipName = `${safeName}_${timestamp}.zip`;
    const zipPath = path.join(backupDir, zipName);
    const psCmd = `Compress-Archive -Path '${modsDir}\\*' -DestinationPath '${zipPath}' -Force`;
    execSync(`powershell -NoProfile -Command "${psCmd.replace(/"/g, '\\"')}"`, { timeout: 30000, windowsHide: true });
    if (!fs.existsSync(zipPath)) {
      fs.writeFileSync(path.join(backupDir, `${safeName}_${timestamp}.json`), JSON.stringify(profile, null, 2));
      fs.writeFileSync(path.join(backupDir, `${safeName}_${timestamp}.md`), 'Profile: ' + profile.name + '\nMods dir: ' + modsDir);
      return { success: true, path: path.join(backupDir, `${safeName}_${timestamp}.json`), note: 'Mods folder saved as JSON metadata (Compress-Archive unavailable)' };
    }
    return { success: true, path: zipPath };
  } catch (err) {
    try {
      const profiles = profileService.getProfiles();
      const profile = profiles.find((p) => p.id === profileId);
      const modsDir = profileService.getModsFolder(profileId);
      const backupDir = path.join(baseDataDir, 'backups');
      if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
      const safeName = profile.name.replace(/[^a-z0-9]/gi, '_');
      const timestamp = new Date().toISOString().slice(0, 10);
      fs.writeFileSync(path.join(backupDir, `${safeName}_${timestamp}.json`), JSON.stringify(profile, null, 2));
      const metaPath = path.join(backupDir, `${safeName}_${timestamp}.txt`);
      fs.writeFileSync(metaPath, `Profile: ${profile.name}\nMods: ${modsDir}\nError: ${err.message}\nCopy mods manually from above path.`);
      return { success: true, path: metaPath, note: 'Metadata saved (zip failed: ' + err.message + ')' };
    } catch (e2) { return { success: false, error: e2.message }; }
  }
});

ipcMain.handle('copy-to-mods', async (e, { profileId, sourcePath, fileName }) => {
  try {
    const modsDir = profileService.getModsFolder(profileId);
    const dest = path.join(modsDir, fileName);
    fs.copyFileSync(sourcePath, dest);
    return { success: true, path: dest };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('toggle-rpc', async (e, enabled) => {
  if (enabled) { rpcService.connect(); }
  else { rpcService.disconnect(); }
  return enabled;
});

ipcMain.handle('rpc-set-view', async (e, view) => {
  const settings = getSavedSettings();
  if (settings.discordRpc === false) return;
  rpcService.connect();
  rpcService.setLauncherActivity(view || 'play');
});

ipcMain.handle('get-news', async () => {
  try {
    const newsBase = 'https://launchercontent.mojang.com';
    const res = await axios.get(`${newsBase}/v2/javaPatchNotes.json`, { timeout: 10000 });
    const entries = (res.data?.entries || []).slice(0, 30);
    const articles = entries.map((e) => ({
      title: e.title || '',
      text: e.shortText || '',
      date: e.date || '',
      image: e.image?.url ? `${newsBase}${e.image.url}` : (typeof e.image === 'string' ? `${newsBase}${e.image}` : ''),
      category: e.type || 'news',
      link: e.contentPath ? `${newsBase}${e.contentPath}` : '',
      version: e.version || '',
    }));
    return { articles };
  } catch { return { articles: [] }; }
});

ipcMain.handle('get-translations', async (e, lang) => {
  const path = require('path');
  const fs = require('fs');
  const filePath = path.join(__dirname, 'lang', `${lang}.json`);
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return data;
  } catch { return null; }
});

ipcMain.handle('get-languages', async () => i18n.getAvailableLanguages());

// === Live server ping ===
ipcMain.handle('ping-servers', async (e, servers) => {
  try { return await serverPingService.pingAll(servers || []); }
  catch (err) { return (servers || []).map((s) => ({ ...s, online: false, error: err.message })); }
});

ipcMain.handle('ping-server', async (e, { address, port }) => {
  try { return await serverPingService.ping(address, port || 25565, 4000); }
  catch (err) { return { online: false, error: err.message }; }
});

// === Crash analysis ===
ipcMain.handle('analyze-crash', async (e, content) => {
  try { return crashAnalyzer.analyze(content); }
  catch { return { title: 'Unknown error', summary: 'Could not analyze crash.', hints: [] }; }
});

// === Mod updates via Modrinth hash API ===
ipcMain.handle('check-mod-updates', async (e, profileId) => {
  try {
    const crypto = require('crypto');
    const mods = profileService.listMods(profileId);
    const settings = getSavedSettings();
    const results = [];
    const hashes = [];
    const byHash = new Map();

    for (const mod of mods) {
      const abs = path.join(profileService.getModsFolder(profileId), mod.fileName);
      try {
        const buf = fs.readFileSync(abs);
        const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
        hashes.push(sha1);
        byHash.set(sha1, mod);
      } catch {}
    }

    if (hashes.length) {
      const loaderMap = { fabric: 'fabric', quilt: 'quilt', forge: 'forge', neoforge: 'neoforge' };
      const loaders = settings.lastLoader && loaderMap[settings.lastLoader] ? [loaderMap[settings.lastLoader]] : [];
      const gameVersions = settings.lastVersion ? [settings.lastVersion] : [];
      const updates = await modrinthService.checkUpdatesForHashes(hashes, { loaders, gameVersions, algorithm: 'sha1' });

      for (const [sha1, mod] of byHash) {
        const upd = updates[sha1];
        if (upd && upd.version_number) {
          const installedVer = (mod.fileName.match(/[-_](\d+\.\d+[\w.-]*)\.jar/i) || [])[1] || '';
          results.push({
            fileName: mod.fileName,
            name: mod.name,
            enabled: mod.enabled,
            latestVersion: upd.version_number,
            projectUrl: upd.project_id ? `https://modrinth.com/${upd.project_id}` : '',
            hasUpdate: upd.version_number !== installedVer,
            slug: upd.project_id || '',
          });
        } else {
          results.push({ fileName: mod.fileName, name: mod.name, enabled: mod.enabled, latestVersion: null, hasUpdate: false, slug: '' });
        }
      }
    }
    return results;
  } catch (err) { console.warn('check-mod-updates failed:', err.message); return []; }
});

// === Mod install with required dependencies ===
ipcMain.handle('modrinth-install-mod-with-deps', async (e, { url, profileId, fileName, versionId }) => {
  try {
    const modsDir = profileService.getModsFolder(profileId);
    const dest = path.join(modsDir, fileName);
    const ok = await modrinthService.downloadFile(url, dest, (pct) => {
      e.sender.send('mod-download-progress', { percent: pct, fileName });
    });
    if (!ok) return { success: false, error: 'Download failed' };

    const installedDeps = [];
    if (versionId) {
      const deps = await modrinthService.resolveRequiredDependencies(versionId);
      const seenNames = new Set([fileName.toLowerCase()]);
      for (const dep of deps) {
        for (const f of dep.files || []) {
          if (!f.primary && f !== (dep.files[0])) continue;
          const depName = f.filename || f.path || 'dep.jar';
          if (seenNames.has(depName.toLowerCase())) continue;
          if (fs.existsSync(path.join(modsDir, depName))) { seenNames.add(depName.toLowerCase()); continue; }
          seenNames.add(depName.toLowerCase());
          await modrinthService.downloadFile(f.url, path.join(modsDir, depName));
          installedDeps.push(depName);
        }
      }
    }
    return { success: true, path: dest, installedDeps };
  } catch (err) { return { success: false, error: err.message }; }
});

// === Screenshots ===
ipcMain.handle('list-screenshots', async () => {
  try {
    const dir = path.join(baseDataDir, 'game', 'screenshots');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { name: f, path: full, size: st.size, mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch { return []; }
});

ipcMain.handle('read-screenshot', async (e, fileName) => {
  try {
    const dir = path.join(baseDataDir, 'game', 'screenshots');
    const full = path.join(dir, path.basename(fileName));
    if (!fs.existsSync(full)) return null;
    return `data:image/${path.extname(full).slice(1).toLowerCase()};base64,` + fs.readFileSync(full).toString('base64');
  } catch { return null; }
});

ipcMain.handle('delete-screenshot', async (e, fileName) => {
  try {
    const dir = path.join(baseDataDir, 'game', 'screenshots');
    const full = path.join(dir, path.basename(fileName));
    if (fs.existsSync(full)) fs.unlinkSync(full);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('open-screenshots-folder', async () => {
  const dir = path.join(baseDataDir, 'game', 'screenshots');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  shell.openPath(dir);
  return dir;
});

// === World backups ===
ipcMain.handle('backup-world', async (e, worldId) => {
  try {
    const savesDir = path.join(baseDataDir, 'game', 'saves');
    const src = path.join(savesDir, path.basename(worldId));
    if (!fs.existsSync(src)) return { success: false, error: 'World not found' };
    const destDir = path.join(baseDataDir, 'backups', 'worlds');
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = path.join(destDir, `${path.basename(worldId)}_${stamp}.zip`);
    const psCmd = `Compress-Archive -Path '${src}\\*' -DestinationPath '${dest}' -Force`;
    execSync(`powershell -NoProfile -Command "${psCmd.replace(/"/g, '\\"')}"`, { timeout: 60000, windowsHide: true });
    return { success: fs.existsSync(dest), path: dest };
  } catch (err) { return { success: false, error: err.message }; }
});

function runScheduledWorldBackups() {
  try {
    const settings = getSavedSettings();
    if (!settings.autoBackup) return;
    const savesDir = path.join(baseDataDir, 'game', 'saves');
    if (!fs.existsSync(savesDir)) return;
    const destDir = path.join(baseDataDir, 'backups', 'worlds');
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const keep = Math.max(1, parseInt(settings.backupKeep, 10) || 5);
    for (const world of fs.readdirSync(savesDir)) {
      const src = path.join(savesDir, world);
      if (!fs.statSync(src).isDirectory()) continue;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
      const dest = path.join(destDir, `${world}_${stamp}.zip`);
      try {
        const psCmd = `Compress-Archive -Path '${src}\\*' -DestinationPath '${dest}' -Force`;
        execSync(`powershell -NoProfile -Command "${psCmd.replace(/"/g, '\\"')}"`, { timeout: 120000, windowsHide: true });
      } catch (err) { console.warn('World backup failed:', err.message); }
    }
    const zips = fs.readdirSync(destDir).filter((f) => f.endsWith('.zip')).sort();
    while (zips.length > keep) {
      try { fs.unlinkSync(path.join(destDir, zips.shift())); } catch {}
    }
  } catch (err) { console.warn('Scheduled backup error:', err.message); }
}

// === Profile export/import ===
ipcMain.handle('export-profile', async (e, profileId) => {
  try {
    const profiles = profileService.getProfiles();
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) return { success: false, error: 'Profile not found' };
    const modsDir = profileService.getModsFolder(profileId);
    const tmpDir = path.join(baseDataDir, 'export-tmp');
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'profile.json'), JSON.stringify({ format: 'crystal-profile', version: 1, profile }, null, 2));
    if (fs.existsSync(modsDir)) {
      fs.cpSync(modsDir, path.join(tmpDir, 'mods'), { recursive: true });
    }
    const dest = await dialog.showSaveDialog(mainWindow, {
      title: 'Export profile',
      defaultPath: `${(profile.name || 'profile').replace(/[^a-z0-9]+/gi, '_')}.crystalprofile.zip`,
      filters: [{ name: 'Crystal Profile', extensions: ['zip'] }],
    });
    if (dest.canceled || !dest.filePath) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return { success: false, error: 'Cancelled' };
    }
    if (fs.existsSync(dest.filePath)) fs.unlinkSync(dest.filePath);
    const psCmd = `Compress-Archive -Path '${tmpDir}\\*' -DestinationPath '${dest.filePath}' -Force`;
    execSync(`powershell -NoProfile -Command "${psCmd.replace(/"/g, '\\"')}"`, { timeout: 60000, windowsHide: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (!fs.existsSync(dest.filePath)) return { success: false, error: 'Zip failed' };
    return { success: true, path: dest.filePath };
  } catch (err) { return { success: false, error: err.message }; }
});

ipcMain.handle('import-profile', async () => {
  try {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Import profile',
      filters: [{ name: 'Crystal Profile', extensions: ['zip'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths.length) return { success: false, error: 'Cancelled' };
    const zipPath = picked.filePaths[0];
    const tmpDir = path.join(baseDataDir, 'import-tmp');
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    execSync(`tar -xf "${zipPath}" -C "${tmpDir}"`, { timeout: 30000, windowsHide: true });
    const metaPath = path.join(tmpDir, 'profile.json');
    if (!fs.existsSync(metaPath)) throw new Error('Invalid profile file (missing profile.json)');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const profile = { ...(meta.profile || meta) };
    profile.id = 'profile-' + Date.now();
    profile.created = Date.now();
    profileService.saveProfile(profile);
    const srcMods = path.join(tmpDir, 'mods');
    if (fs.existsSync(srcMods)) {
      const destMods = profileService.getModsFolder(profile.id);
      for (const f of fs.readdirSync(srcMods)) {
        fs.copyFileSync(path.join(srcMods, f), path.join(destMods, f));
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return { success: true, profile };
  } catch (err) { return { success: false, error: err.message }; }
});

function sendModpackImportProgress(sender, stage, details = {}) {
  if (!sender || sender.isDestroyed?.()) return;
  sender.send('modpack-import-progress', { stage, ...details });
}

function getCurseForgeApiKey() {
  const envKey = String(process.env.CURSEFORGE_API_KEY || '').trim();
  if (envKey) return envKey;
  const encrypted = getSavedSettings().curseforgeApiKeyEncrypted;
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return '';
  try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')).trim(); }
  catch { return ''; }
}

function safeResolveInside(rootDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim() || path.isAbsolute(relativePath)) return null;
  const root = path.resolve(rootDir);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return target;
}

function getUniqueFilePath(directory, fileName, suffix) {
  const safeName = path.basename(String(fileName || 'file').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_'));
  const parsed = path.parse(safeName);
  let candidate = path.join(directory, safeName);
  if (fs.existsSync(candidate)) candidate = path.join(directory, `${parsed.name}-${suffix}${parsed.ext}`);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${parsed.name}-${suffix}-${index++}${parsed.ext}`);
  }
  return candidate;
}

async function downloadModpackFile(url, destination, expectedSize = 0) {
  const tempPath = `${destination}.${process.pid}.${Date.now()}.tmp`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await axios.get(url, {
        responseType: 'stream',
        timeout: 120000,
        maxRedirects: 5,
        headers: { 'User-Agent': 'CrystalLauncher/1.0' },
      });
      await pipeline(response.data, createWriteStream(tempPath));
      const actualSize = fs.statSync(tempPath).size;
      if (expectedSize > 0 && actualSize !== expectedSize) {
        throw new Error(`Downloaded file size mismatch (expected ${expectedSize}, got ${actualSize})`);
      }
      fs.renameSync(tempPath, destination);
      return actualSize;
    } catch (error) {
      try { fs.rmSync(tempPath, { force: true }); } catch {}
      const status = error.response?.status;
      if (![429, 500, 502, 503, 504].includes(status) || attempt === 2) throw error;
      const retryAfter = Number(error.response?.headers?.['retry-after']);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 15000)
        : 500 * (2 ** attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw new Error('Download retry limit exceeded.');
}

function copyOverridesTree(source, destination, profileModsDir) {
  const copiedMods = new Set();
  const visit = (currentSource, relativeDirectory = '') => {
    for (const entry of fs.readdirSync(currentSource, { withFileTypes: true })) {
      const sourcePath = path.join(currentSource, entry.name);
      const relativePath = relativeDirectory ? path.join(relativeDirectory, entry.name) : entry.name;
      const destinationPath = safeResolveInside(destination, relativePath);
      if (!destinationPath) continue;

      const stat = fs.lstatSync(sourcePath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        fs.mkdirSync(destinationPath, { recursive: true });
        visit(sourcePath, relativePath);
      } else if (stat.isFile()) {
        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        fs.copyFileSync(sourcePath, destinationPath);

        const firstPart = relativePath.split(/[\\/]/)[0].toLowerCase();
        if (firstPart === 'mods' && path.extname(entry.name).toLowerCase() === '.jar') {
          const modPath = path.join(profileModsDir, path.basename(entry.name));
          if (!fs.existsSync(modPath)) {
            fs.copyFileSync(sourcePath, modPath);
            copiedMods.add(modPath);
          }
        }
      }
    }
  };

  if (fs.existsSync(source) && fs.statSync(source).isDirectory()) visit(source);
  return copiedMods.size;
}

async function downloadModrinthPackFiles(files, gameRoot, modsDirectory, sender) {
  const jobs = (files || []).filter((file) => file && file.env?.client !== 'unsupported');
  let nextIndex = 0;
  let completed = 0;
  let downloaded = 0;
  const manualDownloads = [];
  sendModpackImportProgress(sender, 'resolving', { total: jobs.length });
  sendModpackImportProgress(sender, 'downloading', { current: 0, total: jobs.length });

  const worker = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= jobs.length) return;
      const file = jobs[index];
      const relativePath = String(file.path || '').replace(/\\/g, '/');
      const destinationPath = safeResolveInside(gameRoot, relativePath);
      const url = Array.isArray(file.downloads) ? file.downloads[0] : '';
      let success = false;
      if (destinationPath && url) {
        const isModJar = relativePath.split('/')[0].toLowerCase() === 'mods'
          && path.extname(relativePath).toLowerCase() === '.jar';
        const destination = isModJar
          ? getUniqueFilePath(modsDirectory, path.basename(relativePath), `modrinth-${index + 1}`)
          : destinationPath;
        try {
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          await downloadModpackFile(url, destination);
          downloaded++;
          success = true;
        } catch (error) {
          try { fs.rmSync(destination, { force: true }); } catch {}
          console.warn(`Modrinth pack file ${relativePath} download failed:`, error.message);
        }
      }
      if (!success) manualDownloads.push({ name: relativePath || 'Unspecified file', url: url || '' });
      completed++;
      sendModpackImportProgress(sender, 'downloading', { current: completed, total: jobs.length, fileName: path.basename(relativePath) });
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, () => worker()));
  return { downloaded, total: jobs.length, manualDownloads };
}

function getCurseForgeCdnUrl(fileId, fileName) {
  const id = String(fileId);
  if (!/^\d{5,}$/.test(id) || !fileName) return '';
  const firstPart = id.slice(0, 4);
  const secondPart = String(parseInt(id.slice(4), 10));
  if (!secondPart || secondPart === 'NaN') return '';
  return `https://edge.forgecdn.net/files/${firstPart}/${secondPart}/${encodeURIComponent(path.basename(fileName))}`;
}

async function resolveCurseForgeFiles(fileIds, apiKey) {
  const resolved = new Map();
  const uniqueIds = [...new Set(fileIds.map((id) => Number(id)).filter(Number.isSafeInteger))];
  for (let offset = 0; offset < uniqueIds.length; offset += 50) {
    const batch = uniqueIds.slice(offset, offset + 50);
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await axios.post('https://api.curseforge.com/v1/mods/files', { fileIds: batch }, {
          timeout: 20000,
          headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        });
        break;
      } catch (error) {
        const status = error.response?.status;
        if (![429, 500, 502, 503, 504].includes(status) || attempt === 2) throw error;
        const retryAfter = Number(error.response?.headers?.['retry-after']);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 15000)
          : 500 * (2 ** attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    for (const file of response.data?.data || []) resolved.set(Number(file.id), file);
  }
  return resolved;
}

async function downloadCurseForgeMods(manifestFiles, modsDirectory, sender) {
  const entries = manifestFiles.filter((entry) => entry && entry.fileID !== undefined);
  const fileIds = entries.map((entry) => entry.fileID);
  sendModpackImportProgress(sender, 'resolving', { total: fileIds.length });

  let metadata = new Map();
  if (fileIds.length) {
    const apiKey = getCurseForgeApiKey();
    if (!apiKey) {
      throw new Error('CurseForge needs an API key to resolve filenames. Add one in Settings > CurseForge or set CURSEFORGE_API_KEY.');
    }
    try {
      metadata = await resolveCurseForgeFiles(fileIds, apiKey);
    } catch (error) {
      const status = error.response?.status;
      if (status === 401 || status === 403) {
        throw new Error('CurseForge rejected the API key. Check Settings > CurseForge or CURSEFORGE_API_KEY.');
      }
      throw new Error(`CurseForge could not resolve the mod files${status ? ` (HTTP ${status})` : ''}: ${error.message}`);
    }
  }

  const jobs = [];
  const unresolved = [];
  for (const entry of entries.filter((file) => file.required !== false)) {
    const id = Number(entry.fileID);
    const file = metadata.get(id);
    if (!file) {
      unresolved.push({ name: `CurseForge file ${id}`, projectID: entry.projectID, fileID: id, url: '' });
      continue;
    }
    const fileName = path.basename(String(file.fileName || ''));
    if (!fileName) {
      unresolved.push({ name: `CurseForge file ${id}`, projectID: entry.projectID, fileID: id, url: '' });
      continue;
    }
    if (!fileName.toLowerCase().endsWith('.jar')) continue;
    jobs.push({ id, fileName, downloadUrl: file.downloadUrl || '', fileLength: Number(file.fileLength) || 0, projectID: entry.projectID });
  }

  const total = jobs.length;
  let nextIndex = 0;
  let completed = 0;
  let downloaded = 0;
  const manualDownloads = [...unresolved];
  sendModpackImportProgress(sender, 'downloading', { current: 0, total });

  const worker = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= jobs.length) return;
      const job = jobs[index];
      const cdnUrl = getCurseForgeCdnUrl(job.id, job.fileName);
      const urls = [...new Set([job.downloadUrl, cdnUrl].filter(Boolean))];
      let success = false;
      const destination = getUniqueFilePath(modsDirectory, job.fileName, job.id);
      for (const url of urls) {
        try {
          await downloadModpackFile(url, destination, job.fileLength);
          downloaded++;
          success = true;
          break;
        } catch (error) {
          try { fs.rmSync(destination, { force: true }); } catch {}
          console.warn(`CurseForge file ${job.id} download failed:`, error.message);
        }
      }
      if (!success) manualDownloads.push({ name: job.fileName, projectID: job.projectID, fileID: job.id, url: cdnUrl });
      completed++;
      sendModpackImportProgress(sender, 'downloading', { current: completed, total, fileName: job.fileName });
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, () => worker()));
  return { downloaded, total, manualDownloads };
}

function getCurseForgeLoader(manifest) {
  const loaders = Array.isArray(manifest.minecraft?.modLoaders) ? manifest.minecraft.modLoaders : [];
  const candidates = loaders.filter((loader) => loader && typeof loader.id === 'string');
  const selected = candidates.find((loader) => loader.primary) || candidates[0];
  if (!selected) return { loaderType: 'vanilla', loaderVersion: '' };
  const match = selected.id.trim().match(/^(neoforge|forge|fabric|quilt)-(.+)$/i);
  if (!match) throw new Error(`Unsupported CurseForge mod loader: ${selected.id}`);
  return { loaderType: match[1].toLowerCase(), loaderVersion: match[2] };
}

// === Import .mrpack / CurseForge zip / MultiMC ===
ipcMain.handle('import-modpack-file', async (e, kind) => {
  let tempDirectory = null;
  let importedProfile = null;
  try {
    const filters = kind === 'multimc'
      ? [{ name: 'MultiMC/Prism', extensions: ['zip'] }, { name: 'All files', extensions: ['*'] }]
      : [{ name: 'Modpack', extensions: ['mrpack', 'zip'] }];
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: kind === 'multimc' ? 'Import MultiMC/Prism instance' : 'Import modpack file',
      filters,
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths.length) return { success: false, error: 'Cancelled' };
    const filePath = picked.filePaths[0];
    tempDirectory = fs.mkdtempSync(path.join(baseDataDir, 'import-pack-'));
    sendModpackImportProgress(e.sender, 'extracting');
    execFileSync('tar', ['-xf', filePath, '-C', tempDirectory], { timeout: 120000, windowsHide: true });

    if (kind === 'multimc') {
      let instanceRoot = tempDirectory;
      const mmcPath = path.join(tempDirectory, 'mmc-pack.json');
      if (!fs.existsSync(mmcPath)) {
        const sub = fs.readdirSync(tempDirectory).find((d) => fs.statSync(path.join(tempDirectory, d)).isDirectory());
        if (sub && fs.existsSync(path.join(tempDirectory, sub, 'mmc-pack.json'))) instanceRoot = path.join(tempDirectory, sub);
      }
      const packPath = path.join(instanceRoot, 'mmc-pack.json');
      if (!fs.existsSync(packPath)) throw new Error('Not a MultiMC/Prism instance (mmc-pack.json missing)');
      const pack = JSON.parse(fs.readFileSync(packPath, 'utf8'));
      const comps = pack.components || [];
      let mcVersion = '1.20.1';
      let loaderType = 'vanilla';
      for (const c of comps) {
        if (c.uid === 'net.minecraft' && c.version) mcVersion = c.version;
        if (c.uid === 'net.fabricmc.fabric-loader') loaderType = 'fabric';
        if (c.uid === 'org.quiltmc.quilt-loader') loaderType = 'quilt';
        if (c.uid === 'net.minecraftforge') loaderType = 'forge';
        if (c.uid && c.uid.includes('neoforged')) loaderType = 'neoforge';
      }
      let name = 'Imported MultiMC';
      let ram = 4;
      try {
        const cfg = fs.readFileSync(path.join(instanceRoot, 'instance.cfg'), 'utf8');
        const nameMatch = cfg.match(/^name=(.*)$/m);
        const ramMatch = cfg.match(/^MaxMemAlloc=(\d+)/m);
        if (nameMatch) name = nameMatch[1].trim();
        if (ramMatch) ram = Math.round(parseInt(ramMatch[1], 10) / 1024) || 4;
      } catch {}
      importedProfile = profileService.saveProfile({ name, mcVersion, loaderType, loaderVersion: '', ram, isolate: true, created: Date.now() });
      const instanceGame = launchService.getGameRoot(importedProfile);
      for (const sub of ['.minecraft', 'minecraft', '']) {
        const source = sub ? path.join(instanceRoot, sub) : instanceRoot;
        if (fs.existsSync(path.join(source, 'mods'))) {
          fs.cpSync(path.join(source, 'mods'), path.join(instanceGame, 'mods'), { recursive: true });
          fs.cpSync(path.join(source, 'mods'), profileService.getModsFolder(importedProfile.id), { recursive: true });
          break;
        }
      }
      return { success: true, profile: importedProfile };
    }

    const modrinthIndexPath = path.join(tempDirectory, 'modrinth.index.json');
    const curseForgeManifestPath = path.join(tempDirectory, 'manifest.json');
    const isModrinth = fs.existsSync(modrinthIndexPath);
    const isCurseForge = fs.existsSync(curseForgeManifestPath);
    if (!isModrinth && !isCurseForge) {
      throw new Error('Ungültiges Modpack: Weder modrinth.index.json noch manifest.json wurde im Archiv-Root gefunden.');
    }

    let name;
    let mcVersion;
    let loaderType = 'vanilla';
    let loaderVersion = '';
    let packVersion = '';
    let overrideFolder = 'overrides';
    let modFiles = [];

    if (isModrinth) {
      const index = JSON.parse(fs.readFileSync(modrinthIndexPath, 'utf8'));
      const deps = index.dependencies || {};
      if (!deps.minecraft) throw new Error('Modrinth index is missing dependencies.minecraft.');
      name = index.name || 'Imported Modrinth Modpack';
      mcVersion = deps.minecraft;
      loaderType = ['neoforge', 'forge', 'quilt', 'fabric'].find((type) => deps[`${type}-loader`] || deps[type]) || 'vanilla';
      loaderVersion = deps[`${loaderType}-loader`] || deps[loaderType] || '';
      packVersion = index.versionId || '';
      modFiles = Array.isArray(index.files) ? index.files : [];
    } else {
      const manifest = JSON.parse(fs.readFileSync(curseForgeManifestPath, 'utf8'));
      if (!manifest.minecraft?.version) throw new Error('CurseForge manifest is missing minecraft.version.');
      name = manifest.name || 'Imported CurseForge Modpack';
      mcVersion = manifest.minecraft.version;
      packVersion = manifest.version || '';
      ({ loaderType, loaderVersion } = getCurseForgeLoader(manifest));
      overrideFolder = manifest.overrides || 'overrides';
      if (typeof overrideFolder !== 'string' || !overrideFolder.trim()) throw new Error('CurseForge manifest has an invalid overrides directory.');
      modFiles = Array.isArray(manifest.files) ? manifest.files : [];
    }

    sendModpackImportProgress(e.sender, 'instance', { name, mcVersion, loaderType, loaderVersion });
    importedProfile = profileService.saveProfile({
      name,
      packVersion,
      mcVersion,
      loaderType,
      loaderVersion,
      ram: 4,
      isolate: true,
      created: Date.now(),
    });
    const gameRoot = launchService.getGameRoot(importedProfile);
    const modsDirectory = profileService.getModsFolder(importedProfile.id);

    const downloadResult = isCurseForge
      ? await downloadCurseForgeMods(modFiles, modsDirectory, e.sender)
      : await downloadModrinthPackFiles(modFiles, gameRoot, modsDirectory, e.sender);

    sendModpackImportProgress(e.sender, 'overrides');
    const overridesPath = safeResolveInside(tempDirectory, overrideFolder);
    if (!overridesPath) {
      throw new Error('Modpack overrides directory points outside the archive.');
    }
    if (overridesPath && fs.existsSync(overridesPath)) {
      copyOverridesTree(overridesPath, gameRoot, modsDirectory);
    }

    sendModpackImportProgress(e.sender, 'complete', { current: downloadResult.downloaded, total: downloadResult.total });
    return {
      success: true,
      profile: importedProfile,
      downloaded: downloadResult.downloaded,
      total: downloadResult.total,
      manualDownloads: downloadResult.manualDownloads,
      format: isCurseForge ? 'curseforge' : 'modrinth',
    };
  } catch (err) {
    console.error('Modpack import failed:', err.message);
    sendModpackImportProgress(e.sender, 'failed', { message: err.message });
    if (importedProfile) {
      try { profileService.deleteProfile(importedProfile.id, false); } catch {}
      try { fs.rmSync(path.join(baseDataDir, 'instances', importedProfile.id), { recursive: true, force: true }); } catch {}
    }
    return { success: false, error: err.message || 'Modpack import failed' };
  } finally {
    if (tempDirectory) {
      try { fs.rmSync(tempDirectory, { recursive: true, force: true }); } catch {}
    }
  }
});

// === Background update download ===
ipcMain.handle('download-update-bg', async (e, downloadUrl) => {
  try {
    if (!downloadUrl) return { success: false, error: 'No URL' };
    const update = await updateService.checkForUpdates().catch(() => null);
    const dest = path.join(baseDataDir, 'update_setup.exe');

    if (bgUpdatePath && fs.existsSync(bgUpdatePath)) {
      return { success: true, path: bgUpdatePath, ready: true };
    }
    if (activeUpdateDownload) {
      await activeUpdateDownload;
      if (bgUpdatePath && fs.existsSync(bgUpdatePath)) {
        return { success: true, path: bgUpdatePath, ready: true };
      }
    }

    if (downloadUrl.match(/^[A-Z]:\\/i) || downloadUrl.startsWith('file://') || downloadUrl.startsWith('\\\\')) {
      const local = downloadUrl.replace(/^file:\/\//i, '');
      if (!fs.existsSync(local)) return { success: false, error: 'Installer not found' };
      const target = update?.version || '';
      if (target && !path.basename(local).toLowerCase().includes(String(target).toLowerCase())) {
        return { success: false, error: `Wrong installer for ${target}` };
      }
    }
    if (fs.existsSync(dest)) { try { fs.unlinkSync(dest); } catch {} }
    activeUpdateProgress = 0;
    activeUpdateDownload = updateService.downloadUpdate(downloadUrl, dest, (pct) => {
      activeUpdateProgress = pct;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-progress', { percent: pct, status: `Downloading update... ${pct}%`, background: true });
    });
    await activeUpdateDownload;
    activeUpdateDownload = null;

    const bgCheck = verifyInstallerHash(dest, update && update.sha256);
    if (!bgCheck.ok) {
      try { fs.unlinkSync(dest); } catch {}
      console.error('[update] rejected background installer:', bgCheck.error);
      return { success: false, error: bgCheck.error };
    }
    bgUpdatePath = dest;
    fs.writeFileSync(path.join(baseDataDir, '.updated'), '1');
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-progress', { percent: 100, status: 'Update ready', background: true, ready: true });
    return { success: true, path: dest, ready: true };
  } catch (err) {
    activeUpdateDownload = null;
    return { success: false, error: err.message };
  }
});

ipcMain.handle('install-bg-update', async () => {
  try {
    const dest = bgUpdatePath || path.join(baseDataDir, 'update_setup.exe');
    if (!fs.existsSync(dest)) return { success: false, error: 'Update not downloaded' };
    const update = await updateService.checkForUpdates().catch(() => null);
    const target = update?.version || '';
    if (target && !path.basename(dest).toLowerCase().includes(String(target).toLowerCase()) && !path.basename(dest).toLowerCase().includes('update_setup')) {
      return { success: false, error: `Wrong installer for ${target}` };
    }
    // Prefer validating against the source we downloaded from
    const installCheck = verifyInstallerHash(dest, update && update.sha256);
    if (!installCheck.ok) {
      try { fs.unlinkSync(dest); } catch {}
      console.error('[update] refusing to run installer:', installCheck.error);
      return { success: false, error: installCheck.error };
    }
    spawn(dest, ['/S', '/currentuser', '/R'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => { app.quit(); }, 1500);
    return { success: true };
  } catch (err) { return { success: false, error: err.message }; }
});

// === Taskbar progress ===
ipcMain.handle('taskbar-progress', (e, pct) => {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (pct === null || pct < 0) mainWindow.setProgressBar(-1);
      else mainWindow.setProgressBar(Math.min(1, Math.max(0, pct / 100)));
    }
  } catch {}
  return true;
});

// === crystall:// deep link ===
function handleDeepLink(url) {
  try {
    if (!url || !url.startsWith('crystall://')) return;
    const rest = url.replace(/^crystall:\/\//i, '');
    const [cmd, ...args] = rest.split('/');
    if (cmd === 'join') {
      const target = args.filter(Boolean).join('/');
      if (!target) return;
      const [host, portStr] = target.split(':');
      const server = { host, port: parseInt(portStr, 10) || 25565 };
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('deep-link', { type: 'join', server });
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    }
  } catch (err) { console.warn('Deep link error:', err.message); }
}

// === Tray ===
let tray = null;
function createTray() {
  try {
    const iconPath = path.join(__dirname, 'icon.ico');
    if (!fs.existsSync(iconPath)) return;
    tray = new Tray(nativeImage.createFromPath(iconPath));
    tray.setToolTip('Crystal Launcher');
    const menu = Menu.buildFromTemplate([
      { label: 'Show Crystal Launcher', click: () => showMainWindow() },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) { mainWindow.hide(); } else { showMainWindow(); }
    });
  } catch (err) { console.warn('Tray error:', err.message); }
}

