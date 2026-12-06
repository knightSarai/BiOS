const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

// A dev server started on another port is called back on the port it was reached on. Anywhere
// else the Host header is the client's to choose, so a production server always calls its
// configured origin.
export const ssrCallOrigin = (input: {
  isDev: boolean
  requestUrl: URL | null
  configured: string
}) =>
  input.isDev && input.requestUrl !== null && LOOPBACK_HOSTS.has(input.requestUrl.hostname)
    ? input.requestUrl.origin
    : input.configured
