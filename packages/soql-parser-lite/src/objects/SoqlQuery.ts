import { SoqlParserError } from '../errors.js'
import { parseNonNegativeInteger } from '../utils.js'
import { SoqlBase } from './core/SoqlBase.js'
import { SoqlStringBuffer } from './core/SoqlStringBuffer.js'
import { SoqlSelectClause } from './SoqlSelectClause.js'
import { SoqlFromClause } from './SoqlFromClause.js'
import { SoqlWhereClause } from './SoqlWhereClause.js'
import { SoqlGroupByClause } from './SoqlGroupByClause.js'
import { SoqlHavingClause } from './SoqlHavingClause.js'
import { SoqlOrderByClause } from './SoqlOrderByClause.js'

export class SoqlQuery extends SoqlBase {
    select: SoqlSelectClause
    from: SoqlFromClause
    where?: SoqlWhereClause
    groupBy?: SoqlGroupByClause
    having?: SoqlHavingClause
    orderBy?: SoqlOrderByClause
    limit?: number
    offset?: number

    constructor(options: {
        select: SoqlSelectClause
        from: SoqlFromClause
        where?: SoqlWhereClause
        groupBy?: SoqlGroupByClause
        having?: SoqlHavingClause
        orderBy?: SoqlOrderByClause
        limit?: number
        offset?: number
    }) {
        super()
        this.select = options.select
        this.from = options.from
        if (options.where) this.where = options.where
        if (options.groupBy) this.groupBy = options.groupBy
        if (options.having) this.having = options.having
        if (options.orderBy) this.orderBy = options.orderBy
        if (options.limit !== undefined) this.limit = options.limit
        if (options.offset !== undefined) this.offset = options.offset
    }

    static fromString(string: string): SoqlQuery {
        const stringBuffer = new SoqlStringBuffer(string)
        try {
            const query = SoqlQuery.fromBuffer(stringBuffer)

            // The whole input must be consumed: anything left over is syntax this
            // parser did not understand and would otherwise be silently dropped.
            stringBuffer.skipWhitespace()
            if (stringBuffer.peek() !== null) {
                const offset = stringBuffer.offset
                throw new SoqlParserError(
                    `Unexpected input after end of query: ${stringBuffer.readRemaining().trim()}`,
                    { offset },
                )
            }

            return query
        } catch (e) {
            if (e instanceof SoqlParserError && e.offset === undefined) {
                // Report where parsing stopped
                e.offset = stringBuffer.offset
                e.message += ` (at offset ${e.offset})`
            }
            throw e
        }
    }

    static fromBuffer(buffer: SoqlStringBuffer): SoqlQuery {
        const select = SoqlSelectClause.fromBuffer(buffer)
        buffer.skipWhitespace()
        const from = SoqlFromClause.fromBuffer(buffer)

        let where: SoqlWhereClause | undefined = undefined
        let groupBy: SoqlGroupByClause | undefined = undefined
        let having: SoqlHavingClause | undefined = undefined
        let orderBy: SoqlOrderByClause | undefined = undefined
        let limit: number | undefined = undefined
        let offset: number | undefined = undefined

        buffer.skipWhitespace()
        let keyword = buffer.peekKeyword()

        if (keyword === 'WHERE') {
            where = SoqlWhereClause.fromBuffer(buffer)
            buffer.skipWhitespace()
            keyword = buffer.peekKeyword()
        }

        if (keyword === 'GROUP') {
            groupBy = SoqlGroupByClause.fromBuffer(buffer)
            buffer.skipWhitespace()
            keyword = buffer.peekKeyword()
        }

        if (keyword === 'HAVING') {
            having = SoqlHavingClause.fromBuffer(buffer)
            buffer.skipWhitespace()
            keyword = buffer.peekKeyword()
        }

        if (keyword === 'ORDER') {
            orderBy = SoqlOrderByClause.fromBuffer(buffer)
            buffer.skipWhitespace()
            keyword = buffer.peekKeyword()
        }

        if (keyword === 'LIMIT') {
            buffer.readKeyword() // consume LIMIT
            buffer.skipWhitespace()
            const limitString = buffer.readString()
            const parsedLimit = parseNonNegativeInteger(limitString)
            if (parsedLimit === undefined) {
                throw new SoqlParserError(
                    `Invalid LIMIT value (expected a non-negative integer): ${limitString}`,
                )
            }
            limit = parsedLimit
            buffer.skipWhitespace()
            keyword = buffer.peekKeyword()
        }

        if (keyword === 'OFFSET') {
            buffer.readKeyword() // consume OFFSET
            buffer.skipWhitespace()
            const offsetString = buffer.readString()
            const parsedOffset = parseNonNegativeInteger(offsetString)
            if (parsedOffset === undefined) {
                throw new SoqlParserError(
                    `Invalid OFFSET value (expected a non-negative integer): ${offsetString}`,
                )
            }
            offset = parsedOffset
        }

        return new SoqlQuery({
            select,
            from,
            where,
            groupBy,
            having,
            orderBy,
            limit,
            offset,
        })
    }
}
