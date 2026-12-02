import type { InstructionBindingChange, InstructionBindingContext, InstructionBindings } from '@kuroko/contracts/instructions';
import type { ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';

function bindingsPath({ realmId, chatId }: InstructionBindingContext) {
  const query = new URLSearchParams();
  if (realmId) query.set('realmId', realmId);
  if (chatId) query.set('chatId', chatId);
  return `/settings/instructions/bindings${query.size ? `?${query}` : ''}`;
}

export function readInstructionBindings(session: ActiveSession, context: InstructionBindingContext) {
  return sessionRequest<InstructionBindings>(session, bindingsPath(context));
}

export function changeInstructionBinding(session: ActiveSession, context: InstructionBindingContext, change: InstructionBindingChange) {
  return sessionRequest<InstructionBindings>(session, bindingsPath(context), { method: 'PUT', body: change });
}
