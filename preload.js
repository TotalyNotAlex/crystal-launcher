const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  shell: { openExternal: (url) => ipcRenderer.invoke('open-external', url) },
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  expandWindow: () => ipcRenderer.send('window-expand'),

  checkJava: () => ipcRenderer.invoke('check-java'),
  installJava: () => ipcRenderer.invoke('install-java'),
  browseJava: () => ipcRenderer.invoke('browse-java'),
  onJavaInstallProgress: (cb) => ipcRenderer.on('java-install-progress', (e, d) => cb(d)),

  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  getCurseForgeApiKeyStatus: () => ipcRenderer.invoke('curseforge-api-key-status'),
  saveCurseForgeApiKey: (key) => ipcRenderer.invoke('save-curseforge-api-key', key),

  openGameFolder: () => ipcRenderer.invoke('open-game-folder'),
  openVersionsFolder: () => ipcRenderer.invoke('open-versions-folder'),
  openBackupsFolder: () => ipcRenderer.invoke('open-backups-folder'),
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),
  getLogTail: (lines) => ipcRenderer.invoke('get-log-tail', lines),

  getVersions: () => ipcRenderer.invoke('get-versions'),

  loginMicrosoft: () => ipcRenderer.invoke('login-microsoft'),
  createOfflineAccount: (u) => ipcRenderer.invoke('create-offline-account', u),
  getAccounts: () => ipcRenderer.invoke('get-accounts'),
  saveAccount: (a) => ipcRenderer.invoke('save-account', a),
  removeAccount: (id) => ipcRenderer.invoke('remove-account', id),

  getProfiles: () => ipcRenderer.invoke('get-profiles'),
  saveProfile: (p) => ipcRenderer.invoke('save-profile', p),
  deleteProfile: (id, b) => ipcRenderer.invoke('delete-profile', { profileId: id, backupMods: b }),
  getMods: (id) => ipcRenderer.invoke('get-mods', id),
  toggleMod: (id, f, e) => ipcRenderer.invoke('toggle-mod', { profileId: id, fileName: f, enabled: e }),
  openModsFolder: (id) => ipcRenderer.invoke('open-mods-folder', id),

  launchGame: (pid, aid, server) => ipcRenderer.invoke('launch-game', { profileId: pid, accountId: aid, server }),

  modrinthSearch: (q, facets, offset, index) => ipcRenderer.invoke('modrinth-search', { query: q, facets, offset, index }),
  modrinthProject: (slug) => ipcRenderer.invoke('modrinth-project', slug),
  modrinthVersions: (pid, loaders, gv) => ipcRenderer.invoke('modrinth-versions', { projectId: pid, loaders, gameVersions: gv }),
  modrinthDownload: (url, profileId, fileName) => ipcRenderer.invoke('modrinth-download', { url, profileId, fileName }),
  modrinthInstallModpack: (projectId, versionId, profileId) => ipcRenderer.invoke('modrinth-install-modpack', { projectId, versionId, profileId }),

  getCrashLogs: () => ipcRenderer.invoke('get-crash-logs'),
  crashRecovery: (profileId, action) => ipcRenderer.invoke('crash-recovery', { profileId, action }),

  preflightCheck: (profileId) => ipcRenderer.invoke('preflight-check', { profileId }),
  repairInstallation: (profileId) => ipcRenderer.invoke('repair-installation', { profileId }),
  onRepairProgress: (cb) => ipcRenderer.on('repair-progress', (e, d) => cb(d)),
  getPreviousRelease: () => ipcRenderer.invoke('get-previous-release'),
  installRelease: (downloadUrl, version, sha256) => ipcRenderer.invoke('install-release', { downloadUrl, version, sha256 }),

  getNews: () => ipcRenderer.invoke('get-news'),

  toggleRpc: (enabled) => ipcRenderer.invoke('toggle-rpc', enabled),
  rpcSetView: (view) => ipcRenderer.invoke('rpc-set-view', view),

  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  downloadUpdate: (url) => ipcRenderer.invoke('download-update', url),
  onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (e, d) => cb(d)),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (e, d) => cb(d)),

  getPlaytime: () => ipcRenderer.invoke('get-playtime'),

  getServers: () => ipcRenderer.invoke('get-servers'),
  saveServer: (s) => ipcRenderer.invoke('save-server', s),
  deleteServer: (id) => ipcRenderer.invoke('delete-server', id),

  openSavesFolder: () => ipcRenderer.invoke('open-saves-folder'),
  listWorlds: () => ipcRenderer.invoke('list-worlds'),
  deleteWorld: (id) => ipcRenderer.invoke('delete-world', id),

  getResourcepacksFolder: () => ipcRenderer.invoke('get-resourcepacks-folder'),
  getShaderpacksFolder: () => ipcRenderer.invoke('get-shaderpacks-folder'),
  downloadToFolder: (url, fileName, folderPath) => ipcRenderer.invoke('download-to-folder', { url, fileName, folderPath }),

  curseforgeSearch: (query, classId, offset) => ipcRenderer.invoke('curseforge-search', { query, classId, offset }),
  curseforgeVersions: (slug) => ipcRenderer.invoke('curseforge-versions', slug),
  curseforgeDownload: (fileId, fileName, profileId) => ipcRenderer.invoke('curseforge-download', { fileId, fileName, profileId }),
  copyToMods: (profileId, sourcePath, fileName) => ipcRenderer.invoke('copy-to-mods', { profileId, sourcePath, fileName }),
  backupProfile: (profileId) => ipcRenderer.invoke('backup-profile', { profileId }),

  getTranslations: (lang) => ipcRenderer.invoke('get-translations', lang),
  getLanguages: () => ipcRenderer.invoke('get-languages'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),

  onAuthStatus: (cb) => ipcRenderer.on('auth-status', (e, d) => cb(d)),
  onLaunchProgress: (cb) => ipcRenderer.on('launch-progress', (e, d) => cb(d)),
  onLaunchStatus: (cb) => ipcRenderer.on('launch-status', (e, d) => cb(d)),
  onLaunchLog: (cb) => ipcRenderer.on('launch-log', (e, d) => cb(d)),
  onGlobalError: (cb) => ipcRenderer.on('global-error', (e, d) => cb(d)),
  onModDownloadProgress: (cb) => ipcRenderer.on('mod-download-progress', (e, d) => cb(d)),
  readCrashLog: (fileName) => ipcRenderer.invoke('read-crash-log', fileName),
  getSavedSkins: () => ipcRenderer.invoke('get-saved-skins'),
  saveSkinFile: (name, base64Data) => ipcRenderer.invoke('save-skin-file', { name, base64Data }),
  deleteSkin: (name) => ipcRenderer.invoke('delete-skin', name),
  applyMicrosoftSkin: (skinPath, variant, accountId, remove) => ipcRenderer.invoke('apply-microsoft-skin', { skinPath, variant, accountId, remove }),
  fetchNameMCSkin: (username) => ipcRenderer.invoke('fetch-namemc-skin', username),
  checkModUpdates: (profileId) => ipcRenderer.invoke('check-mod-updates', profileId),
  downloadMcVersion: (version, loaderType) => ipcRenderer.invoke('download-mc-version', { version, loaderType }),
  onMcDownloadProgress: (cb) => ipcRenderer.on('mc-download-progress', (e, d) => cb(d)),

  pingServers: (servers) => ipcRenderer.invoke('ping-servers', servers),
  pingServer: (address, port) => ipcRenderer.invoke('ping-server', { address, port }),
  analyzeCrash: (content) => ipcRenderer.invoke('analyze-crash', content),
  modrinthInstallWithDeps: (url, profileId, fileName, versionId) => ipcRenderer.invoke('modrinth-install-mod-with-deps', { url, profileId, fileName, versionId }),
  listScreenshots: () => ipcRenderer.invoke('list-screenshots'),
  readScreenshot: (name) => ipcRenderer.invoke('read-screenshot', name),
  deleteScreenshot: (name) => ipcRenderer.invoke('delete-screenshot', name),
  openScreenshotsFolder: () => ipcRenderer.invoke('open-screenshots-folder'),
  backupWorld: (id) => ipcRenderer.invoke('backup-world', id),
  exportProfile: (id) => ipcRenderer.invoke('export-profile', id),
  importProfile: () => ipcRenderer.invoke('import-profile'),
  importModpackFile: (kind) => ipcRenderer.invoke('import-modpack-file', kind),
  onModpackImportProgress: (cb) => ipcRenderer.on('modpack-import-progress', (e, d) => cb(d)),
  downloadUpdateBg: (url) => ipcRenderer.invoke('download-update-bg', url),
  installBgUpdate: () => ipcRenderer.invoke('install-bg-update'),
  taskbarProgress: (pct) => ipcRenderer.invoke('taskbar-progress', pct),
  onDeepLink: (cb) => ipcRenderer.on('deep-link', (e, d) => cb(d)),
});
