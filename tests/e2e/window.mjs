// An Electron program that only opens the windows a test asks for. See `contentBrowser` in lib.mjs.
import { app, Menu } from 'electron';

Menu.setApplicationMenu(null);
app.on('window-all-closed', () => {});
// On a Mac the Edit menu of a program brings Command-A, and this one has no menus.
app.on('web-contents-created', (_, page) =>
  page.on('before-input-event', (_, key) => {
    if (key.type === 'keyDown' && key.meta && key.key.toLowerCase() === 'a') page.selectAll();
  }),
);
