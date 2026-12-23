# StormCenter

Severe weather broadcast overlays and control panel for OBS — live National Weather Service warnings, chaser cams, a scrolling alert ticker, branded scene transitions, and a full control panel, all in one Windows app.

## Screenshots

**Alert Focus** — featured warning, other active warnings, banner and ticker over your live radar

![Alert Focus scene over live radar](docs/screenshots/alert-focus.png)

**Current Situation** — every active tornado, severe thunderstorm and flash flood warning at a glance

![Current Situation scene](docs/screenshots/current-situation.png)

**Control Panel** — switch scenes, pick the featured warning, set transitions and branding

![StormCenter control panel](docs/screenshots/control-panel.png)

## Download

**[⬇ Download the latest StormCenter installer](https://github.com/gamerguy24/Storm-Center/releases/latest)**

Run `StormCenter-Setup.exe` once. StormCenter installs, opens, and keeps itself up to date automatically.

> Windows may show **"Windows protected your PC"** the first time. Click **More info → Run anyway**.

## Set up OBS

1. Open StormCenter.
2. In OBS, add a **Browser** source.
3. Paste the URL from the **OBS Browser Source** box in StormCenter (`http://localhost:8787/overlay.html`) and set the size to **1920 × 1080**.

Put your radar (RadarScope, RadarOmega, GRLevel3, etc.) below the StormCenter source — the overlay is transparent where the radar shows through.

Closing the StormCenter window keeps it running in the system tray so your overlay stays live. Right-click the tray icon to quit.

## Requirements

- Windows 10 or 11 (64-bit)
- OBS Studio
- An internet connection (weather alerts and updates)

---

## Copyright

**Copyright © 2026 Echo Radar WX. All rights reserved.**

StormCenter is protected by **Coders Protection**.

This software, including its source code, design, graphics, and documentation, is the proprietary property of Echo Radar WX. It is protected as an original work of authorship under the United States Copyright Act, **Title 17 of the United States Code** ([17 U.S.C. § 102](https://www.law.cornell.edu/uscode/text/17/102)), and by international copyright treaties.

Under [17 U.S.C. § 106](https://www.law.cornell.edu/uscode/text/17/106), Echo Radar WX holds the exclusive rights to reproduce, adapt, distribute, and display this work. No part of it may be copied, modified, distributed, sold, sublicensed, reverse-engineered, or used to create derivative works without prior written permission from Echo Radar WX. **No license is granted** by making this software or its source code available.

Unauthorized copying, redistribution, or use of this software is strictly prohibited and constitutes copyright infringement under [17 U.S.C. § 501](https://www.law.cornell.edu/uscode/text/17/501). Infringers may be subject to:

- court orders stopping the infringement ([§ 502](https://www.law.cornell.edu/uscode/text/17/502)) and seizure of infringing copies ([§ 503](https://www.law.cornell.edu/uscode/text/17/503));
- actual damages and profits, or statutory damages of up to **$150,000 per work** for willful infringement ([§ 504](https://www.law.cornell.edu/uscode/text/17/504));
- court costs and attorney's fees ([§ 505](https://www.law.cornell.edu/uscode/text/17/505));
- criminal penalties for willful infringement ([§ 506](https://www.law.cornell.edu/uscode/text/17/506)).

For permissions, contact Echo Radar WX.
