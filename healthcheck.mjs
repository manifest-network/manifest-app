const port = process.env.PORT || '3000';
const url = `http://127.0.0.1:${port}/healthz`;

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  const body = (await response.text()).trim();
  if (!response.ok || body !== 'ok') {
    console.error(`[healthcheck] unexpected response: HTTP ${response.status} (${body})`);
    process.exit(1);
  }
} catch (error) {
  console.error(`[healthcheck] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
