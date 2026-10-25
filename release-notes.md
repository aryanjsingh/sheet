# Sheet 2.0.1

**A cool, quiet Dashboard.** Sheet 2.0.0 could keep your Mac busy and warm, and use close to a gigabyte of memory, just from showing the Dashboard. This update fixes that.

- **Thumbnails without the heat.** Each Dashboard thumbnail started a hidden browser twice for every artboard in the file, about two launches a second while the Dashboard was open. That kept macOS system services such as `tccd` and `fontd` near full CPU even though Sheet itself looked idle. A thumbnail now uses one browser and a single capture, however many artboards the file has. On a 333-artboard design, its thumbnail went from 666 browser launches over several minutes to one launch and under 3 seconds.
- **Thumbnails are remembered.** Thumbnails are saved in your Sheet folder (`.sheet/cache/file-previews`) and drawn again only after that file changes. Reopening Sheet shows them instantly, with no rendering at all: 52 thumbnails load in 0.3 seconds.
- **Scrolling away stops the work.** A thumbnail that is no longer needed, because you scrolled past it or opened a file, stops rendering straight away instead of finishing in the background. Only one thumbnail renders at a time.
- **Quitting is quick and leaves nothing behind.** Quitting no longer waits for thumbnails or exports in progress, and it ends any rendering browser or video encoder it started. Before, quitting while a thumbnail was rendering could wait a long time, and could leave hidden browsers running and holding memory after the app closed.

The first time you open the Dashboard after updating, each file's thumbnail is drawn once.

**Install update** in Sheet 1.1.5 or later replaces the old app with this one in place. Designs, team settings and open files carry over. Versions 1.1.4 and earlier need a manual install once.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time. The app is ad-hoc signed and is not notarized.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together. Sheet uses the Microsoft Edge WebView2 Runtime, which Windows 10 and 11 normally include; if Sheet says it is missing, install it from Microsoft and open Sheet again.

## Join a team

Open **Sheet → Team…** on Mac, or click the team status pill at the bottom of the left panel. Enter the server address and shared team key from your teammate, your name, and a colour. Your files are shared with the team and theirs appear in Dashboard. Work stays in your local Sheet folder and syncs when you reconnect.
