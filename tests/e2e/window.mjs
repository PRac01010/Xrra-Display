// An Electron program that only opens the windows a test asks for. See `contentBrowser` in lib.mjs.
import { app, Menu } from 'electron';

Menu.setApplicationMenu(null);
app.on('window-all-closed', () => {});
