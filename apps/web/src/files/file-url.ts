export const buildFileUrl = ({
  baseUrl,
  workspaceId,
  fileId,
  filename,
  download,
}: {
  baseUrl: string
  workspaceId: string
  fileId: string
  filename?: string
  download?: boolean
}) => {
  const root = `${baseUrl.replace(/\/+$/, "")}/f`
  const name = filename ? `/${encodeURIComponent(filename)}` : ""
  const query = download ? "?download=1" : ""
  return `${root}/${encodeURIComponent(workspaceId)}/${encodeURIComponent(fileId)}${name}${query}`
}
