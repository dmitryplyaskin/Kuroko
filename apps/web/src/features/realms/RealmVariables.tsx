import { VariableFields } from '../../shared/variables/VariableFields';
import type { VariableDraft } from '../../shared/variables/variableDraft';
import { realmVariableEditor } from './model';

export function RealmVariables({ variables, issue, disabled }: {
  variables: VariableDraft[];
  issue?: string;
  disabled: boolean;
}) {
  return <VariableFields scope="worldValue" model={realmVariableEditor} variables={variables} issue={issue} disabled={disabled} />;
}
