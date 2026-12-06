import { api } from "@/lib/api"
import type { WorkspaceArtifactView, WorkspaceUpload } from "./types"

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  const stride = 0x8000
  for (let index = 0; index < bytes.length; index += stride) {
    binary += String.fromCharCode(...bytes.subarray(index, index + stride))
  }
  return btoa(binary)
}

/**
 * Upload one file for a pending workspace request in 256 KiB chunks and return
 * the artifact the request can then be approved with.
 */
export async function uploadWorkspaceFile(
  file: File,
  requestId: string
): Promise<WorkspaceArtifactView> {
  const created = await api.post<{ upload: WorkspaceUpload }>(
    "/api/workspace/uploads",
    { requestId }
  )
  const upload = created.upload
  if (!upload?.uploadId) throw new Error("The upload could not be started.")

  const chunkMax =
    Number(upload.chunkMaxBytes) > 0 ? upload.chunkMaxBytes : 256 * 1024
  let offset = 0
  while (offset < file.size) {
    const slice = file.slice(offset, offset + chunkMax)
    const bytes = new Uint8Array(await slice.arrayBuffer())
    const result = await api.post<{
      upload: { uploadId: string; offset: number; size: number }
    }>(
      `/api/workspace/uploads/${encodeURIComponent(upload.uploadId)}/chunks`,
      { offset, data: toBase64(bytes) }
    )
    const next = result.upload?.offset
    if (typeof next !== "number" || next <= offset) {
      throw new Error("The upload did not make progress.")
    }
    offset = next
  }

  const done = await api.post<{ artifact: WorkspaceArtifactView }>(
    `/api/workspace/uploads/${encodeURIComponent(upload.uploadId)}/complete`,
    { name: file.name }
  )
  if (!done.artifact?.artifactId) {
    throw new Error("The upload could not be completed.")
  }
  return done.artifact
}
