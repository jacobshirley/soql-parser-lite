import { DEFAULT_MAX_BUFFER_SIZE } from './defaults.js'
import {
    BufferSizeExceededError,
    EofReachedError,
    NoMoreTokensError,
    SoqlParserError,
} from './errors.js'
import type { ByteStream, StreamInput } from './types.js'
import { bytesToString, stringToBytes } from './utils.js'

/** Human-readable description of a byte, e.g. `'('` or `whitespace`. */
function describeByte(byte: number): string {
    if (byte === 0x20) return 'whitespace'
    if (byte === 0x09 || byte === 0x0a || byte === 0x0d) return 'whitespace'
    return `'${String.fromCharCode(byte)}'`
}

/**
 * Converts a ReadableStream into an AsyncIterable.
 *
 * @param stream - The ReadableStream to convert
 * @returns An AsyncIterable that yields items from the stream
 */
function readableStreamToAsyncIterable<T extends StreamInput>(
    stream: ReadableStream<T>,
): AsyncIterable<T> {
    const reader = stream.getReader()

    return {
        async *[Symbol.asyncIterator]() {
            while (true) {
                const { done, value } = await reader.read()
                if (done) {
                    break
                }
                yield value
            }
        },
    }
}

/**
 * A buffer for managing byte-level input with support for async streams.
 * Provides lookahead, consumption tracking, and buffer compaction capabilities.
 */
export class ByteBuffer {
    /** Maximum size of the buffer before compaction */
    maxBufferSize: number = DEFAULT_MAX_BUFFER_SIZE
    /** Whether end of file has been signaled */
    eof: boolean = false
    /** Current position in the buffer */
    position: number = 0
    /** Whether the buffer is locked against compaction */
    locked: boolean = false
    /** Whether to allow exceeding the buffer size temporarily */
    allowBufferToBeExceeded: boolean = true
    /** Number of consumed bytes already dropped from the buffer by compact() */
    private compactedBytes: number = 0
    /** Current position in the input stream */
    protected inputOffset: number = 0
    /** Number of outputs generated */
    protected outputOffset: number = 0
    /** Buffer holding input items */
    protected buffer: number[] = []
    /** Optional async iterable input source */
    protected asyncIterable?: ByteStream
    /** Cached sync iterator so repeated reads continue rather than restart */
    private syncIterator?: Iterator<StreamInput>

    /**
     * Creates a new ByteBuffer instance.
     *
     * @param asyncIterable - Optional async iterable source for streaming input
     */
    constructor(asyncIterable?: ByteStream) {
        this.asyncIterable =
            asyncIterable instanceof ReadableStream
                ? readableStreamToAsyncIterable(asyncIterable)
                : typeof asyncIterable === 'string'
                  ? (function* () {
                        yield* [asyncIterable]
                    })()
                  : asyncIterable
    }

    /**
     * Reads data from the stream into the buffer.
     * Reads up to maxBufferSize bytes at a time.
     */
    readStream(): boolean {
        if (!this.asyncIterable || !(Symbol.iterator in this.asyncIterable)) {
            return false
        }

        // Reuse one iterator: re-creating it for an array source would re-read
        // the whole input every time the buffer is refilled.
        const iterator = (this.syncIterator ??=
            this.asyncIterable[Symbol.iterator]())

        let processed = false
        while (this.length < this.maxBufferSize || !processed) {
            const next = iterator.next()
            processed = true

            if (next.done) {
                this.eof = true

                break
            }

            const value = next.value
            this.feed(value)
        }

        return processed
    }

    /**
     * Reads data from the sync or async stream into the buffer.
     * Reads up to maxBufferSize bytes at a time.
     */
    async readStreamAsync(): Promise<void> {
        this.readStream()

        if (
            !this.asyncIterable ||
            !(Symbol.asyncIterator in this.asyncIterable)
        ) {
            return
        }
        const iterator = this.asyncIterable[Symbol.asyncIterator]()

        let processed = false
        while (this.length < this.maxBufferSize || !processed) {
            processed = true
            const next = await iterator.next()

            if (next.done) {
                this.eof = true
                return
            }

            const value = next.value
            this.feed(value)
        }
    }

    /**
     * Zero-based offset of the next unread byte from the start of the input
     * (unaffected by buffer compaction).
     */
    get offset(): number {
        return this.compactedBytes + this.position
    }

    /**
     * Gets the current length of the buffer.
     *
     * @returns The number of bytes in the buffer
     */
    get length(): number {
        return this.buffer.length
    }

    /**
     * Feeds input items into the parser buffer.
     *
     * @param input - Input items to add to the buffer
     */
    feed(...input: StreamInput[]): void {
        for (const item of input) {
            if (Array.isArray(item)) {
                for (const subItem of item) {
                    this.push(subItem)
                }

                continue
            } else if (item instanceof Uint8Array) {
                for (const subItem of item) {
                    this.push(subItem)
                }

                continue
            } else if (typeof item === 'string') {
                const encoded = stringToBytes(item)
                for (const byte of encoded) {
                    this.push(byte)
                }

                continue
            }

            this.push(item)
        }
    }

    /**
     * Pushes a single byte into the buffer.
     *
     * @param byte - The byte value to add to the buffer
     * @throws BufferSizeExceededError if buffer size limit is exceeded and allowBufferToBeExceeded is false
     */
    push(byte: number): void {
        if (
            !this.allowBufferToBeExceeded &&
            this.buffer.length >= this.maxBufferSize
        ) {
            throw new BufferSizeExceededError(
                'Buffer size exceeded maximum limit',
            )
        }
        this.buffer.push(byte)
    }

    /**
     * Checks if end of file has been reached and buffer is exhausted.
     *
     * @returns True if no more input is available
     */
    atEof(): boolean {
        return this.eof && this.position >= this.buffer.length
    }

    /**
     * Peeks at an item in the buffer without consuming it.
     *
     * @param ahead - Number of positions to look ahead (default: 0)
     * @returns The item at the peek position, or null if at EOF
     * @throws NoMoreTokensError if more input is needed and EOF not signaled
     */
    peek(ahead: number = 0): number | null {
        const index = this.position + ahead
        if (index >= this.buffer.length) {
            if (!this.eof) {
                if (!this.readStream()) {
                    throw new NoMoreTokensError('No more items available')
                } else {
                    return this.peek(ahead)
                }
            }
            return null
        }
        return this.buffer[index]
    }

    /**
     * Consumes and returns the next item from the buffer.
     *
     * @returns The next item
     * @throws NoMoreTokensError if more input is needed and EOF not signaled
     * @throws EofReachedError if at EOF and no more items available
     */
    next(): number {
        if (this.position >= this.buffer.length) {
            // Once EOF has been signalled the source is exhausted; reading again
            // would report "processed" forever and recurse without end.
            if (!this.eof && this.readStream()) {
                return this.next()
            }

            if (!this.eof) {
                throw new NoMoreTokensError('No more items available')
            }

            throw new EofReachedError('End of file reached')
        }
        this.inputOffset++
        return this.buffer[this.position++]
    }

    /**
     * Consumes and validates the next item against an expected type or value.
     *
     * @typeParam T - The expected item type
     * @param itemType - Constructor or value to match against
     * @returns The consumed item cast to the expected type
     * @throws SoqlParserError if the item doesn't match the expected type/value
     */
    expect<T extends number>(...itemType: T[]): T {
        const offset = this.offset
        const item = this.next()

        if (!itemType.includes(item as T)) {
            throw new SoqlParserError(
                `Expected ${itemType.map(describeByte).join(' or ')} but got ${describeByte(item)}`,
                { offset },
            )
        }

        return item as T
    }

    /**
     * Compacts the buffer by removing consumed items
     */
    compact(): void {
        if (!this.locked && this.position > 0) {
            this.compactedBytes += this.position
            this.buffer = this.buffer.slice(this.position)
            this.position = 0
        }
    }

    /**
     * Override to customize when to compact the buffer
     * By default, compacts when more than maxBufferSize bytes have been consumed
     *
     * @returns boolean indicating whether to compact the buffer
     */
    canCompact(): boolean {
        return this.position > this.maxBufferSize
    }

    /**
     * Attempts to execute a function, resetting buffer position on failure.
     * Useful for speculative parsing attempts that may need to be retried.
     *
     * @typeParam T - The return type of the try function
     * @param tryFn - Function to attempt execution
     * @param onFail - Optional callback invoked on failure
     * @returns The result of tryFn if successful, undefined if NoMoreTokensError thrown
     */
    resetOnFail<T>(
        tryFn: () => T,
        onFail?: (e: Error) => void,
        catchAll: boolean = false,
    ): T | undefined {
        const bufferIndex = this.position

        try {
            const result = tryFn()
            if (this.canCompact()) {
                this.compact()
            }
            return result
        } catch (e) {
            if (
                e instanceof Error &&
                (catchAll || e instanceof NoMoreTokensError)
            ) {
                this.position = bufferIndex
                onFail?.(e)
            } else {
                throw e
            }
        }

        return undefined
    }

    /**
     * Returns a string representation of the buffer state for debugging.
     *
     * @returns A formatted string showing buffer contents and state
     */
    toString(): string {
        return [
            'ByteBuffer {',
            `  buffer: [${this.buffer.join(', ')}],`,
            `  bufferIndex: ${this.position},`,
            `  inputOffset: ${this.inputOffset},`,
            `  outputOffset: ${this.outputOffset},`,
            `  eof: ${this.eof},`,
            `  as string: ${bytesToString(new Uint8Array(this.buffer))}`,
            '  as string from bufferIndex: ' +
                bytesToString(new Uint8Array(this.buffer.slice(this.position))),
            '}',
        ].join('\n')
    }
}
