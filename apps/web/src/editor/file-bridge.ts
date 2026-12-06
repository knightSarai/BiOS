type FileBlockKind = "image" | "file"

type FileBlockStatus = "loading" | "uploading" | "ready" | "error" | "missing"

// What a file block shows: the local upload while it runs, then the stored file row.
type FileBlockState = {
  status: FileBlockStatus
  filename: string
  mimeType: string
  sizeBytes: number | null
  width: number | null
  height: number | null
  thumbhash: string | null
  progress: number
  error: string | null
  previewUrl: string | null
  openUrl: string | null
  downloadUrl: string | null
  retry: (() => void) | null
}

type StartedUpload = { fileId: string; kind: FileBlockKind }

type FileBridge = {
  observe: (
    fileId: string,
    onChange: (state: FileBlockState) => void
  ) => () => void
  startUploads: (files: File[], preferred?: FileBlockKind) => StartedUpload[]
  pickFiles: (kind: FileBlockKind, onPicked: (files: File[]) => void) => void
  clearUpload: (fileId: string) => void
  onFileIdChange: (listener: (from: string, to: string) => void) => () => void
}

export type {
  FileBlockKind,
  FileBlockState,
  FileBlockStatus,
  FileBridge,
  StartedUpload,
}
