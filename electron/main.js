import { app, BrowserWindow } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Helps with Windows keyboard-focus bugs in Electron
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false, // wait until ready
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });

  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    win.loadURL('http://localhost:5173');
    win.webContents.openDevTools();
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  const forceFocus = () => {
    if (win.isDestroyed()) return;
    win.blur();
    setTimeout(() => {
      if (win.isDestroyed()) return;
      win.focus();
      win.webContents.focus();
    }, 100);
  };

  win.once('ready-to-show', () => {
    win.show();
    forceFocus();
  });

  win.webContents.on('did-finish-load', () => {
    setTimeout(forceFocus, 300);
    setTimeout(forceFocus, 1000);
  });

  win.on('focus', () => {
    win.webContents.focus();
  });

  win.webContents.on('devtools-closed', forceFocus);
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});