# VSCodroid Neo Privacy Policy

VSCodroid Neo is a personal fork of [VSCodroid](https://github.com/rmyndharis/VSCodroid) by Yudhi Armyndharis and the VSCodroid Community (MIT license). Modified with AI.

## What the app does not do

- It has no account, no advertising and no analytics. The editor's own telemetry is switched off in the shipped product settings (`enableTelemetry: false`, `telemetryOptIn: false`), and the telemetry endpoint Microsoft builds use does not appear in the shipped code.
- Crash logs are written only to the app's private storage on your phone. They leave the phone only if you create a bug report and share it yourself.
- The bundled Copilot extension is disabled on Android by this fork.

## Permissions the app asks for, and why

- **Internet**: to download extensions, toolchains, libraries and updates when you ask for them, and for the language servers and Git to reach the network.
- **Install packages**: only to open the Android installer for an update you downloaded from the Updates screen.
- **All files access** (asked once, on first launch): so File > Open Folder can work on your shared storage. You can refuse it.
- **Notifications and a foreground service**: to keep the editor running and to show its status.

## Connections the app makes (only when you use the feature)

- **GitHub** (`api.github.com`, `github.com`): the Updates screen reads the releases of ONRIR/VSCodroid-Neo and of the original VSCodroid project; toolchain packs and libraries download from GitHub; library search uses GitHub too.
- **vcpkg list** (`vcpkg.roundtrip.dev`, a third-party site): the library search, cached on the phone for 7 days.
- **Open VSX** (`open-vsx.org`): the extension gallery.
- **Package sources for tools you run yourself** (for example PyPI, npm, Termux mirrors).
- The sites you open and the commands you run in the terminal are your own traffic.

Those servers see your IP address and the request, as any website does. The app sends no personal data of its own to the fork's author.

## Your files

Your code and projects stay on your phone. The app does not upload them.

## What this policy is based on, and what is not verified

This text comes from reading the app's code, the manifest and the shipped settings (December 2026, build 19). It has not been confirmed by a live network capture on a phone. If that capture ever shows a connection not listed here, this page will be corrected.

## Contact

[github.com/ONRIR/VSCodroid-Neo](https://github.com/ONRIR/VSCodroid-Neo) (issues).
