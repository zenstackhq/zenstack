import type {
    BuiltinType,
    FieldDef,
    FieldHasDefault,
    FieldIsArray,
    FieldIsComputed,
    FieldIsDelegateDiscriminator,
    FieldIsRelation,
    FieldType,
    ForeignKeyFields,
    GetEnum,
    GetEnums,
    GetModel,
    GetModelDelegateMapValue,
    GetModelDiscriminator,
    GetModelField,
    GetModelFields,
    GetModelFieldType,
    GetModels,
    GetSubModels,
    GetTypeDef,
    GetTypeDefField,
    GetTypeDefFields,
    GetTypeDefFieldType,
    GetTypeDefs,
    IsDelegateModel,
    ModelFieldIsOptional,
    FunctionDef,
    NonRelationFields,
    ProcedureDef,
    RelationFields,
    RelationFieldType,
    RelationInfo,
    ScalarFields,
    SchemaDef,
    TypeDefFieldIsArray,
    TypeDefFieldIsOptional,
    TypeDefIsPrimitive,
    UpdatedAtInfo,
} from '@zenstackhq/schema';
import type { Expression, ExpressionBuilder, OperandExpression, SelectQueryBuilder, SqlBool } from 'kysely';
import type { DbNull, JsonNull, JsonNullValues, JsonValue } from '../common-types';
import type {
    AtLeast,
    MapBaseType,
    MaybePromise,
    NonEmptyArray,
    NoExtraProperties,
    NullableIf,
    Optional,
    OrArray,
    OrUndefinedIf,
    PartialIf,
    Simplify,
    TypeMap,
    ValueOfPotentialTuple,
    WrapType,
    XOR,
} from '../utils/type-utils';
import type { ClientContract } from './contract';
import type {
    AllCrudOperations,
    CoreCreateOperations,
    CoreCrudOperations,
    CoreDeleteOperations,
    CoreReadOperations,
    CoreUpdateOperations,
} from './crud/operations/base';
import type { FilterKind, QueryOptions, ZModelFunctionContext } from './options';
import type { ExtQueryArgsBase, ExtResultBase } from './plugin';
import type { ToKyselyModelRows, ToKyselySchema } from './query-builder';
import type { GetSlicedFilterKindsForField, GetSlicedModels, ModelAllowsCreate } from './type-utils';

//#region Query results

export type DefaultModelResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Omit = undefined,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    Optional = false,
    Array = false,
    // Guard: if Model is the generic `string` type (which happens when Schema is the base
    // SchemaDef interface), skip all delegate expansion. Checking [string] extends [Model]
    // is O(1) and short-circuits before any of the more expensive type computations run,
    // keeping the total instantiation count within TypeScript's recursion budget.
    IsGenericModel = [string] extends [Model] ? true : false,
> = WrapType<
    IsGenericModel extends true
        ? // generic model — return flat type immediately to avoid expensive recursion
          FlatModelResult<Schema, Model, Omit, Options>
        : IsDelegateModel<Schema, Model> extends true
          ? // delegate model's selection result is a union of all sub-models
            DelegateUnionResult<Schema, Model, Options, GetSubModels<Schema, Model>, Omit>
          : FlatModelResult<Schema, Model, Omit, Options>,
    Optional,
    Array
>;

// precedence: query-level omit > options-level omit > schema-level omit
type ShouldOmitField<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    Field extends GetModelFields<Schema, Model>,
    Omit,
> =
    QueryLevelOmit<Schema, Model, Field, Omit> extends boolean
        ? QueryLevelOmit<Schema, Model, Field, Omit>
        : OptionsLevelOmit<Schema, Model, Field, Options> extends boolean
          ? OptionsLevelOmit<Schema, Model, Field, Options>
          : SchemaLevelOmit<Schema, Model, Field>;

type QueryLevelOmit<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    Omit,
> = Field extends keyof Omit ? (Omit[Field] extends boolean ? Omit[Field] : undefined) : undefined;

type OptionsLevelOmit<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    Uncapitalize<Model> extends keyof Options['omit']
        ? Field extends keyof Options['omit'][Uncapitalize<Model>]
            ? Options['omit'][Uncapitalize<Model>][Field] extends boolean
                ? Options['omit'][Uncapitalize<Model>][Field]
                : undefined
            : undefined
        : undefined;

type SchemaLevelOmit<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['omit'] extends true ? true : false;

// Flat scalar-only result for a single model (no delegate expansion). Used as the leaf case
// in DelegateUnionResult so that we never call DefaultModelResult from within itself.
type FlatModelResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Omit,
    Options extends QueryOptions<Schema>,
> = {
    // parameterized computed fields require query-time args, so they are not
    // auto-returned (only usable in `orderBy`)
    [Key in NonParamComputedNonRelationFields<Schema, Model> as ShouldOmitField<
        Schema,
        Model,
        Options,
        Key,
        Omit
    > extends true
        ? never
        : Key]: MapModelFieldType<Schema, Model, Key>;
};

// Builds a discriminated union from a delegate model's direct sub-models. Recursion depth
// is tracked via a tuple (each level appends a `0` element); the hard stop at length 10
// ensures the type terminates even for the generic SchemaDef case.
// Each union branch fixes the parent discriminator field to the sub-model's delegate map value.
// When a sub-model is itself a delegate, we recurse into its own sub-models so all
// concrete leaf types appear in the union, each picking up the accumulated
// discriminator overrides from both levels.
type DelegateUnionResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    SubModel extends GetModels<Schema>,
    Omit = undefined,
    Depth extends readonly 0[] = [],
> = Depth['length'] extends 10 // hard stop so generic SchemaDef never infinite-loops
    ? SubModel extends string
        ? FlatModelResult<Schema, SubModel, Omit, Options> & {
              [K in GetModelDiscriminator<Schema, Model>]: GetModelDelegateMapValue<Schema, SubModel>;
          }
        : never
    : SubModel extends string // typescript union distribution
      ? IsDelegateModel<Schema, SubModel> extends true
          ? // sub-model is itself a delegate — recurse into its own sub-models so all
            // concrete leaf types appear in the union, each picking up the accumulated
            // discriminator overrides from both levels
            DelegateUnionResult<Schema, SubModel, Options, GetSubModels<Schema, SubModel>, Omit, [...Depth, 0]> & {
                [K in GetModelDiscriminator<Schema, Model>]: GetModelDelegateMapValue<Schema, SubModel>;
            }
          : // leaf model — produce a flat scalar result and fix the discriminator
            FlatModelResult<Schema, SubModel, Omit, Options> & {
                [K in GetModelDiscriminator<Schema, Model>]: GetModelDelegateMapValue<Schema, SubModel>;
            }
      : never;

type ModelSelectResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Select,
    Omit,
    Options extends QueryOptions<Schema>,
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    [Key in keyof Select as Select[Key] extends false | undefined
        ? // not selected
          never
        : Key extends keyof ExtractExtResult<ExtResult, Model & string>
          ? // ext result field — handled by SelectAwareExtResult intersection in ModelResult
            never
          : Key extends '_count'
            ? // select "_count"
              Select[Key] extends SelectCount<Schema, Model, Options>
                ? Key
                : never
            : Key extends keyof Omit
              ? Omit[Key] extends true
                  ? //   omit
                    never
                  : Key
              : Key]: Key extends '_count'
        ? // select "_count" result
          SelectCountResult<Schema, Model, Select[Key]>
        : Key extends NonRelationFields<Schema, Model>
          ? // scalar field result
            MapModelFieldType<Schema, Model, Key>
          : Key extends RelationFields<Schema, Model>
            ? // relation field result (recurse)
              ModelResult<
                  Schema,
                  RelationFieldType<Schema, Model, Key>,
                  Select[Key],
                  Options,
                  ModelFieldIsOptional<Schema, Model, Key>,
                  FieldIsArray<Schema, Model, Key>,
                  ExtResult
              >
            : never;
};

type SelectCountResult<Schema extends SchemaDef, Model extends GetModels<Schema>, C> = C extends true
    ? {
          // count all to-many relation fields
          [Key in RelationFields<Schema, Model> as FieldIsArray<Schema, Model, Key> extends true ? Key : never]: number;
      }
    : C extends { select: infer S }
      ? { [Key in keyof S]: number }
      : never;

export type ModelResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Args = {},
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    Optional = false,
    Array = false,
    ExtResult extends ExtResultBase<Schema> = {},
> = WrapType<
    (Args extends {
        select: infer S extends object;
        omit?: infer O extends object;
    } & Record<string, unknown>
        ? ModelSelectResult<Schema, Model, S, O, Options, ExtResult>
        : Args extends {
                include: infer I extends object;
                omit?: infer O extends object;
            } & Record<string, unknown>
          ? // select all non-omitted scalar fields
            DefaultModelResult<Schema, Model, O, Options, false, false> & {
                // recurse for "include" relations
                [Key in keyof I & RelationFields<Schema, Model> as I[Key] extends false | undefined
                    ? never
                    : Key]: ModelResult<
                    Schema,
                    RelationFieldType<Schema, Model, Key>,
                    I[Key],
                    Options,
                    ModelFieldIsOptional<Schema, Model, Key>,
                    FieldIsArray<Schema, Model, Key>,
                    ExtResult
                >;
            } & {
                // an included parameterized computed field surfaces as its scalar return type
                // (it is not auto-returned, so it only appears when explicitly included)
                [Key in keyof I & NonRelationFields<Schema, Model> as I[Key] extends false | undefined
                    ? never
                    : FieldHasComputedArgs<Schema, Model, Key> extends true
                      ? Key
                      : never]: MapModelFieldType<Schema, Model, Key>;
            } & ('_count' extends keyof I
                    ? I['_count'] extends false | undefined
                        ? {}
                        : { _count: SelectCountResult<Schema, Model, I['_count']> }
                    : {})
          : Args extends { omit: infer O } & Record<string, unknown>
            ? DefaultModelResult<Schema, Model, O, Options, false, false>
            : DefaultModelResult<Schema, Model, undefined, Options, false, false>) &
        // intersect with fields contributed by result extension plugins
        SelectAwareExtResult<ExtResult, Model & string, Args>,
    Optional,
    Array
>;

export type SimplifiedResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Args = {},
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    Optional = false,
    Array = false,
    ExtResult extends ExtResultBase<Schema> = {},
> = Simplify<ModelResult<Schema, Model, Args, Options, Optional, Array, ExtResult>>;

export type SimplifiedPlainResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Args = {},
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtResult extends ExtResultBase<Schema> = {},
> = Simplify<ModelResult<Schema, Model, Args, Options, false, false, ExtResult>>;

export type TypeDefResult<
    Schema extends SchemaDef,
    TypeDef extends GetTypeDefs<Schema>,
    Partial extends boolean = false,
> =
    Schema['typeDefs'] extends Record<string, unknown>
        ? Schema['typeDefs'][TypeDef]['base'] extends string
            ? TypeMap[Schema['typeDefs'][TypeDef]['base']]
            : PartialIf<
                  Optional<
                      {
                          [Key in GetTypeDefFields<Schema, TypeDef>]: MapFieldDefType<
                              Schema,
                              GetTypeDefField<Schema, TypeDef, Key>,
                              Partial
                          >;
                      },
                      // optionality
                      Partial extends true
                          ? never
                          : keyof {
                                [Key in GetTypeDefFields<Schema, TypeDef> as TypeDefFieldIsOptional<
                                    Schema,
                                    TypeDef,
                                    Key
                                > extends true
                                    ? Key
                                    : never]: true;
                            }
                  >,
                  Partial
              > &
                  (IsTypeDefStrict<Schema, TypeDef> extends true ? {} : Record<string, unknown>)
        : never;

export type IsTypeDefStrict<Schema extends SchemaDef, TypeDef extends GetTypeDefs<Schema>> =
    Schema['typeDefs'] extends Record<string, unknown>
        ? Schema['typeDefs'][TypeDef]['strict'] extends true
            ? true
            : false
        : never;

export type BatchResult = { count: number };

//#endregion

//#region Common structures

/**
 * Context object passed to `$expr` filters.
 */
export type ExprFilterContext<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    /**
     * The alias that can be used to refer to the filtered model. It's the model name for top-level
     * filters, but relation filters select the model under a generated alias.
     *
     * Typed as the model name to match the expression builder's scope, so qualified references
     * like `` eb.ref(`${modelAlias}.field`) `` type-check.
     */
    modelAlias: Model;
};

export type WhereInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ScalarOnly extends boolean = false,
    WithAggregations extends boolean = false,
> = {
    [Key in GetModelFields<Schema, Model> as ScalarOnly extends true
        ? Key extends RelationFields<Schema, Model>
            ? never
            : Key
        : Key]?: FieldHasComputedArgs<Schema, Model, Key> extends true
        ? // a parameterized computed field carries its query-time `args` alongside the filter
          // operators; the intersection drops the bare-value shorthand (args must be supplied)
          { args: ComputedFieldArgs<Schema, Model, Key> } & FieldFilter<Schema, Model, Key, Options, WithAggregations>
        : FieldFilter<Schema, Model, Key, Options, WithAggregations>;
} & {
    $expr?: (
        eb: ExpressionBuilder<ToKyselySchema<Schema>, Model>,
        context: ExprFilterContext<Schema, Model>,
    ) => OperandExpression<SqlBool>;
} & {
    AND?: OrArray<WhereInput<Schema, Model, Options, ScalarOnly>>;
    OR?: WhereInput<Schema, Model, Options, ScalarOnly>[];
    NOT?: OrArray<WhereInput<Schema, Model, Options, ScalarOnly>>;
};

type FieldFilter<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind = GetSlicedFilterKindsForField<Schema, Model, Field, Options>,
> =
    Field extends RelationFields<Schema, Model>
        ? // relation
          RelationFilter<Schema, Model, Field, Options, AllowedKinds>
        : FieldIsArray<Schema, Model, Field> extends true
          ? // array
            ArrayFilter<Schema, GetModelFieldType<Schema, Model, Field>, AllowedKinds>
          : GetModelFieldType<Schema, Model, Field> extends GetEnums<Schema>
            ? // enum
              EnumFilter<
                  Schema,
                  GetModelFieldType<Schema, Model, Field>,
                  ModelFieldIsOptional<Schema, Model, Field>,
                  WithAggregations,
                  AllowedKinds
              >
            : GetModelFieldType<Schema, Model, Field> extends GetTypeDefs<Schema>
              ? TypeDefIsPrimitive<Schema, GetModelFieldType<Schema, Model, Field>> extends true
                  ? // primitive typedef — filter like its base type
                    PrimitiveFilter<
                        TypeDefBaseType<Schema, GetModelFieldType<Schema, Model, Field>>,
                        ModelFieldIsOptional<Schema, Model, Field>,
                        WithAggregations,
                        AllowedKinds
                    >
                  : // JSON typedef
                    TypedJsonFilter<
                        Schema,
                        GetModelFieldType<Schema, Model, Field>,
                        FieldIsArray<Schema, Model, Field>,
                        ModelFieldIsOptional<Schema, Model, Field>,
                        AllowedKinds
                    >
              : // primitive
                GetModelFieldType<Schema, Model, Field> extends 'String'
                ? // string — additionally consider fuzzy / full-text augmentations
                  AddFullTextFilterIfSupported<
                      Schema,
                      Model,
                      Field,
                      AllowedKinds,
                      AddFuzzyFilterIfSupported<
                          Schema,
                          Model,
                          Field,
                          AllowedKinds,
                          PrimitiveFilter<
                              GetModelFieldType<Schema, Model, Field>,
                              ModelFieldIsOptional<Schema, Model, Field>,
                              WithAggregations,
                              AllowedKinds
                          >
                      >
                  >
                : PrimitiveFilter<
                      GetModelFieldType<Schema, Model, Field>,
                      ModelFieldIsOptional<Schema, Model, Field>,
                      WithAggregations,
                      AllowedKinds
                  >;

/**
 * Conditionally augments a string-field filter with the `fuzzy` operator when:
 * 1. The `Fuzzy` filter kind is allowed for this field, AND
 * 2. The schema's provider supports fuzzy search (postgres only), AND
 * 3. The field is annotated with `@fuzzy` in the ZModel schema.
 *
 * Caller is responsible for only invoking this on String-typed fields
 * (the gate lives in `FieldFilter`).
 */
type AddFuzzyFilterIfSupported<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    AllowedKinds extends FilterKind,
    Base,
> = 'Fuzzy' extends AllowedKinds
    ? ProviderSupportsFuzzy<Schema> extends true
        ? GetModelField<Schema, Model, Field>['fuzzy'] extends true
            ? Base & {
                  /**
                   * Performs a fuzzy search on the string field. Only available when
                   * the schema's provider is `postgresql` (requires `pg_trgm` extension)
                   * and the field is annotated with `@fuzzy` in the ZModel schema.
                   * See {@link FuzzyFilterPayload} for the full options reference.
                   */
                  fuzzy?: FuzzyFilterPayload;
              }
            : Base
        : Base
    : Base;

/**
 * Conditionally augments a string-field filter with the `fts` operator when:
 * 1. The `FullText` filter kind is allowed for this field, AND
 * 2. The schema's provider supports full-text search (postgres only), AND
 * 3. The field is annotated with `@fullText` in the ZModel schema.
 *
 * Caller is responsible for only invoking this on String-typed fields
 * (the gate lives in `FieldFilter`).
 */
type AddFullTextFilterIfSupported<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    AllowedKinds extends FilterKind,
    Base,
> = 'FullText' extends AllowedKinds
    ? ProviderSupportsFullText<Schema> extends true
        ? GetModelField<Schema, Model, Field>['fullText'] extends true
            ? Base & {
                  /**
                   * Performs a full-text search on the string field. Only available when
                   * the schema's provider is `postgresql` and the field is annotated with
                   * `@fullText` in the ZModel schema.
                   * See {@link FullTextFilterPayload} for the full options reference.
                   */
                  fts?: FullTextFilterPayload;
              }
            : Base
        : Base
    : Base;

type EnumFilter<
    Schema extends SchemaDef,
    T extends GetEnums<Schema>,
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind,
> =
    | ('Equality' extends AllowedKinds ? NullableIf<keyof GetEnum<Schema, T>, Nullable> : never)
    | (('Equality' extends AllowedKinds
          ? {
                /**
                 * Checks for equality with the specified enum value.
                 */
                equals?: NullableIf<keyof GetEnum<Schema, T>, Nullable>;

                /**
                 * Checks if the enum value is in the specified list of values.
                 */
                in?: (keyof GetEnum<Schema, T>)[];

                /**
                 * Checks if the enum value is not in the specified list of values.
                 */
                notIn?: (keyof GetEnum<Schema, T>)[];
            }
          : {}) & {
          /**
           * Builds a negated filter.
           */
          not?: EnumFilter<Schema, T, Nullable, WithAggregations, AllowedKinds>;
      } & (WithAggregations extends true
              ? {
                    /**
                     * Filters against the count of records.
                     */
                    _count?: NumberFilter<'Int', false, false, AllowedKinds>;

                    /**
                     * Filters against the minimum value.
                     */
                    _min?: EnumFilter<Schema, T, false, false, AllowedKinds>;

                    /**
                     * Filters against the maximum value.
                     */
                    _max?: EnumFilter<Schema, T, false, false, AllowedKinds>;
                }
              : {}));

type ArrayFilter<
    Schema extends SchemaDef,
    Type extends string,
    AllowedKinds extends FilterKind,
> = ('Equality' extends AllowedKinds
    ? {
          /**
           * Checks if the array equals the specified array.
           */
          equals?: MapScalarType<Schema, Type>[] | null;
      }
    : {}) &
    ('List' extends AllowedKinds
        ? {
              /**
               * Checks if the array contains all elements of the specified array.
               */
              has?: MapScalarType<Schema, Type> | null;

              /**
               * Checks if the array contains any of the elements of the specified array.
               */
              hasEvery?: MapScalarType<Schema, Type>[];

              /**
               * Checks if the array contains some of the elements of the specified array.
               */
              hasSome?: MapScalarType<Schema, Type>[];

              /**
               * Checks if the array is empty.
               */
              isEmpty?: boolean;
          }
        : {});

// the base builtin type of a primitive typedef (e.g. `Int` for `type Age with Int`)
type TypeDefBaseType<Schema extends SchemaDef, TypeDef extends GetTypeDefs<Schema>> = GetTypeDef<
    Schema,
    TypeDef
>['base'] extends infer B extends string
    ? B
    : never;

// map a scalar type (primitive and enum) to TS type
type MapScalarType<Schema extends SchemaDef, Type extends string> =
    Type extends GetEnums<Schema>
        ? keyof GetEnum<Schema, Type>
        : Type extends GetTypeDefs<Schema>
          ? TypeDefIsPrimitive<Schema, Type> extends true
              ? MapBaseType<TypeDefBaseType<Schema, Type>>
              : MapBaseType<Type>
          : MapBaseType<Type>;

type PrimitiveFilter<
    T extends string,
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind,
> = T extends 'String'
    ? StringFilter<Nullable, WithAggregations, AllowedKinds>
    : T extends 'Int' | 'Float' | 'Decimal' | 'BigInt'
      ? NumberFilter<T, Nullable, WithAggregations, AllowedKinds>
      : T extends 'Boolean'
        ? BooleanFilter<Nullable, WithAggregations, AllowedKinds>
        : T extends 'DateTime'
          ? DateTimeFilter<Nullable, WithAggregations, AllowedKinds>
          : T extends 'Bytes'
            ? BytesFilter<Nullable, WithAggregations, AllowedKinds>
            : T extends 'Json'
              ? JsonFilter<AllowedKinds>
              : never;

type CommonPrimitiveFilter<
    DataType,
    T extends BuiltinType,
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind,
> = ('Equality' extends AllowedKinds
    ? {
          /**
           * Checks for equality with the specified value.
           */
          equals?: NullableIf<DataType, Nullable>;

          /**
           * Checks if the value is in the specified list of values.
           */
          in?: DataType[];

          /**
           * Checks if the value is not in the specified list of values.
           */
          notIn?: DataType[];
      }
    : {}) &
    ('Range' extends AllowedKinds
        ? {
              /**
               * Checks if the value is less than the specified value.
               */
              lt?: DataType;

              /**
               * Checks if the value is less than or equal to the specified value.
               */
              lte?: DataType;

              /**
               * Checks if the value is greater than the specified value.
               */
              gt?: DataType;

              /**
               * Checks if the value is greater than or equal to the specified value.
               */
              gte?: DataType;

              /**
               * Checks if the value is between the specified values (inclusive).
               */
              between?: [start: DataType, end: DataType];
          }
        : {}) & {
        /**
         * Builds a negated filter.
         */
        not?: PrimitiveFilter<T, Nullable, WithAggregations, AllowedKinds>;
    };

export type StringFilter<
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind = FilterKind,
> =
    | ('Equality' extends AllowedKinds ? NullableIf<string, Nullable> : never)
    | (CommonPrimitiveFilter<string, 'String', Nullable, WithAggregations, AllowedKinds> &
          ('Like' extends AllowedKinds
              ? {
                    /**
                     * Checks if the string contains the specified substring.
                     */
                    contains?: string;

                    /**
                     * Checks if the string starts with the specified substring.
                     */
                    startsWith?: string;

                    /**
                     * Checks if the string ends with the specified substring.
                     */
                    endsWith?: string;

                    /**
                     * Specifies the string comparison mode. Not effective for "sqlite" provider
                     */
                    mode?: 'default' | 'insensitive';
                }
              : {}) &
          (WithAggregations extends true
              ? {
                    /**
                     * Filters against the count of records.
                     */
                    _count?: NumberFilter<'Int', false, false, AllowedKinds>;

                    /**
                     * Filters against the minimum value.
                     */
                    _min?: StringFilter<false, false, AllowedKinds>;

                    /**
                     * Filters against the maximum value.
                     */
                    _max?: StringFilter<false, false, AllowedKinds>;
                }
              : {}));

export type NumberFilter<
    T extends 'Int' | 'Float' | 'Decimal' | 'BigInt',
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind = FilterKind,
> =
    | ('Equality' extends AllowedKinds ? NullableIf<number | bigint, Nullable> : never)
    | (CommonPrimitiveFilter<number, T, Nullable, WithAggregations, AllowedKinds> &
          (WithAggregations extends true
              ? {
                    /**
                     * Filters against the count of records.
                     */
                    _count?: NumberFilter<'Int', false, false, AllowedKinds>;

                    /**
                     * Filters against the average value.
                     */
                    _avg?: NumberFilter<T, false, false, AllowedKinds>;

                    /**
                     * Filters against the sum value.
                     */
                    _sum?: NumberFilter<T, false, false, AllowedKinds>;

                    /**
                     * Filters against the minimum value.
                     */
                    _min?: NumberFilter<T, false, false, AllowedKinds>;

                    /**
                     * Filters against the maximum value.
                     */
                    _max?: NumberFilter<T, false, false, AllowedKinds>;
                }
              : {}));

export type DateTimeFilter<
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind = FilterKind,
> =
    | ('Equality' extends AllowedKinds ? NullableIf<Date | string, Nullable> : never)
    | (CommonPrimitiveFilter<Date | string, 'DateTime', Nullable, WithAggregations, AllowedKinds> &
          (WithAggregations extends true
              ? {
                    /**
                     * Filters against the count of records.
                     */
                    _count?: NumberFilter<'Int', false, false, AllowedKinds>;

                    /**
                     * Filters against the minimum value.
                     */
                    _min?: DateTimeFilter<false, false, AllowedKinds>;

                    /**
                     * Filters against the maximum value.
                     */
                    _max?: DateTimeFilter<false, false, AllowedKinds>;
                }
              : {}));

export type BytesFilter<
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind = FilterKind,
> =
    | ('Equality' extends AllowedKinds ? NullableIf<Uint8Array | Buffer, Nullable> : never)
    | (('Equality' extends AllowedKinds
          ? {
                /**
                 * Checks for equality with the specified value.
                 */
                equals?: NullableIf<Uint8Array, Nullable>;

                /**
                 * Checks if the value is in the specified list of values.
                 */
                in?: Uint8Array[];

                /**
                 * Checks if the value is not in the specified list of values.
                 */
                notIn?: Uint8Array[];
            }
          : {}) & {
          /**
           * Builds a negated filter.
           */
          not?: BytesFilter<Nullable, WithAggregations, AllowedKinds>;
      } & (WithAggregations extends true
              ? {
                    /**
                     * Filters against the count of records.
                     */
                    _count?: NumberFilter<'Int', false, false, AllowedKinds>;

                    /**
                     * Filters against the minimum value.
                     */
                    _min?: BytesFilter<false, false, AllowedKinds>;

                    /**
                     * Filters against the maximum value.
                     */
                    _max?: BytesFilter<false, false, AllowedKinds>;
                }
              : {}));

export type BooleanFilter<
    Nullable extends boolean,
    WithAggregations extends boolean,
    AllowedKinds extends FilterKind = FilterKind,
> =
    | ('Equality' extends AllowedKinds ? NullableIf<boolean, Nullable> : never)
    | (('Equality' extends AllowedKinds
          ? {
                /**
                 * Checks for equality with the specified value.
                 */
                equals?: NullableIf<boolean, Nullable>;
            }
          : {}) & {
          /**
           * Builds a negated filter.
           */
          not?: BooleanFilter<Nullable, WithAggregations, AllowedKinds>;
      } & (WithAggregations extends true
              ? {
                    /**
                     * Filters against the count of records.
                     */
                    _count?: NumberFilter<'Int', false, false, AllowedKinds>;

                    /**
                     * Filters against the minimum value.
                     */
                    _min?: BooleanFilter<false, false, AllowedKinds>;

                    /**
                     * Filters against the maximum value.
                     */
                    _max?: BooleanFilter<false, false, AllowedKinds>;
                }
              : {}));

export type JsonFilter<AllowedKinds extends FilterKind = FilterKind> = ('Equality' extends AllowedKinds
    ? {
          /**
           * Checks for equality with the specified value.
           */
          equals?: JsonValue | JsonNullValues;

          /**
           * Builds a negated filter.
           */
          not?: JsonValue | JsonNullValues;
      }
    : {}) &
    ('Json' extends AllowedKinds
        ? {
              /**
               * JSON path to select the value to filter on. If omitted, the whole JSON value is used.
               */
              path?: string;

              /**
               * Checks if the value is a string and contains the specified substring.
               */
              string_contains?: string;

              /**
               * Checks if the value is a string and starts with the specified substring.
               */
              string_starts_with?: string;

              /**
               * Checks if the value is a string and ends with the specified substring.
               */
              string_ends_with?: string;

              /**
               * String comparison mode. Not effective for "sqlite" provider
               */
              mode?: 'default' | 'insensitive';

              /**
               * Checks if the value is an array and contains the specified value.
               */
              array_contains?: JsonValue;

              /**
               * Checks if the value is an array and starts with the specified value.
               */
              array_starts_with?: JsonValue;

              /**
               * Checks if the value is an array and ends with the specified value.
               */
              array_ends_with?: JsonValue;
          }
        : {});

export type TypedJsonFilter<
    Schema extends SchemaDef,
    TypeDefName extends GetTypeDefs<Schema>,
    Array extends boolean,
    Optional extends boolean,
    AllowedKinds extends FilterKind,
> =
    | (JsonFilter<AllowedKinds> & { [Key in GetTypeDefFields<Schema, TypeDefName>]?: never })
    | (TypedJsonTypedFilter<Schema, TypeDefName, Array, AllowedKinds> & {
          [Key in keyof JsonFilter<AllowedKinds>]?: never;
      })
    | (Optional extends true ? null | JsonNullValues : never);

type TypedJsonTypedFilter<
    Schema extends SchemaDef,
    TypeDefName extends GetTypeDefs<Schema>,
    Array extends boolean,
    AllowedKinds extends FilterKind,
> = 'Json' extends AllowedKinds
    ? Array extends true
        ? ArrayTypedJsonFilter<Schema, TypeDefName, AllowedKinds>
        : NonArrayTypedJsonFilter<Schema, TypeDefName, AllowedKinds>
    : {};

type ArrayTypedJsonFilter<
    Schema extends SchemaDef,
    TypeDefName extends GetTypeDefs<Schema>,
    AllowedKinds extends FilterKind,
> = {
    some?: TypedJsonFieldsFilter<Schema, TypeDefName, AllowedKinds>;
    every?: TypedJsonFieldsFilter<Schema, TypeDefName, AllowedKinds>;
    none?: TypedJsonFieldsFilter<Schema, TypeDefName, AllowedKinds>;
};

type NonArrayTypedJsonFilter<
    Schema extends SchemaDef,
    TypeDefName extends GetTypeDefs<Schema>,
    AllowedKinds extends FilterKind,
> =
    | {
          is?: TypedJsonFieldsFilter<Schema, TypeDefName, AllowedKinds>;
          isNot?: TypedJsonFieldsFilter<Schema, TypeDefName, AllowedKinds>;
      }
    | TypedJsonFieldsFilter<Schema, TypeDefName, AllowedKinds>;

type TypedJsonFieldsFilter<
    Schema extends SchemaDef,
    TypeDefName extends GetTypeDefs<Schema>,
    AllowedKinds extends FilterKind,
> = {
    [Key in GetTypeDefFields<Schema, TypeDefName>]?: GetTypeDefFieldType<
        Schema,
        TypeDefName,
        Key
    > extends GetTypeDefs<Schema>
        ? TypeDefIsPrimitive<Schema, GetTypeDefFieldType<Schema, TypeDefName, Key>> extends true
            ? // primitive typedef — filter like its base type
              TypeDefFieldIsArray<Schema, TypeDefName, Key> extends true
                ? ArrayFilter<Schema, GetTypeDefFieldType<Schema, TypeDefName, Key>, AllowedKinds>
                : PrimitiveFilter<
                      TypeDefBaseType<Schema, GetTypeDefFieldType<Schema, TypeDefName, Key>>,
                      TypeDefFieldIsOptional<Schema, TypeDefName, Key>,
                      false,
                      AllowedKinds
                  >
            : // nested JSON typedef - recurse
              TypedJsonFilter<
                  Schema,
                  GetTypeDefFieldType<Schema, TypeDefName, Key>,
                  TypeDefFieldIsArray<Schema, TypeDefName, Key>,
                  TypeDefFieldIsOptional<Schema, TypeDefName, Key>,
                  AllowedKinds
              >
        : // array
          TypeDefFieldIsArray<Schema, TypeDefName, Key> extends true
          ? ArrayFilter<Schema, GetTypeDefFieldType<Schema, TypeDefName, Key>, AllowedKinds>
          : // enum
            GetTypeDefFieldType<Schema, TypeDefName, Key> extends GetEnums<Schema>
            ? EnumFilter<
                  Schema,
                  GetTypeDefFieldType<Schema, TypeDefName, Key>,
                  TypeDefFieldIsOptional<Schema, TypeDefName, Key>,
                  false,
                  AllowedKinds
              >
            : // primitive
              PrimitiveFilter<
                  GetTypeDefFieldType<Schema, TypeDefName, Key>,
                  TypeDefFieldIsOptional<Schema, TypeDefName, Key>,
                  false,
                  AllowedKinds
              >;
};

export type SortOrder = 'asc' | 'desc';
export type NullsOrder = 'first' | 'last';

type StringFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    [Key in NonRelationFields<Schema, Model>]: MapModelFieldType<Schema, Model, Key> extends string | null
        ? Key
        : never;
}[NonRelationFields<Schema, Model>];

/**
 * String fields that have been annotated with `@fuzzy` and are therefore eligible
 * for `_fuzzyRelevance` ordering.
 */
type FuzzyFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    [Key in StringFields<Schema, Model>]: GetModelField<Schema, Model, Key>['fuzzy'] extends true ? Key : never;
}[StringFields<Schema, Model>];

/**
 * Payload for the `fuzzy` string filter operator. Performs a fuzzy search using
 * PostgreSQL `pg_trgm` (only available when the schema's provider is `postgresql`).
 * Not supported on MySQL or SQLite (throws `NotSupported` at runtime).
 *
 * Modes:
 * - `'simple'` (default): trigram similarity on the whole value (operator `%`,
 *   function `similarity()`).
 * - `'word'`: word similarity — checks if the search term is approximately
 *   contained as a word inside the value (operator `<%`,
 *   function `word_similarity()`).
 * - `'strictWord'`: stricter variant of `'word'` (operator `<<%`,
 *   function `strict_word_similarity()`).
 *
 * When `threshold` is provided the function form is used
 * (`similarity() > threshold`) instead of the operator form, so the
 * `pg_trgm.*_threshold` session settings are bypassed.
 *
 * `unaccent` is opt-in (defaults to `false`) — set it to `true` to make the
 * comparison accent-insensitive. Enabling it requires the `unaccent` extension
 * to be installed on the database.
 */
export type FuzzyFilterPayload = {
    /**
     * Search term to match against (must be a non-empty string).
     */
    search: string;
    /**
     * Matching mode. Defaults to `'simple'`.
     */
    mode?: 'simple' | 'word' | 'strictWord';
    /**
     * Optional similarity threshold in `[0, 1]`. When provided, the function
     * form is used and matches require `similarity > threshold`.
     */
    threshold?: number;
    /**
     * Whether to apply `unaccent()` to both sides. Defaults to `false`.
     * Set to `true` to enable accent-insensitive matching (requires the
     * `unaccent` extension on PostgreSQL).
     */
    unaccent?: boolean;
};

export type FuzzyRelevanceOrderBy<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    /**
     * Sorts by fuzzy search relevance using PostgreSQL `pg_trgm` similarity functions.
     * Not supported on MySQL or SQLite (throws `NotSupported` at runtime).
     * Cannot be combined with cursor-based pagination.
     */
    _fuzzyRelevance?: {
        /**
         * String fields annotated with `@fuzzy` to compute relevance against (must be non-empty).
         *
         * When multiple fields are provided, the row's relevance score is the
         * greatest per-field similarity, i.e. `GREATEST(similarity(field1, search), similarity(field2, search), ...)`.
         */
        fields: [FuzzyFields<Schema, Model>, ...FuzzyFields<Schema, Model>[]];
        /**
         * The search term to compute relevance for.
         */
        search: string;
        /**
         * Fuzzy matching mode used to compute relevance.
         */
        mode?: 'simple' | 'word' | 'strictWord';
        /**
         * Whether to remove accents before computing relevance.
         */
        unaccent?: boolean;
        /**
         * Sort direction.
         */
        sort: SortOrder;
    };
};

/**
 * String fields that have been annotated with `@fullText` and are therefore eligible
 * for `_ftsRelevance` ordering.
 */
type FullTextFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    [Key in StringFields<Schema, Model>]: GetModelField<Schema, Model, Key>['fullText'] extends true ? Key : never;
}[StringFields<Schema, Model>];

/**
 * Payload for the `fts` string filter operator. Performs full-text search using
 * PostgreSQL `to_tsvector` / `to_tsquery` (postgresql provider only).
 *
 * Query syntax follows `to_tsquery`: callers write raw `&` (AND), `|` (OR),
 * `!` (NOT), `<->` (FOLLOWED BY). Malformed queries throw at SQL execution time.
 */
export type FullTextFilterPayload = {
    /**
     * Search query in `to_tsquery` syntax (must be a non-empty string).
     */
    search: string;
    /**
     * Postgres text-search configuration (e.g. `'english'`, `'simple'`). When
     * omitted, the database's `default_text_search_config` setting is used —
     * the SQL is emitted as `to_tsvector(field) @@ to_tsquery(query)` without
     * an explicit regconfig argument.
     */
    config?: string;
};

export type FtsRelevanceOrderBy<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    /**
     * Sorts by full-text-search relevance using PostgreSQL `ts_rank`.
     */
    _ftsRelevance?: {
        /**
         * String fields annotated with `@fullText` to compute relevance against (must be non-empty).
         *
         * When multiple fields are provided, the fields are concatenated with a
         * space separator and a single `ts_rank` is computed over the combined
         * document — i.e. `ts_rank(to_tsvector(concat_ws(' ', f1, f2, ...)), q)`.
         * This means an AND query (e.g. `'cat & dog'`) matches rows where the
         * terms appear across different fields, not just within the same field.
         */
        fields: [FullTextFields<Schema, Model>, ...FullTextFields<Schema, Model>[]];
        /**
         * The search term to compute relevance for (in `to_tsquery` syntax).
         */
        search: string;
        /**
         * Postgres text-search configuration. When omitted, the database's
         * `default_text_search_config` setting is used.
         */
        config?: string;
        /**
         * Sort direction.
         */
        sort: SortOrder;
    };
};

/**
 * The query-time arguments object of a parameterized computed field, derived from the field's
 * `params` metadata in the schema — the same source the runtime forwards to the implementation
 * and the zod factory validates against, so typing and validation can never drift apart. Param
 * types resolve the way procedure params do: scalars to their TS types, enums to their value
 * union, type defs to their object shape. `ComputedFieldsOptions` reads this too, so the
 * implementation signature always matches the query input. Resolves to `never` for
 * non-parameterized fields.
 */
export type ComputedFieldArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> =
    GetModelField<Schema, Model, Field> extends { computed: true; params: infer Params }
        ? MapParamsObject<Schema, Params>
        : never;

/**
 * Whether `Field` is a parameterized computed field (its args object is not `never`).
 */
export type FieldHasComputedArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = [ComputedFieldArgs<Schema, Model, Field>] extends [never] ? false : true;

/**
 * `NonRelationFields` with parameterized computed fields removed. Used where a field can only be
 * referenced by name, with no slot to carry `args` (groupBy `by`, `distinct`).
 */
export type NonParamComputedNonRelationFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in NonRelationFields<Schema, Model> as FieldHasComputedArgs<Schema, Model, Key> extends true ? never : Key]: 0;
};

export type OrderBy<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    WithRelation extends boolean,
    WithAggregation extends boolean,
> = {
    [Key in NonRelationFields<Schema, Model>]?: FieldHasComputedArgs<Schema, Model, Key> extends true
        ? {
              /**
               * Arguments for the parameterized computed field.
               */
              args: ComputedFieldArgs<Schema, Model, Key>;

              /**
               * Sort order
               */
              sort: SortOrder;

              /**
               * Treatment of null values
               */
              nulls?: NullsOrder;
          }
        : ModelFieldIsOptional<Schema, Model, Key> extends true
          ?
                | SortOrder
                | {
                      /**
                       * Sort order
                       */
                      sort: SortOrder;

                      /**
                       * Treatment of null values
                       */
                      nulls?: NullsOrder;
                  }
          : SortOrder;
} & (WithRelation extends true
    ? {
          [Key in RelationFields<Schema, Model>]?: FieldIsArray<Schema, Model, Key> extends true
              ? {
                    /**
                     * Sorts by the count of related records.
                     */
                    _count?: SortOrder;
                }
              : OrderBy<Schema, RelationFieldType<Schema, Model, Key>, WithRelation, WithAggregation>;
      }
    : {}) &
    (WithAggregation extends true
        ? {
              /**
               * Sorts by the count of records.
               */
              _count?: OrderBy<Schema, Model, false, false>;

              /**
               * Sorts by the minimum value.
               */
              _min?: MinMaxInput<Schema, Model, SortOrder>;

              /**
               * Sorts by the maximum value.
               */
              _max?: MinMaxInput<Schema, Model, SortOrder>;
          } & (NumericFields<Schema, Model> extends never
              ? {}
              : {
                    /**
                     * Sorts by the average value.
                     */
                    _avg?: SumAvgInput<Schema, Model, SortOrder>;

                    /**
                     * Sorts by the sum value.
                     */
                    _sum?: SumAvgInput<Schema, Model, SortOrder>;
                })
        : {});

export type WhereUniqueInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
> = AtLeast<
    {
        [Key in keyof GetModel<Schema, Model>['uniqueFields']]?: GetModel<
            Schema,
            Model
        >['uniqueFields'][Key] extends Pick<FieldDef, 'type'>
            ? MapFieldDefType<Schema, GetModel<Schema, Model>['uniqueFields'][Key]>
            : // multi-field unique
              {
                  [Key1 in keyof GetModel<Schema, Model>['uniqueFields'][Key]]: GetModel<
                      Schema,
                      Model
                  >['uniqueFields'][Key][Key1] extends Pick<FieldDef, 'type'>
                      ? MapFieldDefType<Schema, GetModel<Schema, Model>['uniqueFields'][Key][Key1]>
                      : never;
              };
    } & WhereInput<Schema, Model, Options>,
    Extract<keyof GetModel<Schema, Model>['uniqueFields'], string>
>;

export type OmitInput<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    [Key in NonRelationFields<Schema, Model>]?: boolean;
};

export type SelectIncludeOmit<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    AllowCount extends boolean,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    AllowRelation extends boolean = true,
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    /**
     * Explicitly select fields and relations to be returned by the query.
     */
    select?:
        | (SelectInput<Schema, Model, Options, AllowCount, AllowRelation, ExtResult> &
              ExtResultSelectOmitFields<ExtResult, Model & string>)
        | null;

    /**
     * Explicitly omit fields from the query result.
     */
    omit?: (OmitInput<Schema, Model> & ExtResultSelectOmitFields<ExtResult, Model & string>) | null;
} & {
    /**
     * Specifies relations to be included in the query result. All scalar fields are included.
     */
    [K in AllowRelation extends true
        ? RelationFields<Schema, Model> extends never
            ? never
            : 'include'
        : never]?: IncludeInput<Schema, Model, Options, AllowCount, ExtResult> | null;
};

export type SelectInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    AllowCount extends boolean = true,
    AllowRelation extends boolean = true,
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    // parameterized computed fields are excluded — selecting them would require
    // query-time args; they are currently only usable in `orderBy`
    [Key in NonParamComputedNonRelationFields<Schema, Model>]?: boolean;
} & (AllowRelation extends true ? IncludeInput<Schema, Model, Options, AllowCount, ExtResult> : {});

type SelectCount<Schema extends SchemaDef, Model extends GetModels<Schema>, Options extends QueryOptions<Schema>> =
    | boolean
    | {
          /**
           * Selects specific relations to count.
           */
          select: {
              [Key in RelationFields<Schema, Model> as FieldIsArray<Schema, Model, Key> extends true ? Key : never]?:
                  | boolean
                  | {
                        where: WhereInput<Schema, RelationFieldType<Schema, Model, Key>, Options, false>;
                    };
          };
      };

export type IncludeInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    AllowCount extends boolean = true,
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    // A single mapped type over relations + parameterized computed fields. Keeping this as one
    // object member (rather than intersecting a separate mapped type) preserves excess-property
    // checking on `include`/`select` literals. A parameterized computed field is selectable by
    // supplying its query-time `args` (mirrors the relation per-key-object shape); because
    // `SelectInput` intersects `IncludeInput`, this also enables `select: { field: { args } }`.
    [Key in GetModelFields<Schema, Model> as Key extends RelationFields<Schema, Model>
        ? RelationFieldType<Schema, Model, Key> extends GetSlicedModels<Schema, Options>
            ? Key
            : never
        : FieldHasComputedArgs<Schema, Model, Key> extends true
          ? Key
          : never]?: Key extends RelationFields<Schema, Model>
        ?
              | boolean
              | FindArgs<
                    Schema,
                    RelationFieldType<Schema, Model, Key>,
                    Options,
                    FieldIsArray<Schema, Model, Key>,
                    // where clause is allowed only if the relation is array or optional
                    FieldIsArray<Schema, Model, Key> extends true
                        ? true
                        : ModelFieldIsOptional<Schema, Model, Key> extends true
                          ? true
                          : false,
                    ExtResult
                >
        : { args: ComputedFieldArgs<Schema, Model, Key> };
} & (AllowCount extends true
    ? // _count is only allowed if the model has to-many relations
      HasToManyRelations<Schema, Model> extends true
        ? { _count?: SelectCount<Schema, Model, Options> }
        : {}
    : {});

type StrictArgs<T, U, Options> = Options extends { typing: { exactQueryArgs: true } }
    ? NoExtraProperties<T, U>
    : unknown;

export type Subset<T, U, Options = {}> = {
    [key in keyof T]: key extends keyof U ? T[key] : never;
} & StrictArgs<T, U, Options>;

export type SelectSubset<T, U, Options = {}> = {
    [key in keyof T]: key extends keyof U ? T[key] : never;
} & StrictArgs<T, U, Options> &
    (T extends { select: any; include: any }
        ? 'Please either choose `select` or `include`.'
        : T extends { select: any; omit: any }
          ? 'Please either choose `select` or `omit`.'
          : {});

type ToManyRelationFilter<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    in out Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = {
    every?: WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;
    some?: WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;
    none?: WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;
};

type ToOneRelationFilter<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = NullableIf<
    WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options> & {
        /**
         * Checks if the related record matches the specified filter.
         */
        is?: NullableIf<
            WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>,
            ModelFieldIsOptional<Schema, Model, Field>
        >;

        /**
         * Checks if the related record does not match the specified filter.
         */
        isNot?: NullableIf<
            WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>,
            ModelFieldIsOptional<Schema, Model, Field>
        >;
    },
    ModelFieldIsOptional<Schema, Model, Field>
>;

type RelationFilter<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
    AllowedKinds extends FilterKind,
> = 'Relation' extends AllowedKinds
    ? FieldIsArray<Schema, Model, Field> extends true
        ? ToManyRelationFilter<Schema, Model, Field, Options>
        : ToOneRelationFilter<Schema, Model, Field, Options>
    : never;

//#endregion

//#region Field utils

export type MapModelFieldType<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = MapFieldDefType<Schema, GetModelField<Schema, Model, Field>>;

type MapFieldDefType<
    Schema extends SchemaDef,
    T extends Pick<FieldDef, 'type' | 'optional' | 'array'>,
    Partial extends boolean = false,
> = WrapType<
    T['type'] extends GetEnums<Schema>
        ? keyof GetEnum<Schema, T['type']>
        : T['type'] extends GetTypeDefs<Schema>
          ? TypeDefIsPrimitive<Schema, T['type']> extends true
              ? TypeDefResult<Schema, T['type']>
              : TypeDefResult<Schema, T['type'], Partial> &
                    (IsTypeDefStrict<Schema, T['type']> extends true ? {} : Record<string, unknown>)
          : MapBaseType<T['type']>,
    T['optional'],
    T['array']
>;

type OptionalFieldsForCreate<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in GetModelFields<Schema, Model> as ModelFieldIsOptional<Schema, Model, Key> extends true
        ? Key
        : FieldHasDefault<Schema, Model, Key> extends true
          ? Key
          : FieldIsArray<Schema, Model, Key> extends true
            ? Key
            : GetModelField<Schema, Model, Key>['updatedAt'] extends true | UpdatedAtInfo
              ? Key
              : never]: GetModelField<Schema, Model, Key>;
};

type GetRelation<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['relation'];

type OppositeRelation<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    FT = FieldType<Schema, Model, Field>,
> =
    FT extends GetModels<Schema>
        ? GetRelation<Schema, Model, Field> extends RelationInfo
            ? GetRelation<Schema, Model, Field>['opposite'] extends GetModelFields<Schema, FT>
                ? Schema['models'][FT]['fields'][GetRelation<Schema, Model, Field>['opposite']]['relation']
                : never
            : never
        : never;

type OppositeRelationFields<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    Opposite = OppositeRelation<Schema, Model, Field>,
> = Opposite extends RelationInfo ? (Opposite['fields'] extends readonly string[] ? Opposite['fields'] : []) : [];

type OppositeRelationAndFK<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
    FT = FieldType<Schema, Model, Field>,
    Relation = GetModelField<Schema, Model, Field>['relation'],
    Opposite = Relation extends RelationInfo ? Relation['opposite'] : never,
> =
    FT extends GetModels<Schema>
        ? Opposite extends GetModelFields<Schema, FT>
            ? Opposite | OppositeRelationFields<Schema, Model, Field>[number]
            : never
        : never;

//#endregion

//#region Find args

type FilterArgs<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    in out Options extends QueryOptions<Schema>,
> = {
    /**
     * Filter conditions
     */
    where?: WhereInput<Schema, Model, Options>;
};

type SortAndTakeArgs<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    in out Options extends QueryOptions<Schema>,
> = {
    /**
     * Number of records to skip
     */
    skip?: number;

    /**
     * Number of records to take
     */
    take?: number;

    /**
     * Order by clauses
     */
    orderBy?: OrArray<
        OrderBy<Schema, Model, true, false> &
            (ProviderSupportsFuzzy<Schema> extends true ? FuzzyRelevanceOrderBy<Schema, Model> : {}) &
            (ProviderSupportsFullText<Schema> extends true ? FtsRelevanceOrderBy<Schema, Model> : {})
    >;

    /**
     * Cursor for pagination
     */
    cursor?: WhereUniqueInput<Schema, Model, Options>;
};

export type FindArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    Collection extends boolean,
    AllowFilter extends boolean = true,
    ExtResult extends ExtResultBase<Schema> = {},
> = (Collection extends true
    ? SortAndTakeArgs<Schema, Model, Options> &
          (ProviderSupportsDistinct<Schema> extends true
              ? {
                    /**
                     * Distinct fields. Only supported by providers that natively support SQL "DISTINCT ON".
                     */
                    distinct?: OrArray<NonParamComputedNonRelationFields<Schema, Model>>;
                }
              : {})
    : {}) &
    (AllowFilter extends true ? FilterArgs<Schema, Model, Options> : {}) &
    SelectIncludeOmit<Schema, Model, true, Options, true, ExtResult>;

export type FindManyArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = FindArgs<Schema, Model, Options, true, true, ExtResult> & ExtractExtQueryArgs<ExtQueryArgs, 'findMany'>;

export type FindFirstArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = FindArgs<Schema, Model, Options, true, true, ExtResult> & ExtractExtQueryArgs<ExtQueryArgs, 'findFirst'>;

export type ExistsArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = FilterArgs<Schema, Model, Options> & ExtractExtQueryArgs<ExtQueryArgs, 'exists'>;

export type FindUniqueArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    where: WhereUniqueInput<Schema, Model, Options>;
} & SelectIncludeOmit<Schema, Model, true, Options, true, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'findUnique'>;

//#endregion

//#region Create args

export type CreateArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    data: CreateInput<Schema, Model, Options>;
} & SelectIncludeOmit<Schema, Model, true, Options, true, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'create'>;

export type CreateManyArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    _Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = CreateManyInput<Schema, Model> & ExtractExtQueryArgs<ExtQueryArgs, 'createMany'>;

export type CreateManyAndReturnArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = CreateManyInput<Schema, Model> &
    SelectIncludeOmit<Schema, Model, false, Options, false, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'createManyAndReturn'>;

export type UpsertManyArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    _Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = UpsertManyInput<Schema, Model> & ExtractExtQueryArgs<ExtQueryArgs, 'upsertMany'>;

type OptionalWrap<Schema extends SchemaDef, Model extends GetModels<Schema>, T extends object> = Optional<
    T,
    keyof T & OptionalFieldsForCreate<Schema, Model>
>;

type CreateScalarPayload<Schema extends SchemaDef, Model extends GetModels<Schema>> = OptionalWrap<
    Schema,
    Model,
    {
        [Key in ScalarFields<Schema, Model, false> as FieldIsDelegateDiscriminator<Schema, Model, Key> extends true
            ? // discriminator fields cannot be assigned
              never
            : Key]: ScalarCreatePayload<Schema, Model, Key>;
    }
>;

type ScalarCreatePayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends ScalarFields<Schema, Model, false>,
> =
    | ScalarFieldMutationPayload<Schema, Model, Field>
    | (FieldIsArray<Schema, Model, Field> extends true
          ? {
                set?: MapModelFieldType<Schema, Model, Field>;
            }
          : never);

type ScalarFieldMutationPayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> =
    IsJsonField<Schema, Model, Field> extends true
        ? ModelFieldIsOptional<Schema, Model, Field> extends true
            ? JsonValue | JsonNull | DbNull
            : JsonValue | JsonNull
        : IsTypedJsonField<Schema, Model, Field> extends true
          ? ModelFieldIsOptional<Schema, Model, Field> extends true
              ? MapModelFieldType<Schema, Model, Field> | JsonNull | DbNull
              : MapModelFieldType<Schema, Model, Field>
          : MapModelFieldType<Schema, Model, Field>;

type IsJsonField<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelFieldType<Schema, Model, Field> extends 'Json' ? true : false;

type IsTypedJsonField<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelFieldType<Schema, Model, Field> extends GetTypeDefs<Schema> ? true : false;

type CreateFKPayload<Schema extends SchemaDef, Model extends GetModels<Schema>> = OptionalWrap<
    Schema,
    Model,
    {
        [Key in ForeignKeyFields<Schema, Model>]: MapModelFieldType<Schema, Model, Key>;
    }
>;

type RelationModelAllowsCreate<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
> =
    GetModelFieldType<Schema, Model, Field> extends GetModels<Schema>
        ? ModelAllowsCreate<Schema, GetModelFieldType<Schema, Model, Field>>
        : false;

type CreateRelationFieldPayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = Omit<
    {
        /**
         * Connects or create a related record.
         */
        connectOrCreate?: ConnectOrCreateInput<Schema, Model, Field, Options>;

        /**
         * Creates a related record.
         */
        create?: NestedCreateInput<Schema, Model, Field, Options>;

        /**
         * Creates a batch of related records.
         */
        createMany?: NestedCreateManyInput<Schema, Model, Field>;

        /**
         * Connects an existing record.
         */
        connect?: ConnectInput<Schema, Model, Field, Options>;
    },
    // no "createMany" for non-array fields
    | (FieldIsArray<Schema, Model, Field> extends true ? never : 'createMany')
    // exclude create operations for models that don't allow create
    | (RelationModelAllowsCreate<Schema, Model, Field> extends true
          ? never
          : 'create' | 'createMany' | 'connectOrCreate')
>;

type CreateRelationPayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
> = OptionalWrap<
    Schema,
    Model,
    {
        [Key in RelationFields<Schema, Model> as RelationFieldType<Schema, Model, Key> extends GetSlicedModels<
            Schema,
            Options
        >
            ? Key
            : never]: CreateRelationFieldPayload<Schema, Model, Key, Options>;
    }
>;

/**
 * Create input type that uses FK scalar fields (e.g., `authorId`) instead of
 * relation objects.
 */
export type UncheckedCreateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
> =
    // scalar fields
    CreateScalarPayload<Schema, Model> &
        // fk fields
        CreateFKPayload<Schema, Model> &
        // non-owned relations
        CreateWithNonOwnedRelationPayload<Schema, Model, Options>;

/**
 * Create input type that uses relation objects (e.g., `author: { connect: … }`)
 * instead of FK scalar fields.
 */
export type CheckedCreateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
> = CreateScalarPayload<Schema, Model> & CreateRelationPayload<Schema, Model, Options>;

type CreateWithNonOwnedRelationPayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
> = OptionalWrap<
    Schema,
    Model,
    {
        [Key in NonOwnedRelationFields<Schema, Model> as RelationFieldType<Schema, Model, Key> extends GetSlicedModels<
            Schema,
            Options
        >
            ? Key
            : never]: CreateRelationFieldPayload<Schema, Model, Key, Options>;
    }
>;

type ConnectOrCreatePayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    Without extends string = never,
> = {
    /**
     * The unique filter to find an existing record to connect.
     */
    where: WhereUniqueInput<Schema, Model, Options>;

    /**
     * The data to create a new record if no existing record is found.
     */
    create: CreateInput<Schema, Model, Options, Without>;
};

export type CreateManyInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Without extends string = never,
> = {
    /**
     * The data for the records to create.
     */
    data: OrArray<Omit<CreateScalarPayload<Schema, Model>, Without> & Omit<CreateFKPayload<Schema, Model>, Without>>;

    /**
     * Specifies whether to skip creating records that would violate unique constraints.
     */
    skipDuplicates?: boolean;
};

/**
 * The name of a unique constraint of a model (id, `@unique`, `@@unique` or `@@id`): the field name for a
 * single-field constraint, or the compound name (e.g. `userId_spaceId`) for a multi-field one.
 */
export type UpsertManyConflictTarget<Schema extends SchemaDef, Model extends GetModels<Schema>> = Extract<
    keyof GetModel<Schema, Model>['uniqueFields'],
    string
>;

/**
 * The fields of a model that an `upsertMany` can overwrite when a row conflicts.
 */
export type UpsertManyUpdateInput<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    [Key in NonRelationFields<Schema, Model> as FieldIsComputed<Schema, Model, Key> extends true
        ? never
        : FieldIsDelegateDiscriminator<Schema, Model, Key> extends true
          ? never
          : Key]?: boolean;
};

export type UpsertManyInput<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    /**
     * The unique constraint used to detect existing rows (the conflict target): a unique field's name, or the
     * name of a compound unique constraint (e.g. `userId_spaceId`).
     */
    by: UpsertManyConflictTarget<Schema, Model>;

    /**
     * The rows to insert.
     */
    data: CreateManyInput<Schema, Model>['data'];

    /**
     * The fields to overwrite with the incoming values when a row with the same `by` fields already exists.
     * Defaults to all fields given in `data` except the fields of the `by` constraint. When no field is
     * selected, existing rows are left untouched.
     */
    update?: UpsertManyUpdateInput<Schema, Model>;
};

export type CreateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    Without extends string = never,
> = XOR<
    Omit<UncheckedCreateInput<Schema, Model, Options>, Without>,
    Omit<CheckedCreateInput<Schema, Model, Options>, Without>
>;

type NestedCreateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = OrArray<
    CreateInput<Schema, RelationFieldType<Schema, Model, Field>, Options, OppositeRelationAndFK<Schema, Model, Field>>,
    FieldIsArray<Schema, Model, Field>
>;

type NestedCreateManyInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
> = CreateManyInput<Schema, RelationFieldType<Schema, Model, Field>, OppositeRelationAndFK<Schema, Model, Field>>;

//#endregion

// #region Update args

export type UpdateArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    /**
     * The data to update the record with.
     */
    data: UpdateInput<Schema, Model, Options>;

    /**
     * The unique filter to find the record to update.
     */
    where: WhereUniqueInput<Schema, Model, Options>;
} & SelectIncludeOmit<Schema, Model, true, Options, true, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'update'>;

export type UpdateManyArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = UpdateManyPayload<Schema, Model, Options> & ExtractExtQueryArgs<ExtQueryArgs, 'updateMany'>;

export type UpdateManyAndReturnArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = UpdateManyPayload<Schema, Model, Options> &
    SelectIncludeOmit<Schema, Model, false, Options, false, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'updateManyAndReturn'>;

type UpdateManyPayload<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    out Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    Without extends string = never,
> = {
    /**
     * The data to update the records with.
     */
    data: OrArray<UpdateScalarInput<Schema, Model, Without> & UpdateFKPayload<Schema, Model, Without>>;

    /**
     * The filter to select records to update.
     */
    where?: WhereInput<Schema, Model, Options>;

    /**
     * Limit the number of records to update.
     */
    limit?: number;
};

export type UpsertArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    /**
     * The data to create the record if it doesn't exist.
     */
    create: CreateInput<Schema, Model, Options>;

    /**
     * The data to update the record with if it exists.
     */
    update: UpdateInput<Schema, Model, Options>;

    /**
     * The unique filter to find the record to update.
     */
    where: WhereUniqueInput<Schema, Model, Options>;
} & SelectIncludeOmit<Schema, Model, true, Options, true, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'upsert'>;

// Non-FK, non-relation scalar fields (shared by both update branches).
type UpdateScalarInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Without extends string = never,
> = Omit<
    {
        [Key in Exclude<
            NonRelationFields<Schema, Model>,
            ForeignKeyFields<Schema, Model>
        > as FieldIsDelegateDiscriminator<Schema, Model, Key> extends true
            ? // discriminator fields cannot be assigned
              never
            : Key]?: ScalarUpdatePayload<Schema, Model, Key>;
    },
    Without
>;

// FK-only update payload (unchecked/FK branch only).
type UpdateFKPayload<Schema extends SchemaDef, Model extends GetModels<Schema>, Without extends string = never> = Omit<
    {
        [Key in ForeignKeyFields<Schema, Model>]?: MapModelFieldType<Schema, Model, Key>;
    },
    Without
>;

type ScalarUpdatePayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends NonRelationFields<Schema, Model>,
> =
    | ScalarFieldMutationPayload<Schema, Model, Field>
    | (Field extends NumericFields<Schema, Model>
          ? {
                /**
                 * Sets the field to the specified value.
                 */
                set?: NullableIf<number, ModelFieldIsOptional<Schema, Model, Field>>;

                /**
                 * Increments the field by the specified value.
                 */
                increment?: number;

                /**
                 * Decrements the field by the specified value.
                 */
                decrement?: number;

                /**
                 * Multiplies the field by the specified value.
                 */
                multiply?: number;

                /**
                 * Divides the field by the specified value.
                 */
                divide?: number;
            }
          : never)
    | (FieldIsArray<Schema, Model, Field> extends true
          ? {
                /**
                 * Sets the field to the specified array.
                 */
                set?: MapModelFieldType<Schema, Model, Field>[];

                /**
                 * Appends the specified values to the array field.
                 */
                push?: OrArray<MapModelFieldType<Schema, Model, Field>, true>;
            }
          : never);

type UpdateRelationInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    Without extends string = never,
> = Omit<
    {
        [Key in RelationFields<Schema, Model> as RelationFieldType<Schema, Model, Key> extends GetSlicedModels<
            Schema,
            Options
        >
            ? Key
            : never]?: UpdateRelationFieldPayload<Schema, Model, Key, Options>;
    },
    Without
>;

// Non-owned relations (e.g., Post.comments where Comment holds the FK) are valid in
// both the unchecked and checked branches, just as they are in CreateInput.
type UpdateNonOwnedRelationInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
> = {
    [Key in NonOwnedRelationFields<Schema, Model> as RelationFieldType<Schema, Model, Key> extends GetSlicedModels<
        Schema,
        Options
    >
        ? Key
        : never]?: UpdateRelationFieldPayload<Schema, Model, Key, Options>;
};

/**
 * Update input type that uses FK scalar fields (e.g., `authorId`) instead of
 * relation objects.
 */
export type UncheckedUpdateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
> = UpdateScalarInput<Schema, Model> &
    UpdateFKPayload<Schema, Model> &
    UpdateNonOwnedRelationInput<Schema, Model, Options>;

/**
 * Update input type that uses relation objects (e.g., `author: { connect: … }`)
 * instead of FK scalar fields.
 */
export type CheckedUpdateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
> = UpdateScalarInput<Schema, Model> & UpdateRelationInput<Schema, Model, Options>;

export type UpdateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    Without extends string = never,
> = XOR<
    Omit<UncheckedUpdateInput<Schema, Model, Options>, Without>,
    Omit<CheckedUpdateInput<Schema, Model, Options>, Without>
>;

type UpdateRelationFieldPayload<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    FieldIsArray<Schema, Model, Field> extends true
        ? ToManyRelationUpdateInput<Schema, Model, Field, Options>
        : ToOneRelationUpdateInput<Schema, Model, Field, Options>;

// Variance-annotated for the same reason as `ToOneRelationUpdateInput` below: without the
// annotations, comparing two instantiations with different `Options` (e.g. a generated
// `XxxUpdateArgs`/`XxxUpsertArgs` type passed to a client method) makes TypeScript measure
// variance structurally through the recursive nested update/upsert types, which blows up into
// "Type instantiation is excessively deep and possibly infinite" (#2778).
type ToManyRelationUpdateInput<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    in out Field extends RelationFields<Schema, Model>,
    in out Options extends QueryOptions<Schema>,
> = Omit<
    {
        /**
         * Creates related records.
         */
        create?: NestedCreateInput<Schema, Model, Field, Options>;

        /**
         * Creates a batch of related records.
         */
        createMany?: NestedCreateManyInput<Schema, Model, Field>;

        /**
         * Connects existing records.
         */
        connect?: ConnectInput<Schema, Model, Field, Options>;

        /**
         * Connects or create related records.
         */
        connectOrCreate?: ConnectOrCreateInput<Schema, Model, Field, Options>;

        /**
         * Disconnects related records.
         */
        disconnect?: DisconnectInput<Schema, Model, Field, Options>;

        /**
         * Updates related records.
         */
        update?: NestedUpdateInput<Schema, Model, Field, Options>;

        /**
         * Upserts related records.
         */
        upsert?: NestedUpsertInput<Schema, Model, Field, Options>;

        /**
         * Updates a batch of related records.
         */
        updateMany?: NestedUpdateManyInput<Schema, Model, Field, Options>;

        /**
         * Deletes related records.
         */
        delete?: NestedDeleteInput<Schema, Model, Field, Options>;

        /**
         * Deletes a batch of related records.
         */
        deleteMany?: NestedDeleteManyInput<Schema, Model, Field, Options>;

        /**
         * Sets the related records to the specified ones.
         */
        set?: SetRelationInput<Schema, Model, Field, Options>;
    },
    // exclude create operations for models that don't allow create
    RelationModelAllowsCreate<Schema, Model, Field> extends true
        ? never
        : 'create' | 'createMany' | 'connectOrCreate' | 'upsert'
>;

// Variance-annotated to skip TypeScript's (unreliable, expensive) variance measurement of this
// recursive arg type. Annotating the parent also short-circuits measurement of its conditional
// children (`DisconnectInput`/`NestedDeleteInput`), which can't be annotated directly. `Options`
// is invariant - see the note on `ClientContract`'s `CommonModelOperations`.
type ToOneRelationUpdateInput<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    in out Field extends RelationFields<Schema, Model>,
    in out Options extends QueryOptions<Schema>,
> = Omit<
    {
        /**
         * Creates a related record.
         */
        create?: NestedCreateInput<Schema, Model, Field, Options>;

        /**
         * Connects an existing record.
         */
        connect?: ConnectInput<Schema, Model, Field, Options>;

        /**
         * Connects or create a related record.
         */
        connectOrCreate?: ConnectOrCreateInput<Schema, Model, Field, Options>;

        /**
         * Updates the related record.
         */
        update?: NestedUpdateInput<Schema, Model, Field, Options>;

        /**
         * Upserts the related record.
         */
        upsert?: NestedUpsertInput<Schema, Model, Field, Options>;
    } & (ModelFieldIsOptional<Schema, Model, Field> extends true
        ? {
              /**
               * Disconnects the related record.
               */
              disconnect?: DisconnectInput<Schema, Model, Field, Options>;

              /**
               * Deletes the related record.
               */
              delete?: NestedDeleteInput<Schema, Model, Field, Options>;
          }
        : {}),
    // exclude create operations for models that don't allow create
    RelationModelAllowsCreate<Schema, Model, Field> extends true ? never : 'create' | 'connectOrCreate' | 'upsert'
>;

// #endregion

// #region Delete args

export type DeleteArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    /**
     * The unique filter to find the record to delete.
     */
    where: WhereUniqueInput<Schema, Model, Options>;
} & SelectIncludeOmit<Schema, Model, true, Options, true, ExtResult> &
    ExtractExtQueryArgs<ExtQueryArgs, 'delete'>;

export type DeleteManyArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = {
    /**
     * Filter to select records to delete.
     */
    where?: WhereInput<Schema, Model, Options>;

    /**
     * Limits the number of records to delete.
     */
    limit?: number;
} & ExtractExtQueryArgs<ExtQueryArgs, 'deleteMany'>;

// #endregion

// #region Count args

export type CountArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = Omit<FindArgs<Schema, Model, Options, true>, 'select' | 'include' | 'distinct' | 'omit'> & {
    /**
     * Selects fields to count
     */
    select?: CountAggregateInput<Schema, Model> | true;
} & ExtractExtQueryArgs<ExtQueryArgs, 'count'>;

type CountAggregateInput<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    // a parameterized computed field is counted by supplying its query-time `args`
    [Key in NonRelationFields<Schema, Model>]?: FieldHasComputedArgs<Schema, Model, Key> extends true
        ? { args: ComputedFieldArgs<Schema, Model, Key> }
        : true;
} & { _all?: true };

export type CountResult<Schema extends SchemaDef, _Model extends GetModels<Schema>, Args> = Args extends {
    select: infer S;
}
    ? S extends true
        ? number
        : {
              [Key in keyof S]: number;
          }
    : number;

// #endregion

// #region Aggregate

export type AggregateArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = {
    /**
     * Filter conditions
     */
    where?: WhereInput<Schema, Model, Options>;
    /**
     * Number of records to skip for the aggregation
     */
    skip?: number;

    /**
     * Number of records to take for the aggregation
     */
    take?: number;

    /**
     * Order by clauses
     */
    orderBy?: OrArray<OrderBy<Schema, Model, true, false>>;
} & {
    /**
     * Performs count aggregation.
     */
    _count?: true | CountAggregateInput<Schema, Model>;

    /**
     * Performs minimum value aggregation.
     */
    _min?: MinMaxInput<Schema, Model, true>;

    /**
     * Performs maximum value aggregation.
     */
    _max?: MinMaxInput<Schema, Model, true>;
} & (NumericFields<Schema, Model> extends never
        ? {}
        : {
              /**
               * Performs average value aggregation.
               */
              _avg?: SumAvgInput<Schema, Model, true>;

              /**
               * Performs sum value aggregation.
               */
              _sum?: SumAvgInput<Schema, Model, true>;
          }) &
    ExtractExtQueryArgs<ExtQueryArgs, 'aggregate'>;

type NumericFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in GetModelFields<Schema, Model> as GetModelFieldType<Schema, Model, Key> extends
        | 'Int'
        | 'Float'
        | 'BigInt'
        | 'Decimal'
        ? FieldIsArray<Schema, Model, Key> extends true
            ? never
            : Key
        : never]: GetModelField<Schema, Model, Key>;
};

// in orderBy position (ValueType = SortOrder) a parameterized computed field entry also
// carries the sort spec alongside its `args`
type AggComputedFieldSortPart<ValueType> = ValueType extends SortOrder ? { sort: SortOrder; nulls?: NullsOrder } : {};

type SumAvgInput<Schema extends SchemaDef, Model extends GetModels<Schema>, ValueType> = {
    // a parameterized computed field is aggregated by supplying its query-time `args`
    [Key in NumericFields<Schema, Model>]?: Key extends GetModelFields<Schema, Model>
        ? FieldHasComputedArgs<Schema, Model, Key> extends true
            ? { args: ComputedFieldArgs<Schema, Model, Key> } & AggComputedFieldSortPart<ValueType>
            : ValueType
        : ValueType;
};

type MinMaxInput<Schema extends SchemaDef, Model extends GetModels<Schema>, ValueType> = {
    [Key in GetModelFields<Schema, Model> as FieldIsArray<Schema, Model, Key> extends true
        ? never
        : FieldIsRelation<Schema, Model, Key> extends true
          ? never
          : Key]?: FieldHasComputedArgs<Schema, Model, Key> extends true // a parameterized computed field is aggregated by supplying its query-time `args`
        ? { args: ComputedFieldArgs<Schema, Model, Key> } & AggComputedFieldSortPart<ValueType>
        : ValueType;
};

export type AggregateResult<Schema extends SchemaDef, _Model extends GetModels<Schema>, Args> = (Args extends {
    _count: infer Count;
}
    ? {
          /**
           * Count aggregation result
           */
          _count: AggCommonOutput<Count>;
      }
    : {}) &
    (Args extends { _sum: infer Sum }
        ? {
              /**
               * Sum aggregation result
               */
              _sum: AggCommonOutput<Sum>;
          }
        : {}) &
    (Args extends { _avg: infer Avg }
        ? {
              /**
               * Average aggregation result
               */
              _avg: AggCommonOutput<Avg>;
          }
        : {}) &
    (Args extends { _min: infer Min }
        ? {
              /**
               * Minimum aggregation result
               */
              _min: AggCommonOutput<Min>;
          }
        : {}) &
    (Args extends { _max: infer Max }
        ? {
              /**
               * Maximum aggregation result
               */
              _max: AggCommonOutput<Max>;
          }
        : {});

type AggCommonOutput<Input> = Input extends true
    ? number
    : Input extends {}
      ? {
            [Key in keyof Input]: number;
        }
      : never;

// #endregion

// #region GroupBy

type GroupByHaving<
    in out Schema extends SchemaDef,
    in out Model extends GetModels<Schema>,
    out Options extends QueryOptions<Schema> = QueryOptions<Schema>,
> = Omit<WhereInput<Schema, Model, Options, true, true>, '$expr'>;

// A `groupBy` `by` entry for a parameterized computed field: the field name plus its query-time
// `args` (a plain field name can't carry args). The map is keyed by the parameterized computed
// fields; indexing it yields the union of `{ field, args }` entries (or `never` when there are none).
type ParamComputedByEntryMap<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    [Key in NonRelationFields<Schema, Model> as FieldHasComputedArgs<Schema, Model, Key> extends true ? Key : never]: {
        field: Key;
        args: ComputedFieldArgs<Schema, Model, Key>;
    };
};
type GroupByComputedByEntry<Schema extends SchemaDef, Model extends GetModels<Schema>> = ParamComputedByEntryMap<
    Schema,
    Model
>[keyof ParamComputedByEntryMap<Schema, Model>];

// Extracts the grouped field name from a `by` entry (a plain name or a `{ field, args }` object).
type ByFieldName<By> = By extends { field: infer F } ? F : By;

export type GroupByArgs<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
> = {
    /**
     * Filter conditions
     */
    where?: WhereInput<Schema, Model, Options>;

    /**
     * Order by clauses
     */
    orderBy?: OrArray<OrderBy<Schema, Model, false, true>>;

    /**
     * Fields to group by
     */
    by:
        | NonParamComputedNonRelationFields<Schema, Model>
        | GroupByComputedByEntry<Schema, Model>
        | NonEmptyArray<NonParamComputedNonRelationFields<Schema, Model> | GroupByComputedByEntry<Schema, Model>>;

    /**
     * Filter conditions for the grouped records
     */
    having?: GroupByHaving<Schema, Model, Options>;

    /**
     * Number of records to take for grouping
     */
    take?: number;

    /**
     * Number of records to skip for grouping
     */
    skip?: number;

    /**
     * Performs count aggregation.
     */
    _count?: true | CountAggregateInput<Schema, Model>;

    /**
     * Performs minimum value aggregation.
     */
    _min?: MinMaxInput<Schema, Model, true>;

    /**
     * Performs maximum value aggregation.
     */
    _max?: MinMaxInput<Schema, Model, true>;
} & (NumericFields<Schema, Model> extends never
    ? {}
    : {
          /**
           * Performs average value aggregation.
           */
          _avg?: SumAvgInput<Schema, Model, true>;

          /**
           * Performs sum value aggregation.
           */
          _sum?: SumAvgInput<Schema, Model, true>;
      }) &
    ExtractExtQueryArgs<ExtQueryArgs, 'groupBy'>;

export type GroupByResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Args extends { by: unknown },
> = Array<
    {
        [Key in NonRelationFields<Schema, Model> as Key extends ByFieldName<ValueOfPotentialTuple<Args['by']>>
            ? Key
            : never]: MapModelFieldType<Schema, Model, Key>;
    } & (Args extends { _count: infer Count }
        ? {
              /**
               * Count aggregation result
               */
              _count: AggCommonOutput<Count>;
          }
        : {}) &
        (Args extends { _avg: infer Avg }
            ? {
                  /**
                   * Average aggregation result
                   */
                  _avg: AggCommonOutput<Avg>;
              }
            : {}) &
        (Args extends { _sum: infer Sum }
            ? {
                  /**
                   * Sum aggregation result
                   */
                  _sum: AggCommonOutput<Sum>;
              }
            : {}) &
        (Args extends { _min: infer Min }
            ? {
                  /**
                   * Minimum aggregation result
                   */
                  _min: AggCommonOutput<Min>;
              }
            : {}) &
        (Args extends { _max: infer Max }
            ? {
                  /**
                   * Maximum aggregation result
                   */
                  _max: AggCommonOutput<Max>;
              }
            : {})
>;

// #endregion

// #region Op maps

/**
 * Maps each CRUD operation name to its argument type for a given model.
 */
export type CrudArgsMap<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    findMany: FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    findUnique: FindUniqueArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    findUniqueOrThrow: FindUniqueArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    findFirst: FindFirstArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    findFirstOrThrow: FindFirstArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    create: CreateArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    createMany: CreateManyArgs<Schema, Model, Options, ExtQueryArgs>;
    createManyAndReturn: CreateManyAndReturnArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    update: UpdateArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    updateMany: UpdateManyArgs<Schema, Model, Options, ExtQueryArgs>;
    updateManyAndReturn: UpdateManyAndReturnArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    upsert: UpsertArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    upsertMany: UpsertManyArgs<Schema, Model, Options, ExtQueryArgs>;
    delete: DeleteArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>;
    deleteMany: DeleteManyArgs<Schema, Model, Options, ExtQueryArgs>;
    count: CountArgs<Schema, Model, Options, ExtQueryArgs>;
    aggregate: AggregateArgs<Schema, Model, Options, ExtQueryArgs>;
    groupBy: GroupByArgs<Schema, Model, Options, ExtQueryArgs>;
    exists: ExistsArgs<Schema, Model, Options, ExtQueryArgs>;
};

/**
 * Maps a CRUD operation name to its argument type for a given model.
 */
export type CrudArgsType<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Op extends AllCrudOperations,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = CrudArgsMap<Schema, Model, Options, ExtQueryArgs, ExtResult>[Op];

/**
 * Maps each CRUD operation name to its return type for a given model + args.
 */
export type CrudReturnMap<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Args,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    findMany: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>[];
    findUnique: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult> | null;
    findUniqueOrThrow: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>;
    findFirst: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult> | null;
    findFirstOrThrow: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>;
    create: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>;
    createMany: BatchResult;
    createManyAndReturn: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>[];
    update: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>;
    updateMany: BatchResult;
    updateManyAndReturn: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>[];
    upsert: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>;
    upsertMany: BatchResult;
    delete: SimplifiedPlainResult<Schema, Model, Args, Options, ExtResult>;
    deleteMany: BatchResult;
    count: CountResult<Schema, Model, Args>;
    aggregate: AggregateResult<Schema, Model, Args>;
    groupBy: Args extends { by: unknown } ? GroupByResult<Schema, Model, Args> : never;
    exists: boolean;
};

/**
 * Maps a CRUD operation name to its return type for a given model + args.
 */
export type CrudReturnType<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Op extends AllCrudOperations,
    Args,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtResult extends ExtResultBase<Schema> = {},
> = CrudReturnMap<Schema, Model, Args, Options, ExtResult>[Op];

// #endregion

// #region Relation manipulation

type ConnectInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    FieldIsArray<Schema, Model, Field> extends true
        ? OrArray<WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>>
        : WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;

type ConnectOrCreateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    FieldIsArray<Schema, Model, Field> extends true
        ? OrArray<
              ConnectOrCreatePayload<
                  Schema,
                  RelationFieldType<Schema, Model, Field>,
                  Options,
                  OppositeRelationAndFK<Schema, Model, Field>
              >
          >
        : ConnectOrCreatePayload<
              Schema,
              RelationFieldType<Schema, Model, Field>,
              Options,
              OppositeRelationAndFK<Schema, Model, Field>
          >;

type DisconnectInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    FieldIsArray<Schema, Model, Field> extends true
        ? OrArray<WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>, true>
        : boolean | WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;

type SetRelationInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = OrArray<WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>>;

type NestedUpdateInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    FieldIsArray<Schema, Model, Field> extends true
        ? // to-many
          OrArray<
              {
                  /**
                   * Unique filter to select the record to update.
                   */
                  where: WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;

                  /**
                   * The data to update the record with.
                   */
                  data: UpdateInput<
                      Schema,
                      RelationFieldType<Schema, Model, Field>,
                      Options,
                      OppositeRelationAndFK<Schema, Model, Field>
                  >;
              },
              true
          >
        : // to-one
          XOR<
              {
                  /**
                   * Filter to select the record to update.
                   */
                  where?: WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;

                  /**
                   * The data to update the record with.
                   */
                  data: UpdateInput<
                      Schema,
                      RelationFieldType<Schema, Model, Field>,
                      Options,
                      OppositeRelationAndFK<Schema, Model, Field>
                  >;
              },
              UpdateInput<
                  Schema,
                  RelationFieldType<Schema, Model, Field>,
                  Options,
                  OppositeRelationAndFK<Schema, Model, Field>
              >
          >;

type NestedUpsertInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = OrArray<
    {
        /**
         * Unique filter to select the record to update.
         */
        where: WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;

        /**
         * The data to create the record if it doesn't exist.
         */
        create: CreateInput<
            Schema,
            RelationFieldType<Schema, Model, Field>,
            Options,
            OppositeRelationAndFK<Schema, Model, Field>
        >;

        /**
         * The data to update the record with if it exists.
         */
        update: UpdateInput<
            Schema,
            RelationFieldType<Schema, Model, Field>,
            Options,
            OppositeRelationAndFK<Schema, Model, Field>
        >;
    },
    FieldIsArray<Schema, Model, Field>
>;

type NestedUpdateManyInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = OrArray<
    UpdateManyPayload<
        Schema,
        RelationFieldType<Schema, Model, Field>,
        Options,
        OppositeRelationAndFK<Schema, Model, Field>
    >
>;

type NestedDeleteInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> =
    FieldIsArray<Schema, Model, Field> extends true
        ? OrArray<WhereUniqueInput<Schema, RelationFieldType<Schema, Model, Field>, Options>, true>
        : boolean | WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options>;

type NestedDeleteManyInput<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
    Options extends QueryOptions<Schema>,
> = OrArray<WhereInput<Schema, RelationFieldType<Schema, Model, Field>, Options, true>>;

// #endregion

// #region Procedures

export type GetProcedureNames<Schema extends SchemaDef> = Schema extends { procedures: Record<string, ProcedureDef> }
    ? keyof Schema['procedures']
    : never;

export type GetProcedureParams<Schema extends SchemaDef, ProcName extends GetProcedureNames<Schema>> = Schema extends {
    procedures: Record<string, ProcedureDef>;
}
    ? Schema['procedures'][ProcName]['params']
    : never;

export type GetProcedure<Schema extends SchemaDef, ProcName extends GetProcedureNames<Schema>> = Schema extends {
    procedures: Record<string, ProcedureDef>;
}
    ? Schema['procedures'][ProcName]
    : never;

// The `params` metadata record (`{ name, type, array?, optional? }` per key) is shared by
// procedures and parameterized computed fields; these helpers map it to the TS args object.

type _OptionalParamNames<Params> = keyof {
    [K in keyof Params as Params[K] extends { optional: true } ? K : never]: K;
};

type _RequiredParamNames<Params> = keyof {
    [K in keyof Params as Params[K] extends { optional: true } ? never : K]: K;
};

type _HasRequiredParams<Params> = _RequiredParamNames<Params> extends never ? false : true;

type MapParamsObject<Schema extends SchemaDef, Params> = Simplify<
    Optional<
        {
            [K in keyof Params]: MapParam<Schema, Params[K]>;
        },
        _OptionalParamNames<Params>
    >
>;

export type ProcedureEnvelope<
    Schema extends SchemaDef,
    ProcName extends GetProcedureNames<Schema>,
    Params = GetProcedureParams<Schema, ProcName>,
> = keyof Params extends never
    ? // no params
      { args?: Record<string, never> }
    : _HasRequiredParams<Params> extends true
      ? // has required params
        { args: MapParamsObject<Schema, Params> }
      : // no required params
        { args?: MapParamsObject<Schema, Params> };

type ProcedureHandlerCtx<Schema extends SchemaDef, ProcName extends GetProcedureNames<Schema>> = {
    client: ClientContract<Schema>;
} & ProcedureEnvelope<Schema, ProcName>;

/**
 * Shape of a procedure's runtime function.
 */
export type ProcedureFunc<Schema extends SchemaDef, ProcName extends GetProcedureNames<Schema>> = (
    ...args: _HasRequiredParams<GetProcedureParams<Schema, ProcName>> extends true
        ? [input: ProcedureEnvelope<Schema, ProcName>]
        : [input?: ProcedureEnvelope<Schema, ProcName>]
) => MaybePromise<MapProcedureReturn<Schema, GetProcedure<Schema, ProcName>>>;

/**
 * Signature for procedure handlers configured via client options.
 */
export type ProcedureHandlerFunc<Schema extends SchemaDef, ProcName extends GetProcedureNames<Schema>> = (
    ctx: ProcedureHandlerCtx<Schema, ProcName>,
) => MaybePromise<MapProcedureReturn<Schema, GetProcedure<Schema, ProcName>>>;

type MapProcedureReturn<Schema extends SchemaDef, Proc> = Proc extends { returnType: infer R }
    ? Proc extends { returnArray: true }
        ? Array<MapType<Schema, R & string>>
        : MapType<Schema, R & string>
    : never;

type MapParam<Schema extends SchemaDef, P> = P extends { type: infer U }
    ? OrUndefinedIf<
          P extends { array: true } ? Array<MapType<Schema, U & string>> : MapType<Schema, U & string>,
          P extends { optional: true } ? true : false
      >
    : never;

// #endregion

// #region Custom functions

export type GetFunctionNames<Schema extends SchemaDef> = Schema extends { functions: Record<string, FunctionDef> }
    ? Extract<keyof Schema['functions'], string>
    : never;

/**
 * A model-typed argument of a custom function: `this`, a to-one relation, `auth()`, or a member of
 * those. It stands for a single row, whichever of those it comes from.
 */
export type FunctionModelArg<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    /**
     * The model name.
     */
    readonly model: Model;

    /**
     * Gets a non-relation field of the row as a SQL expression. Computed fields can be read too,
     * except those taking parameters.
     */
    field<Field extends NonParamComputedNonRelationFields<Schema, Model>>(
        name: Field,
    ): Expression<MapModelFieldType<Schema, Model, Field>>;

    /**
     * Gets a relation of the row: a to-one relation as a single row, a to-many relation as a list.
     */
    relation<Field extends RelationFields<Schema, Model>>(
        name: Field,
    ): FieldIsArray<Schema, Model, Field> extends true
        ? FunctionModelListArg<Schema, RelationFieldType<Schema, Model, Field>>
        : FunctionModelArg<Schema, RelationFieldType<Schema, Model, Field>>;
};

/**
 * A model-list-typed argument of a custom function: a to-many relation, or a list from `auth()`.
 */
export type FunctionModelListArg<Schema extends SchemaDef, Model extends GetModels<Schema>> = {
    /**
     * The model name.
     */
    readonly model: Model;

    /**
     * Gets a Kysely query builder selecting from the rows of the list. For a relation, the query
     * is correlated to the row that the relation belongs to.
     *
     * The rows have the model's scalar fields as columns, including those inherited from a delegate
     * base model, with enum fields holding member names. For a list from `auth()`, only the scalar
     * fields of its items are available. Computed fields aren't columns of the rows. To use one,
     * repeat its expression in the query.
     *
     * The rows are aliased as `$query`, or as `alias` if given. Refer to their columns as
     * `$query.id`, or just `id` when no other table in the query has that column. The model's name
     * isn't an alias for the rows: it refers to the model's table, if you join it.
     *
     * @param alias A custom alias for the rows, e.g. to use two lists in one query. It can't be a
     * model name.
     */
    query(): FunctionModelListQuery<Schema, Model, '$query'>;
    query<Alias extends string>(
        // model names are matched ignoring case, like the runtime check
        alias: Lowercase<Alias> extends Lowercase<GetModels<Schema>> ? never : Alias,
    ): FunctionModelListQuery<Schema, Model, Alias>;
};

type FunctionModelListQuery<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Alias extends string,
> = SelectQueryBuilder<ToKyselySchema<Schema> & { [Key in Alias]: ToKyselyModelRows<Schema, Model> }, Alias, {}>;

type MapFunctionParam<Schema extends SchemaDef, Param> = Param extends { type: infer Type extends string }
    ? Type extends 'Any'
        ? // takes the argument as its own type says: a row, a list of rows, a JSON value or a SQL expression
          any
        : Type extends GetModels<Schema>
          ? Param extends { array: true }
              ? FunctionModelListArg<Schema, Type>
              : FunctionModelArg<Schema, Type>
          : Type extends GetTypeDefs<Schema>
            ? TypeDefIsPrimitive<Schema, Type> extends true
                ? // a primitive custom type is a value of its base type
                  Expression<
                      Param extends { array: true } ? MapScalarType<Schema, Type>[] : MapScalarType<Schema, Type>
                  >
                : // a custom type value is a JSON value, to be read with the database's JSON operators
                  Expression<unknown>
            : Expression<Param extends { array: true } ? MapType<Schema, Type>[] : MapType<Schema, Type>>
    : never;

type MapFunctionParams<Schema extends SchemaDef, Params> = Params extends readonly [infer Head, ...infer Rest]
    ? Head extends { optional: true }
        ? [arg?: MapFunctionParam<Schema, Head>, ...rest: MapFunctionParams<Schema, Rest>]
        : [arg: MapFunctionParam<Schema, Head>, ...rest: MapFunctionParams<Schema, Rest>]
    : [];

/**
 * Arguments passed to the implementation of a custom function, typed from its ZModel declaration.
 */
export type FunctionArgs<Schema extends SchemaDef, Name extends GetFunctionNames<Schema>> = Schema extends {
    functions: Record<string, FunctionDef>;
}
    ? MapFunctionParams<Schema, Schema['functions'][Name]['params']>
    : never;

/**
 * Signature of the implementation of a custom function: it builds the SQL expression that the
 * function call is evaluated to.
 */
export type FunctionHandler<Schema extends SchemaDef, Name extends GetFunctionNames<Schema>> = (
    eb: ExpressionBuilder<ToKyselySchema<Schema>, keyof ToKyselySchema<Schema>>,
    args: FunctionArgs<Schema, Name>,
    context: FunctionHandlerContext<Schema>,
) => Expression<unknown>;

/**
 * Context passed to the implementation of a custom function: the client evaluating the policy, and
 * the model and the operation that the policy is evaluated for.
 */
export type FunctionHandlerContext<Schema extends SchemaDef> = Pick<
    ZModelFunctionContext<Schema>,
    'client' | 'model' | 'operation'
>;

/**
 * Signature of the implementation of a custom function when the schema's type isn't known, so its
 * arguments can't be typed.
 */
export type UntypedFunctionHandler<Schema extends SchemaDef> = (
    eb: ExpressionBuilder<ToKyselySchema<Schema>, keyof ToKyselySchema<Schema>>,
    args: any[],
    context: FunctionHandlerContext<Schema>,
) => Expression<unknown>;

// #endregion

// #region Utilities

type NonOwnedRelationFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in RelationFields<Schema, Model> as GetModelField<Schema, Model, Key>['relation'] extends {
        references: readonly unknown[];
    }
        ? never
        : Key]: true;
};

type HasToManyRelations<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in RelationFields<Schema, Model> as FieldIsArray<Schema, Model, Key> extends true ? Key : never]: true;
} extends never
    ? false
    : true;

type EnumValue<Schema extends SchemaDef, Enum extends GetEnums<Schema>> = GetEnum<Schema, Enum>[keyof GetEnum<
    Schema,
    Enum
>];

type MapType<Schema extends SchemaDef, T extends string> = T extends keyof TypeMap
    ? TypeMap[T]
    : T extends GetModels<Schema>
      ? ModelResult<Schema, T>
      : T extends GetTypeDefs<Schema>
        ? TypeDefResult<Schema, T>
        : T extends GetEnums<Schema>
          ? EnumValue<Schema, T>
          : unknown;

type ProviderSupportsDistinct<Schema extends SchemaDef> = Schema['provider']['type'] extends 'postgresql'
    ? true
    : false;

type ProviderSupportsFuzzy<Schema extends SchemaDef> = Schema['provider']['type'] extends 'postgresql' ? true : false;

type ProviderSupportsFullText<Schema extends SchemaDef> = Schema['provider']['type'] extends 'postgresql'
    ? true
    : false;

/**
 * Extracts extended query args for a specific operation.
 */
type ExtractExtQueryArgs<ExtQueryArgs, Operation extends CoreCrudOperations> = (Operation extends keyof ExtQueryArgs
    ? ExtQueryArgs[Operation]
    : {}) &
    ('$create' extends keyof ExtQueryArgs
        ? Operation extends CoreCreateOperations
            ? ExtQueryArgs['$create']
            : {}
        : {}) &
    ('$read' extends keyof ExtQueryArgs ? (Operation extends CoreReadOperations ? ExtQueryArgs['$read'] : {}) : {}) &
    ('$update' extends keyof ExtQueryArgs
        ? Operation extends CoreUpdateOperations
            ? ExtQueryArgs['$update']
            : {}
        : {}) &
    ('$delete' extends keyof ExtQueryArgs
        ? Operation extends CoreDeleteOperations
            ? ExtQueryArgs['$delete']
            : {}
        : {}) &
    ('$all' extends keyof ExtQueryArgs ? ExtQueryArgs['$all'] : {});

/**
 * Extracts extended result field types for a specific model from ExtResult.
 * Maps `{ needs, compute }` definitions to `{ fieldName: ReturnType<compute> }`.
 * When ExtResult is `{}`, this resolves to `{}` (no-op for intersection).
 */
export type ExtractExtResult<ExtResult extends ExtResultBase, Model extends string> =
    Uncapitalize<Model> extends keyof ExtResult
        ? {
              [K in keyof ExtResult[Uncapitalize<Model>]]: ExtResult[Uncapitalize<Model>][K] extends {
                  compute: (...args: any[]) => infer R;
              }
                  ? R
                  : never;
          }
        : {};

/**
 * Extracts extended result field names as optional boolean keys for use in select/omit inputs.
 * When ExtResult is `{}`, this resolves to `{}` (no-op for intersection).
 */
export type ExtResultSelectOmitFields<
    ExtResult extends ExtResultBase,
    Model extends string,
> = keyof ExtResult extends never
    ? {}
    : Uncapitalize<Model> extends keyof ExtResult
      ? { [K in keyof ExtResult[Uncapitalize<Model>]]?: boolean }
      : {};

type TruthyKeys<S, Keys extends string> = {
    [K in Keys]: K extends keyof S ? (S[K] extends false | undefined ? never : K) : never;
}[Keys];

/**
 * Select/omit-aware version of ExtractExtResult.
 * - If T has `select`, only includes ext result fields that are explicitly selected.
 * - If T has `omit`, excludes ext result fields that are explicitly omitted.
 * - Otherwise, includes all ext result fields.
 */
export type SelectAwareExtResult<
    ExtResult extends ExtResultBase,
    Model extends string,
    T,
> = keyof ExtResult extends never
    ? {}
    : T extends { select: infer S }
      ? S extends null | undefined
          ? ExtractExtResult<ExtResult, Model>
          : Pick<
                ExtractExtResult<ExtResult, Model>,
                TruthyKeys<S, Extract<keyof S & string, keyof ExtractExtResult<ExtResult, Model>>>
            >
      : T extends { omit: infer O }
        ? O extends null | undefined
            ? ExtractExtResult<ExtResult, Model>
            : Omit<
                  ExtractExtResult<ExtResult, Model>,
                  TruthyKeys<O, Extract<keyof O & string, keyof ExtractExtResult<ExtResult, Model>>>
              >
        : ExtractExtResult<ExtResult, Model>;

// #endregion
