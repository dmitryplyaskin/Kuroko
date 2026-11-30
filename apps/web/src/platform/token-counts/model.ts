import type { TextTokenEstimate, TextTokenEstimateRequest } from '@kuroko/contracts/llm';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { abortFx } from '../../shared/async/abort';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../session/model';
import { sessionRequest } from '../session/request';

type Request = { id: string; session: ActiveSession; input: TextTokenEstimateRequest; controller: AbortController };
type EstimateState = { request: Request; result?: TextTokenEstimate; failed?: true };

export const textEstimateRequested = createEvent<{ id: string; input: TextTokenEstimateRequest }>();
export const textEstimateClosed = createEvent<string>();
export const $textEstimates = createStore<Record<string, EstimateState>>({}).reset(sessionEnded);
const estimateFx = createEffect(({ session, input, controller }: Request) =>
  sessionRequest<TextTokenEstimate>(session, '/llm/text-tokens', { method: 'POST', body: input, signal: controller.signal }));

sample({
  clock: textEstimateRequested, source: $activeSession,
  filter: (session) => session !== null,
  fn: (session, input): Request => ({ ...input, session: session!, controller: new AbortController() }),
  target: estimateFx,
});

const closed = sample({
  clock: textEstimateClosed, source: $textEstimates,
  fn: (states, id) => states[id]?.request,
}).filterMap((request) => request);
sample({ clock: closed, fn: ({ controller }) => controller, target: abortFx });

$textEstimates
  .on(estimateFx, (states, request) => ({ ...states, [request.id]: { request } }))
  .on(closed, (states, { id }) => {
    const next = { ...states };
    delete next[id];
    return next;
  })
  .on(inActiveSession(estimateFx.done, ({ session }) => session), (states, { params, result }) =>
    states[params.id]?.request === params ? { ...states, [params.id]: { request: params, result } } : states);

const failed = sample({
  clock: inActiveSession(estimateFx.fail, ({ session }) => session), source: $textEstimates,
  filter: (states, { params }) => states[params.id]?.request === params && !params.controller.signal.aborted,
  fn: (_, failure) => failure,
});
$textEstimates.on(failed, (states, { params }) => ({ ...states, [params.id]: { request: params, failed: true } }));
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });
