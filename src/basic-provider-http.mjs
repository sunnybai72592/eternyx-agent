export async function readJson(fetcher, url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetcher(url, { ...options, redirect: 'error', signal: controller.signal });
    if (!response.ok) throw Error('HTTP_' + response.status);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1048576) throw Error('RESPONSE_TOO_LARGE');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function validGenerationId(id) {
  return typeof id === 'string' && /^gen-[a-zA-Z0-9_-]{1,120}$/.test(id);
}
