export async function parseScannerResponse(response) {
  let body;
  try {
    body = await response.text();
  } catch {
    throw new Error('The scanner response was interrupted. Please try the scan again.');
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    const contentType = response.headers?.get?.('content-type') || 'unknown content type';
    const excerpt = body.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (response.status === 413) {
      throw new Error('The scanner response was too large. Try a smaller page or turn off some asset options.');
    }
    const detail = excerpt ? ` Response: ${excerpt}` : '';
    throw new Error(`The scanner returned an unreadable response (HTTP ${response.status}, ${contentType}).${detail}`);
  }

  if (!response.ok) {
    const error = new Error(payload?.error || `Scan failed (HTTP ${response.status}).`);
    error.code = payload?.code || 'SCAN_FAILED';
    error.status = response.status;
    throw error;
  }
  if (!payload || typeof payload !== 'object' || typeof payload.html !== 'string') {
    throw new Error('The scanner response was incomplete. Please try the scan again.');
  }
  return payload;
}
