// @ts-nocheck: electron is not a dependency; the file runs in the Electron of the test
// A window with one web page, for the tests of the web view contexts
const path = require('node:path');
const {app, BrowserWindow} = require('electron');

app.whenReady().then(() => {
  const window = new BrowserWindow({width: 600, height: 400, title: 'Hybrid fixture'});
  window.loadFile(path.join(__dirname, 'index.html'));
});
app.on('window-all-closed', () => app.quit());
