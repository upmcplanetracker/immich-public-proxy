/*
  What a file from Immich has to look like before a visitor gets it as a photo.
*/

/**
 * Sent with every file request. `fetch` asks for compression by default and
 * unpacks it, but leaves the packed `Content-Length` in place, which would cut
 * the visitor's file off at that size.
 */
export const FILE_REQUEST_HEADERS = { 'accept-encoding': 'identity' }

/**
 * Whether a successful answer can be a photo or a video. A login or error page
 * at Immich's address also answers 200, and would be cached for a day, or
 * zipped, under the photo's name.
 */
export function isFileResponse (response: globalThis.Response): boolean {
  const type = (response.headers.get('content-type') || '').toLowerCase()
  return !type.startsWith('text/html') && !type.startsWith('application/json')
}
