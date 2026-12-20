<p align="center">
  <img src="docs/media/eremite.svg" width="100%" alt="Eremite">
</p>

<h1 align="center">From a note to the next action</h1>

<p align="center">
  Eremite 2.0.1 is a personal workspace for files, links and tasks. Keep the source within reach as you move between devices.
</p>

<p align="center">
  <a href="#workspace-tour">Tour</a> · <a href="#design-and-engineering">Engineering</a> · <a href="#get-started">Get started</a> · <a href="README.md">中文</a>
</p>

<img src="cloud/web/eremite-product-hero.webp" width="100%" alt="Desktop library with photography notes, a class schedule, an equipment list and reference links">

<p align="center"><sub>Windows　 /　 Web　 /　 Mobile browsers</sub></p>

<p align="center"><a href="https://github.com/W-SING-HUNG/Eremite/releases">Download the source and read the release notes ↗</a></p>

## Workspace tour

**Photograph the same building in front light, side light and backlight on Saturday morning.** The assignment fits on one line. The examples are on the web, the instructor’s advice is in a Markdown file, and the equipment checklist is somewhere in your downloads.

Start in the library when you’re studying. Open the course project when you plan the shoot. On location, go straight to the task. Each view takes you back to the same material.

### 01　Find the right note

Save a link during class. Add your notes and the schedule later. Files can stay in the library until you’re ready to move them into a project together.

Press <kbd>Ctrl</kbd> + <kbd>K</kbd> and type 摄影, the Chinese word for photography. The same panel can open the note, take you to the course project or jump to the task of assembling an architectural photography portfolio.

<img src="docs/media/desktop-commands.png" width="100%" alt="Command palette with matching documents, a project and a task">

<p align="center"><kbd>↑</kbd> <kbd>↓</kbd> Select　　<kbd>Enter</kbd> Open　　<kbd>Esc</kbd> Return</p>

**Projects give materials a home. Tags give you another way to find them.** Keep the lecture notes in your course project and the itinerary in a travel project. Tag both sets of references with “Architecture” to bring them together when choosing a location.

### 02　Read the original and keep a version

The viewer puts the note in the center, neighboring files on the left and the original’s version, format and size on the right. Collapse the details to give the text more room, or switch to the equipment list without returning to the library.

<img src="cloud/web/eremite-tour-viewer.webp" width="100%" alt="Light and Composition open in the viewer, with a file list and version 1 information">

The lesson explains how side light brings out texture and backlight outlines a building. Save this version for offline reading before leaving for the shoot.

Back at your desk, add focal lengths, times and observations. Saving the text creates a new version. Restoring the original lesson later creates another version, so the field notes stay in the history.

[Explore the viewer and file history](docs/workspace.md)

### 03　Plan the day across projects

The course project shows just the photography assignments. The action list brings them together with travel bookings and a reading list. Set priorities and dates to decide what comes first.

<img src="cloud/web/eremite-tour-automation.webp" width="100%" alt="Five tasks from three projects, with linked material counts on the right">

Link the composition guide to the weekly exercise. On location, open it from the task. After the shoot, the completed action still leads back to its references.

### 04　Take the project with you

<p align="center">
  <a href="docs/media/mobile-project-content.png"><img src="docs/media/mobile-project-content.png" width="30%" alt="Three course references on a phone"></a>
  <a href="docs/media/mobile-project-actions.png"><img src="docs/media/mobile-project-actions.png" width="30%" alt="Assignments for the same photography course"></a>
  <a href="cloud/web/eremite-mobile-viewer.webp"><img src="cloud/web/eremite-mobile-viewer.webp" width="30%" alt="Reading field notes on a phone and keeping a version offline"></a>
</p>

<p align="center"><sub>Browse references　 /　 Check assignments　 /　 Read in the field</sub></p>

The mobile layout keeps the project in view as you switch between materials, actions and tools. The bottom navigation takes you to the other parts of the workspace.

Sign in online to authorize a new device. The file list syncs with your account. Choose which originals to keep offline on each device before you leave.

### 05　Ask a question in context

Select a document and open **Ask Eremite**. Expand the context panel to review the materials for this conversation. The selected context goes to the configured model service. Reading the body of a PDF or Word document requires permission for that request.

<p align="center">
  <img src="cloud/web/eremite-ask.webp" width="410" alt="Example conversation about reading a photography note offline"><br>
  <sub>Sample conversation　 /　 Keeping a note offline</sub>
</p>

Try turning the lesson into a plan for the shoot.

> Based on this note, suggest three exercises for Saturday. For each exercise, specify the lighting, where to place the camera and which settings to record.

Suggested actions start as drafts. Check the titles, dates and linked sources, then confirm the ones you want on the action list. Return to the conversation when you’re ready to discuss the results.

### 06　Prepare a portfolio

Open the automation center to export the field notes as a Word document, convert selected photos for the web or extract a few pages from the course handout to include in the portfolio.

<img src="docs/media/desktop-tools.png" width="100%" alt="Automation center showing action drafts, the file converter, PDF tools and source selection">

| Task | Operations | Engine |
| :--- | :--- | :--- |
| Images | Convert between PNG, JPEG, WebP and AVIF | Sharp |
| Notes | Markdown to HTML or DOCX, HTML to Markdown | Pandoc |
| Handouts | DOCX, XLSX or PPTX to PDF | LibreOffice |
| PDF pages | Merge, split, extract, rotate and reorder | qpdf |

Review the source version and destination before starting. The run history links back to the source and the result. Browsers and phones can submit work to a configured Windows runner.

[Explore 18 conversions](src/modules/automations/tools/file-converter/accepted-capabilities.json) · [Set up file tools](docs/tools.md)

## Offline work and recovery

**What if you edit the same assignment on your phone and computer before the phone reconnects?**

The device keeps pending operations locally. On reconnect, the service checks the version each edit started from. A conflict view shows local and server values side by side. Where field selection is available, you can reapply just the parts you intended to change.

| Situation | Where to go |
| :--- | :--- |
| An upload was interrupted | Open local originals to resume the upload or download the copy on this device. |
| A text edit is still a draft | Reopen the editor, review the draft and save it as a new version. |
| You’re switching devices | Check pending changes and export synced materials from account settings. |
| You reset your password | Keep the encrypted copy and sync again. If you recover the old password, export the remaining local edits from that copy. |

[Compare a workspace export with a local recovery copy](docs/recovery.md)

## Design and engineering

A **material** holds content and its source. A **project** groups related materials and tasks. An **action** records what to do next. Separate file histories keep references useful as documents evolve and let tools identify the exact version used for a run.

### One workspace across devices

Browsers and phones keep a local replica in IndexedDB. The Windows client uses SQLite and protects device credentials with DPAPI. Both share a React interface and sync protocol. The service separates searchable metadata from original files and calculates SHA-256 during upload.

- [Workspace entry](cloud/web/unified-app.mjs) · [Data flow](docs/architecture.md)
- [Browser replica](cloud/sync/indexed-replica.mjs) · [Windows replica](cloud/sync/sqlite-replica.mjs)

### Three implementation details

<details>
<summary><b>What prevents a duplicate action when a connection drops?</b></summary>

An operation gets an identifier when it enters the device queue. If the service saves the action but the receipt never arrives, the device retries with the original identifier. The service recognizes the operation and can return its result. The device updates the queue when it receives the matching receipt.

[Sync service](cloud/sync/service.mjs) · [Multi-device tests](tests/unified-sync-http.test.mjs)

</details>

<details>
<summary><b>What if the output folder moves before a retry?</b></summary>

A parent folder may have moved or been renamed since the first attempt. The tool checks the destination again. A path digest keeps this information compact even in deep trees. The corresponding test builds a 320-level folder hierarchy and exercises both image conversion and PDF processing after path changes.

[Retry records](src/modules/automations/tools/retry-snapshot.ts) · [Deep folder tests](tests/tool-run-retry-deep-folders.test.mjs)

</details>

<details>
<summary><b>What happens if the application stops during an upload?</b></summary>

An interruption can fall between staging the file, checking its contents and saving the record. A file journal guides recovery. Tests terminate the writer at different stages, reopen the dataset and compare records with files on disk.

[Interruption tests](tests/cloud-files-safety.test.mjs) · [Consistency tests](tests/cloud-files-consistency.test.mjs)

</details>

## Get started

Install **Node.js 24.23.0** and Git for Windows on Windows x64. Open PowerShell in the source directory and build the application.

```powershell
npm.cmd ci
npm.cmd ci --prefix cloud --ignore-scripts
npm.cmd run build
```

**Run a temporary service**　`npm.cmd run dev` starts a local HTTPS session with a test mailbox. Type `stop` to end the session and remove its data. [Development workflow](docs/start.md)

**Explore the sample workspace**　Follow the [setup guide](docs/start.md) to prepare WSL 2 and WSLg. The sample includes eight items. Search for 摄影课程 and switch between the actions and materials in the course project.

**Connect your own service**　Follow the [deployment guide](docs/deployment.md) to configure HTTPS, email and storage. The Windows client and browsers use the same site. Account pages and email support Chinese and English. The workspace interface and detailed guides are in Chinese.

## Resources

| Using Eremite | Development |
| :--- | :--- |
| [Organizing materials](docs/workspace.md) | [Architecture and source map](docs/architecture.md) |
| [Conversions and PDF tools](docs/tools.md) | [Building the PDF component](docs/pdf-core.md) |
| [Offline recovery](docs/recovery.md) | [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) |

---

<p align="center">
  <b>Chenghang Weng · 翁成航</b><br>
  <a href="https://github.com/W-SING-HUNG">@W-SING-HUNG</a>
  &nbsp; · &nbsp; <a href="LICENSE">Apache 2.0</a> &nbsp; · &nbsp; <a href="NOTICE">Attribution</a>
  &nbsp; · &nbsp; <a href="THIRD-PARTY-NOTICES.md">Third-party notices</a>
  &nbsp; · &nbsp; <a href="SUPPORT.md">Support</a>
</p>
