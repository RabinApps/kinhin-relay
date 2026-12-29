// Reading a connected server's answer without trusting its size: a Worker has 128 MB in all.

// The largest answer Relay reads is a claimed job, which carries its workflow and event.
const MAX_BYTES = 8 * 1024 * 1024;

/** The answer's text. Throws once it's larger than 8 MB. */
export async function readText(response: Response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) return text + decoder.decode();
    size += value.byteLength;

    if (size > MAX_BYTES) {
      // Not awaited: it only frees the connection, and can wait on the server.
      reader.cancel().catch(() => {});
      throw new Error("The server's answer is too large");
    }

    text += decoder.decode(value, { stream: true });
  }
}
