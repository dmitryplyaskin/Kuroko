import type { InstructionBindingContext, InstructionBindingScope, InstructionBindings } from '@kuroko/contracts/instructions';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { changeInstructionBinding, readInstructionBindings } from './bindingsApi';

type Request = { session: ActiveSession; context: InstructionBindingContext };
type State = { request: Request; bindings?: InstructionBindings; pending: boolean; saving?: InstructionBindingScope; error?: ErrorCode };

export const instructionBindingsOpened = createEvent<InstructionBindingContext>();
export const instructionBindingsClosed = createEvent();
export const instructionBindingToggled = createEvent<{ scope: InstructionBindingScope; id: string }>();
const readFx = createEffect(({ session, context }: Request) => readInstructionBindings(session, context));
const writeFx = createEffect((request: Request & { scope: InstructionBindingScope; id: string; expectedPresetId: string | null }) =>
  changeInstructionBinding(request.session, request.context, {
    scope: request.scope, expectedPresetId: request.expectedPresetId, presetId: request.expectedPresetId === request.id ? null : request.id,
  }));
const loaded = inActiveSession(readFx.done, ({ session }) => session);
const saved = inActiveSession(writeFx.done, ({ session }) => session);
const readFailed = inActiveSession(readFx.fail, ({ session }) => session);
const writeFailed = inActiveSession(writeFx.fail, ({ session }) => session);

export const $instructionBindings = createStore<State | null>(null)
  .on(readFx, (_, request) => ({ request, pending: true }))
  .on(writeFx, (state, request) => ({ request, bindings: state?.bindings, pending: true, saving: request.scope }))
  .on([loaded, saved], (state, { params, result }) =>
    state?.request === params ? { request: params, bindings: result, pending: false } : state)
  .on([readFailed, writeFailed], (state, { params, error }) =>
    state?.request === params ? { ...state, pending: false, saving: undefined, error: errorCode(error) } : state)
  .reset(instructionBindingsClosed, sessionEnded);

sample({ clock: instructionBindingsOpened, source: { session: $activeSession, state: $instructionBindings },
  filter: ({ session, state }, context) => session !== null && (!state?.pending || state.request.context !== context),
  fn: ({ session }, context) => ({ session: session!, context }), target: readFx });
sample({ clock: instructionBindingToggled, source: $instructionBindings,
  filter: (state, { scope }) => Boolean(state?.bindings && !state.pending &&
    (scope === 'default' || (scope === 'world' ? state.request.context.realmId : state.request.context.chatId))),
  fn: (state, { scope, id }) => ({ ...state!.request, scope, id, expectedPresetId: state!.bindings![scope] }),
  target: writeFx });
sample({ clock: [readFailed, writeFailed], fn: ({ params: { session }, error }) => ({ session, error }), target: protectedRequestFailed });
