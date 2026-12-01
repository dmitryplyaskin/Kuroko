import { CodedError, type ApiErrorCode } from '@kuroko/contracts/errors';
import type { SavedChat } from '@kuroko/contracts/chat';

export type ChatInputTransformer = (input: { userId: number; chat: SavedChat; text: string; signal: AbortSignal }) => Promise<string>;
export const preparedChatInputLimit = 48_000;
export type ChatInputTransformers = ReadonlyMap<string, ChatInputTransformer>;

export class ChatInputError extends CodedError<ApiErrorCode> {
  constructor(code: ApiErrorCode, readonly status = 422) { super(code); }
}
