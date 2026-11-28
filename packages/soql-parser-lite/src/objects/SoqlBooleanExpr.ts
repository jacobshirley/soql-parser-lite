import { BYTE_MAP } from '../byte-map.js'
import { SoqlBase } from './core/SoqlBase.js'
import { SoqlStringBuffer } from './core/SoqlStringBuffer.js'
import { SoqlBindVariable, SoqlValueExpr } from './SoqlValueExpr.js'
import { SoqlQuery } from './SoqlQuery.js'
import { SoqlParserError } from '../errors.js'
import { SoqlAggregateField } from './SoqlAggregateField.js'
import { SoqlField } from './SoqlField.js'
import { SoqlFunctionCall } from './SoqlFunctionCall.js'
import { OPERATORS, SoqlOperator } from '../types.js'

export abstract class SoqlBooleanExpr extends SoqlBase {
    static fromString(
        string: string,
        allowAggregates = false,
    ): SoqlBooleanExpr {
        const stringBuffer = new SoqlStringBuffer(string)
        return SoqlBooleanExpr.fromBuffer(stringBuffer, allowAggregates)
    }

    static fromBuffer(
        buffer: SoqlStringBuffer,
        allowAggregates = false,
    ): SoqlBooleanExpr {
        // Parse OR expressions (lowest precedence)
        return SoqlBooleanExpr.parseOrExpr(buffer, allowAggregates)
    }

    private static parseOrExpr(
        buffer: SoqlStringBuffer,
        allowAggregates: boolean,
    ): SoqlBooleanExpr {
        let left = SoqlBooleanExpr.parseAndExpr(buffer, allowAggregates)
        let sawOr = false
        let sawAnd = left instanceof SoqlAndExpr

        buffer.skipWhitespace()
        while (buffer.peekKeyword() === 'OR') {
            buffer.readKeyword() // consume OR
            sawOr = true
            buffer.skipWhitespace()
            const right = SoqlBooleanExpr.parseAndExpr(buffer, allowAggregates)
            sawAnd ||= right instanceof SoqlAndExpr
            left = new SoqlOrExpr({ left, right })
            buffer.skipWhitespace()
        }

        // An AND directly under an OR (parentheses would wrap it in a
        // SoqlParenExpr) means AND and OR were mixed without parentheses.
        if (sawOr && sawAnd) {
            throw new SoqlParserError(
                'Parentheses are required when mixing AND and OR',
            )
        }

        return left
    }

    private static parseAndExpr(
        buffer: SoqlStringBuffer,
        allowAggregates: boolean,
    ): SoqlBooleanExpr {
        let left = SoqlBooleanExpr.parsePrimaryExpr(buffer, allowAggregates)

        buffer.skipWhitespace()
        while (buffer.peekKeyword() === 'AND') {
            buffer.readKeyword() // consume AND
            buffer.skipWhitespace()
            const right = SoqlBooleanExpr.parsePrimaryExpr(
                buffer,
                allowAggregates,
            )
            left = new SoqlAndExpr({ left, right })
            buffer.skipWhitespace()
        }

        return left
    }

    private static parsePrimaryExpr(
        buffer: SoqlStringBuffer,
        allowAggregates: boolean,
    ): SoqlBooleanExpr {
        buffer.skipWhitespace()

        if (buffer.peekKeyword() === 'NOT') {
            buffer.readKeyword() // consume NOT
            // NOT binds tighter than AND / OR and applies to one primary expr
            return new SoqlNotExpr(
                SoqlBooleanExpr.parsePrimaryExpr(buffer, allowAggregates),
            )
        }

        if (buffer.peek() === BYTE_MAP.openParen) {
            return SoqlParenExpr.fromBuffer(buffer, allowAggregates)
        } else {
            return SoqlComparisonExpr.fromBuffer(buffer, allowAggregates)
        }
    }
}

export class SoqlComparisonExpr<T = SoqlValueExpr> extends SoqlBooleanExpr {
    left: SoqlValueExpr
    right: T

    constructor(options: { left: SoqlValueExpr; right: T }) {
        super()
        this.left = options.left
        this.right = options.right
    }

    static fromString(string: string): SoqlComparisonExpr {
        const stringBuffer = new SoqlStringBuffer(string)
        return SoqlComparisonExpr.fromBuffer(stringBuffer)
    }

    static fromBuffer(
        buffer: SoqlStringBuffer,
        allowAggregates = false,
    ): SoqlComparisonExpr {
        let expr: SoqlComparisonExpr<any>

        // A function call (aggregate, date function, toLabel, ...) or a field
        let left: SoqlValueExpr
        if (buffer.peekIsFunctionCall()) {
            const call = SoqlFunctionCall.fromBuffer(buffer)
            if (call instanceof SoqlAggregateField && !allowAggregates) {
                throw new SoqlParserError(
                    'Aggregate functions are not allowed in WHERE clause',
                )
            }
            left = call
        } else {
            left = SoqlField.fromBuffer(buffer)
        }

        buffer.skipWhitespace()

        let operatorString = buffer.readOperator()
        if (operatorString === 'NOT') {
            // Two-word operator: NOT IN
            buffer.skipWhitespace()
            const second = buffer.readString().toUpperCase()
            if (second !== 'IN') {
                throw new SoqlParserError(
                    `Expected IN after NOT, got: ${second}`,
                )
            }
            operatorString = 'NOT IN'
        }
        if (!OPERATORS.includes(operatorString as SoqlOperator)) {
            throw new SoqlParserError(
                `Expected comparison operator, got: ${operatorString || buffer.describeNext()}`,
            )
        }
        const operator = operatorString as SoqlOperator

        buffer.skipWhitespace()

        if (operator === 'IN' || operator === 'NOT IN') {
            let right: SoqlQuery | SoqlValueExpr[] | SoqlBindVariable

            if (buffer.peek() === BYTE_MAP.colon) {
                // A bind variable stands for the whole list: `IN :ids`
                right = SoqlBindVariable.fromBuffer(buffer)
            } else {
                // Check if this is a subquery (SELECT) or a list of values
                buffer.expect(BYTE_MAP.openParen)
                buffer.skipWhitespace()

                const nextStr = buffer.peekString()
                if (nextStr.toUpperCase() === 'SELECT') {
                    // Parse as subquery
                    const query = SoqlQuery.fromBuffer(buffer)
                    if (query.select.items.length !== 1) {
                        throw new SoqlParserError(
                            'A semi-join subquery must select exactly one field',
                        )
                    }
                    buffer.skipWhitespace()
                    buffer.expect(BYTE_MAP.closeParen)
                    right = query
                } else {
                    // Parse as list of values
                    const values: SoqlValueExpr[] = []
                    while (true) {
                        const value = SoqlValueExpr.fromBuffer(buffer)
                        values.push(value)

                        buffer.skipWhitespace()
                        const nextByte = buffer.peek()
                        if (nextByte === BYTE_MAP.comma) {
                            buffer.expect(BYTE_MAP.comma)
                            buffer.skipWhitespace()
                        } else {
                            break
                        }
                    }

                    buffer.expect(BYTE_MAP.closeParen)
                    right = values
                }
            }

            if (operator === 'IN') {
                expr = new SoqlInExpr({ left, right })
            } else {
                expr = new SoqlNinExpr({ left, right })
            }
        } else if (operator === 'INCLUDES' || operator === 'EXCLUDES') {
            const values: SoqlValueExpr[] = []
            buffer.expect(BYTE_MAP.openParen)
            buffer.skipWhitespace()
            while (true) {
                const value = SoqlValueExpr.fromBuffer(buffer)
                values.push(value)

                buffer.skipWhitespace()
                const nextByte = buffer.peek()
                if (nextByte === BYTE_MAP.comma) {
                    buffer.expect(BYTE_MAP.comma)
                    buffer.skipWhitespace()
                } else {
                    break
                }
            }
            buffer.expect(BYTE_MAP.closeParen)

            if (operator === 'INCLUDES') {
                expr = new SoqlIncludesExpr({ left, right: values })
            } else {
                expr = new SoqlExcludesExpr({ left, right: values })
            }
        } else {
            const right = SoqlValueExpr.fromBuffer(buffer)
            switch (operator) {
                case '=':
                    expr = new SoqlEqlExpr({ left, right })
                    break
                case '!=':
                    expr = new SoqlNeExpr({ left, right })
                    break
                case '<':
                    expr = new SoqlLtExpr({ left, right })
                    break
                case '<=':
                    expr = new SoqlLeExpr({ left, right })
                    break
                case '>':
                    expr = new SoqlGtExpr({ left, right })
                    break
                case '>=':
                    expr = new SoqlGeExpr({ left, right })
                    break
                case 'LIKE':
                    expr = new SoqlLikeExpr({ left, right })
                    break
                default:
                    throw new SoqlParserError(
                        `Unsupported operator: ${operator}`,
                    )
            }
        }

        return expr
    }
}

// All comparison operator subclasses
export class SoqlInExpr extends SoqlComparisonExpr<
    SoqlValueExpr[] | SoqlQuery | SoqlBindVariable
> {}
export class SoqlNinExpr extends SoqlComparisonExpr<
    SoqlValueExpr[] | SoqlQuery | SoqlBindVariable
> {}
export class SoqlEqlExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlNeExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlLtExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlLeExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlGtExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlGeExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlLikeExpr extends SoqlComparisonExpr<SoqlValueExpr> {}
export class SoqlIncludesExpr extends SoqlComparisonExpr<SoqlValueExpr[]> {}
export class SoqlExcludesExpr extends SoqlComparisonExpr<SoqlValueExpr[]> {}

export abstract class SoqlLogicalExpr extends SoqlBooleanExpr {
    left: SoqlBooleanExpr
    right: SoqlBooleanExpr

    constructor(options: { left: SoqlBooleanExpr; right: SoqlBooleanExpr }) {
        super()
        this.left = options.left
        this.right = options.right
    }
}

export class SoqlAndExpr extends SoqlLogicalExpr {}

export class SoqlOrExpr extends SoqlLogicalExpr {}

export class SoqlNotExpr extends SoqlBooleanExpr {
    expr: SoqlBooleanExpr

    constructor(expr: SoqlBooleanExpr) {
        super()
        this.expr = expr
    }
}

export class SoqlParenExpr extends SoqlBooleanExpr {
    expr: SoqlBooleanExpr

    constructor(expr: SoqlBooleanExpr) {
        super()
        this.expr = expr
    }

    static fromString(string: string): SoqlParenExpr {
        const stringBuffer = new SoqlStringBuffer(string)
        return SoqlParenExpr.fromBuffer(stringBuffer)
    }

    static fromBuffer(
        buffer: SoqlStringBuffer,
        allowAggregates = false,
    ): SoqlParenExpr {
        buffer.expect(BYTE_MAP.openParen)
        buffer.skipWhitespace()
        const expr = SoqlBooleanExpr.fromBuffer(buffer, allowAggregates)
        buffer.skipWhitespace()
        buffer.expect(BYTE_MAP.closeParen)
        return new SoqlParenExpr(expr)
    }
}
