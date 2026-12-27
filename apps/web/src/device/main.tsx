import './old-browsers.ts';
import { render } from 'preact';
import '../shared/ui.css';
import './device.css';
import { DeviceApp } from './app.tsx';

const root = document.getElementById('app');
if (root) render(<DeviceApp />, root);
