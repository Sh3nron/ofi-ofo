import { tools as adb } from "./adb.ts"
import { tools as homeAssistant } from "./homeassistant.ts"
import { tools as http } from "./http.ts"
import { tools as network } from "./network.ts"
import { tools as system } from "./system.ts"
import { tool as androidScreenshot } from "../home/android-screenshot.ts"
import { tool as cameraSnapshot } from "../home/camera-snapshot.ts"
import { tool as announce } from "../home/announce.ts"
import { tool as homeEvents } from "../home/event-history.ts"
import { tool as listDevices } from "../home/list-devices.ts"
import { tool as mediaControl } from "../home/media-control.ts"
import { tool as nasSearch } from "../home/nas-search.ts"
import { tool as printJob } from "../home/print-job.ts"
import { tool as roomState } from "../home/room-state.ts"
import { tool as runScene } from "../home/run-scene.ts"
import { tool as androidReadScreen } from "../home/android-read-screen.ts"
import { tool as androidImportPhotos } from "../home/android-import-photos.ts"
import { tools as browserTools } from "../home/browser.ts"
import { tool as desktopAssist } from "../home/desktop-assist.ts"
import { desktopTools } from "../desktop/tools.ts"
import { tool as localArchiveInspect } from "../home/local-archive-inspect.ts"
import { tool as localCompareDocuments } from "../home/local-compare-documents.ts"
import { tool as localDocumentProcess } from "../home/local-document-process.ts"
import { tool as localEbookLookup } from "../home/local-ebook-lookup.ts"
import { tool as localPickFile } from "../home/local-pick-file.ts"
import { tool as localQueryTable } from "../home/local-query-table.ts"
import { tool as localReadArtifact } from "../home/local-read-artifact.ts"
import { tool as localRedactDocument } from "../home/local-redact-document.ts"
import { tool as localRepoReview } from "../home/local-repo-review.ts"
import { tool as localRestoreFile } from "../home/local-restore-file.ts"
import { tool as localSearchMailArchive } from "../home/local-search-mail-archive.ts"
import { tool as localTranscribeRecording } from "../home/local-transcribe-recording.ts"
import { tool as localVerifyCopy } from "../home/local-verify-copy.ts"
import { tool as localVideoClip } from "../home/local-video-clip.ts"
import { tool as localVideoContactSheet } from "../home/local-video-contact-sheet.ts"
import { tool as photoLibraryFind } from "../home/photo-library-find.ts"
import type { ToolDefinition } from "../types.ts"

export const allTools: ToolDefinition[] = [
  ...system,
  ...network,
  ...http,
  ...adb,
  ...homeAssistant,
  listDevices,
  roomState,
  homeEvents,
  runScene,
  androidScreenshot,
  cameraSnapshot,
  mediaControl,
  announce,
  printJob,
  nasSearch,
  androidReadScreen,
  ...browserTools,
  desktopAssist,
  ...desktopTools,
  localPickFile,
  localQueryTable,
  localReadArtifact,
  localDocumentProcess,
  localTranscribeRecording,
  localVideoClip,
  localRepoReview,
  photoLibraryFind,
  localRestoreFile,
  androidImportPhotos,
  localArchiveInspect,
  localCompareDocuments,
  localVideoContactSheet,
  localSearchMailArchive,
  localVerifyCopy,
  localRedactDocument,
  localEbookLookup,
]
