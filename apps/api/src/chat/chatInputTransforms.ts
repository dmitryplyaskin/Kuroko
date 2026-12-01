import { CodedError, type ApiErrorCode } from '@kuroko/contracts/errors';

export type ChatInputTransformer = (userId: number, text: string, signal: AbortSignal) => Promise<string>;
export type ChatInputTransformers = ReadonlyMap<string, ChatInputTransformer>;

export class ChatInputError extends CodedError<ApiErrorCode> {
  constructor(code: ApiErrorCode, readonly status = 422) { super(code); }
}
