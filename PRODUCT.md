# Downany

Downany is a macOS-first desktop downloader built with Electron, React and a Python/yt-dlp sidecar. Its core job is to turn a supplied link into a local, inspectable file, while keeping status, failures and next actions clear. Existing queue, collections, history, search, output inspection, editing and settings remain part of the product.

## Current design brief

The user selected **汇流 / Current** after comparing brand and interface concepts, and requested both a new palette and logo. Use a cobalt ribbon-d mark, cool neutral surfaces, ink text and persistent left navigation. The task list is the working center; the right inspector prioritizes the selected task's real state and next action. Do not invent download progress, successful output or source support.

The first acceptance slice includes desktop branding, task workbench, secondary navigation and shared light/dark settings colors. Preserve existing business logic and keyboard paths. Large previews belong to completed local media, not unfinished downloads. Advanced metadata stays behind disclosure. Narrow windows must retain usable navigation and independent scrolling.

## Boundaries

Work in an isolated copy and profile. No installation overwrite, push, release or deployment. Preserve existing data and source work. Provide a continuous native-operation video for user acceptance; identify local test media, real download activity and simulated fixture states separately. This visual iteration does not prove third-party site compatibility or resolve the outstanding Douyin issue.
