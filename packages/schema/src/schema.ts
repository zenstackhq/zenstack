import type Decimal from 'decimal.js';
import type { Expression } from './expression';

export type DataSourceProviderType = 'sqlite' | 'postgresql' | 'mysql';

export type DataSourceProvider = {
    type: DataSourceProviderType;
    defaultSchema?: string;
};

export type SchemaDef = {
    provider: DataSourceProvider;
    models: Record<string, ModelDef>;
    enums?: Record<string, EnumDef>;
    typeDefs?: Record<string, TypeDefDef>;
    plugins: Record<string, unknown>;
    procedures?: Record<string, ProcedureDef>;
    functions?: Record<string, FunctionDef>;
    authType?: GetModels<SchemaDef> | GetTypeDefs<SchemaDef>;
};

export type UniqueFieldsInfo =
    // singular unique field
    | Pick<FieldDef, 'type'>
    // compound unique field
    | Record<string, Pick<FieldDef, 'type'>>;

export type ModelDef = {
    name: string;
    baseModel?: string;
    fields: Record<string, FieldDef>;
    attributes?: readonly AttributeApplication[];
    uniqueFields: Record<string, UniqueFieldsInfo>;
    idFields: readonly string[];
    isDelegate?: boolean;
    subModels?: readonly string[];
    isView?: boolean;
    delegateMap?: string;
};

export type AttributeApplication = {
    name: string;
    args?: readonly AttributeArg[];
};

export type AttributeArg = {
    name?: string;
    value: Expression;
};

export type CascadeAction = 'SetNull' | 'Cascade' | 'Restrict' | 'NoAction' | 'SetDefault';

export type RelationInfo = {
    name?: string;
    fields?: readonly string[];
    references?: readonly string[];
    hasDefault?: boolean;
    opposite?: string;
    onDelete?: CascadeAction;
    onUpdate?: CascadeAction;
};

export type UpdatedAtInfo = {
    ignore?: readonly string[];
};

export type FieldDefault = MappedBuiltinType | Expression | readonly unknown[];

export type FieldDef = {
    name: string;
    type: string;
    id?: boolean;
    array?: boolean;
    optional?: boolean;
    unique?: boolean;
    updatedAt?: boolean | UpdatedAtInfo;
    attributes?: readonly AttributeApplication[];
    default?: FieldDefault;
    omit?: boolean;
    fuzzy?: boolean;
    fullText?: boolean;
    relation?: RelationInfo;
    foreignKeyFor?: readonly string[];
    computed?: boolean;
    /**
     * For a parameterized computed field, the parameters it declares (keyed by name). The
     * corresponding arguments are supplied at query time wherever the field is used — `orderBy`,
     * `where`/`having`, `select`/`include`, the aggregate inputs, and `groupBy`.
     */
    params?: Record<string, ParamDef>;
    originModel?: string;
    isDiscriminator?: boolean;
};

/**
 * Definition of a parameter of a field, a procedure, or a custom function.
 */
export type ParamDef = { name: string; type: string; array?: boolean; optional?: boolean };

/**
 * @deprecated Use {@link ParamDef} instead.
 */
export type ProcedureParam = ParamDef;

export type ProcedureDef = {
    params: Record<string, ParamDef>;
    returnType: string;
    returnArray?: boolean;
    mutation?: boolean;
};

/**
 * Definition of a custom function declared in ZModel. Its parameters are positional.
 */
export type FunctionDef = {
    params: readonly ParamDef[];

    /**
     * The function's return type: a scalar type other than `Any`, or an enum.
     */
    returnType: string;

    /**
     * The body of a function implemented in ZModel. Its parameters are referenced as `param`
     * expressions, bound to the call's arguments. An omitted optional argument is null, like a null
     * field: SQL's null semantics apply to it, e.g. `!flag` is null, not true (in a predicate over
     * `auth()` values, evaluated in JavaScript, it's like a missing value of `auth()`), while a
     * collection predicate over an omitted list is evaluated as over an empty one. Passed on to a model
     * parameter of a function implemented in TypeScript, it's a row whose fields are all null, like
     * `auth()` when nobody is signed in.
     * A function without a body is implemented in TypeScript, in the client's `functions` option.
     */
    body?: Expression;
};

export type BuiltinType =
    | 'String'
    | 'Boolean'
    | 'Int'
    | 'Float'
    | 'BigInt'
    | 'Decimal'
    | 'DateTime'
    | 'Bytes'
    | 'Json'
    | 'Unsupported';

export type MappedBuiltinType = string | boolean | number | bigint | Decimal | Date;

export type EnumField = {
    name: string;
    attributes?: readonly AttributeApplication[];
};

export type EnumDef = {
    name: string;
    fields?: Record<string, EnumField>;
    values: Record<string, string>;
    attributes?: readonly AttributeApplication[];
};

export type TypeDefDef = {
    name: string;
    strict?: boolean;
    base?: BuiltinType;
    branded?: boolean;
    fields: Record<string, FieldDef>;
    attributes?: readonly AttributeApplication[];
};

//#region Extraction

export type GetModels<Schema extends SchemaDef> = Extract<keyof Schema['models'], string>;

export type GetDelegateModels<Schema extends SchemaDef> = keyof {
    [Key in GetModels<Schema> as Schema['models'][Key]['isDelegate'] extends true ? Key : never]: true;
};

export type GetSubModels<Schema extends SchemaDef, Model extends GetModels<Schema>> = GetModel<
    Schema,
    Model
>['subModels'] extends readonly string[]
    ? Extract<GetModel<Schema, Model>['subModels'][number], GetModels<Schema>>
    : never;

export type GetModel<Schema extends SchemaDef, Model extends GetModels<Schema>> = Schema['models'][Model];

export type GetEnums<Schema extends SchemaDef> = Extract<keyof Schema['enums'], string>;

export type GetEnum<Schema extends SchemaDef, Enum extends GetEnums<Schema>> = Schema['enums'][Enum] extends EnumDef
    ? Schema['enums'][Enum]['values']
    : never;

export type GetTypeDefs<Schema extends SchemaDef> = Extract<keyof Schema['typeDefs'], string>;

export type GetTypeDef<Schema extends SchemaDef, TypeDef extends GetTypeDefs<Schema>> =
    Schema['typeDefs'] extends Record<string, unknown> ? Schema['typeDefs'][TypeDef] : never;

export type GetModelFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in Extract<keyof GetModel<Schema, Model>['fields'], string> as FieldIsUnsupported<
        Schema,
        Model,
        Key
    > extends true
        ? never
        : Key]: never;
};

export type GetModelField<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModel<Schema, Model>['fields'][Field];

export type GetModelDiscriminator<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in GetModelFields<Schema, Model> as FieldIsDelegateDiscriminator<Schema, Model, Key> extends true
        ? GetModelField<Schema, Model, Key>['originModel'] extends string
            ? never
            : Key
        : never]: true;
};

export type GetModelDelegateMapValue<Schema extends SchemaDef, Model extends GetModels<Schema>> =
    Exclude<GetModel<Schema, Model>['delegateMap'], undefined> extends never
        ? Model
        : Exclude<GetModel<Schema, Model>['delegateMap'], undefined>;

export type GetModelFieldType<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = Schema['models'][Model]['fields'][Field]['type'];

export type GetTypeDefFields<Schema extends SchemaDef, TypeDef extends GetTypeDefs<Schema>> = Extract<
    keyof GetTypeDef<Schema, TypeDef>['fields'],
    string
>;

export type GetTypeDefField<
    Schema extends SchemaDef,
    TypeDef extends GetTypeDefs<Schema>,
    Field extends GetTypeDefFields<Schema, TypeDef>,
> = GetTypeDef<Schema, TypeDef>['fields'][Field];

export type GetTypeDefFieldType<
    Schema extends SchemaDef,
    TypeDef extends GetTypeDefs<Schema>,
    Field extends GetTypeDefFields<Schema, TypeDef>,
> = GetTypeDef<Schema, TypeDef>['fields'][Field]['type'];

export type ScalarFields<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    IncludeComputed extends boolean = true,
> = keyof {
    [Key in GetModelFields<Schema, Model> as GetModelField<Schema, Model, Key>['relation'] extends object
        ? never
        : GetModelField<Schema, Model, Key>['foreignKeyFor'] extends readonly string[]
          ? never
          : IncludeComputed extends true
            ? Key
            : FieldIsComputed<Schema, Model, Key> extends true
              ? never
              : Key]: Key;
};

export type ForeignKeyFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in GetModelFields<Schema, Model> as GetModelField<
        Schema,
        Model,
        Key
    >['foreignKeyFor'] extends readonly string[]
        ? Key
        : never]: Key;
};

export type NonRelationFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in GetModelFields<Schema, Model> as GetModelField<Schema, Model, Key>['relation'] extends object
        ? never
        : Key]: Key;
};

export type RelationFields<Schema extends SchemaDef, Model extends GetModels<Schema>> = keyof {
    [Key in GetModelFields<Schema, Model> as GetModelField<Schema, Model, Key>['relation'] extends object
        ? Key
        : never]: Key;
};

export type FieldType<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['type'];

export type RelationFieldType<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
> =
    GetModelField<Schema, Model, Field>['type'] extends GetModels<Schema>
        ? GetModelField<Schema, Model, Field>['type']
        : never;

export type ModelFieldIsOptional<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['optional'] extends true ? true : false;

export type TypeDefFieldIsOptional<
    Schema extends SchemaDef,
    TypeDef extends GetTypeDefs<Schema>,
    Field extends GetTypeDefFields<Schema, TypeDef>,
> = GetTypeDefField<Schema, TypeDef, Field>['optional'] extends true ? true : false;

export type TypeDefFieldIsArray<
    Schema extends SchemaDef,
    TypeDef extends GetTypeDefs<Schema>,
    Field extends GetTypeDefFields<Schema, TypeDef>,
> = GetTypeDefField<Schema, TypeDef, Field>['array'] extends true ? true : false;

export type TypeDefIsPrimitive<Schema extends SchemaDef, TypeDef extends GetTypeDefs<Schema>> = GetTypeDef<
    Schema,
    TypeDef
>['base'] extends string
    ? true
    : false;

export type FieldIsRelation<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['relation'] extends object ? true : false;

export type FieldIsArray<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['array'] extends true ? true : false;

export type FieldIsComputed<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['computed'] extends true ? true : false;

export type FieldIsUnsupported<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends string,
> = Field extends keyof GetModel<Schema, Model>['fields']
    ? GetModel<Schema, Model>['fields'][Field]['type'] extends 'Unsupported'
        ? true
        : false
    : never;

export type FieldHasDefault<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = 'default' extends keyof GetModelField<Schema, Model, Field>
    ? true
    : GetModelField<Schema, Model, Field>['updatedAt'] extends true | UpdatedAtInfo
      ? true
      : GetModelField<Schema, Model, Field>['relation'] extends { hasDefault: true }
        ? true
        : false;

export type FieldIsRelationArray<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = FieldIsRelation<Schema, Model, Field> extends true ? FieldIsArray<Schema, Model, Field> : false;

export type IsDelegateModel<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
> = Schema['models'][Model]['isDelegate'] extends true ? true : false;

export type FieldIsDelegateRelation<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends RelationFields<Schema, Model>,
> =
    GetModelFieldType<Schema, Model, Field> extends GetModels<Schema>
        ? IsDelegateModel<Schema, GetModelFieldType<Schema, Model, Field>>
        : false;

export type FieldIsDelegateDiscriminator<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Field extends GetModelFields<Schema, Model>,
> = GetModelField<Schema, Model, Field>['isDiscriminator'] extends true ? true : false;

//#endregion
