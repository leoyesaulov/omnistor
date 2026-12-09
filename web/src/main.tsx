/** Bundle entry point. Mounted by web/index.html via a single external module script. */
import { render } from 'preact';
import { App } from './app.tsx';

const mount = document.getElementById('app');
if (mount) {
  render(<App />, mount);
} else {
  // Should be impossible: index.html always ships the mount point.
  document.body.textContent = 'Omnistor could not start: #app is missing.';
}
