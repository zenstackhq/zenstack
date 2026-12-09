import type { SchemaChange } from './diff';

/** A one-line, human-readable description of a schema change (e.g. for summaries and drift reports). */
export function describeChange(change: SchemaChange): string {
    switch (change.kind) {
        case 'create-enum':
            return `create enum "${change.enum.name}"`;
        case 'drop-enum':
            return `drop enum "${change.enum.name}"`;
        case 'alter-enum-add-values':
            return `add values [${change.added.join(', ')}] to enum "${change.enum.name}"`;
        case 'recreate-enum':
            return `change the values of enum "${change.enum.name}" to [${change.enum.values.join(', ')}]`;
        case 'rename-enum':
            return `rename enum "${change.from}" to "${change.to.name}"`;
        case 'create-table':
            return `create table "${change.table.name}"`;
        case 'drop-table':
            return `drop table "${change.table.name}"`;
        case 'rename-table':
            return `rename table "${change.from}" to "${change.to.name}"`;
        case 'rename-primary-key':
            return `rename the primary key of table "${change.table.name}"`;
        case 'add-column':
            return `add column "${change.table.name}.${change.column.name}"`;
        case 'drop-column':
            return `drop column "${change.table.name}.${change.column.name}"`;
        case 'rename-column':
            return `rename column "${change.table.name}.${change.from}" to "${change.column.name}"`;
        case 'alter-column': {
            const aspects = alteredAspects(change);
            return `alter column "${change.table.name}.${change.to.name}"${aspects.length > 0 ? ` (${aspects.join(', ')})` : ''}`;
        }
        case 'create-index':
            return `create ${change.index.unique ? 'unique ' : ''}index "${change.index.name}" on "${change.table.name}"`;
        case 'drop-index':
            return `drop index "${change.index.name}" on "${change.table.name}"`;
        case 'rename-index':
            return `rename index "${change.from}" to "${change.index.name}" on "${change.table.name}"`;
        case 'add-foreign-key':
            return `add foreign key "${change.fk.name}" on "${change.table.name}"`;
        case 'drop-foreign-key':
            return `drop foreign key "${change.fk.name}" on "${change.table.name}"`;
        case 'rename-foreign-key':
            return `rename foreign key "${change.from}" to "${change.fk.name}" on "${change.table.name}"`;
        case 'add-primary-key':
            return `add primary key (${change.columns.join(', ')}) on "${change.table.name}"`;
        case 'drop-primary-key':
            return `drop the primary key of "${change.table.name}"`;
        case 'rebuild-table':
            return `rebuild table "${change.table.name}"`;
        case 'unsupported':
            return `unsupported: ${change.description}`;
    }
}

function alteredAspects(change: Extract<SchemaChange, { kind: 'alter-column' }>): string[] {
    const { from, to } = change;
    const aspects: string[] = [];
    if (
        change.fromType !== undefined ||
        from.type !== to.type ||
        JSON.stringify(from.nativeType) !== JSON.stringify(to.nativeType)
    ) {
        aspects.push('type');
    }
    if (from.nullable !== to.nullable) {
        aspects.push(to.nullable ? 'make optional' : 'make required');
    }
    if (JSON.stringify(from.default) !== JSON.stringify(to.default)) {
        aspects.push('default');
    }
    return aspects;
}
