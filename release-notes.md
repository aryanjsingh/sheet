# Sheet 1.2.0

**A lighter, steadier Sheet with reliable live sync.** Sheet is now a native Rust app on macOS and Windows, team edits arrive live again, and large workspaces open without loading every design into memory.

- **Live sync that keeps up.** Edits from teammates and agents reach your canvas as they happen. The connection sends a heartbeat, so a connection that silently died (sleep, Wi-Fi roaming) is noticed and reopened within about 30 seconds. A change the server refuses is kept on disk and reported instead of dropping the connection, and edits made offline are sent when you reconnect. The cloud server only reloads a team's files when they changed and frees designs nobody has open.
- **Far less memory and a faster start.** Sheet keeps only the designs you have open (or used in the last two minutes) in memory and reads the Dashboard from a small summary cache. With a large workspace, opening the local server went from about half a second and 184 MB to a few milliseconds and 8 MB. The rendering browser and the agent tools load the first time they are needed.
- **Crashes no longer take the window down.** The server runs in its own process. If it ever stops, Sheet restarts it and reloads the editor with your saved work.
- **Native Rust app.** The Mac and Windows apps are now a small Rust ([Tauri](https://tauri.app)) shell using the system web view (WebKit on macOS, WebView2 on Windows) instead of a bundled copy of Chrome for the window. Each app carries its own Node 24 for the server. On Windows the window has no separate title bar: the tabs, Reload and update buttons sit in the top strip with the window buttons beside them. Menu commands are available by shortcut (`Ctrl+T`, `Ctrl+W`, `Ctrl+Shift+W`, `Ctrl+R`, `Ctrl+Shift+O`, `F11`); **Team…** opens from the team status pill.
- **Faster editing on big files.** The editor sends only what changed instead of whole documents, and saves only the designs that were edited. On a 30,000-layer design, changing a colour takes about half the time it did and undo about a quarter, the server applies an edit about four times faster, and only the artboards an edit touched are redrawn. Selecting a layer no longer rebuilds the layers panel or the inspector from scratch.
- **Smooth pan and zoom.** The artwork is moved as one layer while you pan and zoom, and board names are drawn above it at screen size, so a large page pans and zooms at full frame rate on macOS and Windows.
- **Sharper text placement.** Text baselines are measured at a zoom where they can be placed exactly. Before, a page drawn while zoomed far out, or after a font finished loading, could leave some text a pixel off.
- **Instant tab switching.** Switching between open designs (⌃⇧Tab / ⌃Tab or a click) no longer reloads and redraws the whole design. Open tabs keep their canvas, so switching back to a large design dropped from about a second to under 0.2 seconds.

**Install update** in Sheet 1.1.5 or later replaces the old app with this one in place. Designs, team settings and open files carry over. Versions 1.1.4 and earlier need a manual install once.

Standalone macOS and Windows apps include the rendering browser and video encoder; Node and a project checkout are not required.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time. The app is ad-hoc signed and is not notarized.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together. Sheet uses the Microsoft Edge WebView2 Runtime, which Windows 10 and 11 normally include; if Sheet says it is missing, install it from Microsoft and open Sheet again.

## Join a team

Open **Sheet → Team…** on Mac, or click the team status pill at the bottom of the left panel. Enter the server address and shared team key from your teammate, your name, and a colour. Your files are shared with the team and theirs appear in Dashboard. Work stays in your local Sheet folder and syncs when you reconnect.
