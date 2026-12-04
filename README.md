# X Auto Scroll

A Chrome extension that brings the X (Twitter) phone app's full-screen video feed to desktop: one video at a time, X's own recommendations, scroll for the next one. It also auto-scrolls the timeline hands-free.

![Video feed with the settings menu open](docs/screenshots/feed-settings.jpg)

## Features

- **Video feed.** Opens X's hidden immersive player in full screen on the video you're watching, then keeps going through X's recommended videos.
- **Desktop controls.** Controls appear on mouse move. Click to pause. Settings menu for playback speed and video quality.
- **Keyboard shortcuts.** Match X's own: `Space`/`K` pause, `M` mute, `←`/`→` seek, `J`/`↓` next, `L` like, and more (press `?` in the feed).
- **Full-screen button.** A video's ⛶ button can open the feed instead of plain full screen (on by default, can be switched off).
- **Auto scroll.** Scrolls the timeline at an adjustable speed (`Alt+S`).

<img src="docs/screenshots/popup.png" alt="Extension popup" width="247">

## Install

1. Download or clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick this folder. Requires Chrome 111+.
4. On x.com, scroll to a video and press `Alt+V`, or click its ⛶ button.

## How it works

See **[docs/how-it-works.md](docs/how-it-works.md)** for a flow chart.

## Note

The feed relies on X's internal web app (feature switches, page structure). It doesn't touch credentials or call X's API itself, but an X update can break it. If that happens, the extension falls back to a simpler reel that plays the videos on the current page one at a time.
