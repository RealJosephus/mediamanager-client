// Firefox can read the bytes of a request without exposing Request.body.
// Preserve explicit strings, including an empty one, and read other BodyInit
// variants after Request has applied its encoding and multipart boundary.
export async function requestBody(request: Request, init?: RequestInit): Promise<string | ArrayBuffer | undefined> {
  if (typeof init?.body === 'string') return init.body;
  if (request.method === 'GET' || request.method === 'HEAD' || request.body === null && init?.body == null) return;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength || request.body || init?.body != null) return bytes;
}
