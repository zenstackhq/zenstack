import {
    ExpressionUtils,
    type AttributeApplication,
    type BinaryExpression,
    type CallExpression,
    type Expression,
    type FieldDef,
    type TypeDefDef,
    type FieldExpression,
    type MemberExpression,
    type UnaryExpression,
} from '@zenstackhq/schema';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { SchemaFactoryError } from './error';

// z.string()[mapped]
const stringFuncZodMap = {
    isEmail: 'email',
    isUrl: 'url',
    isPhone: 'e164',
    isUuid: 'uuid',
    isDate: 'date',
    isTime: 'time',
    isDateTime: 'datetime',
} as const;

function getArgValue<T extends string | number | boolean>(expr: Expression | undefined): T | undefined {
    if (!expr || !ExpressionUtils.isLiteral(expr)) {
        return undefined;
    }
    return expr.value as T;
}

function getNamedAttributeArgValue<T extends string | number | boolean>(
    attr: AttributeApplication,
    name: string,
): T | undefined {
    const named = attr.args?.find((a) => a.name === name);
    if (named) {
        return getArgValue<T>(named.value);
    } else {
        return undefined;
    }
}

export function addStringValidation(
    schema: z.ZodString,
    attributes: readonly AttributeApplication[] | undefined,
): z.ZodSchema {
    if (!attributes || attributes.length === 0) {
        return schema;
    }

    let result = schema;
    for (const attr of attributes) {
        switch (attr.name) {
            case '@length': {
                const min = getArgValue<number>(attr.args?.find((a) => a.name === 'min')?.value);
                if (min !== undefined) {
                    result = result.min(min);
                }
                const max = getArgValue<number>(attr.args?.find((a) => a.name === 'max')?.value);
                if (max !== undefined) {
                    result = result.max(max);
                }
                break;
            }
            case '@startsWith': {
                const value = getArgValue<string>(attr.args?.[0]?.value);
                if (value !== undefined) {
                    result = result.startsWith(value);
                }
                break;
            }
            case '@endsWith': {
                const value = getArgValue<string>(attr.args?.[0]?.value);
                if (value !== undefined) {
                    result = result.endsWith(value);
                }
                break;
            }
            case '@contains': {
                const value = getArgValue<string>(attr.args?.[0]?.value);
                if (value !== undefined) {
                    result = result.includes(value);
                }
                break;
            }
            case '@regex': {
                const pattern = getArgValue<string>(attr.args?.[0]?.value);
                if (pattern !== undefined) {
                    result = result.regex(new RegExp(pattern));
                }
                break;
            }
            case '@uuid': {
                const version = getNamedAttributeArgValue<number>(attr, 'version');
                if (version === 4) {
                    result = result.uuidv4();
                } else if (version === 7) {
                    result = result.uuidv7();
                } else {
                    result = result.uuid();
                }
                break;
            }
            case '@email':
                result = result.email();
                break;
            case '@phone':
                result = result.e164();
                break;
            case '@date':
                result = result.date();
                break;
            case '@time': {
                const precision = getNamedAttributeArgValue<number>(attr, 'precision');
                result = result.time({ precision });
                break;
            }
            case '@datetime':
                result = result.datetime();
                break;
            case '@url':
                result = result.url();
                break;
            case '@trim':
                result = result.trim();
                break;
            case '@lower':
                result = result.toLowerCase();
                break;
            case '@upper':
                result = result.toUpperCase();
                break;
        }
    }
    return result;
}

export function addNumberValidation(
    schema: z.ZodNumber,
    attributes: readonly AttributeApplication[] | undefined,
): z.ZodSchema {
    if (!attributes || attributes.length === 0) {
        return schema;
    }

    let result = schema;
    for (const attr of attributes) {
        const val = getArgValue<number>(attr.args?.[0]?.value);
        if (val === undefined) {
            continue;
        }
        switch (attr.name) {
            case '@gt':
                result = result.gt(val);
                break;
            case '@gte':
                result = result.gte(val);
                break;
            case '@lt':
                result = result.lt(val);
                break;
            case '@lte':
                result = result.lte(val);
                break;
        }
    }
    return result;
}

export function addBigIntValidation(
    schema: z.ZodBigInt,
    attributes: readonly AttributeApplication[] | undefined,
): z.ZodSchema {
    if (!attributes || attributes.length === 0) {
        return schema;
    }

    let result = schema;
    for (const attr of attributes) {
        const val = getArgValue<number>(attr.args?.[0]?.value);
        if (val === undefined) {
            continue;
        }

        switch (attr.name) {
            case '@gt':
                result = result.gt(BigInt(val));
                break;
            case '@gte':
                result = result.gte(BigInt(val));
                break;
            case '@lt':
                result = result.lt(BigInt(val));
                break;
            case '@lte':
                result = result.lte(BigInt(val));
                break;
        }
    }
    return result;
}

export function addDecimalValidation(
    schema: z.ZodType<Decimal> | z.ZodString,
    attributes: readonly AttributeApplication[] | undefined,
    addExtraValidation: boolean,
): z.ZodSchema {
    let result: z.ZodSchema = schema;

    // parse string to Decimal
    if (schema instanceof z.ZodString) {
        result = schema
            .superRefine((v, ctx) => {
                try {
                    new Decimal(v);
                } catch (err) {
                    ctx.addIssue({
                        code: 'custom',
                        message: `Invalid decimal: ${err}`,
                    });
                }
            })
            .transform((val) => new Decimal(val));
    }

    // add validations

    function refine(schema: z.ZodSchema, op: 'gt' | 'gte' | 'lt' | 'lte', value: number) {
        return schema.superRefine((v, ctx) => {
            const base = z.number();
            const { error } = base[op](value).safeParse((v as Decimal).toNumber());
            error?.issues.forEach((issue) => {
                if (op === 'gt' || op === 'gte') {
                    ctx.addIssue({
                        code: 'too_small',
                        origin: 'number',
                        minimum: value,
                        type: 'decimal',
                        inclusive: op === 'gte',
                        message: issue.message,
                    });
                } else {
                    ctx.addIssue({
                        code: 'too_big',
                        origin: 'number',
                        maximum: value,
                        type: 'decimal',
                        inclusive: op === 'lte',
                        message: issue.message,
                    });
                }
            });
        });
    }

    if (attributes && addExtraValidation) {
        for (const attr of attributes) {
            const val = getArgValue<number>(attr.args?.[0]?.value);
            if (val === undefined) {
                continue;
            }

            switch (attr.name) {
                case '@gt':
                    result = refine(result, 'gt', val);
                    break;
                case '@gte':
                    result = refine(result, 'gte', val);
                    break;
                case '@lt':
                    result = refine(result, 'lt', val);
                    break;
                case '@lte':
                    result = refine(result, 'lte', val);
                    break;
            }
        }
    }

    return result;
}

export function addListValidation(
    schema: z.ZodArray<any>,
    attributes: readonly AttributeApplication[] | undefined,
): z.ZodSchema {
    if (!attributes || attributes.length === 0) {
        return schema;
    }

    let result = schema;
    for (const attr of attributes) {
        if (attr.name === '@length') {
            const min = getArgValue<number>(attr.args?.find((a) => a.name === 'min')?.value);
            if (min !== undefined) {
                result = result.min(min);
            }
            const max = getArgValue<number>(attr.args?.find((a) => a.name === 'max')?.value);
            if (max !== undefined) {
                result = result.max(max);
            }
        }
    }
    return result;
}

/**
 * Recursively collects all field names referenced by `kind: 'field'` nodes and
 * by `this.field` member nodes inside an expression tree.
 */
export function collectFieldRefs(expr: Expression): Set<string> {
    const refs = new Set<string>();
    function walk(e: Expression): void {
        switch (e.kind) {
            case 'field':
                refs.add(e.field);
                break;
            case 'unary':
                walk(e.operand);
                break;
            case 'binary':
                walk(e.left);
                walk(e.right);
                break;
            case 'call':
                e.args?.forEach(walk);
                break;
            case 'array':
                e.items.forEach(walk);
                break;
            case 'member':
                if (e.receiver.kind === 'this') {
                    // `this.field` references `field`
                    if (e.members[0]) refs.add(e.members[0]);
                } else {
                    walk(e.receiver);
                }
                break;
            // literal / enum / null / this / binding / param — no field refs
        }
    }
    walk(expr);
    return refs;
}

/**
 * Applies `@@validate` rules from `attributes` to `schema` as Zod refinements.
 *
 * When `presentFields` is provided, only rules whose every field reference is
 * present in the set are applied. Rules that reference a field absent from the
 * set are silently skipped — they cannot be evaluated correctly against a
 * partial payload (e.g. when `select` or `omit` has been used).
 *
 * Omit `presentFields` (or pass `undefined`) to apply all rules
 * unconditionally, which is the correct behaviour for full-model schemas.
 *
 * Pass `options.partial` when the data is an update payload, which holds only
 * the fields it changes. A rule is then skipped for data that sends none of
 * the fields it references: the update cannot change the rule's result.
 *
 * Pass `options.defaults` when the data is a create payload: a field the data
 * leaves out is then read as its default value, which the stored row will hold.
 * A foreign key is not read as its default when the data sets its relation,
 * which supplies the key instead (see `options.relationForeignKeys`).
 *
 * Note: `@@validate` conditions are restricted by the ZModel compiler to
 * scalar fields of the same model only — relation fields are a compile error.
 * A flat field-name set is therefore sufficient.
 */
export function addCustomValidation(
    schema: z.ZodSchema,
    attributes: readonly AttributeApplication[] | undefined,
    presentFields?: ReadonlySet<string>,
    options?: {
        /**
         * The data holds only some of the model's fields, as in an update. A rule is then
         * skipped when the data sends none of the fields it references.
         */
        partial?: boolean;
        /**
         * Maps each relation field to the foreign-key fields it sets. In partial mode, a
         * relation field in the data counts as sending its foreign keys, unless it holds
         * only a nested `update`, which cannot change them. With `defaults`, a foreign key
         * whose relation field is in the data is not read as its default.
         */
        relationForeignKeys?: Record<string, readonly string[]>;
        /**
         * Values to read for fields the data leaves out, as the database fills them on create.
         * See {@link getLiteralDefaults}.
         */
        defaults?: Record<string, unknown>;
    },
): z.ZodSchema {
    const attrs = attributes?.filter((a) => a.name === '@@validate');
    if (!attrs || attrs.length === 0) {
        return schema;
    }

    let result = schema;
    for (const attr of attrs) {
        const expr = attr.args?.[0]?.value;
        if (!expr) {
            continue;
        }

        // Skip rules that reference a field absent from the partial shape.
        if (presentFields !== undefined) {
            const refs = collectFieldRefs(expr);
            if ([...refs].some((ref) => !presentFields.has(ref))) {
                continue;
            }
        }

        const message = getArgValue<string>(attr.args?.[1]?.value);
        const pathExpr = attr.args?.[2]?.value;
        let path: string[] | undefined = undefined;
        if (pathExpr && ExpressionUtils.isArray(pathExpr)) {
            path = pathExpr.items.map((e) => ExpressionUtils.getLiteralValue(e) as string);
        }
        result = applyValidation(
            result,
            expr,
            message,
            path,
            options?.partial ? partialTriggers(expr, options.relationForeignKeys) : undefined,
            options?.defaults
                ? { values: options.defaults, relationForeignKeys: options.relationForeignKeys }
                : undefined,
        );
    }
    return result;
}

type PartialTriggers = {
    /** The fields the rule references. */
    fields: string[];
    /** The relation fields that set a foreign key the rule references. */
    relations: string[];
};

/**
 * Returns the fields and relation fields that make a rule apply to partial data.
 */
function partialTriggers(
    expr: Expression,
    relationForeignKeys: Record<string, readonly string[]> = {},
): PartialTriggers {
    const refs = collectFieldRefs(expr);
    return {
        fields: [...refs],
        relations: Object.entries(relationForeignKeys)
            .filter(([, foreignKeys]) => foreignKeys.some((fk) => refs.has(fk)))
            .map(([relation]) => relation),
    };
}

/**
 * Tells whether a relation payload can change the foreign keys of its relation. Every nested
 * operation can, except `update`, which writes to the related row only, and an operation whose
 * value is `undefined` or `false` (such as `disconnect: false`), which the ORM ignores.
 */
function relationChangesForeignKey(payload: unknown) {
    return (
        typeof payload === 'object' &&
        payload !== null &&
        Object.entries(payload).some(([op, value]) => op !== 'update' && value !== undefined && value !== false)
    );
}

/**
 * Tells whether partial data sends a field or a foreign-key change that a rule depends on.
 */
function partialDataTriggersRule(data: unknown, triggers: PartialTriggers) {
    if (typeof data !== 'object' || data === null) {
        return false;
    }
    if (triggers.fields.length === 0 && triggers.relations.length === 0) {
        // a rule that references no field does not depend on what the data sends
        return true;
    }
    return (
        triggers.fields.some((field) => field in data) ||
        triggers.relations.some((relation) => relationChangesForeignKey((data as Record<string, unknown>)[relation]))
    );
}

/**
 * Adds one `@@validate` rule to `schema` as a refinement. With `triggers`, the data is partial and
 * the refinement passes for data that does not trigger the rule.
 */
function applyValidation(
    schema: z.ZodSchema,
    expr: Expression,
    message: string | undefined,
    path: string[] | undefined,
    triggers: PartialTriggers | undefined,
    defaults: CreateDefaults | undefined,
) {
    const options: Parameters<typeof schema.refine>[1] = {};
    if (message) {
        options.error = message;
    }
    if (path) {
        options.path = path;
    }
    return schema.refine((data) => {
        if (triggers && !partialDataTriggersRule(data, triggers)) {
            return true;
        }
        return Boolean(evalExpression(withDefaults(data, defaults), expr));
    }, options);
}

type CreateDefaults = {
    /** The default value of each field. */
    values: Record<string, unknown>;
    /** Maps each relation field to the foreign-key fields it sets. */
    relationForeignKeys: Record<string, readonly string[]> | undefined;
};

/**
 * Returns the literal default value of each field that has one, as the create stores it: a Json
 * default (a JSON string in the schema) is parsed, and a DateTime default becomes a `Date`. A field
 * of a primitive type (`type MyDate with DateTime`) is decoded by the type's base, which `typeDefs`
 * gives. A default that the ORM or the database generates, such as `autoincrement()` or `now()`, is
 * not a literal and is left out, and so is the default of an `@updatedAt` field, which the create
 * fills with the current time instead. The default of a field stored as a date or a time of day
 * only (`@db.Date`, `@db.Time`, `@db.Timetz`) is left out too: the database keeps only part of it,
 * so the full `Date` would not compare like the stored value.
 */
const DATE_OR_TIME_ONLY_ATTRIBUTES = ['@db.Date', '@db.Time', '@db.Timetz'];

export function getLiteralDefaults(fields: Record<string, FieldDef>, typeDefs?: Record<string, TypeDefDef>) {
    const result: Record<string, unknown> = {};
    for (const [name, fieldDef] of Object.entries(fields)) {
        const value = fieldDef.default;
        if (
            fieldDef.updatedAt ||
            fieldDef.attributes?.some((attr) => DATE_OR_TIME_ONLY_ATTRIBUTES.includes(attr.name)) ||
            value === undefined ||
            value === null ||
            (typeof value === 'object' && !Array.isArray(value))
        ) {
            continue;
        }
        const type = typeDefs?.[fieldDef.type]?.base ?? fieldDef.type;
        try {
            result[name] = Array.isArray(value)
                ? value.map((item) => decodeDefault(type, item))
                : decodeDefault(type, value);
        } catch {
            // a default that cannot be decoded is left out and reads as missing
        }
    }
    return result;
}

function decodeDefault(type: string, value: unknown) {
    if (typeof value !== 'string') {
        return value;
    }
    if (type === 'Json') {
        return JSON.parse(value);
    }
    if (type === 'DateTime') {
        const date = new Date(value);
        if (isNaN(date.getTime())) {
            throw new Error(`invalid DateTime default: ${value}`);
        }
        return date;
    }
    return value;
}

/**
 * Fills the fields that `data` leaves out with their default values. A foreign key keeps no
 * default when the data sets its relation, because the relation supplies the key.
 */
function withDefaults(data: unknown, defaults: CreateDefaults | undefined) {
    if (!defaults || typeof data !== 'object' || data === null) {
        return data;
    }
    const result: Record<string, unknown> = { ...data };
    const setByRelation = new Set<string>();
    for (const [relation, foreignKeys] of Object.entries(defaults.relationForeignKeys ?? {})) {
        if (result[relation] !== undefined) {
            foreignKeys.forEach((fk) => setByRelation.add(fk));
        }
    }
    for (const [field, value] of Object.entries(defaults.values)) {
        if (result[field] === undefined && !setByRelation.has(field)) {
            result[field] = value;
        }
    }
    return result;
}

function evalExpression(data: any, expr: Expression): unknown {
    switch (expr.kind) {
        case 'literal':
            return expr.value;
        case 'enum':
            // validation runs against input data, which carries enum member names
            return expr.value;
        case 'array':
            return expr.items.map((item) => evalExpression(data, item));
        case 'field':
            return evalField(data, expr);
        case 'member':
            return evalMember(data, expr);
        case 'unary':
            return evalUnary(data, expr);
        case 'binary':
            return evalBinary(data, expr);
        case 'call':
            return evalCall(data, expr);
        case 'this':
            return data ?? null;
        case 'null':
            return null;
        case 'binding':
            throw new SchemaFactoryError('Binding expression is not supported in validation expressions');
        case 'param':
            // functions implemented in ZModel can only be used in access policies
            throw new SchemaFactoryError('Parameter expression is not supported in validation expressions');
    }
}

/**
 * Sentinel value returned by `evalField` when a field key is entirely absent
 * from the data object (as opposed to being present with a `null` value).
 * Used by comparison operators to skip @@validate rules against missing
 * optional fields (e.g. when `optionality: 'all'` produces a partial payload).
 */
const ABSENT = Symbol('absent');

/**
 * Reads a value as a Boolean, treating an ABSENT field like null.
 */
function toBoolean(value: unknown) {
    return value === ABSENT ? false : Boolean(value);
}

function evalField(data: any, e: FieldExpression) {
    if (data == null || !(e.field in data)) {
        return ABSENT;
    }
    // Coerce undefined to null so downstream code only needs to handle null.
    return data[e.field] ?? null;
}

function evalUnary(data: any, expr: UnaryExpression) {
    const operand = evalExpression(data, expr.operand);
    switch (expr.op) {
        case '!':
            return !toBoolean(operand);
        default:
            throw new SchemaFactoryError(`Unsupported unary operator: ${expr.op}`);
    }
}

/**
 * Reads a value for an equality check: ABSENT counts as null, since an absent optional field and an
 * explicit null are semantically equivalent.
 */
function absentAsNull(value: unknown) {
    return value === ABSENT ? null : value;
}

/**
 * Tells whether two values are equal for `==` and `!=`. Two dates are equal when their timestamps
 * are, although they are different objects; other values use loose equality.
 */
function isLooseEqual(a: unknown, b: unknown) {
    a = absentAsNull(a);
    b = absentAsNull(b);
    if (a instanceof Date && b instanceof Date) {
        return a.getTime() === b.getTime();
    }
    return a == b;
}

/**
 * Tells whether two values are the same, for list membership (`has`, `in` and the like). Two dates
 * are the same when their timestamps are, a number and a bigint when their numeric values are (a
 * BigInt default comes as a number), and a decimal and a number or another decimal when their
 * decimal values are (a Decimal default comes as a number); other values use strict equality.
 */
function isSameValue(a: unknown, b: unknown) {
    a = absentAsNull(a);
    b = absentAsNull(b);
    if (a instanceof Date && b instanceof Date) {
        return a.getTime() === b.getTime();
    }
    if ((typeof a === 'bigint' && typeof b === 'number') || (typeof a === 'number' && typeof b === 'bigint')) {
        return a == b;
    }
    if (isDecimalOperand(a) && isDecimalOperand(b) && (Decimal.isDecimal(a) || Decimal.isDecimal(b))) {
        return new Decimal(a).equals(b);
    }
    return a === b;
}

function isDecimalOperand(value: unknown): value is Decimal | number {
    return Decimal.isDecimal(value) || typeof value === 'number';
}

function evalBinary(data: any, expr: BinaryExpression) {
    const left = evalExpression(data, expr.left);
    const right = evalExpression(data, expr.right);
    switch (expr.op) {
        case '&&':
            return toBoolean(left) && toBoolean(right);
        case '||':
            return toBoolean(left) || toBoolean(right);
        case '==':
            return isLooseEqual(left, right);
        case '!=':
            return !isLooseEqual(left, right);
        case '<':
        case '<=':
        case '>':
        case '>=':
            // If either operand is the ABSENT sentinel (field not present in the
            // partial payload), skip the comparison by returning true so that
            // @@validate rules are not incorrectly triggered against missing
            // optional fields (e.g. when optionality: 'all' produces a partial
            // object or a field is omitted/not-selected).
            if (left === ABSENT || right === ABSENT) return true;
            return expr.op === '<'
                ? (left as any) < (right as any)
                : expr.op === '<='
                  ? (left as any) <= (right as any)
                  : expr.op === '>'
                    ? (left as any) > (right as any)
                    : (left as any) >= (right as any);
        case '?':
            if (!Array.isArray(left)) {
                return false;
            }
            return left.some((item) => isSameValue(item, right));
        case '!':
            if (!Array.isArray(left)) {
                return false;
            }
            return left.every((item) => isSameValue(item, right));
        case '^':
            if (!Array.isArray(left)) {
                return false;
            }
            return !left.some((item) => isSameValue(item, right));
        case 'in':
            if (!Array.isArray(right)) {
                return false;
            }
            return right.some((item) => isSameValue(item, left));
        default:
            throw new SchemaFactoryError(`Unsupported binary operator: ${expr.op}`);
    }
}

function evalMember(data: any, expr: MemberExpression) {
    let members = expr.members;
    let result: any;
    if (expr.receiver.kind === 'this' && members.length > 0) {
        // `this.field` reads `field` like a bare field reference: a field left out of the data is ABSENT
        result = evalField(data, ExpressionUtils.field(members[0]!));
        if (result === ABSENT) {
            return ABSENT;
        }
        members = members.slice(1);
    } else {
        result = evalExpression(data, expr.receiver);
    }
    for (const member of members) {
        if (!result || typeof result !== 'object') {
            return undefined;
        }
        result = result[member];
    }
    return result ?? null;
}

function evalCall(data: any, expr: CallExpression) {
    const f = expr.function;
    const fieldArg = expr.args?.[0] ? evalExpression(data, expr.args[0]) : undefined;

    switch (f) {
        // string functions
        case 'length': {
            if (fieldArg === undefined || fieldArg === null || fieldArg === ABSENT) {
                return false;
            }
            invariant(
                typeof fieldArg === 'string' || Array.isArray(fieldArg),
                `"${f}" first argument must be a string or a list`,
            );
            return fieldArg.length;
        }
        case 'startsWith':
        case 'endsWith':
        case 'contains': {
            if (fieldArg === undefined || fieldArg === null || fieldArg === ABSENT) {
                return false;
            }
            invariant(typeof fieldArg === 'string', `"${f}" first argument must be a string`);
            invariant(expr.args?.[1], `"${f}" requires a search argument`);

            const search = getArgValue<string>(expr.args?.[1])!;
            const caseInsensitive = getArgValue<boolean>(expr.args?.[2]) ?? false;

            const applyStringOp = (x: string, y: string) => {
                switch (f) {
                    case 'startsWith':
                        return x.startsWith(y);
                    case 'endsWith':
                        return x.endsWith(y);
                    case 'contains':
                        return x.includes(y);
                }
            };
            return caseInsensitive
                ? applyStringOp(fieldArg.toLowerCase(), search.toLowerCase())
                : applyStringOp(fieldArg, search);
        }
        case 'regex': {
            if (fieldArg === undefined || fieldArg === null || fieldArg === ABSENT) {
                return false;
            }
            invariant(typeof fieldArg === 'string', `"${f}" first argument must be a string`);
            const pattern = getArgValue<string>(expr.args?.[1])!;
            invariant(pattern !== undefined, `"${f}" requires a pattern argument`);
            return new RegExp(pattern).test(fieldArg);
        }
        case 'isEmail':
        case 'isUrl':
        case 'isPhone':
        case 'isUuid':
        case 'isDate':
        case 'isTime':
        case 'isDateTime': {
            if (fieldArg === undefined || fieldArg === null || fieldArg === ABSENT) {
                return false;
            }
            invariant(typeof fieldArg === 'string', `"${f}" first argument must be a string`);
            if (f === 'isTime') {
                const precision = getArgValue<number>(expr.args?.[1]);
                invariant(
                    precision === null || precision == undefined || typeof precision === 'number',
                    `"isTime" optional second argument must be a number`,
                );
                return z.iso.time({ precision }).safeParse(fieldArg).success;
            } else if (f === 'isUuid') {
                const version = getArgValue<number>(expr.args?.[1]);
                invariant(
                    version === null || version == undefined || version === 4 || version === 7,
                    `"isUuid" optional second argument must 4 or 7`,
                );
                return z.uuid({ version: version ? `v${version}` : undefined }).safeParse(fieldArg).success;
            }
            const fn = stringFuncZodMap[f];
            return z.string()[fn]().safeParse(fieldArg).success;
        }
        // list functions
        case 'has':
        case 'hasEvery':
        case 'hasSome': {
            invariant(expr.args?.[1], `${f} requires a search argument`);
            if (fieldArg === undefined || fieldArg === null || fieldArg === ABSENT) {
                return false;
            }
            invariant(Array.isArray(fieldArg), `"${f}" first argument must be an array field`);

            const search = evalExpression(data, expr.args?.[1])!;
            if (f === 'has') {
                return fieldArg.some((item) => isSameValue(item, search));
            } else if (f === 'hasEvery') {
                invariant(Array.isArray(search), 'hasEvery second argument must be an array');
                return search.every((v) => fieldArg.some((item) => isSameValue(item, v)));
            } else {
                invariant(Array.isArray(search), 'hasSome second argument must be an array');
                return search.some((v) => fieldArg.some((item) => isSameValue(item, v)));
            }
        }
        case 'isEmpty': {
            if (fieldArg === undefined || fieldArg === null || fieldArg === ABSENT) {
                return false;
            }
            invariant(Array.isArray(fieldArg), `"${f}" first argument must be an array field`);
            return fieldArg.length === 0;
        }
        default:
            throw new SchemaFactoryError(`Unsupported function "${f}"`);
    }
}

function invariant(condition: unknown, message?: string): asserts condition {
    if (!condition) {
        throw new SchemaFactoryError(message ?? 'Invariant failed');
    }
}
