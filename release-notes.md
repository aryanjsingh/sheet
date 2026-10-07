# Sheet 1.1.5

**Install update** now updates Sheet in place: it downloads and verifies the new version, replaces the app you are running, and restarts it. Nothing is left in Downloads and no second copy of the app is created. Versions 1.1.4 and earlier only downloaded a ZIP, so install 1.1.5 manually once (replace your existing Sheet.app or Sheet folder); later updates install themselves.

The home screen is **Dashboard**, with canvas previews, edited times, and grid/list views. Broken or offline assets still produce usable previews, failed font requests retry after a short cooldown, and previews share the export renderer.

Standalone macOS and Windows apps include the rendering browser and video encoder; Node and a project checkout are not required.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time. The app is ad-hoc signed and is not notarized.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together.

## Join a team

Open **Sheet → Team…** on Mac or **File → Team…** on Windows (the team status pill also opens it). Enter the server address and shared team key from your teammate, your name, and a colour. Your files are shared with the team and theirs appear in Dashboard. Work stays in your local Sheet folder and syncs when you reconnect.
