# Sheet 1.1.7

**Copy a link to any board or layer.** Right-click a selection on the canvas or in the Layers panel and choose **Copy link**. Multiple selected layers are included in one link. Open the link while Sheet is running to jump to the right file and page, select the targets, and zoom to them.

**Give your agent an exact reference.** Paste the link into your conversation. Sheet's existing `open_file` tool accepts the entire URL and returns the exact layer IDs, names, and containing artboards. Links survive renames and moves within a file; deleted or unavailable targets produce a clear error. The file must be available on the receiving computer, locally or through team sync. These links do not publish designs or grant access.

**Install update** updates Sheet in place: it downloads and verifies the new version, replaces the app you are running, and restarts it. Versions 1.1.4 and earlier only downloaded a ZIP, so install 1.1.5 or later manually once; later updates install themselves.

Standalone macOS and Windows apps include the rendering browser and video encoder; Node and a project checkout are not required.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time. The app is ad-hoc signed and is not notarized.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together.

## Join a team

Open **Sheet → Team…** on Mac or **File → Team…** on Windows (the team status pill also opens it). Enter the server address and shared team key from your teammate, your name, and a colour. Your files are shared with the team and theirs appear in Dashboard. Work stays in your local Sheet folder and syncs when you reconnect.
