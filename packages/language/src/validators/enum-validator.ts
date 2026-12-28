import type { ValidationAcceptor } from 'langium';
import { Enum, EnumField } from '../generated/ast';
import { getStringLiteral } from '../utils';
import { validateAttributeApplication } from './attribute-application-validator';
import { validateDuplicatedDeclarations, type AstValidator } from './common';

/**
 * Validates enum declarations.
 */
export default class EnumValidator implements AstValidator<Enum> {
    validate(_enum: Enum, accept: ValidationAcceptor) {
        validateDuplicatedDeclarations(_enum, _enum.fields, accept);
        this.validateAttributes(_enum, accept);
        this.validateDuplicatedDbValues(_enum, accept);
        _enum.fields.forEach((field) => {
            this.validateField(field, accept);
        });
    }

    private validateAttributes(_enum: Enum, accept: ValidationAcceptor) {
        _enum.attributes.forEach((attr) => validateAttributeApplication(attr, accept));
    }

    // members are told apart in the database by their values (the `@map` name, or the member's own
    // name), so two members sharing one can't be distinguished when read back
    private validateDuplicatedDbValues(_enum: Enum, accept: ValidationAcceptor) {
        const members = new Map<string, EnumField>();
        for (const field of _enum.fields) {
            const mapAttr = field.attributes.find((attr) => attr.decl.ref?.name === '@map');
            const dbValue = getStringLiteral(mapAttr?.args[0]?.value) ?? field.name;
            const existing = members.get(dbValue);
            if (existing && existing.name !== field.name) {
                accept(
                    'error',
                    `Enum members "${existing.name}" and "${field.name}" have the same database value "${dbValue}"`,
                    { node: field },
                );
            } else {
                members.set(dbValue, field);
            }
        }
    }

    private validateField(field: EnumField, accept: ValidationAcceptor) {
        field.attributes.forEach((attr) => validateAttributeApplication(attr, accept));
    }
}
