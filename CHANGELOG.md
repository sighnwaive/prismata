# Changelog

All notable changes to this project will be documented in this file.

The format is based on Keep a Changelog and this project adheres to Semantic Versioning.

## [0.1.8]

### Added

- Added a clickable green "(update)" link next to the version number in the desktop panel that appears when an update is available and opens the release page.
- Added always-on raw Joystick socket event logging, exported with error logs.

## [0.1.7]

### Added

- Added persistent follower and subscription counts per app run session, stored across restarts (history only for now).
- Added per-session token totals accumulated from tip events, stored across restarts (history only for now).
- Added a text-only per-session display of follower, subscriber, and token totals in the desktop panel.
- Added an info icon on each TODO row that reveals task details on hover and opens a details modal on click.

### Fixed

- Fixed styling with existing info buttons.

## [0.1.6]

### Added
- Added a persistent Activity Feed for follows and subscriptions, retaining the latest 200 events.
- Added Joystick messages over ActionCable.
- Added a version check at startup.

## [0.1.5]

### Added
- Added the ability to download debug logs to send to the developer.

### Fixed
- Fixed slash command names containing “s” being rejected as multi-word names.
- Invalid multi-word command names now show an error and restore the previous name without deleting the command.

## [0.1.4]

### Added
- Added configurable prefixed chat commands and response templates.

## [0.1.2]

### Added
- Reworked the automation and reminder UI.
- Improved reminder, TODO, and error feedback.

## [0.1.1]

### Added
- Added an upcoming features section to the website.
- Added round-robin reminder messages.

### Fixed
- Fixed incorrect TODO entries.

## [0.1.0]

### Added
- Launched the app and its hosted website.
- Improved the website theme, text scaling, and copy.

### Fixed
- Fixed Windows installer dependency detection and website title sizing.
