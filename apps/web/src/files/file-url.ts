export const buildFileUrl = ({
  baseUrl,
  workspaceId,
  fileId,
  filename,
  download,
}: {
  baseUrl: string | null
  workspaceId: string
  fileId: string
  filename?: string
  download?: boolean
}) => {
  const root = baseUrl ? `${baseUrl.replace(/\/+$/, "")}/f` : "/api/files"
  const name = filename ? `/${encodeURIComponent(filename)}` : ""
  const query = download ? "?download=1" : ""
  return `${root}/${encodeURIComponent(workspaceId)}/${encodeURIComponent(fileId)}${name}${query}`
}
