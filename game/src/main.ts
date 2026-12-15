// Browser entry point: mounts the BeatPilot app into #app.
// URL parameters (handy for demos / GIF capture):
//   ?song=<chartId>&mode=watch|play   start a song directly after loading
import './ui/ui.css';
import { App, type PlayMode } from './app';
import { registerServiceWorker } from './pwa/register';

const root = document.getElementById('app');
if (!root) throw new Error('#app element missing');

const app = new App({ root });
(window as Window & { beatpilot?: App }).beatpilot = app;

void app.init().then(() => {
  const params = new URLSearchParams(location.search);
  const song = params.get('song');
  if (song && app.state === 'title') {
    const mode: PlayMode = params.get('mode') === 'play' ? 'play' : 'watch';
    void app.startSong(song, mode);
  }
});

void registerServiceWorker();
