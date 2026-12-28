import {
    AliasNode,
    FromNode,
    IdentifierNode,
    OperationNodeTransformer,
    SelectionNode,
    SelectQueryNode,
    type QueryId,
} from 'kysely';
import { getTableName } from './utils';

/**
 * Wraps subqueries that read the given table in a derived table. MySQL rejects an update or delete
 * whose filter reads the target table directly in a subquery.
 */
export class TargetTableIsolator extends OperationNodeTransformer {
    constructor(private readonly targetTable: string) {
        super();
    }

    protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
        const tables = [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join) => join.table)];
        if (!tables.some((table) => getTableName(table) === this.targetTable)) {
            return super.transformSelectQuery(node, queryId);
        }
        return {
            kind: 'SelectQueryNode',
            from: FromNode.create([AliasNode.create(node, IdentifierNode.create('$target_sub'))]),
            selections: [SelectionNode.createSelectAll()],
        };
    }
}
