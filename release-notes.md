# Sheet 2.0.0

**Sheet is now Rust from end to end.** The server, the MCP tools and the editor itself are native Rust (the editor runs as WebAssembly in the system web view). The app no longer contains Node or Electron; it bundles only the rendering browser for exports and ffmpeg for video.

- **One process, no Node.** The HTTP and MCP service runs inside the app instead of as a separate Node server, so there is nothing to start, crash or restart separately. Stdio-only agents can use the bundled `sheet-mcp` bridge (`Sheet.app/Contents/MacOS/sheet-mcp` on Mac, `sheet-mcp.exe` next to `Sheet.exe` on Windows). The HTTP endpoint is unchanged: `http://127.0.0.1:4317/mcp`.
- **Large designs stay responsive.** The editor receives only what changed, not the whole design, on every edit. Edits that only change existing layers (renames, styles, text) are applied in place. On a 4 MB test design:
  - opening it went from 8.7 s to 0.06 s;
  - an update from a teammate shrank from 3.9 MB to about 1 KB;
  - 20 renames arriving from a teammate went from a 9.7-second freeze to under 0.2 s of total work;
  - selecting a layer takes about 2 ms.
- **Steady pan and zoom.** Zooming no longer repaints the whole design on every step, which made boards flash blank and the panels flicker while zooming quickly. On the same design, 60 rapid zoom steps went from 11 s of blocked work to 0.2 s.
- **Spectrum interface.** A dark-only workspace with a floating tool dock, command search (`⌘K` / `Ctrl+K`), and refreshed layers, properties, menus and dialogs. Interface text no longer shows a text cursor or starts a selection when you press it.
- **Same files and settings.** Designs, assets, exports and team settings stay in your Sheet folder in the same format, so 2.0 opens your existing work and reconnects to your team with the settings you already saved.

**Install update** in Sheet 1.1.5 or later replaces the old app with this one in place. Designs, team settings and open files carry over. Versions 1.1.4 and earlier need a manual install once.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time. The app is ad-hoc signed and is not notarized.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together. Sheet uses the Microsoft Edge WebView2 Runtime, which Windows 10 and 11 normally include; if Sheet says it is missing, install it from Microsoft and open Sheet again.

## Join a team

Open **Sheet → Team…** on Mac, or click the team status pill at the bottom of the left panel. Enter the server address and shared team key from your teammate, your name, and a colour. Your files are shared with the team and theirs appear in Dashboard. Work stays in your local Sheet folder and syncs when you reconnect.
