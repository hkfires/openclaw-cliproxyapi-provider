export async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
	if (!response.body) return Buffer.alloc(0);
	const reader = response.body.getReader();
	let buffer = Buffer.alloc(0);
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return buffer.subarray(0, size);
			const nextSize = size + value.byteLength;
			if (nextSize > maxBytes) {
				void reader.cancel().catch(() => {});
				throw new Error(`Content too large: ${nextSize} bytes (limit: ${maxBytes} bytes)`);
			}
			if (nextSize > buffer.byteLength) {
				// Avoid retaining a separate allocation for every chunk sent by the upstream.
				const grown = Buffer.alloc(Math.min(maxBytes, Math.max(nextSize, buffer.byteLength * 2)));
				grown.set(buffer.subarray(0, size));
				buffer = grown;
			}
			buffer.set(value, size);
			size = nextSize;
		}
	} finally {
		reader.releaseLock();
	}
}

export async function readJsonResponseWithLimit(response: Response, maxBytes: number): Promise<unknown> {
	const body = await readResponseWithLimit(response, maxBytes);
	// Match Response.json() UTF-8 decoding, including removal of a leading BOM.
	return JSON.parse(new TextDecoder().decode(body));
}
