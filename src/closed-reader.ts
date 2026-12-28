type Output = {
	on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown
}

const READER_GONE = new Set([
	'EPIPE',
	'ERR_STREAM_DESTROYED',
])

/**
 * Lets the run finish when whoever reads its output stops reading first —
 * `turystack-proof structure | head`. Node raises the closed pipe as an
 * unhandled `error` event, which would kill the process with a stack trace
 * and exit 1 before the verdict is decided; here the rest of the output is
 * dropped instead, and the exit code stays the verdict's. Any other write
 * failure still throws.
 */
export function survivesClosedReader(output: Output): void {
	output.on('error', (error) => {
		const readerGone = READER_GONE.has(error.code ?? '')

		if (!readerGone) {
			throw error
		}
	})
}
