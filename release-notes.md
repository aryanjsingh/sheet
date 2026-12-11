# Sheet 2.1.0

**Smaller machines stay cool, and the public repo is ready to build on.**

- **One render at a time on small machines.** Every render (screenshots, exports, video, Dashboard previews) is a full headless browser. Sheet now allows one at a time on machines with four cores or fewer, and keeps the previous two on larger ones. Set `SHEET_RENDER_SLOTS=1..4` to choose yourself.
- **Updates come only from the same developer.** On macOS, an update that would replace a Developer ID-signed Sheet must carry the same Team ID, so a valid-but-foreign signature cannot install itself. Ad-hoc builds keep working as before.
- **A rename no longer leaves the old design behind on Windows.** The old design file was kept when the filesystem reported inode 0 for every file, which Windows does. Only a case-only rename keeps the old name now.
- **Dependency fixes.** The PDF library used to merge exports was updated past a stack-overflow advisory, the `ws` WebSocket library on the team server was updated past an unbounded-pong advisory, and npm and cargo dependencies were refreshed. CI now runs `npm audit` and `cargo audit` so a known advisory fails the build.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together.

**Install update** in Sheet 1.1.5 or later replaces the old app with this one in place. Designs, team settings and open files carry over.

## Join a team

The team server now uses WebSocket and HTTPS on port 443 only; it never opens SSH, SCP, FTP or UDP to your computer. Open **Sheet → Team…** on Mac, or click the team status pill at the bottom of the left panel, and enter the server address and shared team key.
