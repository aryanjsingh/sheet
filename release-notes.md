# Sheet 1.1.8

**Present and share designs with clients.** Use the play button to review your boards one screen at a time, then click **Share** in the design toolbar or the presentation view to create a client link.

- **A visible Share button for every design.** Choose screens, a title, and an expiry, create a link, and copy or open it from the same dialog. Sharing from Play starts with the screen set you are presenting. Export remains available from its own toolbar button.
- **Client reviews in the browser.** Links publish a fixed, view-only image snapshot. Clients can navigate screens, fit them to their window, inspect at actual size, and enter fullscreen without installing Sheet. Links default to seven days and can be stopped from the app. Anyone with a link can view its published screens; source files, hidden layers, and the team key are excluded. Later edits require creating a new snapshot.
- **Cernan domain.** Team sync, assets, and client links are available through `https://sheet.cernan.co`. Existing team credentials continue to work, and the previous server address remains available. Existing clients can switch their server in Team settings.
- **Safe full-app reload.** The Reload button and View → Reload Sheet save pending edits and restart the app to load local changes. Designs, team settings, open files, and canvas position are retained; undo history resets. An unfinished save or publication keeps the app open.
- **Rendering and sharing protections.** SVG, CSS token, and font rendering are hardened; published images are normalized; sharing enforces size limits and team authorization. The MCP SDK is updated to 1.32.1.

**Install update** updates Sheet in place: it downloads and verifies the new version, replaces the app you are running, and restarts it. Versions 1.1.4 and earlier only downloaded a ZIP, so install 1.1.5 or later manually once; later updates install themselves.

Standalone macOS and Windows apps include the rendering browser and video encoder; Node and a project checkout are not required.

## Install

- **Mac:** download the arm64 zip for Apple silicon or x64 for an Intel Mac. Unzip, move Sheet.app to Applications, then right-click → Open the first time. The app is ad-hoc signed and is not notarized.
- **Windows:** unzip the Windows x64 download and run Sheet.exe inside the extracted folder. If SmartScreen appears, choose More info → Run anyway. Keep the extracted files together.

## Join a team

Open **Sheet → Team…** on Mac or **File → Team…** on Windows (the team status pill also opens it). Enter the server address and shared team key from your teammate, your name, and a colour. Your files are shared with the team and theirs appear in Dashboard. Work stays in your local Sheet folder and syncs when you reconnect.
