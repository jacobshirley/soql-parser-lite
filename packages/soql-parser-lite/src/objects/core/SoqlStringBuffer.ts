import { ByteBuffer } from '../../byte-buffer.js'
import { BYTE_MAP, isWhitespace } from '../../byte-map.js'
import { SoqlParserError } from '../../errors.js'
import { SOQL_KEYWORDS, SoqlKeyword } from '../../types.js'
import { bytesToString } from '../../utils.js'

/**
 * Bytes that end a word token: whitespace, list/paren punctuation and the
 * comparison-operator symbols (so `Name='x'` and `Amount>5` need no spaces).
 */
function isTokenBoundary(byte: number): boolean {
    return (
        isWhitespace(byte) ||
        byte === BYTE_MAP.comma ||
        byte === BYTE_MAP.openParen ||
        byte === BYTE_MAP.closeParen ||
        isOperatorSymbol(byte)
    )
}

function isOperatorSymbol(byte: number): boolean {
    return (
        byte === BYTE_MAP.equals ||
        byte === BYTE_MAP.exclamation ||
        byte === BYTE_MAP.lessThan ||
        byte === BYTE_MAP.greaterThan
    )
}

export class SoqlStringBuffer {
    buffer: ByteBuffer

    constructor(value: string) {
        this.buffer = new ByteBuffer(value)
    }

    peek(ahead = 0): number | null {
        return this.buffer.peek(ahead)
    }

    /**
     * Skips whitespace characters in the buffer.
     */
    skipWhitespace(): void {
        while (isWhitespace(this.buffer.peek())) {
            this.buffer.next()
        }
    }

    /**
     * Peeks ahead at the next string token without consuming it.
     *
     * @returns The next string token in the buffer
     */
    peekString(): string {
        this.skipWhitespace()

        const bytes: number[] = []
        let offset = 0
        let currByte = this.buffer.peek(offset)

        while (currByte !== null && !isTokenBoundary(currByte)) {
            bytes.push(currByte)
            offset++
            currByte = this.buffer.peek(offset)
        }

        // Decode as UTF-8 so multi-byte characters survive intact
        return bytesToString(new Uint8Array(bytes))
    }

    /**
     * Peeks ahead at the next SOQL keyword without consuming it.
     *
     * @returns The next keyword if valid, null otherwise
     */
    peekKeyword(): SoqlKeyword | null {
        const word = this.peekString().toUpperCase()
        if (!word || !SOQL_KEYWORDS.includes(word as any)) {
            return null
        }
        return word as SoqlKeyword
    }

    /**
     * Reads and consumes the next string token from the buffer.
     *
     * @returns The consumed string token
     */
    readString(): string {
        this.skipWhitespace()

        const bytes: number[] = []
        let currByte = this.buffer.peek()

        while (currByte !== null && !isTokenBoundary(currByte)) {
            bytes.push(currByte)
            this.buffer.next()
            currByte = this.buffer.peek()
        }

        // Decode as UTF-8 so multi-byte characters survive intact
        return bytesToString(new Uint8Array(bytes))
    }

    /**
     * Reads a quoted string token, including both quote characters, up to the
     * matching closing quote. Backslash escapes are kept verbatim (a backslash
     * protects the following character from closing the string).
     *
     * @throws SoqlParserError if the string is not terminated
     */
    readQuotedString(): string {
        this.skipWhitespace()

        const quote = this.buffer.peek()
        if (quote !== BYTE_MAP.singleQuote && quote !== BYTE_MAP.doubleQuote) {
            throw new SoqlParserError('Expected string literal')
        }

        // Collect raw bytes and decode as UTF-8 so multi-byte characters survive intact
        const bytes: number[] = [this.buffer.next()]
        const decoded = () => bytesToString(new Uint8Array(bytes))
        while (true) {
            const byte = this.buffer.peek()
            if (byte === null) {
                throw new SoqlParserError(
                    `Unterminated string literal: ${decoded()}`,
                )
            }
            this.buffer.next()
            bytes.push(byte)
            if (byte === BYTE_MAP.backslash) {
                const escaped = this.buffer.peek()
                if (escaped === null) {
                    throw new SoqlParserError(
                        `Unterminated string literal: ${decoded()}`,
                    )
                }
                this.buffer.next()
                bytes.push(escaped)
            } else if (byte === quote) {
                return decoded()
            }
        }
    }

    /**

     * Reads and consumes everything left in the buffer (used for error messages).
     */
    readRemaining(): string {
        const bytes: number[] = []
        let currByte = this.buffer.peek()
        while (currByte !== null) {
            bytes.push(currByte)
            this.buffer.next()
            currByte = this.buffer.peek()
        }
        return bytesToString(new Uint8Array(bytes))
    }

    /**

     * Reads a comparison operator: a symbol operator (`=`, `!=`, `<`, `<=`,
     * `>`, `>=`) which needs no surrounding whitespace, or a word operator
     * such as `LIKE` / `IN`. The result is upper-cased.
     */
    readOperator(): string {
        this.skipWhitespace()

        const first = this.buffer.peek()
        if (first !== null && isOperatorSymbol(first)) {
            let op = String.fromCharCode(this.buffer.next())
            if (this.buffer.peek() === BYTE_MAP.equals) {
                op += String.fromCharCode(this.buffer.next())
            }
            return op
        }

        return this.readString().toUpperCase()
    }

    /**
     * Checks, without consuming anything, whether the next token is a word
     * immediately followed (ignoring whitespace) by an opening parenthesis,
     * i.e. the start of a function call such as `COUNT(Id)`.
     */
    peekIsFunctionCall(): boolean {
        let offset = 0
        while (isWhitespace(this.buffer.peek(offset))) offset++

        const nameStart = offset
        let currByte = this.buffer.peek(offset)
        while (
            currByte !== null &&
            !isWhitespace(currByte) &&
            currByte !== BYTE_MAP.comma &&
            currByte !== BYTE_MAP.openParen &&
            currByte !== BYTE_MAP.closeParen
        ) {
            offset++
            currByte = this.buffer.peek(offset)
        }
        if (offset === nameStart) return false

        while (isWhitespace(this.buffer.peek(offset))) offset++
        return this.buffer.peek(offset) === BYTE_MAP.openParen
    }

    /**
     * Reads and consumes the next SOQL keyword from the buffer.
     *
     * @returns The consumed keyword
     * @throws SoqlParserError if the next token is not a valid keyword
     */
    readKeyword(): SoqlKeyword {
        const word = this.readString().toUpperCase()
        if (!SOQL_KEYWORDS.includes(word as any)) {
            throw new SoqlParserError(
                `Expected SOQL keyword, got: ${word || this.describeNext()}`,
            )
        }
        return word as SoqlKeyword
    }

    /**
     * Zero-based offset of the next unread byte from the start of the input.
     */
    get offset(): number {
        return this.buffer.offset
    }

    /**
     * Describes the next unread input for error messages: the next word, the
     * next punctuation character, or `end of input`.
     */
    describeNext(): string {
        this.skipWhitespace()
        const next = this.buffer.peek()
        if (next === null) return 'end of input'
        return `'${this.peekString() || String.fromCharCode(next)}'`
    }

    expect(...expectedByte: number[]): void {
        this.buffer.expect(...expectedByte)
    }

    tryParse<T>(parser: () => T): T | undefined {
        return this.buffer.resetOnFail(parser, undefined, true)
    }
}
