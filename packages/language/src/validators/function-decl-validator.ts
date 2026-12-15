import type { ValidationAcceptor } from 'langium';
import { FunctionDecl, isDataModel, isTypeDef } from '../generated/ast';
import { isPrimitiveTypeDef } from '../utils';
import { validateAttributeApplication } from './attribute-application-validator';
import type { AstValidator } from './common';

/**
 * Validates function declarations.
 */
export default class FunctionDeclValidator implements AstValidator<FunctionDecl> {
    validate(funcDecl: FunctionDecl, accept: ValidationAcceptor) {
        funcDecl.attributes.forEach((attr) => validateAttributeApplication(attr, accept));

        // a function is implemented as a SQL expression, so it yields a scalar value (a primitive
        // custom type is a scalar too)
        const returnDecl = funcDecl.returnType.reference?.ref;
        if (isDataModel(returnDecl) || (isTypeDef(returnDecl) && !isPrimitiveTypeDef(returnDecl))) {
            accept('error', 'a function can only return a scalar or enum type', {
                node: funcDecl.returnType,
            });
        }
    }
}
