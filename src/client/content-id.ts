// @WHAT: Content id of some bytes — what finished files are verified against
// @PART:  client
// @ENTRY: contentId

/** 16-hex content id: the first 8 bytes of SHA-256. Reads the whole blob into memory. */
export async function contentId(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
